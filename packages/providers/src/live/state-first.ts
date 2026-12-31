/** Which state to show first for a company with no yard or lot yet, so Findlay means Findlay, Ohio (issue 279). */
const NAMES = 'AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|DC District of Columbia|FL Florida|GA Georgia|HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming';
const CODES = new Map(NAMES.split('|').flatMap((s) => [[s.slice(0, 2).toLowerCase(), s.slice(0, 2)], [s.slice(3).toLowerCase(), s.slice(0, 2)]]));

/** The middle of Ohio, the only state Flake measures lots in. Only nudges the order of the results. */
export const OHIO = { lat: 40.3, lon: -82.8 };

/**
 * The state someone asked for. Ohio unless they typed another one, or null when a ZIP already says where.
 * "Delaware" and "Washington" are also towns, so a full name only counts after a town: "Main St, Dover, Delaware".
 * "Elm Ct" is a court, so CT needs a comma.
 */
export function typedState(q: string): string | null {
  const text = q.trim().toLowerCase().replace(/[\s,]+(?:usa?|united states)$/, '');
  const zip = /\s\d{5}(?:-\d{4})?$/.test(text);
  const parts = text.replace(/[\s,]+\d{5}(?:-\d{4})?$/, '').split(',').map((p) => p.trim()).filter(Boolean);
  const last = parts.at(-1) ?? '';
  const code = /(?:^|\s)([a-z]{2})$/.exec(last)?.[1];
  if (code && CODES.has(code) && !(code === 'ct' && last !== 'ct')) return CODES.get(code)!;
  if (parts.length > 2 && CODES.has(last)) return CODES.get(last)!;
  return zip ? null : 'OH';
}

/** The state in a result: "FINDLAY, OH, 45840" from Census, "Findlay, Illinois 62534" from OpenStreetMap. */
const stateOf = (label: string) => CODES.get((label.split(',').map((p) => p.replace(/\d{5}.*$/, '').trim().toLowerCase()).filter(Boolean).at(-1)) ?? '') ?? null;

/** Only the wanted state's results when there are any. Otherwise all of them, so nobody is stuck with an empty list. */
export function preferState<T extends { label: string }>(hits: T[], q: string): T[] {
  const want = typedState(q);
  const there = want ? hits.filter((h) => stateOf(h.label) === want) : [];
  return there.length ? there : hits;
}
