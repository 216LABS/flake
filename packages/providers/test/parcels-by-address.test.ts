import { describe, expect, it } from 'vitest';
import { LiveParcels, parcelCenter } from '../src/index';

/**
 * Sam, Dec 2: 1474 Rosewood Ave picked the wrong house. Census puts the point on the street's center line, and the
 * parcels within 25 m of it include the neighbors and the houses across the street, in no useful order.
 */
const box = (lon: number, lat: number) => ({ type: 'Polygon', coordinates: [[[lon, lat], [lon + 0.0004, lat], [lon + 0.0004, lat + 0.0001], [lon, lat + 0.0001], [lon, lat]]] });
const across = { geometry: box(-81.8079, 41.4834), properties: { PARCELPIN: '31325067', par_addr_all: '1459 ROSEWOOD AVE, LAKEWOOD, OH, 44107' } };
const right = { geometry: box(-81.8087, 41.48297), properties: { PARCELPIN: '31325040', par_addr_all: '1474 ROSEWOOD AVE, LAKEWOOD, OH, 44107' } };
const nextDoor = { geometry: box(-81.8087, 41.4831), properties: { PARCELPIN: '31325041', par_addr_all: '1470 ROSEWOOD AVE, LAKEWOOD, OH, 44107' } };

function county(answer: (params: URLSearchParams) => unknown[]) {
  const asked: URLSearchParams[] = [];
  const fetchImpl = (async (url: string) => {
    const params = new URL(url).searchParams;
    asked.push(params);
    return new Response(JSON.stringify({ features: answer(params) }));
  }) as unknown as typeof fetch;
  return { parcels: new LiveParcels(fetchImpl), asked };
}

describe('parcel lookup by address', () => {
  it('asks the county for the address first and takes that parcel', async () => {
    const { parcels, asked } = county((p) => (p.get('where') ? [right] : [across, right, nextDoor]));
    const got = await parcels.lookup(41.483364, -81.808234, '1474 Rosewood Ave, Lakewood, OH');
    expect(got?.id).toBe('31325040');
    expect(got?.byAddress).toBe(true);
    expect(got?.address).toMatch(/^1474 ROSEWOOD/);
    expect(asked[0]!.get('where')).toBe("par_addr_all LIKE '1474 ROSEWOOD%'");
    // Its middle is on the lot, not the street.
    const c = parcelCenter(got!.geometry);
    expect(c.lat).toBeCloseTo(41.48302, 4);
  });

  it('a typed address can not break the query', async () => {
    const { parcels, asked } = county(() => []);
    await parcels.lookup(41.48, -81.8, "12 O'Brien St; drop table");
    expect(asked[0]!.get('where')).toBe("par_addr_all LIKE '12 O%'");
  });

  it('without an address match: the parcel the point is in, else the nearest with the typed number', async () => {
    const inside = county((p) => (p.get('where') ? [] : p.get('distance') ? [across, nextDoor, right] : [nextDoor]));
    expect((await inside.parcels.lookup(41.4831, -81.8085, '1470 Rosewood'))?.id).toBe('31325041');
    const around = county((p) => (p.get('where') || !p.get('distance') ? [] : [across, nextDoor, right]));
    expect((await around.parcels.lookup(41.483364, -81.808234, '1474 Rosewood Avenue'))?.id).toBe('31325040');
    expect((await around.parcels.lookup(41.483364, -81.808234, '1474 Rosewood Avenue'))?.byAddress).toBeUndefined();
  });
});

describe('Ohio outside the county services', () => {
  // Mentor, Lake County: no county service, so the state's address point, then the statewide parcel under it.
  const lot = { geometry: box(-81.3353, 41.6975), properties: { PIN: '16C0850000050', COUNTY: 'Lake' } };
  const nextLot = { geometry: box(-81.3359, 41.6977), properties: { PIN: '16C0840000040', COUNTY: 'Lake' } };
  function state(answer: (host: string, params: URLSearchParams) => unknown[]) {
    const asked: { host: string; params: URLSearchParams }[] = [];
    const fetchImpl = (async (url: string) => {
      const u = new URL(url);
      asked.push({ host: u.host, params: u.searchParams });
      return new Response(JSON.stringify({ features: answer(u.host, u.searchParams) }));
    }) as unknown as typeof fetch;
    return { parcels: new LiveParcels(fetchImpl), asked };
  }
  const addressPoint = { geometry: { type: 'Point', coordinates: [-81.3351, 41.69755] }, properties: { addr_num: 8500 } };

  it('moves to the address point and takes the parcel it sits in', async () => {
    const { parcels, asked } = state((host, p) => host === 'maps.ohio.gov' ? [addressPoint] : host === 'gis.ohiodnr.gov' && !p.get('distance') ? [lot] : []);
    const got = await parcels.lookup(41.698, -81.3351, '8500 Civic Center Blvd, Mentor, OH');
    expect(got).toMatchObject({ id: '16C0850000050', county: 'lake', byAddress: true });
    const point = asked.find((a) => a.host === 'maps.ohio.gov')!.params;
    expect(point.get('where')).toBe("addr_num=8500 AND str_name LIKE 'CIVIC%'");
    expect(asked.find((a) => a.host === 'gis.ohiodnr.gov')!.params.get('geometry')).toBe('-81.3351,41.69755');
  });

  it('without an address point: the parcel at the point, else the nearest within 25 m; nothing outside Ohio', async () => {
    const inside = state((host, p) => host === 'gis.ohiodnr.gov' && !p.get('distance') ? [nextLot] : []);
    expect(await inside.parcels.lookup(41.6978, -81.3357, '9 Nowhere Rd')).toMatchObject({ id: '16C0840000040' });
    expect((await inside.parcels.lookup(41.6978, -81.3357))?.byAddress).toBeUndefined();
    const around = state((host, p) => host === 'gis.ohiodnr.gov' && p.get('distance') ? [nextLot, lot] : []);
    expect((await around.parcels.lookup(41.6976, -81.3352))?.id).toBe('16C0850000050');
    const none = state(() => []);
    expect(await none.parcels.lookup(41.6976, -81.3352)).toBeNull();
    const chicago = state(() => [lot]);
    expect(await chicago.parcels.lookup(41.8838, -87.6324)).not.toBeNull(); // the county service still answers
    const chicagoMiss = state((host) => host === 'gis.ohiodnr.gov' ? [lot] : []);
    expect(await chicagoMiss.parcels.lookup(41.8838, -87.6324)).toBeNull();
    expect(chicagoMiss.asked.some((a) => a.host === 'gis.ohiodnr.gov')).toBe(false);
  });

  it('a state server that fails reads as no parcel', async () => {
    const fetchImpl = (async (url: string) => (new URL(url).host === 'gis.cuyahogacounty.gov' ? new Response('{"features":[]}') : Promise.reject(new Error('down')))) as unknown as typeof fetch;
    expect(await new LiveParcels(fetchImpl).lookup(41.698, -81.3351, '8500 Civic Center Blvd')).toBeNull();
  });
});
