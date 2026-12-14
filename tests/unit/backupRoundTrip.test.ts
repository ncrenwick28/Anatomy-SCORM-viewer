import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { ProjectStore } from '../../src/storage/ProjectStore';
import { createBackup, parseBackup, restoreBackup } from '../../src/storage/backup';
import type { Annotation, CameraView, ExportConfig, LightingSettings, ModelLayer, ModelRecord, Project, RegionOutline } from '../../src/shared/types';

/**
 * Backup round trip of a project that uses every feature the editor can save: a backup restored into a
 * fresh install must give back exactly what was backed up.
 *
 * The fixtures are typed with `Full<…>`, which makes every optional field required. When a new field is
 * added to the data model, this file stops compiling until the field is filled in here, and the round trip
 * then fails if the backup format (schema.ts) silently drops it.
 */
type Full<T> = T extends (infer U)[] ? Full<U>[] : T extends object ? { [K in keyof T]-?: Full<NonNullable<T[K]>> } : T;

const t0 = '2026-03-04T05:06:07.000Z';
const t1 = '2026-05-06T07:08:09.000Z';

const camera = (z: number): Full<CameraView> => ({ position: [0.1, 0.2, z], target: [0, 0.05, 0], up: [0, 1, 0], quaternion: [0, 0, 0, 1], zoom: 1.25, fov: 40, aspect: 1.6 });

const lighting: Full<LightingSettings> = {
  exposure: 1.3, ambient: 0.4, key: 2.2, keyAzimuth: 15, keyElevation: 55, headlight: false, environment: false,
  contrast: 25, temperature: -12, tint: 8, saturation: -30, vibrance: 40,
};

const outline = (z: number): Full<RegionOutline> => ({
  eye: [0, 0, z], forward: [0, 0, -1], up: [0, 1, 0],
  points: [[-0.1, -0.1], [0.12, -0.08], [0.1, 0.11], [-0.09, 0.1]],
  hidden: ['0/2'],
  view: camera(z),
});

const annotation = (id: string, layerId: string): Full<Annotation> => ({
  id,
  label: `Structure ${id}`,
  description: 'Text with **bold**, _italic_ and a [link](https://example.org).',
  category: 'Muscle',
  link: { url: 'https://example.org/more', title: 'Read more' },
  required: true,
  anchor: { meshKey: '0/1', meshName: 'Biceps', position: [0.1, 0.2, 0.3], normal: [0, 0, 1] },
  structure: { id: 'FMA:37670', name: 'Biceps brachii', latin: 'Musculus biceps brachii', kind: 'muscle', ta98: 'A04.6.02.013', group: 'Upper limb', wikipediaTitle: 'Biceps' },
  wiki: {
    title: 'Biceps', url: 'https://en.wikipedia.org/wiki/Biceps', revision: '123456', extract: 'The biceps is a muscle.', textUsed: true,
    facts: [{ label: 'Nerve', value: 'Musculocutaneous nerve' }],
    image: { assetId: `img-${id}`, src: '', width: 320, height: 240, artist: 'Someone', licence: 'CC BY-SA 4.0', licenceUrl: 'https://creativecommons.org/licenses/by-sa/4.0/', sourceUrl: 'https://commons.wikimedia.org/wiki/File:Biceps.jpg' },
    fetchedAt: t0,
  },
  region: { outlines: [outline(2), outline(-2)] },
  quizView: camera(3),
  listView: camera(5),
  layerId,
  createdAt: t0,
  updatedAt: t1,
});

const layer: Full<ModelLayer> = {
  id: 'layer-deep',
  name: 'Deep muscles',
  format: 'gltf',
  entryName: 'deep.gltf',
  assets: [
    { id: 'deep-gltf', name: 'deep.gltf', size: 4, mime: 'model/gltf+json' },
    { id: 'deep-bin', name: 'deep.bin', size: 6, mime: 'application/octet-stream' },
  ],
  stats: { totalBytes: 10, triangles: 12, vertices: 8, meshCount: 3, materialCount: 2, textureCount: 1, boundsSize: [1, 2, 3], extensionsUsed: ['KHR_materials_unlit'] },
  transform: { position: [0.01, -0.02, 0.03], rotation: [1, 92, -3], scale: 0.97 },
  hiddenMeshKeys: ['0/4'],
  meshLabels: { '0/0': 'Rotator cuff' },
};

