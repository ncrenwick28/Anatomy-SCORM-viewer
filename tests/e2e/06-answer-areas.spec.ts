import { expect, test, type Page } from '@playwright/test';
import { gotoApp, loadDemo, openModel, waitSaved } from './helpers';

const KNEE = 'Knee joint (schematic demonstration)';

type Region = { outlines: { points: number[][]; hidden: string[] }[] } | null | undefined;
type Ann = { id: string; label: string; anchor: { meshKey: string; position: number[] }; region?: Region };
type Dbg = {
  studio: () => { models: { title: string; annotations: Ann[] }[]; project: { exportConfig: { quizAllowance?: number } } };
  primary: () => {
    canvas: HTMLCanvasElement;
    pickAt: (x: number, y: number) => { meshKey: string; position: number[] } | null;
    regionContainsPoint: (r: Region, hit: { meshKey: string; position: number[] }, allowance?: number) => boolean;
    regionOverlaySegments: () => number;
    rotateBy: (a: number, p: number) => void;
  };
};

const annotations = (page: Page) => page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.studio().models.find((m) => m.title === 'Knee joint (schematic demonstration)')!.annotations);

/** Drags a circular loop of `radius` px around the centre of the viewport. */
async function drawCircle(page: Page, radius: number) {
  const box = (await page.locator('.ws-stage canvas').boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx + radius, cy);
  await page.mouse.down();
  for (let a = 10; a <= 360; a += 10) await page.mouse.move(cx + radius * Math.cos((a * Math.PI) / 180), cy + radius * Math.sin((a * Math.PI) / 180));
  await page.mouse.up();
  return { cx, cy };
}

