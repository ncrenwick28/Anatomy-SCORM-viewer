import { expect, test, type Page } from '@playwright/test';
import { gotoApp, loadDemo, openModel, waitSaved } from './helpers';

const KNEE = 'Knee joint (schematic demonstration)';

type View = { position: number[]; target: number[] };
type Ann = { id: string; label: string; quizView?: View | null; listView?: View | null; region?: { outlines: { view?: View }[] } | null };
type Viewer = { getCameraView: () => View; rotateBy: (a: number, p: number) => void; zoomBy: (f: number) => void; isCameraLocked: () => boolean };
type Dbg = { studio: () => { models: { title: string; annotations: Ann[] }[] }; primary: () => Viewer };

const camera = (page: Page) => page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().getCameraView());
const annotation = (page: Page, label: string) =>
  page.evaluate((label) => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.studio().models.find((m) => m.title === 'Knee joint (schematic demonstration)')!.annotations.find((a) => a.label === label)!, label);

/** Unit vector from the target to the eye. */
const dir = (v: View) => {
  const d = v.position.map((p, i) => p - v.target[i]);
  const n = Math.hypot(...d);
  return d.map((x) => x / n);
};
const close = (a: number[], b: number[], tol = 0.02) => a.every((x, i) => Math.abs(x - b[i]) < tol);

test('quiz view is the drawing view; list view is set separately after drawing; both can be reset', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);

  const added = await camera(page);
  await page.getByTestId('add-at-centre').click();
  await expect(page.getByTestId('region-draw-layer')).toBeVisible();
  // Zoom in to draw accurately: this becomes the quiz view (so the outline lines up there).
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().zoomBy(0.6));
  const drawn = await camera(page);
  expect(drawn.position).not.toEqual(added.position);
  const box = (await page.locator('.ws-stage canvas').boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx + 50, cy);
  await page.mouse.down();
  for (let a = 10; a <= 360; a += 10) await page.mouse.move(cx + 50 * Math.cos((a * Math.PI) / 180), cy + 50 * Math.sin((a * Math.PI) / 180));
  await page.mouse.up();
  await expect(page.getByTestId('answer-area-status')).toContainText('Drawn: ');
  await page.getByTestId('annotation-label').fill('Quiz view test');
  await waitSaved(page);

  let a = await annotation(page, 'Quiz view test');
  expect(a.quizView!.position).toEqual(drawn.position);
  expect(a.region!.outlines[0].view!.position).toEqual(drawn.position);
  expect(a.listView!.position).toEqual(added.position);

  // After drawing: offered to add another area, or to move the model and set the list view.
  await expect(page.getByTestId('after-draw-banner')).toBeVisible();
  await expect(page.getByTestId('after-draw-add')).toBeEnabled();
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(-40, 15));
  const listed = await camera(page);
  await page.getByTestId('after-draw-set-list-view').click();
  await expect(page.getByTestId('after-draw-banner')).toHaveCount(0);
  await waitSaved(page);
  a = await annotation(page, 'Quiz view test');
  expect(a.listView!.position).toEqual(listed.position);
  expect(a.quizView!.position).toEqual(drawn.position);
  await expect(page.getByTestId('list-view-status')).toContainText('this saved view');

  // "Show list view" moves the camera there.
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(90, 0));
  await page.getByTestId('list-view-show').click();
  await expect.poll(async () => close(dir(await camera(page)), dir(listed))).toBe(true);

  // "Set to current view" replaces it with the camera as it is now; Undo brings the old one back.
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(50, 10));
  const chosen = await camera(page);
  await page.getByTestId('quiz-view-set').click();
  await waitSaved(page);
  a = await annotation(page, 'Quiz view test');
  expect(a.quizView!.position).toEqual(chosen.position);
  await page.getByTestId('undo').click();
  await waitSaved(page);
  expect((await annotation(page, 'Quiz view test')).quizView!.position).toEqual(drawn.position);
  await page.getByTestId('redo').click();
  await waitSaved(page);
  expect((await annotation(page, 'Quiz view test')).quizView!.position).toEqual(chosen.position);

  // "Show quiz view" moves the camera there.
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(-90, 0));
  await page.getByTestId('quiz-view-show').click();
  await expect.poll(async () => close(dir(await camera(page)), dir(chosen))).toBe(true);

  // Student preview: the question locks the camera in the quiz view, not the drawing view.
  await page.getByTestId('student-preview').click();
  await page.getByRole('tab', { name: /Quiz/ }).click();
  await page.getByTestId('quiz-start').click();
  // Students answer by clicking the model: no "centre of the view" button or list of answers to pick from.
  await expect(page.getByTestId('quiz-question')).toBeVisible();
  await expect(page.getByRole('button', { name: /centre of the view/ })).toHaveCount(0);
  await expect(page.getByText(/choose from a list/i)).toHaveCount(0);
  let seen = false;
  for (let i = 0; i < 30 && !(await page.getByTestId('quiz-results').isVisible()); i++) {
    const q = (await page.getByTestId('quiz-question').innerText()).replace(/^Click on the /, '');
    if (q === 'Quiz view test') {
      seen = true;
      await expect.poll(async () => close(dir(await camera(page)), dir(chosen))).toBe(true);
      expect(await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().isCameraLocked())).toBe(true);
    }
    await page.getByRole('button', { name: 'Skip' }).click();
    await page.getByTestId('quiz-next').click();
  }
  expect(seen).toBe(true);

  // Annotations tab: choosing the annotation turns the camera to its list view, not the quiz view.
  await page.getByRole('tab', { name: /Annotations/ }).click();
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(120, -20));
  await expect.poll(async () => close(dir(await camera(page)), dir(listed))).toBe(false);
  await page.locator('.ann-item', { hasText: 'Quiz view test' }).click();
  await expect.poll(async () => close(dir(await camera(page)), dir(listed))).toBe(true);
});

test('list view: an annotation without one uses its quiz view in the Annotations list', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);
  await page.getByTestId('add-at-centre').click();
  await page.getByTestId('draw-skip').click();
  await page.getByTestId('annotation-label').fill('Fallback test');
  await waitSaved(page);
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(70, 10));
  const quiz = await camera(page);
  await page.getByTestId('quiz-view-set').click();
  await page.getByTestId('list-view-clear').click();
  await waitSaved(page);
  const a = await annotation(page, 'Fallback test');
  expect(a.listView ?? null).toBeNull();
  await expect(page.getByTestId('list-view-status')).toContainText('No list view of its own');

  await page.getByTestId('student-preview').click();
  await page.getByRole('tab', { name: /Annotations/ }).click();
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(-120, -20));
  await expect.poll(async () => close(dir(await camera(page)), dir(quiz))).toBe(false);
  await page.locator('.ann-item', { hasText: 'Fallback test' }).click();
  await expect.poll(async () => close(dir(await camera(page)), dir(quiz))).toBe(true);
});
