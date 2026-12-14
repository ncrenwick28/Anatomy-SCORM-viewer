import { expect, test, type Page } from '@playwright/test';
import { gotoApp, loadDemo, openModel, waitSaved } from './helpers';

const KNEE = 'Knee joint (schematic demonstration)';
type Dbg = { studio: () => { models: { title: string; annotations: { label: string }[] }[] } };
const order = (page: Page) =>
  page.evaluate((t) => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.studio().models.find((m) => m.title === t)!.annotations.map((a) => a.label), KNEE);
const row = (page: Page, label: string) => page.locator('.ws-ann-list .ann-row').filter({ has: page.locator('.ann-label', { hasText: new RegExp(`^${label}$`) }) });
const listLabels = (page: Page) => page.locator('.ws-ann-list .ann-label').allTextContents();

test('author reorders annotations with buttons, keyboard and drag; order persists', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);

  const start = await order(page);
  expect(start.length).toBeGreaterThanOrEqual(3);
  const [a, b, c] = start;

  // Move the first annotation down with its button; focus stays on that button in the new row.
  await page.getByRole('button', { name: `Move ${a} down` }).click();
  expect(await order(page)).toEqual([b, a, c, ...start.slice(3)]);
  await expect(page.getByRole('button', { name: `Move ${a} down` })).toBeFocused();
  await expect(page.getByRole('status').filter({ hasText: `moved to position 2` })).toHaveCount(1);
  expect(await listLabels(page)).toEqual([b, a, c, ...start.slice(3)]);
  // First row cannot move up.
  await expect(page.getByRole('button', { name: `Move ${b} up` })).toBeDisabled();

  // Alt+ArrowUp on a focused row moves it back.
  await row(page, a).locator('button.ann-item').focus();
  await page.keyboard.press('Alt+ArrowUp');
  expect(await order(page)).toEqual(start);
  await expect(row(page, a).locator('button.ann-item')).toBeFocused();

  // Drag the third annotation's handle onto the top of the first row.
  const grip = row(page, c).getByTestId('ann-grip');
  const firstRow = page.locator('.ws-ann-list .ann-row').first();
  await grip.dragTo(firstRow, { targetPosition: { x: 40, y: 4 } });
  expect(await order(page)).toEqual([c, a, b, ...start.slice(3)]);
  // The row number follows the new order.
  await expect(page.locator('.ws-ann-list .ann-row').first().locator('.ann-num')).toHaveText('1');
  await expect(page.locator('.ws-ann-list .ann-row').first().locator('.ann-label')).toHaveText(c);

  // Reordering is off while searching.
  await page.locator('#ws-ann-search').fill(String(a));
  await expect(page.getByTestId('ann-grip')).toHaveCount(0);
  await expect(page.getByText('Clear the search and filter to reorder annotations.')).toBeVisible();
  await page.locator('#ws-ann-search').fill('');

  await waitSaved(page);
  await page.reload();
  await expect(page.locator('.ws-stage .vp__controls')).toBeVisible({ timeout: 60_000 });
  expect(await listLabels(page)).toEqual([c, a, b, ...start.slice(3)]);
});
