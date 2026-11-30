/** How the customer agreed, when the office recorded it (issue 246). */
export const OFFICE_METHOD: Record<string, string> = { paper: 'paper', phone: 'phone', email: 'email', in_person: 'in person' };

/** "Agreement recorded by the office (paper) on Dec 1, 2026 by sam@example.com", never "signed online". */
export function officeRecordText(r: { office_method?: string | null; office_recorded_by?: string | null; accepted_at: string | null; accepted_name?: string | null }, tz: string): string {
  const day = r.accepted_at ? new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(r.accepted_at)) : 'an unknown date';
  return `Agreement recorded by the office (${OFFICE_METHOD[r.office_method ?? ''] ?? 'outside Flake'}) on ${day}${r.office_recorded_by ? ` by ${r.office_recorded_by}` : ''}${r.accepted_name ? `. Agreed by ${r.accepted_name}` : ''}.`;
}