test('quiz answer areas: draw around a structure after placing a marker, then judge clicks by the area', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);
  const before = (await annotations(page)).length;

  // Placing a marker goes straight to the drawing step.
  await page.getByTestId('add-at-centre').click();
  await expect(page.getByTestId('draw-banner')).toContainText('Draw around the edge');
  await expect(page.getByTestId('region-draw-layer')).toBeVisible();
  // The drawing prompt sits above the model, never over it, and marker names and the toolbar are hidden while drawing.
  {
    const banner = (await page.getByTestId('draw-banner').boundingBox())!;
    const stage = (await page.locator('.ws-stage').boundingBox())!;
    expect(banner.y + banner.height).toBeLessThanOrEqual(stage.y);
    await expect(page.locator('.ws-stage .av-marker__label:visible')).toHaveCount(0);
    await expect(page.getByTestId('add-annotation')).toBeHidden();
  }

  // A stroke that encloses nothing is refused and drawing continues.
  const box = (await page.locator('.ws-stage canvas').boundingBox())!;
  await page.mouse.move(box.x + box.width / 2 - 40, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 40, box.y + box.height / 2, { steps: 8 });
  // The view controls get out of the way while the pointer is down...
  await expect(page.getByRole('button', { name: 'Reset view' })).toBeHidden();
  await page.mouse.up();
  // ...and come back on release.
  await expect(page.getByRole('button', { name: 'Reset view' })).toBeVisible();
  await expect(page.locator('.toast').filter({ hasText: 'too small' })).toBeVisible();
  await expect(page.getByTestId('draw-banner')).toBeVisible();

  const { cx, cy } = await drawCircle(page, 50);
  await expect(page.getByTestId('draw-banner')).toBeHidden();
  await expect(page.getByTestId('answer-area-status')).toContainText('Drawn: ');
  await page.getByTestId('annotation-label').fill('Drawn area test');
  await waitSaved(page);

  const anns = await annotations(page);
  expect(anns.length).toBe(before + 1);
  const a = anns[anns.length - 1];
  expect(a.region?.outlines.length).toBe(1);
  expect(a.region!.outlines[0].points.length).toBeGreaterThan(10);

  const result = await page.evaluate(
    ({ a, cx, cy }) => {
      const v = (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary();
      const at = (x: number, y: number) => v.pickAt(x, y);
      const inside = at(cx + 20, cy + 10);
      // Just outside the 100 px wide loop: outside with no allowance, inside with +20% (20 px).
      let edge: ReturnType<typeof at> = null;
      for (const [dx, dy] of [[58, 0], [-58, 0], [0, 58], [0, -58]]) edge ??= at(cx + dx, cy + dy);
      let far: ReturnType<typeof at> = null;
      const r = v.canvas.getBoundingClientRect();
      for (let x = r.left + 20; x < r.right - 20 && !far; x += 15) for (let y = r.top + 20; y < r.bottom - 20 && !far; y += 15) if (Math.hypot(x - cx, y - cy) > 160) far = at(x, y);
      const out = {
        anchor: v.regionContainsPoint(a.region, a.anchor, 0),
        inside: !!inside && v.regionContainsPoint(a.region, inside, 0),
        edge0: edge ? v.regionContainsPoint(a.region, edge, 0) : null,
        edge20: edge ? v.regionContainsPoint(a.region, edge, 20) : null,
        edgeMinus: inside ? v.regionContainsPoint(a.region, at(cx + 45, cy)!, -20) : null,
        far: far ? v.regionContainsPoint(a.region, far, 0) : null,
        segments: v.regionOverlaySegments(),
        back: false,
      };
      // Turn the model round: the point now under the centre is on the far side, which must not count.
      v.rotateBy(180, 0);
      const back = at(cx, cy);
      out.back = !!back && v.regionContainsPoint(a.region, back, 0);
      v.rotateBy(-180, 0);
      return out;
    },
    { a, cx, cy },
  );
  expect(result.anchor).toBe(true);
  expect(result.inside).toBe(true);
  if (result.edge0 !== null) {
    expect(result.edge0).toBe(false);
    expect(result.edge20).toBe(true);
  }
  if (result.edgeMinus !== null) expect(result.edgeMinus).toBe(false);
  if (result.far !== null) expect(result.far).toBe(false);
  expect(result.back).toBe(false);
  expect(result.segments).toBeGreaterThan(20);

  // Remove the area, then bring it back with Undo.
  await page.getByTestId('region-clear').click();
  await expect(page.getByTestId('answer-area-status')).toContainText('Not drawn yet');
  await page.getByTestId('undo').click();
  await expect(page.getByTestId('answer-area-status')).toContainText('Drawn: ');
  expect((await annotations(page)).find((x) => x.id === a.id)!.region!.outlines[0]).toHaveProperty('view');

  // A second area (e.g. the other side) is drawn in the first area's view, with the camera locked.
  await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().rotateBy(30, 0));
  await page.getByTestId('region-add').click();
  await expect(page.getByTestId('draw-banner')).toContainText('another area');
  await expect(page.getByTestId('draw-move-view')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Reset view' })).toHaveCount(0);
  const second = await page.evaluate(({ cx, cy }) => {
    const v = (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary();
    // Somewhere clear of the first area (radius 50), with room for a 25 px loop on the model.
    for (let r = 90; r <= 220; r += 15)
      for (let ang = 0; ang < 360; ang += 30) {
        const x = cx + r * Math.cos((ang * Math.PI) / 180);
        const y = cy + r * Math.sin((ang * Math.PI) / 180);
        if ([[0, 0], [8, 8], [-8, -8], [8, -8], [-8, 8]].every(([dx, dy]) => v.pickAt(x + dx, y + dy))) return { x, y };
      }
    return null;
  }, { cx, cy });
  expect(second, 'a second spot on the model').not.toBeNull();
  await page.mouse.move(second!.x + 25, second!.y);
  await page.mouse.down();
  for (let ang = 10; ang <= 360; ang += 10) await page.mouse.move(second!.x + 25 * Math.cos((ang * Math.PI) / 180), second!.y + 25 * Math.sin((ang * Math.PI) / 180));
  await page.mouse.up();
  await expect(page.getByTestId('answer-area-status')).toContainText('2 areas');
  await waitSaved(page);
  const two = (await annotations(page)).find((x) => x.id === a.id)!;
  expect(two.region!.outlines.length).toBe(2);
  const both = await page.evaluate(({ r, cx, cy, s }) => {
    const v = (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary();
    const one = v.pickAt(cx + 5, cy + 5)!;
    const other = v.pickAt(s.x + 3, s.y + 3)!;
    return { first: v.regionContainsPoint(r, one, 0), second: v.regionContainsPoint(r, other, 0), secondOnly: v.regionContainsPoint({ outlines: [r!.outlines[1]] }, other, 0) };
  }, { r: two.region, cx, cy, s: second! });
  expect(both).toEqual({ first: true, second: true, secondOnly: true });
  expect(JSON.stringify((two.region!.outlines[1] as unknown as { view: unknown }).view)).toBe(JSON.stringify((two.region!.outlines[0] as unknown as { view: unknown }).view));

  // Student preview: for this question the model is fixed in the drawing view and a click inside the area is correct.
  await waitSaved(page);
  await page.getByTestId('student-preview').click();
  await page.getByRole('tab', { name: /Quiz/ }).click();
  await page.getByTestId('quiz-start').click();
  let seen = false;
  for (let i = 0; i < 30 && !(await page.getByTestId('quiz-results').isVisible()); i++) {
    const q = (await page.getByTestId('quiz-question').innerText()).replace(/^Click on the /, '');
    if (q === 'Drawn area test') {
      seen = true;
      await expect(page.getByRole('button', { name: 'Reset view' })).toHaveCount(0); // no rotate / zoom / reset buttons
      await expect(page.getByRole('button', { name: 'Rotate left' })).toHaveCount(0);
      await expect(page.getByTestId('quiz')).toContainText('fixed view');
      await page.waitForTimeout(900); // the camera glides to the drawing view
      const st = await page.evaluate(() => {
        const v = (window as unknown as { __ANATOMY_DEBUG__: { primary: () => { isCameraLocked: () => boolean; getCameraView: () => { position: number[] }; rotateBy: (a: number, p: number) => void } } }).__ANATOMY_DEBUG__.primary();
        const before = v.getCameraView().position;
        v.rotateBy(40, 0);
        return { locked: v.isCameraLocked(), before, after: v.getCameraView().position };
      });
      expect(st.locked).toBe(true);
      expect(st.after).toEqual(st.before);
      // Dragging does not rotate either.
      const vp = (await page.locator('.pl-stage canvas').boundingBox())!;
      await page.mouse.move(vp.x + 40, vp.y + 40);
      await page.mouse.down();
      await page.mouse.move(vp.x + 240, vp.y + 140, { steps: 6 });
      await page.mouse.up();
      const after = await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: { primary: () => { getCameraView: () => { position: number[] } } } }).__ANATOMY_DEBUG__.primary().getCameraView().position);
      expect(after).toEqual(st.before);
      await page.mouse.click(vp.x + vp.width / 2 + 10, vp.y + vp.height / 2 + 5);
      await expect(page.getByTestId('quiz-feedback')).toContainText('Correct!');
      // The answer is revealed as a filled highlight of the area (not the outline).
      await expect.poll(() => page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: { primary: () => { regionFillMeshes: () => number; regionOverlaySegments: () => number } } }).__ANATOMY_DEBUG__.primary().regionFillMeshes())).toBeGreaterThan(0);
      expect(await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: { primary: () => { regionOverlaySegments: () => number } } }).__ANATOMY_DEBUG__.primary().regionOverlaySegments())).toBe(0);
    } else {
      await page.getByRole('button', { name: 'Skip' }).click();
    }
    await page.getByTestId('quiz-next').click();
  }
  expect(seen).toBe(true);
  await page.getByRole("button", { name: "Exit preview" }).click();

  // Skipping the step leaves the annotation without an area.
  await page.getByTestId('add-at-centre').click();
  await page.getByTestId('draw-skip').click();
  await expect(page.getByTestId('draw-banner')).toBeHidden();
  await expect(page.getByTestId('answer-area-status')).toContainText('Not drawn yet');

  // The allowance is a quiz setting on the export page.
  await waitSaved(page);
  await page.goto('/#/export');
  const allowance = page.getByTestId('export-quiz-allowance');
  await expect(allowance).toHaveValue('5');
  await allowance.fill('-10');
  await waitSaved(page);
  expect(await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.studio().project.exportConfig.quizAllowance)).toBe(-10);
  await allowance.fill('500');
  await expect(page.getByRole('alert').filter({ hasText: 'whole number from -50 to 100' })).toBeVisible();
  await page.context().close();
});

