import { readFile } from 'node:fs/promises';
import { distanceMeters } from '@flake/core/geo';
import { OHIO, preferState, typedState } from './state-first';
import type { FootprintProvider, GeocodeHit, Geocoder, Geom, OsmProvider, Parcel, ParcelProvider, SuggestOptions, TileProvider } from '../types';

/**
 * County parcel services (DECISIONS D4), queried live by point. Cuyahoga's polygon layer was checked against the
 * live server on 2026-11-06. The other counties have no verified endpoint yet, so they are off until a URL is set,
 * and a lookup there reads as unavailable rather than guessing.
 */
export function countyParcels(env: Record<string, string | undefined> = process.env): { county: string; url: string; idField: string; addrField?: string }[] {
  return [
    { county: 'cuyahoga', url: 'https://gis.cuyahogacounty.gov/server/rest/services/CCFO/Current_Year_Appraisal_Parcels/MapServer/2/query', idField: 'PARCELPIN', addrField: 'par_addr_all' },
    ...(['summit', 'lorain', 'lake', 'medina'] as const).flatMap((county) => {
      const url = env[`PARCEL_URL_${county.toUpperCase()}`];
      const addrField = env[`PARCEL_ADDR_FIELD_${county.toUpperCase()}`];
      return url ? [{ county, url, idField: env[`PARCEL_ID_FIELD_${county.toUpperCase()}`] ?? 'PARCEL', ...(addrField ? { addrField } : {}) }] : [];
    }),
  ];
}

type ParcelFeature = { geometry: Geom; properties: Record<string, unknown> };

/**
 * Ohio outside the counties above: the state's address points (LBRS, which sit on the building, not the street) and
 * ODNR's statewide parcel layer, both free and checked live on 2026-12-03 in Lake, Lorain, Summit, Medina and Franklin.
 */
const OHIO_ADDRESS_POINTS = 'https://maps.ohio.gov/arcgis/rest/services/Hosted/Ohio_Statewide_LBRS_Address_Points/FeatureServer/0/query';
const OHIO_PARCELS = 'https://gis.ohiodnr.gov/arcgis/rest/services/OIT_Services/odnr_landbase_v2/MapServer/4/query';
const inOhio = (lat: number, lon: number) => lat >= 38.3 && lat <= 42.4 && lon >= -84.9 && lon <= -80.45;

/** The middle of a parcel, near enough: the average of its outline's corners. */
export function parcelCenter(g: Geom): { lat: number; lon: number } {
  const ring = (g.type === 'Polygon' ? g.coordinates[0] : g.coordinates[0]?.[0]) ?? [];
  const pts = ring.length > 1 ? ring.slice(0, -1) : ring;
  if (!pts.length) return { lat: 0, lon: 0 };
  return { lon: pts.reduce((a, p) => a + p[0]!, 0) / pts.length, lat: pts.reduce((a, p) => a + p[1]!, 0) / pts.length };
}

/** "1474 Rosewood Ave, Lakewood" to 1474 and ROSEWOOD: a number and the street's first word, safe to put in a query. */
function houseAndStreet(address: string | undefined): { n: string; street: string } | null {
  const m = /^\s*(\d+)[a-z]?\s+(?:(?:n|s|e|w|north|south|east|west)\.?\s+)?([a-z0-9]+)/i.exec(address ?? '');
  return m ? { n: m[1]!, street: m[2]!.toUpperCase() } : null;
}

export class LiveParcels implements ParcelProvider {
  constructor(private fetchImpl: typeof fetch = fetch) {}

