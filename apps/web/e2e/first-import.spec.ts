import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { sql } from './helpers';

/**
 * A new owner's first list (Dec 2, before the first beta call): import lots, the dashboard asks for quotes before
 * routes, and Quote all measures lots nobody measured instead of pricing them all at the minimum.
 */

test('a new owner imports a list, is told to quote first, and quotes are priced by measured size', async ({ page }) => {
  const email = `firstimport-${randomUUID().slice(0, 6)}@flake.test`;
  expect((await page.request.post(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/signup`, { headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! }, data: { email, password: 'flake-demo-only' } })).ok()).toBe(true);
  await page.request.post('/api/dev/login', { data: { email } });
  await page.goto('/dashboard');
  await page.waitForURL('**/onboarding');
  const name = `First Import ${randomUUID().slice(0, 6)}`;
  await page.getByTestId('company').fill(name);
  await page.getByTestId('agree-terms').check();
  await page.getByTestId('create-company').click();
  await page.waitForURL('**/dashboard');

  await page.goto('/customers/import');
  await page.getByTestId('csv-text').fill([
    'name,address,label,kind',
    'Rocky River Medical,20455 Lorain Rd Fairview Park OH,Front lot,commercial',
    'Kowalski Residence,1490 Wagar Rd Rocky River OH,Driveway,residential',
  ].join('\n'));
  await page.getByTestId('csv-import').click();
  await expect(page.getByTestId('import-results')).toContainText('2 lots added');

  // Quote first, not routes: a lot with no quote never triggers or bills.
  await page.goto('/dashboard');
  await expect(page.getByTestId('needs-quote')).toContainText('2 lots have no quote yet');
  await expect(page.getByTestId('needs-route')).toHaveCount(0);
  await expect(page.getByTestId('setup-step').filter({ hasText: 'Quote your lots' })).toHaveAttribute('data-done', 'no');
  await page.getByTestId('needs-quote').getByRole('link', { name: 'Quote them' }).click();
  await page.waitForURL('**/customers#unquoted-lots');
  await expect(page.getByTestId('unquoted-lots')).toBeVisible();

  const [t] = await sql`select id from tenant where name = ${name}`;
  expect((await sql`select count(*)::int as n from site where tenant_id = ${t!.id} and area_estimate_sqft is null and area_confirmed_sqft is null`)[0]!.n).toBe(2);
  await page.getByTestId('customers-quote-all').click();
  await expect(page.getByTestId('customers-quote-all-done')).toContainText('2 quotes made');
  await expect(page.getByTestId('customers-quote-all-unsized')).toHaveCount(0);

  // Both lots were measured, and the commercial lot is priced above the minimum push.
  expect((await sql`select count(*)::int as n from site where tenant_id = ${t!.id} and area_estimate_sqft > 0`)[0]!.n).toBe(2);
  const prices = await sql`select c.name, (k.services->0->'pricing'->>'amount_cents')::int as cents from contract k join site s on s.id = k.site_id join customer c on c.id = s.customer_id where s.tenant_id = ${t!.id}`;
  expect(prices.find((p) => p.name === 'Rocky River Medical')!.cents).toBeGreaterThan(4500);

  await page.getByTestId('customers-quote-all-finished').click();
  await page.goto('/dashboard');
  await expect(page.getByTestId('needs-quote')).toHaveCount(0);
  await expect(page.getByTestId('needs-route')).toBeVisible();
  await expect(page.getByTestId('setup-step').filter({ hasText: 'Quote your lots' })).toHaveAttribute('data-done', 'yes');
});

async function newOwner(page: import('@playwright/test').Page) {
  const email = `firstimport-${randomUUID().slice(0, 6)}@flake.test`;
  expect((await page.request.post(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/signup`, { headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! }, data: { email, password: 'flake-demo-only' } })).ok()).toBe(true);
  await page.request.post('/api/dev/login', { data: { email } });
  await page.goto('/dashboard');
  await page.waitForURL('**/onboarding');
  const name = `First Import ${randomUUID().slice(0, 6)}`;
  await page.getByTestId('company').fill(name);
  await page.getByTestId('agree-terms').check();
  await page.getByTestId('create-company').click();
  await page.waitForURL('**/dashboard');
  return name;
}

test('with sending off, the wizard last step says so and offers one button that makes the quote and its link', async ({ page }) => {
  await newOwner(page);
  // The wizard's last step says sending is off instead of promising an email.
  await page.goto('/customers/new');
  await page.getByTestId('c-name').fill('Wizard Walk');
  await page.getByTestId('c-email').fill('wizard@example.com');
  await page.getByTestId('next').click();
  await page.getByTestId('address').fill('14701 Detroit Ave, Lakewood, OH');
  await page.getByTestId('address').press('Enter');
  await expect(page.getByTestId('sqft')).toContainText('sq ft');
  await page.getByTestId('next').click();
  await page.getByTestId('price').fill('75.00');
  await page.getByTestId('next').click();
  await page.getByTestId('next').click();
  await page.getByTestId('next').click();
  await expect(page.getByTestId('quote-send-note')).toContainText('isn’t sending for your company yet');
  await expect(page.getByTestId('send-quote')).toHaveText('Make quote and get link');
  await expect(page.getByTestId('link-only-quote')).toHaveCount(0);
  await page.getByTestId('send-quote').click();
  await expect(page.getByTestId('quote-note')).toContainText('not sending');

  // Every other send says the same while sending is off, instead of naming an address it never reached.
  await page.goto('/customers');
  await page.getByRole('link', { name: /Wizard Walk/ }).first().click();
  await page.getByTestId('portal-email').click();
  await expect(page.getByTestId('portal-card')).toContainText('isn’t sending for your company yet');
  await expect(page.getByTestId('portal-card')).not.toContainText('Emailed to');
  await page.getByRole('link', { name: /14701 Detroit Ave/ }).first().click();
  await page.getByTestId('q-price').fill('80');
  await page.getByTestId('q-send').click();
  await expect(page.getByTestId('q-url-note')).toContainText('isn’t sending for your company yet');

});

test('an import row the map put somewhere else is saved but flagged, with a link to the lot', async ({ page }) => {
  await newOwner(page);
  await page.goto('/customers/import');
  await page.getByTestId('csv-text').fill(['name,address,label,kind', 'Bad Number Plaza,5000 Clifton Blvd Cleveland OH #elsewhere,Front,commercial', 'Good Plaza,20455 Lorain Rd Fairview Park OH,Front,commercial'].join('\n'));
  await page.getByTestId('csv-import').click();
  await expect(page.getByTestId('import-results')).toContainText('2 lots added');
  await expect(page.getByTestId('import-check')).toHaveCount(1);
  await expect(page.getByTestId('import-check')).toContainText('Lyndhurst');
  await expect(page.getByTestId('import-check')).toContainText('clifton cleveland');
  await expect(page.getByTestId('import-check').getByRole('link', { name: 'Open the lot' })).toHaveAttribute('href', /\/sites\//);
});
