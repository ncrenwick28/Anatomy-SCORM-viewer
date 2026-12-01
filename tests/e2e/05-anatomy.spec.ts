import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { prepareRoot, serveDirectory } from '../../scripts/serve-package';
import { readZip } from '../../src/shared/zip';
import { makePng } from '../fixtures/makeModels';
import { buildViaUi, card, gotoApp, loadDemo, openModel, waitSaved } from './helpers';

/**
 * Annotation autocomplete from the offline anatomy database, background Wikipedia enrichment (mocked: tests never
 * contact Wikipedia), and the result inside an exported package.
 */

const HEART = 'Heart (schematic demonstration)';
const EXTRACT = 'The left ventricle is one of four chambers of the heart. It pumps oxygenated blood to the body.';
const INFOBOX =
  '<div class="mw-parser-output"><table class="infobox"><tbody><tr><th colspan="2" class="infobox-above">Ventricle</th></tr>' +
  '<tr><th colspan="2" class="infobox-header">Details</th></tr>' +
  '<tr><th scope="row" class="infobox-label"><a href="/wiki/Artery">Artery</a></th><td class="infobox-data">Coronary arteries<sup class="reference">[1]</sup></td></tr>' +
  '<tr><th scope="row" class="infobox-label">Nerve</th><td class="infobox-data">Cardiac plexus</td></tr>' +
  '<tr><th colspan="2" class="infobox-header">Identifiers</th></tr>' +
  '<tr><th scope="row" class="infobox-label">Latin</th><td class="infobox-data"><i>ventriculus cordis</i></td></tr></tbody></table><p>Lead</p></div>';
const IMAGE = makePng(32, 24, [190, 40, 40]);

let wikiCalls: string[] = [];
let wikiDown = false;

async function mockWikipedia(page: Page) {
  wikiCalls = [];
  await page.route(/^https:\/\/en\.wikipedia\.org\//, async (route) => {
    const url = route.request().url();
    wikiCalls.push(url);
    if (wikiDown) return route.fulfill({ status: 503, body: 'busy' });
    if (url.includes('/api/rest_v1/page/summary/')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          type: 'standard',
          title: 'Ventricle (heart)',
          extract: EXTRACT,
          revision: '42',
          content_urls: { desktop: { page: 'https://en.wikipedia.org/wiki/Ventricle_(heart)' } },
          originalimage: { source: 'https://upload.wikimedia.org/wikipedia/commons/a/ab/Heart_diagram.png', width: 32, height: 24 },
        }),
      });
    }
    if (url.includes('action=parse')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ parse: { title: 'Ventricle (heart)', text: INFOBOX } }),
      });
    }
    if (url.includes('/w/api.php')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({
          query: { pages: [{ title: 'File:Heart_diagram.png', imageinfo: [{ thumburl: 'https://upload.wikimedia.org/wikipedia/commons/thumb/a/ab/Heart_diagram.png/640px-Heart_diagram.png', thumbwidth: 32, thumbheight: 24, descriptionurl: 'https://commons.wikimedia.org/wiki/File:Heart_diagram.png', extmetadata: { LicenseShortName: { value: 'CC BY-SA 3.0' }, LicenseUrl: { value: 'https://creativecommons.org/licenses/by-sa/3.0' }, Artist: { value: '<a href="//commons.wikimedia.org/wiki/User:Example">Example Artist</a>' } } }] }] },
        }),
      });
    }
    return route.fulfill({ status: 404, body: '{}' });
  });
  await page.route(/^https:\/\/upload\.wikimedia\.org\//, (route) => {
    wikiCalls.push(route.request().url());
    return route.fulfill({ status: 200, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: Buffer.from(IMAGE) });
  });
}

async function storedAnnotations(page: Page) {
  return page.evaluate(async (title) => {
    const db = await new Promise<IDBDatabase>((res) => { const r = indexedDB.open('anatomy-scorm-studio'); r.onsuccess = () => res(r.result); });
    const all = await new Promise<{ title: string; annotations: { label: string; description: string; category: string; structure?: { id: string; latin: string } | null; wiki?: { title: string; textUsed: boolean; image: { assetId: string; artist: string } | null } | null }[] }[]>((res) => { const r = db.transaction('models').objectStore('models').getAll(); r.onsuccess = () => res(r.result); });
    return all.find((m) => m.title === title)!.annotations;
  }, HEART);
}

