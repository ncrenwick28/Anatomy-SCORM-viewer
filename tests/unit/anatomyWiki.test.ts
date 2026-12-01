import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { buildScormPackage, type AssetData } from '../../src/export/buildPackage';
import { buildPreviewContent } from '../../src/export/previewContent';
import { commonsFileFromUrl, fetchFacts, fetchImage, parseInfoboxFacts, fetchSummary, isFreeLicence, NoArticleError, stripHtml, TemporaryFetchError, withRetries, type FetchLike } from '../../src/shared/anatomy/wikipedia';
import { CONTENT_GLOBAL, type PackageContent } from '../../src/shared/content';
import { repairBackupJson } from '../../src/shared/repair';
import { backupSchema } from '../../src/shared/schema';
import { DEFAULT_REGIONS, DEFAULT_SYSTEMS, defaultExportConfig, modelAssetIds, type Annotation, type ModelRecord } from '../../src/shared/types';
import { readZip } from '../../src/shared/zip';
import { ProjectStore } from '../../src/storage/ProjectStore';
import { createBackup, parseBackup, restoreBackup } from '../../src/storage/backup';
import { sampleModel } from '../fixtures/makeModels';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const SUMMARY = {
  type: 'standard',
  title: 'Radial artery',
  extract: 'In human anatomy, the radial artery is the main artery of the lateral aspect of the forearm.',
  revision: '1234567',
  content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Radial_artery' } },
  originalimage: { source: 'https://upload.wikimedia.org/wikipedia/commons/2/2b/Gray525.png', width: 500, height: 800 },
};
const IMAGEINFO = {
  query: {
    pages: [
      {
        title: 'File:Gray525.png',
        imageinfo: [
          {
            thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/2/2b/Gray525.png/640px-Gray525.png',
            thumbwidth: 640,
            thumbheight: 1024,
            descriptionurl: 'https://commons.wikimedia.org/wiki/File:Gray525.png',
            extmetadata: { LicenseShortName: { value: 'Public domain' }, Artist: { value: '<a href="//x">Henry Vandyke Carter</a>' } },
          },
        ],
      },
    ],
  },
};

