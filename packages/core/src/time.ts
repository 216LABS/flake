/** Formats an instant in a tenant time zone. All storage is UTC; only display is local. */
export function fmtLocal(iso: string | number | Date, tz: string, opts?: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    ...(opts ?? { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }),
  }).format(new Date(iso));
}

/**
 * Today's date in the company's zone, as YYYY-MM-DD. The UTC date is already tomorrow in Ohio from 7 or 8 PM, which is
 * when storms run.
 */
export function todayIn(tz: string, at: number | Date = Date.now()): string {
  return localHm(at, tz).date;
}

export function localHm(at: number | Date, tz: string): { hm: string; date: string } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return { hm: `${get('hour')}:${get('minute')}`, date: `${get('year')}-${get('month')}-${get('day')}` };
}

/**
 * The UTC instant of a wall-clock time (HH:MM) on a YYYY-MM-DD date in a time zone. Correct on DST days: 8:00 is
 * 8:00 local, not midnight plus eight hours, which is 7:00 or 9:00 on the two change days.
 */
export function zonedTime(ymd: string, hm: string, tz: string): Date {
  const wanted = Date.parse(`${ymd}T${hm}:00Z`);
  let t = wanted;
  // Two rounds: the first uses the offset at a guess, the second the offset at the answer, which differ only near a change.
  for (let i = 0; i < 2; i++) {
    const shown = localHm(t, tz);
    t -= Date.parse(`${shown.date}T${shown.hm}:00Z`) - wanted;
  }
  return new Date(t);
}

/** The UTC instant of local midnight on a YYYY-MM-DD date in a time zone. */
export function zonedDayStart(ymd: string, tz: string): Date {
  return zonedTime(ymd, '00:00', tz);
}

/** A calendar date some days later (or earlier), as YYYY-MM-DD. Noon UTC keeps it clear of every zone's midnight. */
export function addDays(ymd: string, days: number): string {
  return new Date(Date.parse(`${ymd}T12:00:00Z`) + days * 86400000).toISOString().slice(0, 10);
}

/** The last second of a local calendar date: the next day's midnight, less one second. */
export function zonedDayEnd(ymd: string, tz: string): Date {
  return new Date(zonedDayStart(addDays(ymd, 1), tz).getTime() - 1000);
}

/** Now if it is within 8 AM to 8 PM local, otherwise the next 8 AM. For invoice texts. */
export function nextInvoiceWindow(now: Date, tz: string): Date {
  const { hm, date } = localHm(now, tz);
  if (hm >= '08:00' && hm < '20:00') return now;
  return zonedTime(hm < '08:00' ? date : addDays(date, 1), '08:00', tz);
}

export interface ServiceWindow {
  open_by?: string;
  days?: string[];
}

/**
 * A stop is late when its site has an open_by time, the storm started before that time on the current
 * local day (or on an earlier day), and the current local time is past it.
 */
export function isLate(window: ServiceWindow | null | undefined, stormStartedAt: number, now: number, tz: string): boolean {
  if (!window?.open_by) return false;
  const current = localHm(now, tz);
  const started = localHm(stormStartedAt, tz);
  // The last deadline that has passed: today's, or yesterday's if today's is still ahead. Late when it fell after the
  // storm began. Comparing times alone broke past midnight: a lot due 11:42 PM read as on time at 12:02 AM.
  const day = current.hm > window.open_by ? now : now - 24 * 3600_000;
  const deadline = current.hm > window.open_by ? current.date : localHm(day, tz).date;
  if (window.days?.length) {
    const weekday = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short' }).format(new Date(day)).toLowerCase();
    if (!window.days.map((d) => d.toLowerCase().slice(0, 3)).includes(weekday)) return false;
  }
  return `${deadline} ${window.open_by}` > `${started.date} ${started.hm}`;
}

/**
 * The snow season a date falls in, like "2026-27". From July on it is the winter ahead. Decided in the company's time
 * zone when given: 1 AM UTC on July 1 is still June 30 in Ohio. Without one it uses the device's own zone, which is
 * right in a browser and wrong on a UTC server.
 */