test('quiz answer areas: a loop drawn partly off the model is shown whole, as drawn', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);
  const before = (await annotations(page)).length;
  await page.getByTestId('add-at-centre').click();
  await expect(page.getByTestId('draw-banner')).toContainText('Draw around the edge');

  // Find the model's edge to the right of the centre, then draw a loop straddling it: about half of it is off the model.
  const edge = await page.evaluate(() => {
    const v = (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary();
    const r = v.canvas.getBoundingClientRect();
    const cy = r.top + r.height / 2;
    let x = r.left + r.width / 2;
    while (x < r.right - 60 && v.pickAt(x, cy)) x += 2;
    return x < r.right - 60 ? { x, y: cy } : null;
  });
  expect(edge, 'the model edge right of the centre').not.toBeNull();
  const radius = 30;
  await page.mouse.move(edge!.x + radius, edge!.y);
  await page.mouse.down();
  for (let a = 10; a <= 360; a += 10) await page.mouse.move(edge!.x + radius * Math.cos((a * Math.PI) / 180), edge!.y + radius * Math.sin((a * Math.PI) / 180));
  await page.mouse.up();
  await expect(page.getByTestId('answer-area-status')).toContainText('Drawn: ');
  await waitSaved(page);
  const anns = await annotations(page);
  expect(anns.length).toBe(before + 1);
  const points = anns[anns.length - 1].region!.outlines[0].points.length;
  const segments = await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary().regionOverlaySegments());
  if (process.env.SNAP_SHOT) await page.locator('.ws-stage').screenshot({ path: process.env.SNAP_SHOT });
  // One segment per side of the drawn loop, including the closing one: no gaps where the pen left the model.
  expect(segments).toBe(points);

  // The outline is a flat overlay of the drawing view: it disappears as soon as the model is turned...
  type V = { regionOverlayVisible: () => boolean; rotateBy: (a: number, p: number) => void };
  const viewer = `(window.__ANATOMY_DEBUG__.primary())`;
  const visible = () => page.evaluate((v) => (eval(v) as V).regionOverlayVisible(), viewer);
  await expect.poll(visible).toBe(true);
  await page.evaluate((v) => (eval(v) as V).rotateBy(20, 0), viewer);
  await expect.poll(visible).toBe(false);
  await page.getByTestId('annotation-label').fill('Off-edge area');
  await waitSaved(page);
  // ...and selecting the annotation goes back to the view it was drawn in, where it shows again.
  await page.locator('.ws-ann-list button.ann-item').first().click();
  await page.locator('.ws-ann-list button.ann-item', { hasText: 'Off-edge area' }).click();
  await expect.poll(visible).toBe(true);
});