  private async query(url: string, params: Record<string, string>): Promise<ParcelFeature[]> {
    const q = new URLSearchParams({ ...params, returnGeometry: 'true', outSR: '4326', f: 'geojson' });
    const res = await this.fetchImpl(`${url}?${q}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    return ((await res.json()) as { features?: ParcelFeature[] }).features?.filter((f) => f.geometry) ?? [];
  }

  /**
   * The parcel at an address. A geocoded point is often on the street's center line, estimated from the block's number
   * range, so the parcels around it include the neighbors and the houses across the street (1474 Rosewood Ave came back
   * as 1459). So: the county's own address first, then the parcel the point is inside, then the nearest one, preferring
   * the typed house number.
   */
  async lookup(lat: number, lon: number, address?: string): Promise<Parcel | null> {
    const typed = houseAndStreet(address);
    const near = (f: ParcelFeature) => { const c = parcelCenter(f.geometry); return distanceMeters(lat, lon, c.lat, c.lon); };
    for (const c of countyParcels()) {
      const fields = [c.idField, c.addrField].filter(Boolean).join(',');
      const done = (f: ParcelFeature, byAddress = false): Parcel => ({
        id: String(f.properties[c.idField] ?? 'unknown'), county: c.county, geometry: f.geometry, attribution: `${c.county} County open data`,
        ...(c.addrField && f.properties[c.addrField] ? { address: String(f.properties[c.addrField]) } : {}),
        ...(byAddress ? { byAddress: true } : {}),
      });
      const numberFits = (f: ParcelFeature) => Boolean(typed && c.addrField && String(f.properties[c.addrField] ?? '').toUpperCase().startsWith(`${typed.n} `));
      try {
        if (typed && c.addrField) {
          const hits = (await this.query(c.url, { where: `${c.addrField} LIKE '${typed.n} ${typed.street}%'`, outFields: fields })).filter((f) => near(f) <= 800).sort((a, b) => near(a) - near(b));
          if (hits[0]) return done(hits[0], true);
        }
        const point = { geometry: `${lon},${lat}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', outFields: fields };
        const inside = await this.query(c.url, point);
        if (inside[0]) return done(inside[0]);
        const around = await this.query(c.url, { ...point, distance: '25', units: 'esriSRUnit_Meter' });
        const best = [...around].sort((a, b) => Number(numberFits(b)) - Number(numberFits(a)) || near(a) - near(b))[0];
        if (best) return done(best);
      } catch {
        continue;
      }
    }
    return inOhio(lat, lon) ? this.ohio(lat, lon, typed).catch(() => null) : null;
  }

  /** The state's address point for the typed number and street, then the statewide parcel under it. */
  private async ohio(lat: number, lon: number, typed: { n: string; street: string } | null): Promise<Parcel | null> {
    const around = (la: number, lo: number, meters?: number) => ({ geometry: `${lo},${la}`, geometryType: 'esriGeometryPoint', inSR: '4326', spatialRel: 'esriSpatialRelIntersects', ...(meters ? { distance: String(meters), units: 'esriSRUnit_Meter' } : {}) });
    let at = { lat, lon };
    let byAddress = false;
    if (typed) {
      const points = await this.query(OHIO_ADDRESS_POINTS, { where: `addr_num=${typed.n} AND str_name LIKE '${typed.street}%'`, outFields: 'addr_num', ...around(lat, lon, 800) });
      const spots = points.map((f) => { const [x, y] = (f.geometry as unknown as { coordinates: number[] }).coordinates; return { lat: y!, lon: x! }; })
        .sort((a, b) => distanceMeters(lat, lon, a.lat, a.lon) - distanceMeters(lat, lon, b.lat, b.lon));
      if (spots[0]) {
        at = spots[0];
        byAddress = true;
      }
    }
    const fields = { outFields: 'PIN,COUNTY' };
    const near = (f: ParcelFeature) => { const c = parcelCenter(f.geometry); return distanceMeters(at.lat, at.lon, c.lat, c.lon); };
    const f = (await this.query(OHIO_PARCELS, { ...fields, ...around(at.lat, at.lon) }))[0]
      ?? (await this.query(OHIO_PARCELS, { ...fields, ...around(at.lat, at.lon, 25) })).sort((a, b) => near(a) - near(b))[0];
    if (!f) return null;
    return {
      id: String(f.properties.PIN ?? 'unknown'), county: String(f.properties.COUNTY ?? 'ohio').toLowerCase(), geometry: f.geometry,
      attribution: 'Ohio statewide parcels (ODNR, OGRIP)', ...(byAddress ? { byAddress: true } : {}),
    };
  }
}

/** Reads a local Overture Maps extract (GeoJSON FeatureCollection). With no extract configured it returns nothing. */
export class LiveFootprints implements FootprintProvider {
  private cache: Promise<{ geometry: Geom; lat: number; lon: number }[]> | null = null;
  constructor(private path?: string) {}
  private load() {
    this.cache ??= (async () => {
      if (!this.path) return [];
      const fc = JSON.parse(await readFile(this.path, 'utf8')) as { features: { geometry: Geom }[] };
      return fc.features.map((f) => {
        const ring = (f.geometry.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry.coordinates[0]![0])!;
        return { geometry: f.geometry, lon: ring[0]![0]!, lat: ring[0]![1]! };
      });
    })();
    return this.cache;
  }
  async within(lat: number, lon: number, radiusM: number): Promise<Geom[]> {
    return (await this.load()).filter((f) => distanceMeters(lat, lon, f.lat, f.lon) <= radiusM).map((f) => f.geometry);
  }
}

