import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { makeLayerGlb } from '../fixtures/makeModels';
import { OUT, buildViaUi, card, gotoApp, loadDemo, openModel, waitSaved } from './helpers';

const KNEE = 'Knee joint (schematic demonstration)';

type Layer = { id: string; name: string; transform: { position: number[]; rotation: number[]; scale: number }; hiddenMeshKeys: string[] };
type Dbg = {
  studio: () => { models: { title: string; layers?: Layer[]; annotations: { id: string; label: string; layerId?: string | null }[] }[] };
  primary: () => { getActiveLayer: () => string; hasLayer: (id: string) => boolean; getStructure: () => { name: string }[] };
};
const knee = (page: Page) => page.evaluate((t) => (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.studio().models.find((m) => m.title === t)!, KNEE);
const viewerState = (page: Page) =>
  page.evaluate(() => {
    const v = (window as unknown as { __ANATOMY_DEBUG__: Dbg }).__ANATOMY_DEBUG__.primary();
    return { active: v.getActiveLayer(), names: v.getStructure().map((s) => s.name) };
  });

test('dissection layers: add a deeper layer, auto-align it, annotate it, and step through it in the player', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  mkdirSync(OUT, { recursive: true });
  // The deeper layer: the knee with its ligaments and tendons removed, exported turned 90°, twice as large and moved.
  const layerPath = join(OUT, 'knee-deep-layer.glb');
  writeFileSync(layerPath, await makeLayerGlb(readFileSync('public/demo/schematic-knee-joint.glb'), { drop: ['Ligaments and tendons'], rotationYDeg: 90, scale: 2, translation: [5, 0, -3] }));

  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);
  await page.getByTestId('tab-layers').click();
  await page.getByTestId('layer-input').setInputFiles(layerPath);

  // It is added, shown and aligned automatically.
  await expect(page.locator('.toast').filter({ hasText: /^Aligned/ })).toBeVisible({ timeout: 60_000 });
  await waitSaved(page);
  const layer = (await knee(page)).layers![0];
  expect(layer.name).toBe('Knee deep layer');
  // The inverse of how the file was exported: half size, turned back by 90°.
  expect(layer.transform.scale).toBeCloseTo(0.5, 2);
  expect(Math.abs(layer.transform.rotation[1])).toBeCloseTo(90, 0);
  await expect(page.getByTestId('align-fit')).toContainText('(good)');
  expect((await viewerState(page)).active).toBe(layer.id);

  // The slider switches between the surface and the layer without moving the camera.
  const slider = page.getByTestId('dissection-range');
  await expect(page.getByTestId('dissection-layer-name')).toHaveText('Knee deep layer');
  await slider.fill('0');
  await expect(page.getByTestId('dissection-layer-name')).toHaveText('Surface');
  await expect.poll(async () => (await viewerState(page)).active).toBe('surface');
  expect((await viewerState(page)).names).toContain('Ligaments and tendons');
  await slider.fill('1');
  await expect.poll(async () => (await viewerState(page)).active).toBe(layer.id);
  expect((await viewerState(page)).names).not.toContain('Ligaments and tendons');

  // Ghost overlay and manual fine-tuning keep working.
  await page.getByTestId('align-ghost').check();
  await page.getByRole('button', { name: 'Move X plus' }).click();
  await waitSaved(page);
  expect((await knee(page)).layers![0].transform.position[0]).not.toBeCloseTo(layer.transform.position[0], 6);

  // Dragging in the view moves, turns and resizes the layer; the number fields follow.
  const vb = (await page.locator('.av-viewer canvas').first().boundingBox())!;
  const cx = vb.x + vb.width / 2, cy = vb.y + vb.height / 2;
  const drag = async (dx: number, dy: number, mod?: 'Shift' | 'Alt') => {
    if (mod) await page.keyboard.down(mod);
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    for (let i = 1; i <= 5; i++) await page.mouse.move(cx + (dx * i) / 5, cy + (dy * i) / 5);
    await page.mouse.up();
    if (mod) await page.keyboard.up(mod);
  };
  const before = (await knee(page)).layers![0].transform;
  await page.getByTestId('align-drag').getByTestId('drag-tool-move').click();
  await expect(page.getByTestId('drag-banner')).toBeVisible();
  const cam = await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: { primary: () => { getCameraView: () => unknown } } }).__ANATOMY_DEBUG__.primary().getCameraView());
  await drag(120, 0);
  let t = (await knee(page)).layers![0].transform;
  expect(Math.hypot(...t.position.map((v, k) => v - before.position[k]))).toBeGreaterThan(0.01);
  expect(t.rotation).toEqual(before.rotation);
  await expect(page.getByLabel('Position X')).toHaveValue(String(Number(t.position[0].toPrecision(6))));
  // The camera stayed put: the drag went to the layer.
  expect(await page.evaluate(() => (window as unknown as { __ANATOMY_DEBUG__: { primary: () => { getCameraView: () => unknown } } }).__ANATOMY_DEBUG__.primary().getCameraView())).toEqual(cam);
  const moved = t;
  await drag(80, 40, 'Shift');
  t = (await knee(page)).layers![0].transform;
  expect(Math.hypot(...t.rotation.map((v, k) => v - moved.rotation[k]))).toBeGreaterThan(1);
  expect(t.scale).toBeCloseTo(moved.scale, 6);
  const turned = t;
  await page.getByTestId('drag-banner').getByTestId('drag-tool-scale').click();
  await drag(0, -100);
  t = (await knee(page)).layers![0].transform;
  expect(t.scale).toBeGreaterThan(turned.scale * 1.2);
  // Undo steps back one drag at a time.
  await page.getByTestId('drag-undo').click();
  await expect.poll(async () => (await knee(page)).layers![0].transform.scale).toBeCloseTo(turned.scale, 6);
  await page.getByTestId('drag-done').click();
  await expect(page.getByTestId('drag-banner')).toHaveCount(0);
  await page.getByTestId('auto-align').click();
  await expect(page.locator('.toast').filter({ hasText: /^Aligned/ }).last()).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('align-ghost').uncheck();

  // An annotation placed while the layer is shown belongs to it.
  await page.getByTestId('tab-annotations').click();
  await page.getByTestId('add-at-centre').click();
  await page.getByTestId('draw-skip').click();
  await page.getByTestId('annotation-label').fill('Deep structure');
  await waitSaved(page);
  const anns = (await knee(page)).annotations;
  expect(anns.find((a) => a.label === 'Deep structure')!.layerId).toBe(layer.id);
  await expect(page.locator('.ann-layer').filter({ hasText: 'Knee deep layer' })).toHaveCount(1);

  // Selecting a surface annotation from the list brings the surface back.
  const surfaceAnn = anns.find((a) => !a.layerId)!;
  await page.locator(`#ws-ann-item-${surfaceAnn.id}`).click();
  await expect.poll(async () => (await viewerState(page)).active).toBe('surface');
  await expect(page.getByTestId('dissection-layer-name')).toHaveText('Surface');

  // Export: the package carries the layer's file and alignment, and the player shows the slider.
  await page.goto('/');
  const box = card(page, KNEE).getByTestId('select-model');
  if (!(await box.isChecked())) await box.check();
  await waitSaved(page);
  const zipPath = await buildViaUi(page, 'layers-package.zip');
  const files = unzipSync(new Uint8Array(readFileSync(zipPath)));
  const contentJs = strFromU8(files['data/content.js']);
  const content = JSON.parse(contentJs.slice(contentJs.indexOf('=') + 1).replace(/;\s*$/, ''));
  const pm = content.models.find((m: { title: string }) => m.title === KNEE);
  expect(pm.layers).toHaveLength(1);
  expect(files[pm.layers[0].entry]).toBeTruthy();
  expect(pm.layers[0].transform.scale).toBeCloseTo(0.5, 2);
  expect(pm.annotations.find((a: { label: string }) => a.label === 'Deep structure').layerId).toBe(layer.id);
});

