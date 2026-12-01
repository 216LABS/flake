import { expect, test, type Browser, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { login, sql } from './helpers';

/** Issue 250: the Admin tab and the read-only per-company tabs, for the platform admin only. */
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
const TABS = ['overview', 'customers', 'lots', 'drivers', 'routes', 'storms', 'visits', 'bills', 'messages'] as const;
const TAB_NAME: Record<string, string> = { customers: 'Customers', lots: 'Lots', drivers: 'Drivers', routes: 'Routes', storms: 'Storms', visits: 'Visits', bills: 'Bills', messages: 'Messages' };
const demo = async () => (await sql`select id, name from tenant where slug = 'lakeshore-demo'`)[0] as { id: string; name: string };

/** Everything that must never reach this page's HTML for the demo company. */
async function secrets(tenantId: string) {
  // A customer's name may show (the issue allows it), and residential customers are often named by their street.
  const names = (await sql`select name from customer where tenant_id = ${tenantId}`).map((r) => String(r.name));
  const streets = (await sql`select address from site where tenant_id = ${tenantId}`).map((r) => String(r.address).split(',')[0]!.trim())
    .filter((s) => /\d/.test(s) && !names.some((n) => n.includes(s)));
  const contacts = (await sql`select phone_e164 as a, email as b from crew_member where tenant_id = ${tenantId} union all select phone_e164, email from customer where tenant_id = ${tenantId}`)
    .flatMap((r) => [r.a, r.b]).filter(Boolean) as string[];
  const payLinks = (await sql`select pay_link from invoice_draft where tenant_id = ${tenantId} and pay_link is not null`).map((r) => String(r.pay_link));
  const bodies = (await sql`select body from message_log where tenant_id = ${tenantId} and body is not null and length(body) > 30 order by created_at desc limit 50`).map((r) => String(r.body).slice(0, 30));
  const photos = (await sql`select storage_path from visit_photo where tenant_id = ${tenantId} limit 50`).map((r) => String(r.storage_path));
  return [...new Set([...streets, ...contacts, ...payLinks, ...bodies, ...photos])];
}

/** A token link to any public page: a driver's route, a quote, a customer's records, a bill, a share, a photo. */
const TOKEN_LINK = /\/(d|q|c|s|b|share|photo|sub|supplier|join)\/[A-Za-z0-9_.~-]{12,}/;

test('216LABS opens a company from the Admin tab and reads every section, with nothing private in the page (250)', async ({ page }) => {
  test.setTimeout(120_000);
  await login(page);
  const t = await demo();
  const hidden = await secrets(t.id);
  expect(hidden.length).toBeGreaterThan(0);

  await page.goto('/dashboard');
  await expect(page.getByTestId('tab-admin')).toBeVisible();
  await noSideways(page);
  await page.getByTestId('tab-admin').click();
  await expect(page).toHaveURL(/\/admin\/companies$/);
  await expect(page.getByTestId('tab-admin')).toHaveAttribute('aria-current', 'page');

  // Search by name, with the QA and demo companies shown.
  await page.getByTestId('companies-all').click();
  await expect(page).toHaveURL(/all=1/);
  await page.getByTestId('companies-search').fill('lakeshore');
  await page.getByTestId('companies-search-go').click();
  await expect(page).toHaveURL(/all=1.*q=lakeshore|q=lakeshore.*all=1/);
  await expect(page.getByTestId('company-row').filter({ hasText: t.name })).toBeVisible();
  for (const name of await page.getByTestId('company-row').evaluateAll((rows) => rows.map((r) => r.getAttribute('data-company') ?? ''))) expect(name.toLowerCase()).toContain('lakeshore');
  await page.getByTestId('company-row').filter({ hasText: t.name }).getByTestId('company-open').click();

  await expect(page.getByTestId('admin-readonly')).toHaveText('Platform admin view, read only');
  const counts: Record<string, number> = (await sql`select
    (select count(*) from customer where tenant_id = ${t.id})::int as customers, (select count(*) from site where tenant_id = ${t.id})::int as lots,
    (select count(*) from crew_member where tenant_id = ${t.id})::int as drivers, (select count(*) from route where tenant_id = ${t.id})::int as routes,
    (select count(*) from storm where tenant_id = ${t.id})::int as storms, (select count(*) from visit where tenant_id = ${t.id})::int as visits,
    (select count(*) from invoice_draft where tenant_id = ${t.id})::int as bills, (select count(*) from message_log where tenant_id = ${t.id})::int as messages`)[0] as never;

  // On a phone: one row, the company and the section as dropdowns; the desk's tab row isn't shown.
  await expect(page.getByTestId('company-picker')).toHaveValue(t.id);
  await expect(page.getByRole('navigation', { name: 'Company sections' })).toBeHidden();
  const picker = await page.getByTestId('company-picker').boundingBox();
  const section = await page.getByTestId('section-picker').boundingBox();
  expect(Math.abs(picker!.y - section!.y)).toBeLessThan(4);
  for (const tab of TABS) {
    if (tab !== 'overview') await page.getByTestId('section-picker').selectOption(tab);
    await expect(page.getByTestId(`company-panel-${tab}`)).toBeVisible();
    await expect(page.getByTestId('section-picker')).toHaveValue(tab);
    if (tab !== 'overview') await expect(page.getByTestId('section-picker').locator(`option[value="${tab}"]`)).toHaveText(`${TAB_NAME[tab]} (${counts[tab]})`);
    await noSideways(page);
    const html = await page.content();
    expect(html, `${tab}: a token link`).not.toMatch(TOKEN_LINK);
    for (const s of hidden) expect(html.includes(s), `${tab}: ${s}`).toBe(false);
    // Nothing to press: no form or button in any section.
    await expect(page.getByTestId(`company-panel-${tab}`).locator('form, button, input, select, textarea')).toHaveCount(0);
  }

  // A storm opens to its visits.
  await page.getByTestId('section-picker').selectOption('storms');
  await expect(page.getByTestId('company-panel-storms')).toBeVisible();
  const storm = page.getByTestId('admin-storm').first();
  if (await storm.count()) {
    await storm.locator('summary').click();
    await expect(storm.locator('details')).toHaveAttribute('open', '');
  }
  // Picking another company keeps the section.
  const [other] = await sql`select id from tenant where id <> ${t.id} order by lower(name) limit 1`;
  await page.getByTestId('company-picker').selectOption(other!.id as string);
  await expect(page).toHaveURL((u) => u.pathname === `/admin/companies/${other!.id}` && u.search === '?tab=storms');
  await expect(page.getByTestId('company-panel-storms')).toBeVisible();
  expect((await sql`select count(*)::int as n from admin_view_log where tenant_id = ${t.id} and admin_email = 'demo@flake.test' and viewed_at > now() - interval '5 minutes'`)[0]!.n).toBeGreaterThanOrEqual(TABS.length);
});

/** A signed-in person of the given role in the demo company, in a fresh phone-sized browser. */
const teamEmails: string[] = [];
async function asRole(browser: Browser, baseURL: string | undefined, page: Page, role: 'dispatcher' | 'viewer' | 'field_lead') {
  // No underscore in the address: the System tab lists invite jobs, and a later test flags code words like "field_lead".
  const email = `${role.replace(/_/g, '')}-${randomUUID()}@flake.test`;
  teamEmails.push(email);
  await page.request.post(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/signup`, { headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! }, data: { email, password: 'flake-demo-only' } });
  const added = await page.request.post('/api/settings/team', { data: { email, role } });
  expect(added.status(), await added.text()).toBe(201);
  const ctx = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  await ctx.request.post('/api/dev/login', { data: { email } });
  return ctx;
}

async function strangerOwner(browser: Browser, baseURL: string | undefined) {
  const email = `owner-${randomUUID()}@flake.test`;
  const ctx = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } });
  await ctx.request.post(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/signup`, { headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! }, data: { email, password: 'flake-demo-only' } });
  await ctx.request.post('/api/dev/login', { data: { email } });
  expect((await ctx.request.post('/api/onboarding', { data: { name: 'Not An Admin Plow', agree_terms: true } })).ok()).toBe(true);
  return ctx;
}

