import { contract, customer, desc, inArray, site } from '@flake/db';
import { Badge, buttonVariants, cn, EmptyState, Input, PageHeader, Table, Td, Th } from '@flake/ui';
import { Fragment } from 'react';
import Link from 'next/link';
import { asUser, requirePage } from '@/lib/auth';
import { ButtonLink, FilterTabs } from '@/components/links';
import { QuoteLots } from '@/components/quote-lots';
import { billingLabel, kindLabel } from '@/lib/labels';
import { available } from '@/lib/providers';

export const metadata = { title: 'Customers' };

/** A page of customers at a time (issue 146): 227 rows on a phone is 23 screens. */
const PAGE = 100;
/** The header's side actions as plain text buttons on a phone, so New customer stays the one button on the row (issue 265). */
const PHONE_QUIET = 'max-md:border-transparent max-md:bg-transparent max-md:px-2 max-md:shadow-none';
const SORTS = { newest: 'Newest', name: 'A to Z', sites: 'Most sites' } as const;

export default async function Customers({ searchParams }: { searchParams: Promise<{ archived?: string; q?: string; waiting?: string; sort?: string; all?: string }> }) {
  const params = await searchParams;
  const showArchived = params.archived === '1';
  const q = (params.q ?? '').trim().toLowerCase();
  const ctx = await requirePage();
  // With card payments off there's nothing to have on file, so the list doesn't say "no payment on file" (STAR, Dec 2).
  const payOn = Boolean(ctx.tenant.stripe_charges_enabled) || (await available()).payments;
  const { customers: all, sites, quotes, quoted } = await asUser(ctx, async (tx) => ({
    customers: await tx.select().from(customer).orderBy(desc(customer.created_at)),
    sites: await tx.select().from(site),
    // Quotes waiting for a signature, sent or handed over as a link.
    quotes: await tx.select({ site_id: contract.site_id }).from(contract).where(inArray(contract.status, ['sent', 'draft'])),
    // Lots never quoted at all (issue 217): no contract of any kind, not even a declined one.
    quoted: await tx.selectDistinct({ site_id: contract.site_id }).from(contract),
  }));
  const waitingIds = new Set(sites.filter((s) => s.active && quotes.some((k) => k.site_id === s.id)).map((s) => s.customer_id));
  const onlyWaiting = params.waiting === '1';
  const archived = all.filter((c) => c.archived_at);
  const listed = showArchived ? archived : all.filter((c) => !c.archived_at);
  // Name, contact, email, phone, or any of their sites' names and addresses.
  const matches = (c: (typeof all)[number]) => !q || [c.name, c.contact_name, c.email, c.phone_e164, ...sites.filter((s) => s.customer_id === c.id).flatMap((s) => [s.label, s.address])]
    .some((v) => v?.toLowerCase().includes(q));
  const siteCount = (id: string) => sites.filter((s) => s.customer_id === id && s.active).length;
  const sort = (params.sort && params.sort in SORTS ? params.sort : 'newest') as keyof typeof SORTS;
  const found = listed.filter(matches).filter((c) => !onlyWaiting || waitingIds.has(c.id));
  if (sort === 'name') found.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base', numeric: true }));
  if (sort === 'sites') found.sort((a, b) => siteCount(b.id) - siteCount(a.id) || a.name.localeCompare(b.name));
  const customers = params.all === '1' ? found : found.slice(0, PAGE);
  const keep = (extra: Record<string, string>) => `/customers?${new URLSearchParams({ ...(showArchived ? { archived: '1' } : {}), ...(params.q ? { q: params.q } : {}), ...(sort !== 'newest' ? { sort } : {}), ...extra }).toString()}`;
  return (
    <>
      <PageHeader title={showArchived ? 'Archived customers' : 'Customers'} actions={ctx.role !== 'viewer' && !showArchived ? <><Link href="/bids" className={cn(buttonVariants({ variant: 'outline' }), PHONE_QUIET)} data-testid="open-bids"><span className="md:hidden">Bids</span><span className="max-md:hidden">Bids and renewals</span></Link><Link href="/customers/import" className={cn(buttonVariants({ variant: 'outline' }), PHONE_QUIET)} data-testid="import-customers">Import</Link><Link href="/customers/new" className={buttonVariants({ variant: 'accent' })} data-testid="new-customer">New customer</Link></> : null} />
      {archived.length || showArchived ? <FilterTabs label="Which customers" items={[{ href: '/customers', label: 'Active', active: !showArchived }, { href: '/customers?archived=1', label: `Archived (${archived.length})`, active: showArchived, testId: 'show-archived' }]} /> : null}
      {/* One row: search, sort, Show, so the first customer is on the first screen (issue 265). */}
      {listed.length > 8 || q ? (
        <form className="mb-3 flex gap-2" role="search" action="/customers">
          {showArchived ? <input type="hidden" name="archived" value="1" /> : null}
          <Input type="search" name="q" defaultValue={params.q ?? ''} aria-label="Search customers" placeholder="Search customers" className="min-w-0 flex-1" data-testid="customer-search" />
          <select name="sort" defaultValue={sort} aria-label="Sort customers" className="h-10 w-28 shrink-0 rounded-control border border-line bg-surface px-2 text-base sm:w-auto sm:text-sm" data-testid="customer-sort">
            {Object.entries(SORTS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          <button type="submit" className={cn(buttonVariants({ variant: 'outline' }), 'shrink-0 max-md:px-3')}>Show</button>
        </form>
      ) : null}
      {onlyWaiting ? <p className="mb-2 text-sm text-muted" data-testid="waiting-filter">Customers with a quote waiting for a signature. Signed on paper or agreed by phone? Open the customer and press Mark signed. <ButtonLink variant="ghost" size="sm" href="/customers">Show all</ButtonLink></p> : null}
      {q ? <p className="mb-2 text-sm text-muted" data-testid="customer-search-count">{found.length === 1 ? '1 customer matches' : `${found.length} customers match`} &ldquo;{params.q}&rdquo;. <ButtonLink variant="ghost" size="sm" href={showArchived ? '/customers?archived=1' : '/customers'}>Clear search</ButtonLink></p> : null}
      {customers.length ? (
        <Table stack data-testid="customers-table">
          <thead><tr><Th>Name</Th><Th>Kind</Th><Th>Sites</Th><Th>Billing</Th>{payOn ? <Th>Payment on file</Th> : null}</tr></thead>
          <tbody>
            {customers.map((c) => (
              <tr key={c.id} className="max-md:relative" data-testid="customer-row">
                {/* On a phone the whole card opens the customer (issue 47). */}
                <Td className="wrap-anywhere max-md:text-base">
                  <Link prefetch={false} className="font-semibold text-ink underline-offset-2 hover:underline max-md:after:absolute max-md:after:inset-0" href={`/customers/${c.id}`}>{c.name}</Link>
                  {/* Its own line under the name on every row, so rows line up whatever the name's length (issue 265). */}
                  {waitingIds.has(c.id) ? <span className="mt-1 block"><Badge tone="amber" data-testid="quote-waiting">Quote waiting</Badge></span> : null}
                  {/* On a phone one line says it all, so a long list stays scannable. */}
                  {/* Each fact stays whole; the line only breaks between them (issue 265). */}
                  <span className="block text-sm text-muted md:hidden" data-testid="customer-summary">{[kindLabel(c.kind), siteCount(c.id) === 1 ? '1 site' : `${siteCount(c.id)} sites`, payOn ? billingLabel(c.billing_mode) : (c.billing_mode === 'card_on_file' || c.billing_mode === 'ach_on_file' ? 'Billed by you' : billingLabel(c.billing_mode)), ...(payOn ? [c.stripe_payment_method_id ? 'payment on file' : 'no payment on file'] : [])].map((f, i) => <Fragment key={f}>{i ? ' · ' : ''}<span className="whitespace-nowrap">{f}</span></Fragment>)}</span>
                </Td>
                <Td label="Kind" className="max-md:hidden"><Badge>{kindLabel(c.kind)}</Badge></Td>
                <Td label="Sites" className="max-md:hidden">{siteCount(c.id)}</Td>
                <Td label="Billing" className="max-md:hidden">{payOn || !['card_on_file', 'ach_on_file'].includes(c.billing_mode) ? billingLabel(c.billing_mode) : 'Billed by you'}</Td>
                {payOn ? <Td label="Payment on file" className="max-md:hidden">{c.stripe_payment_method_id ? 'Yes' : 'No'}</Td> : null}
              </tr>
            ))}
          </tbody>
        </Table>
      ) : onlyWaiting ? <EmptyState title="No quotes are waiting" body="Every quote has been signed or answered." /> : q ? <EmptyState title="No customers match" body="Try part of a name, a street, an email or a phone number." /> : showArchived ? <EmptyState title="No archived customers" /> : <EmptyState title="No customers yet" body="Most operators add one in a few minutes." action={<Link href="/customers/new" className={buttonVariants({ variant: 'accent' })}>Add your first customer</Link>} />}
      {customers.length < found.length ? <p className="mt-3 text-sm text-muted" data-testid="customers-more">Showing {customers.length} of {found.length}. <ButtonLink variant="outline" size="sm" href={keep({ all: '1' })}>Show all {found.length}</ButtonLink></p> : null}
      {/* Below the list, so it never pushes customers off a phone's first screen. */}
      {!showArchived && ctx.role !== 'viewer' ? (() => {
        const live = new Set(all.filter((c) => !c.archived_at).map((c) => c.id));
        const never = sites.filter((s) => s.active && live.has(s.customer_id) && !quoted.some((k) => k.site_id === s.id));
        return never.length ? (
          <div id="unquoted-lots" className="mt-4 max-w-3xl scroll-mt-4 rounded-md border border-line-faint bg-surface p-3" data-testid="unquoted-lots">
            <p className="text-sm"><b>{never.length === 1 ? '1 lot has' : `${never.length} lots have`} no quote yet</b>, so {never.length === 1 ? 'it never triggers and isn’t billed' : 'they never trigger and aren’t billed'}.</p>
            <QuoteLots siteIds={never.map((s) => s.id)} testId="customers-quote-all" />
          </div>
        ) : null;
      })() : null}
    </>
  );
}
