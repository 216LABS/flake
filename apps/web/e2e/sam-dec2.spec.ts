import { expect, test } from '@playwright/test';
import { login, sql } from './helpers';

/**
 * Sam's Dec 2 list: addresses complete while typing with no Find button, a wrong lot can be fixed by moving the pin,
 * how the customer pays sits next to how you charge, salt has its own price, and the quote shows the customer their
 * lot: the plowed area, the walks and the marked spots.
 */
test.beforeEach(() => test.skip(test.info().project.name === 'pixel-7', 'one phone size is enough here'));

test('new customer: type-ahead address, move the pin, how they pay beside the price, own salt price, and a quote with the lot on it', async ({ page, context }) => {
  await login(page);
  await page.goto('/customers/new');
  const name = `Walks ${Date.now()}`;
  await page.getByTestId('c-name').fill(name);
  await expect(page.locator('#billing')).toHaveCount(0);
  await page.getByTestId('next').click();

  await expect(page.getByTestId('find')).toHaveCount(0);
  await page.getByTestId('address').pressSequentially('1470 Detroit', { delay: 20 });
  await page.getByTestId('address-suggestion').first().click();
  await expect(page.getByTestId('sqft')).toContainText('sq ft');

  // The pin on the wrong house: tap the right one and the lot is measured again there.
  await expect(page.getByTestId('map').locator('canvas')).toBeVisible({ timeout: 20000 });
  await page.getByTestId('move-pin').click();
  await expect(page.getByTestId('move-pin-note')).toBeVisible();
  await page.getByTestId('map').click({ position: { x: 60, y: 120 } });
  await expect(page.getByTestId('move-pin-note')).toHaveCount(0);
  await expect(page.getByTestId('sqft')).toContainText('sq ft');

  await page.locator('#walks').fill('120');
  await page.getByTestId('next').click();

  await expect(page.getByLabel('How you charge')).toBeVisible();
  await page.getByLabel('How they pay').selectOption('invoice_net30');
  await expect(page.getByTestId('billing-hint')).toContainText('30 days');
  await page.getByTestId('with-salt').check();
  await page.getByTestId('salt-price').fill('31.50');
  await page.getByTestId('next').click();
  await page.getByTestId('add-pin').click();
  await page.getByTestId('next').click();
  await page.getByTestId('next').click();
  await expect(page.getByTestId('wizard-step')).toContainText('salt $31.50 a bag');
  await page.getByTestId('send-quote').click();
  const url = await page.getByTestId('quote-url').inputValue();

  const [c] = await sql`select billing_mode from customer where name = ${name}`;
  expect(c!.billing_mode).toBe('invoice_net30');

  const q = await context.newPage();
  await q.goto(url);
  await expect(q.getByTestId('quote-lot-map').locator('[data-testid="map"]')).toBeVisible();
  await expect(q.getByTestId('quote-lot-map').locator('canvas')).toBeVisible({ timeout: 20000 });
  await q.waitForTimeout(1500);
  await q.getByTestId('quote-lot-map').screenshot({ path: test.info().outputPath('quote-lot-map.png') });
  await expect(q.getByTestId('quote-lot-size')).toContainText('sq ft plowed');
  await expect(q.getByTestId('quote-lot-size')).toContainText('120 ft of walks');
  await expect(q.getByTestId('map-legend')).toContainText('Stake');
  await expect(q.getByTestId('scope-line').filter({ hasText: 'salt' })).toContainText('$31.50 per 50 lb bag');
});

test('a lot page measures and saves its walks', async ({ page }) => {
  await login(page);
  const [s] = await sql`select s.id from site s join tenant t on t.id = s.tenant_id where t.slug = 'lakeshore-demo' and s.active limit 1`;
  await page.goto(`/sites/${s!.id}`);
  await expect(page.getByTestId('map').locator('canvas')).toBeVisible({ timeout: 20000 });
  await page.getByTestId('measure-walks').click();
  await expect(page.getByTestId('draw-total')).toContainText('Tap where the walk starts');
  await page.getByTestId('map').click({ position: { x: 60, y: 200 } });
  await page.getByTestId('map').click({ position: { x: 260, y: 200 } });
  const feet = Number(await page.getByTestId('site-walks').inputValue());
  expect(feet).toBeGreaterThan(0);
  await expect(page.getByTestId('draw-total')).toContainText(`${feet.toLocaleString()} ft of walks`);
  await page.getByTestId('draw-done').click();
  await page.getByTestId('site-save').click();
  await expect(page.getByTestId('site-msg')).toHaveText('Saved');
  const [row] = await sql`select walk_lf from site where id = ${s!.id}`;
  expect(Number(row!.walk_lf)).toBe(feet);
});

test('the billing box uses plain wording about Stripe', async ({ page }) => {
  await login(page);
  await page.goto('/billing');
  await page.evaluate(() => localStorage.removeItem('flake.billingExplainer'));
  await page.reload();
  const box = page.getByTestId('billing-explainer');
  await box.locator('summary').click();
  await expect(box).not.toContainText('’');
});
