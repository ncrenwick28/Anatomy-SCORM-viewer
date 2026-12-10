import { expect, test, type Browser, type Page } from '@playwright/test';
import { join } from 'node:path';
import { gotoApp, loadDemo, OUT, waitSaved } from './helpers';
import type { ModelRecord, Project } from '../../src/shared/types';

/**
 * A backup made in the real app and restored in a new browser profile (a fresh install) brings back the whole
 * project: every model with its annotations, drawn answer areas and their drawing views, quiz views, appearance
 * adjustments, dissection layers and their alignment, structure names, the course settings and logo, and every
 * stored file byte for byte.
 */

type Studio = { project: Project; models: ModelRecord[]; updateModel: (id: string, fn: (m: ModelRecord) => ModelRecord) => void; updateProject: (fn: (p: Project) => Project) => void };
const studio = (page: Page) => page.evaluate(() => {
  const s = (window as never as { __ANATOMY_DEBUG__: { studio: () => Studio } }).__ANATOMY_DEBUG__.studio();
  return JSON.parse(JSON.stringify({ project: s.project, models: s.models })) as { project: Project; models: ModelRecord[] };
});

/** Every stored file as "name|mime|size|sha256", sorted (ids differ after "add to project"). */
const storedFiles = (page: Page) => page.evaluate(async () => {
  const db = await new Promise<IDBDatabase>((res, rej) => {
    const r = indexedDB.open('anatomy-scorm-studio');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  const all = await new Promise<{ id: string; name: string; mime: string; size: number; blob: Blob }[]>((res, rej) => {
    const r = db.transaction('assets').objectStore('assets').getAll();
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  db.close();
  const out: Record<string, string> = {};
  for (const a of all) {
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', await a.blob.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
    out[a.id] = `${a.name}|${a.mime}|${a.size}|${hash}`;
  }
  return out;
});

async function useEveryFeature(page: Page) {
  await page.evaluate(() => {
    const cam = (z: number): NonNullable<ModelRecord["view"]["camera"]> => ({ position: [0.1, 0.2, z], target: [0, 0, 0], up: [0, 1, 0], quaternion: [0, 0, 0, 1], zoom: 1, fov: 40, aspect: 1.5 });
    const s = (window as never as { __ANATOMY_DEBUG__: { studio: () => Studio } }).__ANATOMY_DEBUG__.studio();
    const m = s.models[0];
    const other = s.models[1];
    s.updateModel(m.id, (x) => ({
      ...x,
      surfaceName: 'Skin',
      meshLabels: { ...x.meshLabels, '0': 'Renamed structure' },
      view: { ...x.view, camera: cam(2), background: { type: 'solid', color: '#224466' }, hiddenMeshKeys: ['1'], lighting: { ...x.view.lighting, exposure: 1.4, contrast: 20, temperature: -15, tint: 5, saturation: -25, vibrance: 30 } },
      // A dissection layer that reuses the second model's file, moved, turned and scaled into place.
      layers: [{ id: 'layer-e2e', name: 'Deep layer', format: other.format, entryName: other.entryName, assets: other.assets, stats: other.stats, transform: { position: [0.05, -0.1, 0.02], rotation: [0, 45, 3], scale: 0.8 }, hiddenMeshKeys: ['0'], meshLabels: { '0': 'Deep part' } }],
      annotations: x.annotations.map((a, i) => ({
        ...a,
        region: { outlines: [{ eye: [0, 0, 3], forward: [0, 0, -1], up: [0, 1, 0], points: [[-0.1, -0.1], [0.1, -0.1], [0.1, 0.1], [-0.1, 0.1]], hidden: ['1'], view: cam(3) }] },
        quizView: cam(4),
        layerId: i === 0 ? 'layer-e2e' : null,
        structure: { id: 'FMA:7088', name: 'Heart', latin: 'Cor', kind: 'organ', ta98: 'A12.1.00.001', group: 'Cardiovascular', wikipediaTitle: 'Heart' },
        wiki: i === 1 && x.thumbnailAssetId
          ? { title: 'Heart', url: 'https://en.wikipedia.org/wiki/Heart', revision: '1', extract: 'The heart.', textUsed: false, facts: [{ label: 'System', value: 'Circulatory' }], image: { assetId: x.thumbnailAssetId, width: 10, height: 10, artist: 'A', licence: 'CC BY-SA 4.0', licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/', sourceUrl: 'https://commons.wikimedia.org/' }, fetchedAt: '2026-01-01T00:00:00.000Z' }
          : a.wiki,
      })),
    }));
    s.updateProject((p) => ({
      ...p,
      regions: [...p.regions.map((r) => (r.id === 'region-thorax' ? { ...r, name: 'Chest' } : r)), { id: 'region-e2e', name: 'Custom region' }],
      exportConfig: { ...p.exportConfig, title: 'E2E course', intro: 'Hello', accent: '#884422', completion: 'open-all-and-annotations', minActiveMinutes: 12, quizAllowance: 20, logoAssetId: m.thumbnailAssetId, selectedModelIds: [other.id, m.id], features: { ...p.exportConfig.features, search: false } },
    }));
  });
  await waitSaved(page);
}

async function restoreInFreshBrowser(browser: Browser, backupPath: string, mode: 'default' | 'replace') {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await gotoApp(page);
  await expect(page.getByTestId('library-empty')).toBeVisible();
  await page.getByTestId('backup-menu').click();
  await page.getByTestId('backup-restore').click();
  await page.getByTestId('restore-file').setInputFiles(backupPath);
  await expect(page.getByRole('dialog')).toContainText('is a valid backup');
  if (mode === 'replace') await page.getByRole('radio', { name: /Replace my current project/ }).check();
  await page.getByTestId('restore-confirm').click();
  await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 60_000 });
  await waitSaved(page);
  return { ctx, page };
}

/** Model and project content without the ids, revisions and dates that "add to project" renews. */
function comparable(state: { project: Project; models: ModelRecord[] }, files: Record<string, string>) {
  const f = (id: string | null | undefined) => (id ? files[id] ?? `missing ${id}` : null);
  const titleOf = (id: string) => state.models.find((m) => m.id === id)?.title ?? `missing ${id}`;
  return {
    project: { ...state.project, rev: undefined, exportConfig: { ...state.project.exportConfig, logoAssetId: f(state.project.exportConfig.logoAssetId), selectedModelIds: state.project.exportConfig.selectedModelIds.map(titleOf) } },
    models: state.models.map((m) => ({
      ...m,
      id: undefined, rev: undefined, createdAt: undefined, updatedAt: undefined,
      assets: m.assets.map((a) => ({ ...a, id: f(a.id) })),
      thumbnailAssetId: f(m.thumbnailAssetId),
      layers: m.layers?.map((l) => ({ ...l, assets: l.assets.map((a) => ({ ...a, id: f(a.id) })) })),
      annotations: m.annotations.map((a) => (a.wiki?.image ? { ...a, wiki: { ...a.wiki, image: { ...a.wiki.image, assetId: f(a.wiki.image.assetId) } } } : a)),
    })),
    files: Object.values(files).sort(),
  };
}

test('a backup restored in a fresh browser brings back the whole project', async ({ browser }) => {
  test.setTimeout(240_000);
  const ctx = await browser.newContext({ acceptDownloads: true });
  const page = await ctx.newPage();
  await gotoApp(page);
  await loadDemo(page);
  await useEveryFeature(page);
  const original = await studio(page);
  const originalFiles = await storedFiles(page);
  expect(original.models[0].layers).toHaveLength(1);
  expect(original.project.exportConfig.title).toBe('E2E course');

  await page.getByTestId('backup-menu').click();
  const dl = page.waitForEvent('download');
  await page.getByTestId('backup-download').click();
  const backupPath = join(OUT, 'e2e-full-backup.zip');
  await (await dl).saveAs(backupPath);
  await ctx.close();

  // "Replace my current project": identical, ids included.
  const replaced = await restoreInFreshBrowser(browser, backupPath, 'replace');
  const r = await studio(replaced.page);
  expect(r.models.map((m) => ({ ...m, rev: undefined }))).toEqual(original.models.map((m) => ({ ...m, rev: undefined })));
  expect({ ...r.project, rev: undefined }).toEqual({ ...original.project, rev: undefined });
  expect(await storedFiles(replaced.page)).toEqual(originalFiles);
  await replaced.ctx.close();

  // The dialog's default choice ("Add to my current project") on a fresh install: same content under new ids.
  const added = await restoreInFreshBrowser(browser, backupPath, 'default');
  const a = await studio(added.page);
  expect(comparable(a, await storedFiles(added.page))).toEqual(comparable(original, originalFiles));
  await added.ctx.close();
});
