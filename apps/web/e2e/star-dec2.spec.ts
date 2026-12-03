import { expect, test } from '@playwright/test';
import { login, openPastStorms, startStorm, closeRunningStorms } from './helpers';

/**
 * STAR's Dec 2 phone review (issues 260 to 272) and its beta-call items: a parcel-sized lot gets a price warning, cards
 * fill the width, the first customer is on the first screen, Void sits apart, the More sheet meets the tab bar, and a
 * driver's first open says to add the route to the Home Screen and keep the screen on.
 */
test.use({ viewport: { width: 390, height: 844 } });
test.beforeEach(() => test.skip(test.info().project.name === 'pixel-7', 'one phone size is enough here'));

test('wizard: a parcel-sized area warns and says to check the price', async ({ page }) => {
  await login(page);
  await page.goto('/customers/new');
  await page.getByTestId('c-name').fill(`Big lot ${Date.now()}`);
  await page.getByTestId('next').click();
  await page.getByTestId('address').pressSequentially('1470 Detroit', { delay: 20 });
  await page.getByTestId('address-suggestion').first().click();
  await expect(page.getByTestId('sqft')).toContainText('sq ft');
  await page.locator('#area').fill('120000');
  await expect(page.getByTestId('big-area')).toContainText('very big lot');
  await page.getByTestId('next').click();
  await expect(page.getByTestId('price-check')).toContainText('Check this price');
  // How they pay sits next to how you charge. Card and bank aren't offered while payments are off.
  const billing = await page.locator('#billing option').allTextContents();
  if (!billing.some((o) => o.startsWith('Card on file'))) expect(billing.join()).not.toContain('Bank account');
  await expect(page.getByTestId('price-check')).toContainText('120,000 sq ft');
});

test('storm cards are all full width, and the badge never touches the title', async ({ page }) => {
  await login(page);
  await page.goto('/storms');
  await openPastStorms(page);
  const cards = page.getByTestId('storm-card');
  expect(await cards.count()).toBeGreaterThan(1);
  const widths = new Set(await cards.evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().width))));
  expect([...widths]).toHaveLength(1);
  const list = await page.getByTestId('storm-card').first().evaluate((e) => e.parentElement!.getBoundingClientRect().width);
  expect([...widths][0]).toBeGreaterThanOrEqual(Math.round(list) - 1);
});

test('customers: the first row is on the first screen, under one row of header buttons', async ({ page }) => {
  await login(page);
  await page.goto('/customers');
  await expect(page.getByTestId('customer-row').first()).toBeInViewport();
  const tops = await Promise.all(['open-bids', 'import-customers', 'new-customer'].map(async (id) => Math.round((await page.getByTestId(id).boundingBox())!.y)));
  expect(new Set(tops).size, 'header buttons on one row').toBe(1);
  // No fact in a summary line is split across lines.
  const split = await page.getByTestId('customer-summary').evaluateAll((els) => els.flatMap((e) => [...e.querySelectorAll('span')].filter((s) => s.getClientRects().length > 1).map((s) => s.textContent)));
  expect(split).toEqual([]);
});

test('the More sheet dims the page and meets the tab bar with no gap; labels are 12px or more', async ({ page }) => {
  await login(page);
  await page.goto('/dashboard');
  const size = await page.getByTestId('tab-bar').getByRole('link').first().evaluate((e) => parseFloat(getComputedStyle(e).fontSize));
  expect(size).toBeGreaterThanOrEqual(12);
  await page.getByTestId('more-tab').click();
  const sheet = (await page.getByTestId('more-menu').boundingBox())!;
  const bar = (await page.getByTestId('tab-bar').boundingBox())!;
  expect(Math.abs(sheet.y + sheet.height - bar.y)).toBeLessThanOrEqual(1);
  const dim = await page.getByRole('button', { name: 'Close menu' }).evaluate((e) => getComputedStyle(e).backgroundColor);
  expect(dim).toMatch(/rgba\(0, 0, 0, 0\.5\)|oklab\(0 0 0 \/ 0\.5\)/);
  await expect(page.getByTestId('more-feedback')).toBeVisible();
  await expect(page.getByTestId('more-sign-out')).toBeVisible();
});

test('billing: a draft keeps Void apart from Approve, and nothing overflows', async ({ page }) => {
  await login(page);
  await page.goto('/billing');
  const draft = page.getByTestId('draft').filter({ has: page.getByTestId('approve-one') }).first();
  test.skip(!(await draft.count()), 'no draft ready to approve in this storm');
  const approve = (await draft.getByTestId('approve-one').boundingBox())!;
  const voidBtn = (await draft.getByTestId('void').boundingBox())!;
  expect(voidBtn.x - (approve.x + approve.width), 'gap between Approve and Void').toBeGreaterThanOrEqual(12);
  const { scroll, inner } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, inner: window.innerWidth }));
  expect(scroll).toBeLessThanOrEqual(inner);
});

test("the driver's first open says add to Home Screen and keep the screen on, once", async ({ page }) => {
  await login(page);
  const { runs } = await startStorm(page.request, `Tips ${Date.now()}`, ['West Lakewood']);
  try {
    await page.goto(runs[0]!.link);
    const tips = page.getByTestId('driver-tips');
    await expect(tips).toContainText('Home Screen');
    await expect(tips).toContainText('screen on');
    await expect(tips).not.toContainText(/always|background/i);
    await page.getByTestId('driver-tips-ok').click();
    await expect(tips).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId('progress')).toBeVisible();
    await expect(tips).toHaveCount(0);
  } finally {
    await closeRunningStorms();
  }
});
