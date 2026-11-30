import { expect, test, type Page } from '@playwright/test';
import { NEXT_SEASON, closeRunningStorms, login, openStartForm, routeByName, sql } from './helpers';

/** STAR's first-storm readiness batch (issues 244 to 249), on a phone. */
test.use({ viewport: { width: 390, height: 844 } });
test.beforeEach(() => test.skip(test.info().project.name === 'pixel-7', 'Covered once, at iPhone size'));

const demo = async () => (await sql`select id, sms_status from tenant where slug = 'lakeshore-demo'`)[0]!;
const noSideways = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);

test('an owner marks a quote signed on paper, the lot reads "recorded by the office", and nothing goes to the customer (246)', async ({ page }) => {
  await login(page);
  const t = await demo();
  const [s] = await sql`select s.id from site s where s.tenant_id = ${t.id} and s.active and not exists (select 1 from contract k where k.site_id = s.id and k.season = ${NEXT_SEASON} and k.status <> 'void') limit 1`;
  const made = await page.request.post('/api/quotes', { data: { site_id: s!.id, season: NEXT_SEASON, services: [{ service: 'plow', trigger_in: 2, pricing: { type: 'per_push', amount_cents: 7000 } }], send: false } });
  expect(made.status(), await made.text()).toBe(201);
  const { contract_id } = await made.json();
  const contract = { id: contract_id as string };
  await page.goto(`/sites/${s!.id}`);
  const row = page.locator(`[data-testid="contract-row"][data-status="draft"]`).first();
  await row.getByTestId('record-agreement').click();
  const dialog = page.getByTestId('record-dialog');
  await expect(dialog).toBeInViewport();
  await expect(page.getByTestId('record-name')).toBeFocused();
  await page.getByTestId('record-name').fill('Pat Lee');
  await page.getByTestId('record-method').selectOption('phone');
  // Without the box ticked, the browser stops it.
  await page.getByTestId('record-save').click();
  await expect(dialog).toBeVisible();
  await page.getByTestId('record-confirm').check();
  await page.getByTestId('record-save').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByTestId('office-recorded').first()).toContainText(/Agreement recorded by the office \(phone\) on .+ by demo@flake\.test\. Agreed by Pat Lee\./);
  await noSideways(page);
  const [k] = await sql`select status, office_recorded, office_method from contract where id = ${contract.id}`;
  expect(k).toMatchObject({ status: 'accepted', office_recorded: true, office_method: 'phone' });
  expect((await sql`select count(*)::int as n from message_log where related->>'contract_id' = ${contract.id}`)[0]!.n).toBe(0);
  await sql`update contract set status = 'void' where id = ${contract.id}`;
});

test('with texting off, each driver gets "Text from my phone", Send routes lists them instead of sending, and Copy link marks it shared (248)', async ({ page, context }) => {
  // Chromium needs the grant; WebKit (Safari) copies on the tap itself.
  if (test.info().project.name !== 'webkit-phone') await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page);
  const t = await demo();
  await sql`update tenant set sms_status = 'none' where id = ${t.id}`;
  try {
    await closeRunningStorms();
    const r = await routeByName('Rocky River');
    const made = await page.request.post('/api/storms', { data: { name: `By hand ${Date.now()}`, routeIds: [r.id] } });
    const { id } = await made.json();
    await page.goto(`/storms/${id}`);
    const text = page.getByTestId('run-text-phone').first();
    await expect(text).toBeVisible();
    const [crew] = await sql`select c.phone_e164 from storm_run sr join crew_member c on c.id = sr.crew_id where sr.storm_id = ${id} limit 1`;
    const href = await text.getAttribute('href');
    expect(href).toContain(`sms:${crew!.phone_e164}`);
    expect(decodeURIComponent(href!)).toMatch(/your route for By hand \d+: http:\/\/localhost:\d+\/d\//);
    // Send routes: nobody can get a text, so it shows who to text by hand and sends nothing.
    await page.getByTestId('publish').click();
    await expect(page.getByTestId('confirm-dialog')).toHaveCount(0);
    await expect(page.getByTestId('hand-out')).toBeVisible();
    await expect(page.getByTestId('hand-out-row').first()).toBeVisible();
    await noSideways(page);
    // Copy link from the board's link panel: shared by hand, not published, no message.
    await page.locator('[data-testid="run-column"]').first().getByTestId('show-link').click();
    await page.getByTestId('link-panel').getByTestId('copy-link').click();
    await expect(page.locator('[data-testid="run-column"]').first().getByTestId('link-opened')).toContainText('Shared by hand');
    await expect(page.locator('[data-testid="run-column"]').first().getByTestId('driver-status')).toHaveText('Shared, not opened');
    const runs = await sql`select published_at, shared_by_hand_at from storm_run where storm_id = ${id}`;
    expect(runs.every((x) => x.published_at === null)).toBe(true);
    expect(runs.some((x) => x.shared_by_hand_at !== null)).toBe(true);
    expect((await sql`select count(*)::int as n from job where kind = 'storm.publish_links' and payload->>'runId' in (select id::text from storm_run where storm_id = ${id})`)[0]!.n).toBe(0);
    // The link opens the driver page.
    const link = await page.getByTestId('run-link').inputValue();
    const driver = await page.context().newPage();
    await driver.goto(link);
    await expect(driver.getByText(/Rocky River|stops?/i).first()).toBeVisible();
    await driver.close();
  } finally {
    await sql`update tenant set sms_status = ${t.sms_status} where id = ${t.id}`;
    await closeRunningStorms();
  }
});

test('a storm left 12 h with nothing done asks to close; Keep it open quiets it (249)', async ({ page }) => {
  await login(page);
  await closeRunningStorms();
  const r = await routeByName('Rocky River');
  const { id } = await (await page.request.post('/api/storms', { data: { name: `Forgotten ${Date.now()}`, routeIds: [r.id] } })).json();
  try {
    await sql`update storm set started_at = now() - interval '13 hours' where id = ${id}`;
    await page.goto('/dashboard');
    const card = page.locator(`[data-testid="idle-storm"][data-storm="${id}"]`);
    await expect(card).toContainText('has had no visits for 13 h');
    await noSideways(page);
    await page.goto(`/storms/${id}`);
    await expect(page.getByTestId('idle-storm')).toContainText('This storm has had no visits');
    await page.getByTestId('idle-keep').click();
    await expect(page.getByTestId('idle-storm')).toHaveCount(0);
    expect((await sql`select nudge_snoozed_until > now() as ok from storm where id = ${id}`)[0]!.ok).toBe(true);
    // Start storm offers to close it first, ticked.
    await page.goto('/storms');
    await openStartForm(page);
    await expect(page.getByTestId('close-idle-first').first()).toBeVisible();
    await expect(page.getByTestId('close-idle-first').first().locator('input')).toBeChecked();
  } finally {
    await closeRunningStorms();
  }
});

test('216LABS sees every company on one page, as cards on a phone (245)', async ({ page }) => {
  await login(page);
  await page.goto('/admin/companies?all=1');
  await expect(page.getByTestId('company-row').first()).toBeVisible();
  await noSideways(page);
  await page.getByTestId('company-open').first().click();
  await expect(page.getByTestId('company-setup')).toBeVisible();
  await noSideways(page);
});