function fullModel(): Full<ModelRecord> {
  return {
    id: 'model-arm',
    title: 'Upper limb',
    description: 'A **complete** model.',
    credit: 'Scan by the anatomy department, CC BY 4.0',
    isDemo: false,
    regionIds: ['region-upper-limb', 'region-custom'],
    systemIds: ['system-muscular'],
    format: 'glb',
    entryName: 'arm.glb',
    assets: [{ id: 'arm-glb', name: 'arm.glb', size: 5, mime: 'model/gltf-binary' }],
    thumbnailAssetId: 'arm-thumb',
    stats: { totalBytes: 5, triangles: 100, vertices: 60, meshCount: 4, materialCount: 2, textureCount: 0, boundsSize: [0.3, 0.8, 0.2], extensionsUsed: [] },
    view: { camera: camera(1.5), background: { type: 'solid', color: '#123456' }, lighting, hiddenMeshKeys: ['0/3'] },
    annotations: [annotation('ann-surface', 'surface'), annotation('ann-deep', 'layer-deep')],
    meshLabels: { '0/1': 'Biceps', '0/2': 'Triceps' },
    layers: [layer],
    surfaceName: 'Skin',
    createdAt: t0,
    updatedAt: t1,
    rev: 'rev-x',
  };
}

function fullExportConfig(selected: string[]): Full<ExportConfig> {
  return {
    title: 'Upper limb course',
    description: 'Course description',
    intro: 'Welcome **students**',
    logoAssetId: 'logo',
    accent: '#aa3366',
    features: { search: false, browseByCategory: true, annotationList: false, selfStudy: true, structureList: false, fullscreen: true },
    completion: 'open-all-and-annotations',
    minActiveMinutes: 17,
    quizAllowance: -12,
    selectedModelIds: selected,
  };
}

/** Every stored file, with distinct bytes so a mix-up is noticed. */
const files: Record<string, { name: string; mime: string; bytes: number[] }> = {
  'arm-glb': { name: 'arm.glb', mime: 'model/gltf-binary', bytes: [1, 2, 3, 4, 5] },
  'arm-thumb': { name: 'thumbnail.jpg', mime: 'image/jpeg', bytes: [9, 8, 7] },
  'deep-gltf': { name: 'deep.gltf', mime: 'model/gltf+json', bytes: [11, 12, 13, 14] },
  'deep-bin': { name: 'deep.bin', mime: 'application/octet-stream', bytes: [21, 22, 23, 24, 25, 26] },
  'img-ann-surface': { name: 'biceps.jpg', mime: 'image/jpeg', bytes: [31, 32] },
  'img-ann-deep': { name: 'biceps.jpg', mime: 'image/jpeg', bytes: [41, 42, 43] },
  logo: { name: 'logo.png', mime: 'image/png', bytes: [51, 52, 53, 54] },
};

/** The wiki image `src` is never stored (the exporter fills it in), so the stored model leaves it out. */
function storedModel(): ModelRecord {
  const m = fullModel() as ModelRecord;
  for (const a of m.annotations) if (a.wiki?.image) delete a.wiki.image.src;
  return m;
}