test.describe.serial('anatomy database autocomplete and Wikipedia descriptions', () => {
  let page: Page;
  test.beforeAll(async ({ browser }) => {
    page = await (await browser.newContext({ acceptDownloads: true })).newPage();
    await mockWikipedia(page);
    await gotoApp(page);
    await loadDemo(page);
  });

  test('9. typing a label suggests structures; picking one links it and adds the Wikipedia summary and image', async () => {
    await openModel(page, HEART);
    await page.getByTestId('add-at-centre').click();
    const label = page.getByTestId('annotation-label');
    await label.fill('left ventr');
    const list = page.getByTestId('structure-suggestions');
    await expect(list).toBeVisible();
    await expect(list.getByRole('option').first()).toBeVisible();
    await expect(label).toHaveAttribute('aria-expanded', 'true');
    // Keyboard: arrow to "Left ventricle" and press Enter
    const options = await list.getByRole('option').allTextContents();
    const i = options.findIndex((t) => /^Left ventricle/.test(t));
    expect(i, `options: ${options.join(' | ')}`).toBeGreaterThanOrEqual(0);
    for (let k = 0; k <= i; k++) await label.press('ArrowDown');
    await expect(label).toHaveAttribute('aria-activedescendant', /.+/);
    await label.press('Enter');
    await expect(list).toBeHidden();
    await expect(label).toHaveValue('Left ventricle');

    const linkedBox = page.getByTestId('linked-structure');
    await expect(linkedBox).toContainText('Ventriculus cordis sinister');
    // Background fetch fills the empty description, shows the image and the credits
    await expect(page.getByTestId('annotation-description')).toHaveValue(EXTRACT);
    const preview = page.locator('.ann-edit__preview');
    await expect(preview.getByTestId('wiki-figure')).toContainText('Example Artist');
    await expect(preview.getByTestId('wiki-figure')).toContainText('CC BY-SA 3.0');
    await expect.poll(() => preview.locator('.wiki-figure img').evaluate((i: HTMLImageElement) => (i.complete ? i.naturalWidth : 0))).toBe(32);
    await expect(preview.getByTestId('wiki-credit')).toContainText('Ventricle (heart)');
    await expect(preview.getByTestId('wiki-credit')).toContainText('CC BY-SA 4.0');
    await expect(preview.getByTestId('structure-names')).toContainText('Ventriculus cordis sinister');
    // Info box details below the description (identifiers and reference marks left out)
    await expect(preview.getByTestId('wiki-facts')).toContainText('Artery');
    await expect(preview.getByTestId('wiki-facts')).toContainText('Coronary arteries');
    await expect(preview.getByTestId('wiki-facts')).toContainText('Cardiac plexus');
    await expect(preview.getByTestId('wiki-facts')).not.toContainText('[1]');
    await expect(preview.getByTestId('wiki-facts')).not.toContainText('Latin');

    await waitSaved(page);
    const anns = await storedAnnotations(page);
    const a = anns[anns.length - 1];
    expect(a.label).toBe('Left ventricle');
    expect(a.structure?.id).toMatch(/^FMA:/);
    expect(a.structure?.latin).toBe('Ventriculus cordis sinister');
    expect(a.wiki?.textUsed).toBe(true);
    expect(a.wiki?.image?.artist).toBe('Example Artist');
    expect(a.description).toBe(EXTRACT);
    expect((a.wiki as unknown as { facts: { label: string; value: string }[] }).facts).toEqual([
      { label: 'Artery', value: 'Coronary arteries' },
      { label: 'Nerve', value: 'Cardiac plexus' },
    ]);
  });

  test('10. a second pick of the same structure uses the cache; a Wikipedia outage never blocks saving', async () => {
    const before = wikiCalls.length;
    await page.getByTestId('add-at-centre').click();
    const label = page.getByTestId('annotation-label');
    await label.fill('Left ventricle');
    await page.getByTestId('structure-suggestions').getByRole('option').filter({ hasText: /^Left ventricle/ }).first().click();
    await expect(page.getByTestId('annotation-description')).toHaveValue(EXTRACT);
    expect(wikiCalls.length).toBe(before); // served from the per-browser cache

    // Wikipedia down: the link is saved at once, the error offers a retry
    wikiDown = true;
    await page.getByTestId('add-at-centre').click();
    await label.fill('right atrium');
    await page.getByTestId('structure-suggestions').getByRole('option').filter({ hasText: /^Right atrium/ }).first().click();
    await expect(label).toHaveValue('Right atrium');
    await waitSaved(page);
    let anns = await storedAnnotations(page);
    expect(anns[anns.length - 1].structure?.latin).toMatch(/Atrium/i);
    await expect(page.getByTestId('linked-structure').getByRole('alert')).toContainText('The structure link is saved', { timeout: 30_000 });
    wikiDown = false;
    await page.getByTestId('linked-structure').getByRole('button', { name: 'Try again' }).click();
    await expect(page.getByTestId('annotation-description')).toHaveValue(EXTRACT);

    // Unlinking clears the Wikipedia text it added, but keeps the label
    await page.getByTestId('structure-unlink').click();
    await expect(page.getByTestId('linked-structure')).toBeHidden();
    await expect(page.getByTestId('annotation-description')).toHaveValue('');
    await expect(label).toHaveValue('Right atrium');
    await waitSaved(page);
    anns = await storedAnnotations(page);
    expect(anns[anns.length - 1].structure ?? null).toBeNull();
  });

  test('11. the exported package carries the image, Latin name and credits, and never contacts Wikipedia', async () => {
    await page.goto('/#/');
    const box = card(page, HEART).getByTestId('select-model');
    if (!(await box.isChecked())) await box.check();
    const zipPath = await buildViaUi(page, 'anatomy-wiki.zip');
    const files = await readZip(new Blob([readFileSync(zipPath)]), { maxTotalBytes: 1e9, maxEntries: 5000 });
    const images = [...files.keys()].filter((k) => k.startsWith('images/'));
    expect(images.length).toBeGreaterThanOrEqual(2);
    const root = await prepareRoot(zipPath);
    const server = await serveDirectory(root, 0);
    try {
      const student = await page.context().newPage();
      const external: string[] = [];
      student.on('request', (r) => {
        const u = r.url();
        if (!u.startsWith(`http://127.0.0.1:${server.port}`) && !u.startsWith('blob:') && !u.startsWith('data:')) external.push(u);
      });
      await student.goto(`http://127.0.0.1:${server.port}/index.html`);
      await student.locator('.pl-card', { hasText: 'Heart' }).click();
      await expect(student.locator('.pl-stage .vp__controls')).toBeVisible({ timeout: 60_000 });
      await student.getByRole('tab', { name: /Annotations/ }).click();
      await student.locator('.ann-item', { hasText: 'Left ventricle' }).last().click();
      const detail = student.getByTestId('annotation-detail');
      await expect(detail.getByTestId('structure-names')).toContainText('Ventriculus cordis sinister');
      await expect(detail).toContainText('pumps oxygenated blood');
      await expect(detail.getByTestId('wiki-facts')).toContainText('Cardiac plexus');
      await expect.poll(() => detail.locator('.wiki-figure img').evaluate((i: HTMLImageElement) => (i.complete ? i.naturalWidth : 0))).toBe(32);
      await expect(detail.getByTestId('wiki-credit')).toContainText('CC BY-SA 4.0');
      await expect(detail.getByRole('link', { name: /Read more on Wikipedia/ })).toHaveAttribute('href', 'https://en.wikipedia.org/wiki/Ventricle_(heart)');
      // The card scrolls as a whole and can take the whole panel (Nick's report: the text was cut off)
      const card = student.locator('.pl-ann-detail .ann-detail');
      expect(await card.evaluate((e) => e.clientHeight)).toBeGreaterThan(250);
      await student.getByTestId('detail-expand').click();
      await expect(student.locator('.pl-ann-scroll')).toHaveCount(0);
      await expect(detail.getByTestId('wiki-credit')).toBeInViewport();
      await student.getByTestId('detail-expand').click();
      await expect(student.locator('.pl-ann-scroll')).toHaveCount(1);
      // Latin names are searchable
      await student.getByLabel('Search annotations').fill('ventriculus');
      await expect(student.locator('.ann-item', { hasText: 'Left ventricle' }).first()).toBeVisible();
      expect(external).toEqual([]);
      await student.close();
    } finally {
      await server.close();
    }
  });
});
