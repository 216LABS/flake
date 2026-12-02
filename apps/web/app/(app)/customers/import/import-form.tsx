'use client';

import { Button, Card, Label, Table, Td, Th } from '@flake/ui';
import { QuoteLots } from '@/components/quote-lots';
import { ButtonLink, proseLink } from '@/components/links';
import { useState } from 'react';
import { api } from '@/lib/client';
import { CSV_FIELDS, customersFromCsv, FIELD_WORD, SOURCE_WORD, type CsvCustomer, type CsvField } from '@/lib/csv';

type Result = { row: number; ok: true; customer: string; site: string; site_id: string; added_to_existing: boolean; check?: string } | { row: number; ok: false; error: string };
const SAMPLE = 'name,address,label,email,phone,kind,billing\nBayview HOA,100 Lake Ave Lakewood OH,North drive,board@example.com,216-555-0101,HOA,invoice\nBayview HOA,120 Lake Ave Lakewood OH,South drive,,,HOA,invoice\nKim Lee,14 Elm St Lakewood OH,,kim@example.com,,residential,card';

/** Paste or upload, check every row, then add them 25 at a time, each address found on the map. */
export function ImportForm() {
  const [text, setText] = useState('');
  const [results, setResults] = useState<Result[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // A chosen file is checked even when it's empty, so a 0-byte file says so instead of nothing (issue 136).
  const [fromFile, setFromFile] = useState(false);
  // Columns picked by hand, for an export whose headers Flake doesn't know (issue 239).
  const [pick, setPick] = useState<Partial<Record<CsvField, number>>>({});
  const parsed = text.trim() || fromFile ? customersFromCsv(text, pick) : null;
  const ready = parsed?.rows.filter((r) => !r.problem) ?? [];
  const run = async () => {
    setBusy(true);
    setError(null);
    setDone(0);
    const all: Result[] = [];
    try {
      for (let i = 0; i < ready.length; i += 25) {
        const batch = ready.slice(i, i + 25).map(({ problem: _p, ...r }) => r as CsvCustomer);
        const out = await api<{ results: Result[] }>('/api/customers/import', { body: { rows: batch } });
        all.push(...out.results.map((r) => ({ ...r, row: r.row + i })));
        setDone(Math.min(i + 25, ready.length));
      }
      setResults(all);
    } catch (e) {
      setResults(all);
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (results) {
    const ok = results.filter((r) => r.ok).length;
    return (
      <Card data-testid="import-results">
        <h2 className="font-semibold">{ok === 1 ? '1 lot added' : `${ok} lots added`}{results.length > ok ? `, ${results.length - ok} not` : ''}.</h2>
        {error ? <p className="mt-2 text-sm text-danger" role="alert">{error} The rows before it were saved.</p> : null}
        <ul className="mt-2 space-y-1 text-sm">
          {results.map((r) => <li key={r.row} className={r.ok ? '' : 'text-danger'} data-testid="import-row">{r.ok ? `${r.customer}: ${r.site}${r.added_to_existing ? ' (added to this customer)' : ''}` : `${ready[r.row]?.name ?? 'Row'}, ${ready[r.row]?.address ?? ''}: ${r.error}`}{r.ok && r.check ? <span className="mt-0.5 block rounded-md bg-warn-tint px-2 py-1 text-warn-ink" data-testid="import-check">{r.check} <a className={proseLink} href={`/sites/${r.site_id}`}>Open the lot</a></span> : null}</li>)}
        </ul>
        <p className="mt-3 text-sm text-ink-2">Next: quote the lots, then put them on a route. A customer&apos;s quotes share one link, and one signature accepts them all. A lot with no quote has no contract, so it never triggers and isn&apos;t billed.</p>
        <QuoteLots siteIds={results.flatMap((r) => (r.ok ? [r.site_id] : []))} testId="import-quote-all" />
        <div className="mt-3 flex gap-2">
          <ButtonLink variant="accent" href="/routes" data-testid="import-go-routes">Go to routes</ButtonLink>
          <ButtonLink href="/customers" data-testid="import-view-customers">View customers</ButtonLink>
        </div>
      </Card>
    );
  }
  return (
    <Card>
      <p className="text-sm text-ink-2">Save your list as CSV from Excel or Google Sheets, with a first row naming the columns. <b>name</b> and <b>address</b> are needed; <b>label</b> (lot name), <b>email</b>, <b>phone</b>, <b>kind</b> (residential, commercial or HOA) and <b>billing</b> (card, bank, invoice or manual) are optional. Rows with the same name become one customer with several lots.</p>
      <Label className="mt-3" htmlFor="csv-file">CSV file</Label>
      <input id="csv-file" type="file" accept=".csv,text/csv" className="mt-1 block text-base" data-testid="csv-file" onChange={async (e) => { const f = e.target.files?.[0]; if (f) { setFromFile(true); setText(await f.text()); } }} />
      <Label className="mt-3" htmlFor="csv-text">Or paste it here</Label>
      <textarea id="csv-text" rows={8} value={text} onChange={(e) => { setFromFile(false); setText(e.target.value); }} placeholder={SAMPLE} className="mt-1 block w-full rounded-md border border-line p-2 font-mono text-base" data-testid="csv-text" />
      {parsed?.empty ? <p className="mt-2 text-sm text-danger" role="alert" data-testid="csv-empty">This file has no rows. The first row names the columns, and each row after it is one lot.</p> : null}
      {parsed?.missing.length ? <p className="mt-2 text-sm text-danger" role="alert" data-testid="csv-missing">The first row needs a column called {parsed.missing.join(' and ')}, or pick which column holds {parsed.missing.length === 1 ? 'it' : 'them'} below.</p> : null}
      {parsed && !parsed.empty && parsed.headers ? (
        <details className="mt-3 rounded-md border border-line-faint p-2 text-sm" open={Boolean(parsed.missing.length) || Boolean(parsed.source)} data-testid="csv-mapping">
          <summary className="cursor-pointer font-medium">{parsed.source ? <span data-testid="csv-source">Detected: {SOURCE_WORD[parsed.source]}. </span> : null}Columns used</summary>
          <div className="mt-2 grid gap-2 sm:grid-cols-2">
            {CSV_FIELDS.map((k) => (
              <label key={k} className="flex items-center gap-2">
                <span className="w-20 shrink-0 text-muted">{FIELD_WORD[k]}</span>
                <select className="min-h-11 w-full rounded-md border border-line bg-surface px-2 text-base" data-testid={`csv-pick-${k}`} value={pick[k] ?? -2} onChange={(e) => { const v = Number(e.target.value); const { [k]: _drop, ...rest } = pick; setPick(v === -2 ? rest : { ...rest, [k]: v }); }}>
                  <option value={-2}>{pick[k] === undefined && parsed.used?.[k] ? parsed.used[k] : 'Automatic'}</option>
                  <option value={-1}>Not used</option>
                  {parsed.headers!.map((h, i) => <option key={i} value={i}>{h}</option>)}
                </select>
              </label>
            ))}
          </div>
        </details>
      ) : null}
      {parsed && !parsed.empty && !parsed.missing.length ? (
        <>
          <p className="mt-3 text-sm" data-testid="csv-summary">{parsed.rows.length === 1 ? '1 row' : `${parsed.rows.length} rows`}, {ready.length} ready{parsed.rows.length > ready.length ? `, ${parsed.rows.length - ready.length} with a problem (left out)` : ''}.</p>
          <div className="mt-2 max-h-80 overflow-auto">
            <Table stack>
              <thead><tr><Th>Name</Th><Th>Address</Th><Th>Lot</Th><Th>Check</Th></tr></thead>
              <tbody>
                {parsed.rows.slice(0, 200).map((r, i) => (
                  <tr key={i} data-testid="csv-row">
                    <Td><span className="tabular text-muted" data-testid="csv-row-number">#{i + 1}</span> {r.name || '-'}</Td>
                    <Td label="Address">{r.address || '-'}</Td>
                    <Td label="Lot">{r.label || '-'}</Td>
                    <Td label="Check" className={r.problem ? 'text-danger' : 'text-ok-ink'}>{r.problem ?? 'Ready, address checked when added'}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </>
      ) : null}
      <Button variant="accent" className="mt-4" disabled={busy || !ready.length} data-testid="csv-import" onClick={() => void run()}>{busy ? `Adding... ${done} of ${ready.length}` : `Add ${ready.length || ''} ${ready.length === 1 ? 'lot' : 'lots'}`.replace('  ', ' ')}</Button>
    </Card>
  );
}