test('dissection layers in the student preview: slider, annotation list and layer switching', async ({ browser }) => {
  const page = await (await browser.newContext()).newPage();
  page.on('pageerror', (e) => console.log('PAGE ERROR', e.message));
  const layerPath = join(OUT, 'knee-deep-layer.glb');
  mkdirSync(OUT, { recursive: true });
  writeFileSync(layerPath, await makeLayerGlb(readFileSync('public/demo/schematic-knee-joint.glb'), { drop: ['Ligaments and tendons'], rotationYDeg: 0, scale: 1, translation: [0, 0, 0] }));
  await gotoApp(page);
  await loadDemo(page);
  await openModel(page, KNEE);
  await page.getByTestId('tab-layers').click();
  await page.getByTestId('layer-input').setInputFiles(layerPath);
  await expect(page.locator('.toast').filter({ hasText: /^Aligned/ })).toBeVisible({ timeout: 60_000 });
  await page.getByTestId('layer-name-surface').fill('Ligaments');
  await page.getByTestId('tab-annotations').click();
  await page.getByTestId('add-at-centre').click();
  await page.getByTestId('draw-skip').click();
  await page.getByTestId('annotation-label').fill('Bone under the ligaments');
  await waitSaved(page);

  await page.getByTestId('student-preview').click();
  const slider = page.getByTestId('dissection-slider');
  await expect(slider).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('dissection-layer-name')).toHaveText('Ligaments');
  await page.getByRole('tab', { name: /Annotations/ }).click();
  await page.locator('.ann-item').filter({ hasText: 'Bone under the ligaments' }).click();
  await expect(page.getByTestId('dissection-layer-name')).toHaveText('Knee deep layer');
  await page.getByTestId('dissection-range').fill('0');
  await expect(page.getByTestId('dissection-layer-name')).toHaveText('Ligaments');
});