/**
 * A storm's date for a list (issue 157): "Mar 20, 8:00 AM" this winter, "Mar 20, 2026, 8:00 AM" for an earlier one, so
 * two winters of storms don't read alike. withTime false gives the day alone.
 */
export function stormWhen(iso: string | number | Date, tz: string, withTime = true, now = new Date()): string {
  const other = currentSeason(new Date(iso), tz) !== currentSeason(now, tz);
  return fmtLocal(iso, tz, { month: 'short', day: 'numeric', ...(other ? { year: 'numeric' } : {}), ...(withTime ? { hour: 'numeric', minute: '2-digit' } : {}) });
}

export function currentSeason(now = new Date(), tz?: string): string {
  const [year, month] = tz ? localHm(now, tz).date.split('-').map(Number) as [number, number] : [now.getFullYear(), now.getMonth() + 1];
  const start = month >= 7 ? year : year - 1;
  return `${start}-${String(start + 1).slice(2)}`;
}

/**
 * The season a new quote is for. Snow is over by April, so a quote written April to June is for next winter: a seasonal
 * contract dated last winter would start billing installments for a winter already gone.
 */
export function quotingSeason(now = new Date(), tz?: string): string {
  const month = tz ? Number(localHm(now, tz).date.split('-')[1]) : now.getMonth() + 1;
  const season = currentSeason(now, tz);
  if (month < 4 || month > 6) return season;
  const start = Number(season.slice(0, 4)) + 1;
  return `${start}-${String(start + 1).slice(2)}`;
}

/** A season written YYYY-YY that starts after `now`. Seasons written some other way are never "later". */
export const isLaterSeason = (season: string, now: string) => /^\d{4}-\d{2}$/.test(season) && season > now;

/**
 * The signed contract in force at a moment, from a lot's contracts listed newest first. The one for that season wins.
 * A renewal already signed for a later season never prices or triggers today's work. Seasons written some other way
 * than "2026-27" can't be placed, so for those the newest stands.
 */
export function liveContract<T extends { season: string }>(newestFirst: T[], at: Date | string | number = new Date(), tz?: string): T | undefined {
  const now = currentSeason(new Date(at), tz);
  const exact = newestFirst.find((c) => c.season === now);
  if (exact) return exact;
  return newestFirst.find((c) => !isLaterSeason(c.season, now));
}

/** liveContract for each lot, from contracts listed newest first. */
export function liveContracts<T extends { season: string; site_id: string }>(newestFirst: T[], at: Date | string | number = new Date(), tz?: string): T[] {
  const bySite = new Map<string, T[]>();
  for (const c of newestFirst) bySite.set(c.site_id, [...(bySite.get(c.site_id) ?? []), c]);
  return [...bySite.values()].flatMap((list) => {
    const c = liveContract(list, at, tz);
    return c ? [c] : [];
  });
}

/**
 * The agreement each lot was under when a storm started (issue 109). A customer who re-signs mid-season at a new price
 * isn't repriced for work done before: their earlier signature counts until the moment the new one replaced it.
 *
 * `newestFirst` holds a lot's accepted contracts and its voided ones. A voided contract counts only if it was signed
 * and a later signature for the same lot and season replaced it; one the office voided with nothing after it doesn't.
 */
export function contractsInForce<T extends { season: string; site_id: string; status: string; accepted_at: string | null }>(newestFirst: T[], at: Date | string | number, tz?: string): T[] {
  const signedAt = (c: T) => (c.accepted_at ? Date.parse(c.accepted_at) : -Infinity);
  const usable = newestFirst.filter((c) => c.status === 'accepted'
    || (c.status === 'void' && c.accepted_at && newestFirst.some((n) => n.status === 'accepted' && n.site_id === c.site_id && n.season === c.season && signedAt(n) > signedAt(c))));
  const when = new Date(at).getTime();
  return liveContracts(usable, at, tz).map((live) => {
    const sameSeason = usable.filter((c) => c.site_id === live.site_id && c.season === live.season);
    const before = sameSeason.filter((c) => signedAt(c) <= when).sort((a, b) => signedAt(b) - signedAt(a))[0];
    // Signed before the storm: that one. Signed only after it started (agreed mid-storm): the current one.
    return before ?? sameSeason.find((c) => c.status === 'accepted') ?? live;
  });
}
