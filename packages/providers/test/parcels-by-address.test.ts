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