export class LiveOsm implements OsmProvider {
  constructor(private url = 'https://overpass-api.de/api/interpreter', private fetchImpl: typeof fetch = fetch) {}
  async parkingNear(lat: number, lon: number, radiusM: number): Promise<Geom[]> {
    const query = `[out:json][timeout:10];way["amenity"="parking"](around:${radiusM},${lat},${lon});out geom;`;
    const res = await this.fetchImpl(this.url, { method: 'POST', body: new URLSearchParams({ data: query }), signal: AbortSignal.timeout(12000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { elements?: { geometry?: { lat: number; lon: number }[] }[] };
    return (body.elements ?? [])
      .filter((e) => (e.geometry?.length ?? 0) >= 4)
      .map((e) => ({ type: 'Polygon', coordinates: [e.geometry!.map((p) => [p.lon, p.lat])] }));
  }
}

export class LiveGeocoder implements Geocoder {
  constructor(private fetchImpl: typeof fetch = fetch) {}
  async search(q: string): Promise<GeocodeHit[]> {
    const params = new URLSearchParams({ address: q, benchmark: 'Public_AR_Current', format: 'json' });
    const res = await this.fetchImpl(`https://geocoding.geo.census.gov/geocoder/locations/onelineaddress?${params}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return [];
    const body = (await res.json()) as { result?: { addressMatches?: { matchedAddress: string; coordinates: { x: number; y: number } }[] } };
    return (body.result?.addressMatches ?? []).map((m) => ({ label: m.matchedAddress, lat: m.coordinates.y, lon: m.coordinates.x }));
  }

  /**
   * Suggestions for an address (issue 87). OpenStreetMap often lacks house numbers (Berea Rd in Cleveland has none),
   * so a numbered query also asks Census for that exact address. When a save found nothing, `expand` tries the
   * numbers next door through Census, then the street itself. Everything is kept within 80 km of the company. Any
   * failure just means fewer suggestions.
   */
  async suggest(q: string, opts: SuggestOptions = {}): Promise<GeocodeHit[]> {
    // Kept near the company once it has a yard or a lot. A new company anywhere gets suggestions before either exists.
    const near = opts.near ?? null;
    const close = (h: GeocodeHit) => !near || kmBetween(h, near) <= 80;
    const typed = /^\s*(\d+)\s+(.+)$/.exec(q);
    const census = (text: string) => this.search(text).catch(() => [] as GeocodeHit[]);
    // A typed number only goes to Census once the rest looks like a street, so type-ahead doesn't hammer a free service.
    const [osm, exact] = await Promise.all([this.photon(q, near ?? (typedState(q) === 'OH' ? OHIO : null)), typed && typed[2]!.trim().length >= 4 ? census(q) : Promise.resolve([] as GeocodeHit[])]);
    let hits = dedupe([...exact, ...osm]).filter(close);
    if (!hits.length && typed && opts.expand) {
      const n = Number(typed[1]);
      const rest = typed[2]!;
      const nextDoor = [n - 10, n + 10, n - 20, n + 20, n - 50, n + 50, n - 100, n + 100].filter((x) => x > 0);
      hits = dedupe((await Promise.all(nextDoor.map((x) => census(`${x} ${rest}`)))).flat()).filter(close);
      // Still nothing: the street itself, so the owner can at least land on the right road.
      if (!hits.length) hits = (await this.photon(rest, near)).filter(close).map((h) => ({ ...h, label: `${h.label} (street, no house number)` }));
    }
    return (near ? hits : preferState(hits, q)).slice(0, 6);
  }

  /** Photon (OpenStreetMap data, free, no key). Nominatim's usage policy forbids type-ahead, so this is the one used. */
  private async photon(q: string, near: { lat: number; lon: number } | null): Promise<GeocodeHit[]> {
    const params = new URLSearchParams({ q, limit: '6', lang: 'en', ...(near ? { lat: String(near.lat), lon: String(near.lon) } : {}) });
    try {
      const res = await this.fetchImpl(`https://photon.komoot.io/api/?${params}`, { signal: AbortSignal.timeout(4000), headers: { 'User-Agent': 'Flake (flake.216labs.dev)' } });
      if (!res.ok) return [];
      const body = (await res.json()) as { features?: { geometry: { coordinates: [number, number] }; properties: Record<string, string | undefined> }[] };
      const seen = new Set<string>();
      const hits: GeocodeHit[] = [];
      // Someone who typed a house number wants that house. Without a match, Find asks Census for the exact address.
      const typedNumber = /^\s*(\d+)/.exec(q)?.[1];
      for (const f of body.features ?? []) {
        const p = f.properties;
        if (p.countrycode !== 'US') continue;
        if (typedNumber && !p.housenumber?.startsWith(typedNumber)) continue;
        // A shop with no house number would show as just its street.
        if (!p.housenumber && p.street && p.name !== p.street) continue;
        const street = [p.housenumber, p.street ?? p.name].filter(Boolean).join(' ');
        const label = [street, p.city ?? p.district ?? p.county, [p.state === 'Ohio' ? 'OH' : p.state, p.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', ');
        if (!street || seen.has(label)) continue;
        seen.add(label);
        hits.push({ label, lat: f.geometry.coordinates[1], lon: f.geometry.coordinates[0] });
      }
      return hits;
    } catch {
      return [];
    }
  }
}

const kmBetween = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => distanceMeters(a.lat, a.lon, b.lat, b.lon) / 1000;

/** One of each address, however Census and OpenStreetMap spell it. */
function dedupe(hits: GeocodeHit[]) {
  const seen = new Set<string>();
  return hits.filter((h) => {
    const k = h.label.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** [T] Confirm the basemap free-tier terms before launch (DECISIONS D2). */
export class LiveTiles implements TileProvider {
  constructor(private mapboxToken?: string) {}
  layers() {
    return {
      streets: { tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], attribution: '© OpenStreetMap contributors', maxzoom: 19 },
      satellite: this.mapboxToken
        ? { tiles: [`https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg90?access_token=${this.mapboxToken}`], attribution: '© Mapbox © Maxar', maxzoom: 20 }
        : { tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'], attribution: 'Imagery © Esri', maxzoom: 19 },
    };
  }
}
