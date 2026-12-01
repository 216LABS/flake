'use client';

import { Select } from '@flake/ui';
import { useRouter } from 'next/navigation';

/**
 * Pick a company, then (on a phone) a section, in one row (issue 250). Choosing navigates; the page is a plain link
 * for each, so it still works as a URL. On a desk the sections are a tab row instead of the second dropdown.
 */
export function CompanyPicker({ companies, current, sections, section }: {
  companies: { id: string; name: string }[];
  current?: string;
  sections?: { value: string; label: string }[];
  section?: string;
}) {
  const router = useRouter();
  const go = (id: string, tab?: string) => router.push(tab && tab !== 'overview' ? `/admin/companies/${id}?tab=${tab}` : `/admin/companies/${id}`);
  return (
    <div className="mb-3 flex gap-2">
      <Select aria-label="Company" value={current ?? ''} onChange={(e) => e.target.value && go(e.target.value, section)} className="min-w-0 flex-1 md:max-w-sm" data-testid="company-picker">
        {current ? null : <option value="">Pick a company…</option>}
        {companies.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select>
      {sections && current ? (
        <Select aria-label="Section" value={section} onChange={(e) => go(current, e.target.value)} className="w-[36%] shrink-0 md:hidden" data-testid="section-picker">
          {sections.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </Select>
      ) : null}
    </div>
  );
}