describe('Wikipedia fetching', () => {
  it('reads a page summary and the Commons file of its lead image', async () => {
    const urls: string[] = [];
    const f: FetchLike = async (url) => (urls.push(url), json(SUMMARY));
    const s = await fetchSummary(f, 'Radial artery');
    expect(urls[0]).toBe('https://en.wikipedia.org/api/rest_v1/page/summary/Radial_artery?redirect=true');
    expect(s).toEqual({ title: 'Radial artery', url: 'https://en.wikipedia.org/wiki/Radial_artery', revision: '1234567', extract: SUMMARY.extract, imageFile: 'Gray525.png', thumbnail: null });
  });

  it('treats missing articles and disambiguation pages as "no article", and server errors as temporary', async () => {
    await expect(fetchSummary(async () => json({ type: 'not_found' }, 404), 'X')).rejects.toBeInstanceOf(NoArticleError);
    await expect(fetchSummary(async () => json({ ...SUMMARY, type: 'disambiguation' }), 'X')).rejects.toBeInstanceOf(NoArticleError);
    await expect(fetchSummary(async () => json({}, 503), 'X')).rejects.toBeInstanceOf(TemporaryFetchError);
    await expect(fetchSummary(async () => { throw new TypeError('Failed to fetch'); }, 'X')).rejects.toBeInstanceOf(TemporaryFetchError);
  });

  it('retries temporary failures with backoff, but not missing articles', async () => {
    let calls = 0;
    const ok = await withRetries(async () => {
      if (++calls < 3) throw new TemporaryFetchError('busy');
      return 'done';
    }, [1, 1]);
    expect(ok).toBe('done');
    calls = 0;
    await expect(withRetries(async () => { calls++; throw new NoArticleError('none'); }, [1, 1])).rejects.toBeInstanceOf(NoArticleError);
    expect(calls).toBe(1);
  });

  it('accepts only images hosted on Commons', () => {
    expect(commonsFileFromUrl('https://upload.wikimedia.org/wikipedia/commons/thumb/2/2b/Gray%20525.png/330px-Gray525.png')).toBe('Gray 525.png');
    expect(commonsFileFromUrl('https://upload.wikimedia.org/wikipedia/en/2/2b/NonFree.jpg')).toBe('');
    expect(commonsFileFromUrl('https://example.org/x.png')).toBe('');
  });

  it('accepts free licences and refuses non-free, NC and ND ones', () => {
    const lic = (v: string) => ({ LicenseShortName: { value: v } });
    for (const ok of ['Public domain', 'CC BY-SA 4.0', 'CC BY 3.0', 'CC0', 'GFDL']) expect(isFreeLicence(lic(ok)), ok).toBe(true);
    for (const bad of ['CC BY-NC-SA 4.0', 'CC BY-ND 2.0', 'Fair use', '']) expect(isFreeLicence(lic(bad)), bad).toBe(false);
    expect(isFreeLicence({ ...lic('CC BY 4.0'), NonFree: { value: 'true' } })).toBe(false);
  });

  it('downloads a scaled image with its author and licence', async () => {
    const f: FetchLike = async (url) =>
      url.startsWith('https://upload.wikimedia.org/') ? new Response(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' })) : json(IMAGEINFO);
    const img = await fetchImage(f, 'Gray525.png');
    expect(img).toMatchObject({ mime: 'image/png', width: 640, height: 1024, artist: 'Henry Vandyke Carter', licence: 'Public domain', sourceUrl: 'https://commons.wikimedia.org/wiki/File:Gray525.png' });
    expect(img!.blob.size).toBe(4);
  });

  it('handles the current API shape: tracking query strings, thumb host, and an unscaled large GIF', async () => {
    const real = {
      ...SUMMARY,
      thumbnail: { source: 'https://thumb.wikimedia.org/wikipedia/commons/thumb/1/12/CG_Heart.gif/330px-CG_Heart.gif?utm_source=en.wikipedia.org', width: 330, height: 248 },
      originalimage: { source: 'https://upload.wikimedia.org/wikipedia/commons/1/12/CG_Heart.gif?utm_source=en.wikipedia.org', width: 800, height: 600 },
    };
    const s = await fetchSummary(async () => json(real), 'Ventricle (heart)');
    expect(s.imageFile).toBe('CG_Heart.gif');
    expect(s.thumbnail?.width).toBe(330);
    const info = structuredClone(IMAGEINFO);
    info.query.pages[0].imageinfo[0].thumburl = 'https://upload.wikimedia.org/wikipedia/commons/1/12/CG_Heart.gif?utm_content=thumbnail_unscaled';
    const got: string[] = [];
    const f: FetchLike = async (url) => {
      got.push(url);
      if (url.includes('api.php')) return json(info);
      const size = url.includes('upload.') ? 3_400_000 : 1000; // the unscaled GIF is too big; the 330px thumbnail is fine
      return new Response(new Blob([new Uint8Array(size)], { type: 'image/gif' }));
    };
    const img = await fetchImage(f, s.imageFile, s.thumbnail);
    expect(got.slice(1).map((u) => new URL(u).hostname)).toEqual(['upload.wikimedia.org', 'thumb.wikimedia.org']);
    expect(img).toMatchObject({ mime: 'image/gif', width: 330, height: 248 });
  });

  it('skips images that are not freely licensed', async () => {
    const nc = structuredClone(IMAGEINFO);
    nc.query.pages[0].imageinfo[0].extmetadata.LicenseShortName.value = 'CC BY-NC 4.0';
    expect(await fetchImage(async () => json(nc), 'Gray525.png')).toBeNull();
  });

  it('reads the info box details of a nerve and a muscle, leaving out identifiers, images and reference marks', () => {
    const nerve =
      '<div class="mw-parser-output"><table class="infobox"><tbody><tr><th colspan="2" class="infobox-above">Axillary nerve</th></tr>' +
      '<tr><td colspan="2" class="infobox-image"><img src="//thumb.wikimedia.org/x.png"><div class="infobox-caption">Brachial plexus.</div></td></tr>' +
      '<tr><th colspan="2" class="infobox-header" style="background-color: #efefef;">Details</th></tr>' +
      '<tr><th scope="row" class="infobox-label" style="padding-right:0.25em">From</th><td class="infobox-data"><a href="/wiki/Posterior_cord" title="Posterior cord">Posterior cord</a> (C5, C6)</td></tr>' +
      '<tr><th scope="row" class="infobox-label">Innervates</th><td class="infobox-data"><a href="/wiki/Deltoid_muscle">Deltoid</a>, <a href="/wiki/Teres_minor" class="mw-redirect">teres minor</a></td></tr>' +
      '<tr><th colspan="2" class="infobox-header">Identifiers</th></tr>' +
      '<tr><th scope="row" class="infobox-label"><a href="/wiki/Latin">Latin</a></th><td class="infobox-data"><i>nervus axillaris</i></td></tr>' +
      '<tr><th scope="row" class="infobox-label">TA98</th><td class="infobox-data">A14.2.03.059</td></tr>' +
      '<tr><td colspan="2" class="infobox-below">Anatomical terms of neuroanatomy <small>&#91;<a href="x">edit on Wikidata</a>]</small></td></tr></tbody></table><p>The axillary nerve…</p></div>';
    expect(parseInfoboxFacts(nerve)).toEqual([
      { label: 'From', value: 'Posterior cord (C5, C6)' },
      { label: 'Innervates', value: 'Deltoid, teres minor' },
    ]);
    const muscle =
      '<table class="infobox"><tbody><tr><th colspan="2" class="infobox-header">Details</th></tr>' +
      '<tr><th scope="row" class="infobox-label"><a href="/wiki/x">Origin</a></th><td class="infobox-data">The anterior border of the <a>clavicle</a>, <a>acromion</a><sup id="cite_ref-1" class="reference"><a href="#cite_note-1">&#91;1&#93;</a></sup></td></tr>' +
      '<tr><th scope="row" class="infobox-label">Insertion</th><td class="infobox-data">Deltoid tuberosity of humerus</td></tr>' +
      '<tr><th scope="row" class="infobox-label">Artery</th><td class="infobox-data">Thoracoacromial artery,<br>posterior humeral circumflex artery</td></tr>' +
      '<tr><th scope="row" class="infobox-label">Nerve</th><td class="infobox-data">Axillary nerve</td></tr>' +
      '<tr><th scope="row" class="infobox-label">Actions</th><td class="infobox-data"><ul><li>Shoulder abduction</li><li>flexion</li></ul></td></tr>' +
      '</tbody></table>';
    expect(parseInfoboxFacts(muscle)).toEqual([
      { label: 'Origin', value: 'The anterior border of the clavicle, acromion' },
      { label: 'Insertion', value: 'Deltoid tuberosity of humerus' },
      { label: 'Artery', value: 'Thoracoacromial artery; posterior humeral circumflex artery' },
      { label: 'Nerve', value: 'Axillary nerve' },
      { label: 'Actions', value: 'Shoulder abduction; flexion' },
    ]);
    expect(parseInfoboxFacts('<p>No info box here</p>')).toEqual([]);
    // List separators after headings or full stops stay readable (Radial artery, Pectoralis major)
    const lists = '<table class="infobox"><tr><th class="infobox-label">Branches</th><td class="infobox-data">In the forearm:<br><a>Radial recurrent artery</a><br>Palmar branch</td></tr><tr><th class="infobox-label">Origin</th><td class="infobox-data">Clavicular head: the clavicle.<br>Sternocostal head: the sternum</td></tr></table>';
    expect(parseInfoboxFacts(lists)).toEqual([
      { label: 'Branches', value: 'In the forearm: Radial recurrent artery; Palmar branch' },
      { label: 'Origin', value: 'Clavicular head: the clavicle; Sternocostal head: the sternum' },
    ]);
  });

  it('fetches only the lead section for the details', async () => {
    const urls: string[] = [];
    const facts = await fetchFacts(async (u) => (urls.push(u), json({ parse: { text: '<table class="infobox"><tr><th class="infobox-label">Nerve</th><td class="infobox-data">Axillary nerve</td></tr></table>' } })), 'Deltoid muscle');
    expect(facts).toEqual([{ label: 'Nerve', value: 'Axillary nerve' }]);
    const q = new URL(urls[0]).searchParams;
    expect([q.get('action'), q.get('page'), q.get('section'), q.get('origin')]).toEqual(['parse', 'Deltoid muscle', '0', '*']);
  });

  it('turns HTML credits into plain text', () => {
    expect(stripHtml('<a href="x">Henry &amp; <b>Carter</b></a>')).toBe('Henry & Carter');
  });
});

const linked: Partial<Annotation> = {
  structure: { id: 'FMA:22730', name: 'Radial artery', latin: 'Arteria radialis', kind: 'artery', ta98: 'A12.2.09.020', group: 'Cardiovascular system', wikipediaTitle: 'Radial artery' },
  wiki: {
    title: 'Radial artery',
    url: 'https://en.wikipedia.org/wiki/Radial_artery',
    revision: '1234567',
    extract: SUMMARY.extract,
    textUsed: true,
    image: { assetId: 'img-1', width: 640, height: 1024, artist: 'Henry Vandyke Carter', licence: 'Public domain', licenceUrl: '', sourceUrl: 'https://commons.wikimedia.org/wiki/File:Gray525.png' },
    fetchedAt: '2026-12-01T00:00:00.000Z',
  },
};

function linkedModel(id = 'm1'): ModelRecord {
  const base = sampleModel({ id, assets: [{ id: `${id}-glb`, name: 'sample.glb', size: 5, mime: 'model/gltf-binary' }], thumbnailAssetId: `${id}-thumb` });
  return { ...base, annotations: [{ ...base.annotations[0], ...linked, description: SUMMARY.extract }] };
}

describe('linked structures in projects and packages', () => {
  it('counts annotation images among a model’s assets', () => {
    expect(modelAssetIds(linkedModel())).toEqual(['m1-glb', 'm1-thumb', 'img-1']);
  });

  it('validates linked annotations and drops unusable Wikipedia data rather than the annotation', () => {
    const m = linkedModel();
    const ok = backupSchema.shape.models.element.safeParse(m);
    expect(ok.success).toBe(true);
    expect(ok.success && ok.data.annotations[0].structure?.latin).toBe('Arteria radialis');
    const bad = structuredClone(m) as unknown as { annotations: { wiki: { url: string } | null }[] };
    bad.annotations[0].wiki!.url = 'javascript:alert(1)';
    repairBackupJson({ models: [bad] });
    expect(bad.annotations[0].wiki).toBeNull();
  });

  it('puts the image inside the package and points the annotation at it', async () => {
    const m = linkedModel();
    const store: Record<string, AssetData> = {
      'm1-glb': { name: 'sample.glb', blob: new Uint8Array([1, 2, 3, 4, 5]), mime: 'model/gltf-binary' },
      'm1-thumb': { name: 'thumb.jpg', blob: new Uint8Array([1]), mime: 'image/jpeg' },
      'img-1': { name: 'wikipedia-image.png', blob: new Uint8Array([137, 80, 78, 71]), mime: 'image/png' },
    };
    const config = { ...defaultExportConfig(), selectedModelIds: [m.id] };
    const built = await buildScormPackage({ config, regions: DEFAULT_REGIONS, systems: DEFAULT_SYSTEMS, models: [m], readAsset: async (id) => store[id], player: { js: new Uint8Array([1]), css: new Uint8Array([1]) } });
    const files = await readZip(built.blob, { maxTotalBytes: 1e9, maxEntries: 1000 });
    const a = built.content.models[0].annotations[0];
    expect(a.structure?.id).toBe('FMA:22730');
    expect(a.wiki?.image?.src).toMatch(/^images\/.+\.png$/);
    expect(files.get(a.wiki!.image!.src!)).toEqual(new Uint8Array([137, 80, 78, 71]));
    expect(built.manifestXml).toContain(`href="${a.wiki!.image!.src}"`);
    const js = new TextDecoder().decode(files.get('data/content.js')!);
    const content = JSON.parse(js.slice(`window.${CONTENT_GLOBAL}=`.length, -2)) as PackageContent;
    expect(content.models[0].annotations[0].wiki?.title).toBe('Radial artery');
    // A missing image is left out instead of failing the export.
    delete store['img-1'];
    const again = await buildScormPackage({ config, regions: DEFAULT_REGIONS, systems: DEFAULT_SYSTEMS, models: [m], readAsset: async (id) => store[id], player: { js: new Uint8Array([1]), css: new Uint8Array([1]) } });
    expect(again.content.models[0].annotations[0].wiki?.image).toBeNull();
    expect(again.content.models[0].annotations[0].wiki?.extract).toBe(SUMMARY.extract);
  });

  it('previews images from browser storage', () => {
    const c = buildPreviewContent(defaultExportConfig(), DEFAULT_REGIONS, DEFAULT_SYSTEMS, [linkedModel()]);
    expect(c.models[0].annotations[0].wiki?.image?.src).toBe('asset:img-1');
  });

  it('backs up, restores and merges annotation images; deleting the model removes them', async () => {
    (globalThis as unknown as { indexedDB: IDBFactory }).indexedDB = new IDBFactory();
    const store = await ProjectStore.open('wiki-db');
    const m = linkedModel();
    await store.putModels([m]);
    await store.putAsset({ id: 'm1-glb', name: 'sample.glb', mime: 'model/gltf-binary', size: 5, blob: new Blob([new Uint8Array([1, 2, 3, 4, 5])]), createdAt: 'x' });
    await store.putAsset({ id: 'm1-thumb', name: 'thumb.jpg', mime: 'image/jpeg', size: 1, blob: new Blob([new Uint8Array([1])]), createdAt: 'x' });
    await store.putAsset({ id: 'img-1', name: 'wikipedia-image.png', mime: 'image/png', size: 4, blob: new Blob([new Uint8Array([137, 80, 78, 71])]), createdAt: 'x' });
    // Not an orphan: the sweep keeps it.
    expect(await store.sweepOrphanAssets(-1)).toBe(0);

    const backup = await createBackup(store);
    expect(backup.assetCount).toBe(3);
    const parsed = await parseBackup(backup.blob);
    expect(parsed.warnings).toEqual([]);
    await restoreBackup(store, parsed, 'merge');
    const copy = (await store.listModels()).find((x) => x.id !== 'm1')!;
    const imageId = copy.annotations[0].wiki!.image!.assetId;
    expect(imageId).not.toBe('img-1');
    expect((await store.getAsset(imageId))?.size).toBe(4);
    expect(copy.annotations[0].structure).toEqual(m.annotations[0].structure);

    await store.deleteModel('m1');
    expect(await store.getAsset('img-1')).toBeUndefined();
    expect(await store.getAsset(imageId)).toBeDefined();
  });
});