test('nobody else sees the Admin tab, and every admin page is a 404 for them (250)', async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  await login(page);
  const t = await demo();
  const urls = ['/admin/companies', '/admin/companies?q=lake', `/admin/companies/${t.id}`, ...TABS.map((tab) => `/admin/companies/${t.id}?tab=${tab}`)];
  const people = [await strangerOwner(browser, baseURL), ...(await Promise.all((['dispatcher', 'viewer', 'field_lead'] as const).map((r) => asRole(browser, baseURL, page, r))))];
  try {
    for (const ctx of people) {
      const p = await ctx.newPage();
      await p.goto('/dashboard');
      await expect(p.getByTestId('tab-bar')).toBeVisible();
      // Not rendered at all, in either nav.
      expect(await p.content()).not.toContain('/admin/companies');
      await expect(p.getByTestId('tab-admin')).toHaveCount(0);
      await expect(p.getByTestId('nav-admin')).toHaveCount(0);
      await noSideways(p);
      for (const url of urls) expect((await ctx.request.get(url)).status(), url).toBe(404);
    }
  } finally {
    for (const ctx of people) await ctx.close();
    // Off the demo company's team again, so no later test counts them as staff.
    await sql`delete from membership where user_id in (select id from auth.users where email in ${sql(teamEmails)})`;
  }
});

test('on a desk the Admin item sits in the sidebar (250)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await page.goto('/dashboard');
  await page.getByTestId('nav-admin').click();
  await expect(page).toHaveURL(/\/admin\/companies$/);
  await expect(page.getByTestId('nav-admin')).toHaveAttribute('aria-current', 'page');
  // Pick the company from the dropdown; the sections are one row of tabs with counts, and no section dropdown.
  const t = await demo();
  await page.getByTestId('company-picker').selectOption(t.id);
  await expect(page).toHaveURL(new RegExp(`/admin/companies/${t.id}$`));
  await expect(page.getByTestId('section-picker')).toBeHidden();
  const [{ n }] = await sql`select count(*)::int as n from crew_member where tenant_id = ${t.id}`;
  await page.getByTestId('company-tab-drivers').click();
  await expect(page.getByTestId('company-panel-drivers')).toBeVisible();
  await expect(page.getByTestId('company-tab-drivers')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('company-tab-drivers').getByTestId('tab-count')).toHaveText(String(n));
  const tabs = await page.getByTestId(/^company-tab-/).evaluateAll((els) => new Set(els.map((e) => Math.round(e.getBoundingClientRect().top))).size);
  expect(tabs, 'one row of tabs').toBe(1);
});