const freshIdb = () => ((globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory());

async function seedFullProject(store: ProjectStore): Promise<{ model: ModelRecord; project: Project }> {
  const model = storedModel();
  await store.putModels([model]);
  for (const [id, f] of Object.entries(files)) {
    await store.putAsset({ id, name: f.name, mime: f.mime, size: f.bytes.length, blob: new Blob([new Uint8Array(f.bytes)], { type: f.mime }), createdAt: t0 });
  }
  const project = await store.getProject();
  project.regions = [...project.regions, { id: 'region-custom', name: 'Shoulder girdle' }];
  project.systems = project.systems.filter((s) => s.id !== 'system-endocrine');
  project.exportConfig = fullExportConfig([model.id]);
  await store.putProject(project);
  return { model, project: await store.getProject() };
}

async function bytesOf(store: ProjectStore, id: string): Promise<number[] | undefined> {
  const a = await store.getAsset(id);
  return a ? [...new Uint8Array(await a.blob.arrayBuffer())] : undefined;
}

const withoutRev = <T extends { rev?: string }>(x: T) => ({ ...x, rev: undefined });

let store: ProjectStore;
beforeEach(async () => {
  freshIdb();
  store = await ProjectStore.open('source-db');
});

describe('a backup restored on a fresh install brings back everything', () => {
  it('replace: models, annotations, answer areas, quiz views, appearance, layers, files, categories and settings', async () => {
    const { model, project } = await seedFullProject(store);
    const backup = await createBackup(store);
    expect(backup.repairs).toEqual([]);
    expect(backup.assetCount).toBe(Object.keys(files).length);

    freshIdb(); // a new browser: nothing stored
    const fresh = await ProjectStore.open('fresh-db');
    const parsed = await parseBackup(backup.blob);
    expect(parsed.warnings).toEqual([]);
    await restoreBackup(fresh, parsed, 'replace');

    const models = await fresh.listModels();
    expect(models).toHaveLength(1);
    expect(withoutRev(models[0])).toEqual(withoutRev(model));
    expect(withoutRev(await fresh.getProject())).toEqual(withoutRev(project));
    expect((await fresh.listAssetIds()).sort()).toEqual(Object.keys(files).sort());
    for (const [id, f] of Object.entries(files)) {
      const a = (await fresh.getAsset(id))!;
      expect({ name: a.name, mime: a.mime, size: a.size }).toEqual({ name: f.name, mime: f.mime, size: f.bytes.length });
      expect(await bytesOf(fresh, id)).toEqual(f.bytes);
    }
  });

  it('add to an empty project (the default choice on a fresh install) also restores the course settings, logo and export selection', async () => {
    const { model, project } = await seedFullProject(store);
    const backup = await createBackup(store);

    freshIdb();
    const fresh = await ProjectStore.open('fresh-db');
    await restoreBackup(fresh, await parseBackup(backup.blob), 'merge');

    const [restored] = await fresh.listModels();
    const p = await fresh.getProject();
    // Same content; only ids of the model and its files are new.
    const idOf = (old: string) => {
      const all = [...restored.assets, ...restored.layers!.flatMap((l) => l.assets)];
      const i = [...model.assets, ...model.layers!.flatMap((l) => l.assets)].findIndex((a) => a.id === old);
      return all[i].id;
    };
    expect(restored.annotations).toEqual(
      model.annotations.map((a) => ({ ...a, wiki: { ...a.wiki!, image: { ...a.wiki!.image!, assetId: restored.annotations.find((r) => r.id === a.id)!.wiki!.image!.assetId } } })),
    );
    expect(restored.view).toEqual(model.view);
    expect(restored.layers!.map((l) => ({ ...l, assets: undefined }))).toEqual(model.layers!.map((l) => ({ ...l, assets: undefined })));
    expect(restored.surfaceName).toBe('Skin');
    expect(restored.meshLabels).toEqual(model.meshLabels);
    for (const old of ['arm-glb', 'deep-gltf', 'deep-bin']) expect(await bytesOf(fresh, idOf(old))).toEqual(files[old].bytes);
    expect(await bytesOf(fresh, restored.thumbnailAssetId!)).toEqual(files['arm-thumb'].bytes);
    for (const a of restored.annotations) expect(await bytesOf(fresh, a.wiki!.image!.assetId)).toEqual(files[`img-${a.id}`].bytes);

    expect(p.regions).toEqual(project.regions);
    expect(p.systems).toEqual(project.systems);
    expect({ ...p.exportConfig, logoAssetId: null, selectedModelIds: [] }).toEqual({ ...project.exportConfig, logoAssetId: null, selectedModelIds: [] });
    expect(p.exportConfig.selectedModelIds).toEqual([restored.id]);
    expect(await bytesOf(fresh, p.exportConfig.logoAssetId!)).toEqual(files.logo.bytes);
  });

  it('add to a project that already has models keeps its own course settings', async () => {
    await seedFullProject(store);
    const backup = await createBackup(store);

    freshIdb();
    const other = await ProjectStore.open('other-db');
    const { model: mine } = await seedFullProject(other);
    const before = await other.getProject();
    before.exportConfig = { ...before.exportConfig, title: 'My other course', logoAssetId: null };
    await other.putProject(before);
    await restoreBackup(other, await parseBackup(backup.blob), 'merge');

    const after = await other.getProject();
    expect(after.exportConfig.title).toBe('My other course');
    expect(after.exportConfig.logoAssetId).toBeNull();
    expect(after.exportConfig.selectedModelIds).toEqual([mine.id]);
    expect(await other.listModels()).toHaveLength(2);
  });

  it('keeps the library order of the models when adding them from a backup', async () => {
    const titles = ['First', 'Second', 'Third', 'Fourth'];
    for (const [i, title] of titles.entries()) {
      const m = { ...storedModel(), id: `m-${9 - i}`, title, annotations: [], layers: [], createdAt: `2026-01-0${i + 1}T00:00:00.000Z` };
      await store.putModels([m]);
    }
    for (const [id, f] of Object.entries(files)) {
      await store.putAsset({ id, name: f.name, mime: f.mime, size: f.bytes.length, blob: new Blob([new Uint8Array(f.bytes)]), createdAt: t0 });
    }
    const backup = await createBackup(store);
    freshIdb();
    const fresh = await ProjectStore.open('fresh-db');
    await restoreBackup(fresh, await parseBackup(backup.blob), 'merge');
    expect((await fresh.listModels()).map((m) => m.title)).toEqual(titles);
  });
});
