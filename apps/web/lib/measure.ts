import { estimatePlowableArea, type LandUse } from '@flake/core/area';
import { cached_lookup, eq, serviceDb } from '@flake/db';
import { parcelCenter, type Geom, type Parcel } from '@flake/providers';
import { getProviders } from './providers';

const THIRTY_DAYS = 30 * 86400000;

/** 30-day cache for parcel lookups, so one quote doesn't hammer a county server (DECISIONS D4). */
async function cachedParcel(lat: number, lon: number, address: string | undefined, lookup: () => Promise<Parcel | null>): Promise<Parcel | null> {
  const key = `parcel:${lat.toFixed(5)},${lon.toFixed(5)}${address ? `:${address.trim().toLowerCase()}` : ''}`;
  const [hit] = await serviceDb().select().from(cached_lookup).where(eq(cached_lookup.key, key));
  if (hit?.value && Date.now() - Date.parse(hit.fetched_at) < THIRTY_DAYS) return hit.value as Parcel;
  const value = await lookup();
  // A miss isn't kept: it may be a county server that was down, or one added since.
  if (!value) return null;
  await serviceDb().insert(cached_lookup).values({ key, value: value as object }).onConflictDoUpdate({ target: cached_lookup.key, set: { value: value as object, fetched_at: new Date().toISOString() } });
  return value;
}

/**
 * The lot's parcel, buildings and parking, and an area estimate. A parcel found by its address also moves the point
 * onto it (`point`), since a geocoded point can sit on the street in front of the neighbor's house.
 */
export async function measureSite(lat0: number, lon0: number, landUse: LandUse, address?: string) {
  const p = await getProviders();
  const parcel = await cachedParcel(lat0, lon0, address, () => p.parcel.lookup(lat0, lon0, address)).catch(() => null);
  const point = parcel?.byAddress ? parcelCenter(parcel.geometry) : null;
  const lat = point?.lat ?? lat0;
  const lon = point?.lon ?? lon0;
  const [footprints, osmParking] = await Promise.all([
    p.footprints.within(lat, lon, 200).catch((): Geom[] => []),
    p.osm.parkingNear(lat, lon, 200).catch((): Geom[] => []),
  ]);
  const estimate = estimatePlowableArea({ parcel: parcel?.geometry ?? null, footprints, osmParking, landUse });
  return { point, parcel, footprints, osmParking, estimateSqft: estimate.estimateSqft, method: estimate.method, suggestedPolygon: estimate.suggestedPolygon, attribution: [parcel?.attribution, osmParking.length ? '© OpenStreetMap contributors (ODbL)' : null, footprints.length ? 'Overture Maps Buildings (ODbL)' : null].filter(Boolean) };
}
