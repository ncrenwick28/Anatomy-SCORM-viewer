/**
 * Fetches a short Wikipedia description and a freely licensed lead image for a structure.
 *
 * Uses the REST `page/summary` endpoint for the text (lead paragraph, revision id, thumbnail) and the action API
 * `imageinfo` for the image's licence and author. Requests are plain CORS GETs with no custom headers, so the
 * browser sends no preflight. Only images hosted on Wikimedia Commons under a free licence are accepted.
 */

export const WIKIPEDIA_HOST = 'https://en.wikipedia.org';
/** Width of the stored image. */
export const IMAGE_WIDTH = 640;
/** Larger images are not stored (they would bloat every package); the smaller page thumbnail is tried instead. */
export const MAX_IMAGE_BYTES = 1.5 * 1024 * 1024;
const IMAGE_HOST = /^https:\/\/(upload|thumb)\.wikimedia\.org\//;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface WikiSummary {
  title: string;
  url: string;
  revision: string;
  extract: string;
  /** Commons file name of the lead image ("Gray490.png"), or '' when none is usable. */
  imageFile: string;
  /** The page's own small thumbnail of that image, used when the scaled copy is too large (e.g. animated GIFs). */
  thumbnail: { url: string; width: number; height: number } | null;
}

export interface WikiImageData {
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  artist: string;
  licence: string;
  licenceUrl: string;
  sourceUrl: string;
}

/** The article does not exist or is not a normal article (e.g. a disambiguation page). Do not retry soon. */
export class NoArticleError extends Error {}
/** A temporary failure (network, rate limit, server error). Worth retrying later. */
export class TemporaryFetchError extends Error {}

export function articleUrl(title: string): string {
  return `${WIKIPEDIA_HOST}/wiki/${encodeURIComponent(title.replace(/ /g, '_'))}`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Retries temporary failures with exponential backoff (1 s, 3 s by default). */
export async function withRetries<T>(call: () => Promise<T>, delays: number[] = [1000, 3000]): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (!(err instanceof TemporaryFetchError) || attempt >= delays.length) throw err;
      await sleep(delays[attempt]);
    }
  }
}

async function getJson(fetchFn: FetchLike, url: string): Promise<{ status: number; body: unknown }> {
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { Accept: 'application/json' }, credentials: 'omit' });
  } catch (err) {
    throw new TemporaryFetchError(`Wikipedia could not be reached (${(err as Error).message || 'network error'}).`);
  }
  if (res.status === 429 || res.status >= 500) throw new TemporaryFetchError(`Wikipedia is busy (HTTP ${res.status}).`);
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    if (res.ok) throw new TemporaryFetchError('Wikipedia sent an unreadable answer.');
  }
  return { status: res.status, body };
}

/** Commons file name from an upload.wikimedia.org URL, or '' when the file is not on Commons (e.g. non-free). */
export function commonsFileFromUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return '';
  }
  if (u.hostname !== 'upload.wikimedia.org' && u.hostname !== 'thumb.wikimedia.org') return '';
  const parts = u.pathname.split('/').filter(Boolean);
  // /wikipedia/commons/a/ab/File.jpg  or  /wikipedia/commons/thumb/a/ab/File.jpg/330px-File.jpg
  if (parts[0] !== 'wikipedia' || parts[1] !== 'commons') return '';
  const name = parts[2] === 'thumb' ? parts[5] : parts[4];
  return name ? decodeURIComponent(name) : '';
}

export async function fetchSummary(fetchFn: FetchLike, title: string): Promise<WikiSummary> {
  const { status, body } = await getJson(fetchFn, `${WIKIPEDIA_HOST}/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/ /g, '_'))}?redirect=true`);
  const b = (body ?? {}) as Record<string, any>;
  if (status === 404) throw new NoArticleError(`Wikipedia has no article called “${title}”.`);
  if (status < 200 || status >= 300) throw new TemporaryFetchError(`Wikipedia answered HTTP ${status}.`);
  if (b.type && b.type !== 'standard') throw new NoArticleError(`“${title}” is not a single Wikipedia article (${String(b.type)}).`);
  const extract = typeof b.extract === 'string' ? b.extract.trim() : '';
  if (!extract) throw new NoArticleError(`The Wikipedia article “${title}” has no summary.`);
  const pageTitle = typeof b.title === 'string' && b.title ? b.title : title;
  const url = typeof b.content_urls?.desktop?.page === 'string' && /^https:\/\//.test(b.content_urls.desktop.page) ? b.content_urls.desktop.page : articleUrl(pageTitle);
  const imageSource = b.originalimage?.source ?? b.thumbnail?.source ?? '';
  const imageFile = typeof imageSource === 'string' ? commonsFileFromUrl(imageSource) : '';
  const thumb = b.thumbnail;
  const thumbnail =
    imageFile && typeof thumb?.source === 'string' && IMAGE_HOST.test(thumb.source) && commonsFileFromUrl(thumb.source) === imageFile
      ? { url: thumb.source, width: Number(thumb.width) || 0, height: Number(thumb.height) || 0 }
      : null;
  return { title: pageTitle, url, revision: String(b.revision ?? ''), extract, imageFile, thumbnail };
}

/** Plain text of a small HTML fragment (Commons "Artist" metadata). */
export function stripHtml(html: string): string {
  let text = String(html ?? '');
  if (typeof DOMParser !== 'undefined') {
    text = new DOMParser().parseFromString(text, 'text/html').body.textContent ?? '';
  } else {
    text = text
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#0?39;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
  }
  return text.replace(/\s+/g, ' ').trim();
}

type Metadata = Record<string, { value?: unknown } | undefined>;

function metaValue(meta: Metadata, key: string): string {
  return stripHtml(String(meta[key]?.value ?? ''));
}

/** True for public domain, CC0, CC BY, CC BY-SA and GFDL; never for non-commercial, no-derivatives or non-free files. */
export function isFreeLicence(meta: Metadata): boolean {
  if (['true', '1', 'yes'].includes(metaValue(meta, 'NonFree').toLowerCase())) return false;
  const joined = ['LicenseShortName', 'License', 'UsageTerms'].map((k) => metaValue(meta, k).toLowerCase()).filter(Boolean).join(' | ');
  if (!joined) return false;
  if (/fair use|non-free|nonfree|all rights reserved|copyrighted/.test(joined)) return false;
  if (/(?:\bcc[- ]?)?by[- ]?(?:sa[- ]?)?n[cd]\b|\bnon[- ]?commercial|\bno[- ]?deriv/.test(joined)) return false;
  return /public domain|^pd\b|\bpd[- ]|\bpd$|\bcc0\b|cc[- ]?zero|\bcc[- ]by\b|\bcc[- ]by[- ]sa\b|\bcc-by|\bgfdl\b|gnu free documentation|no restrictions|^attribution\b/.test(joined);
}

/**
 * Downloads a scaled copy of a Commons image with its licence and author. Returns null when the image is not
 * freely licensed or cannot be used; throws TemporaryFetchError on network problems.
 */
export async function fetchImage(fetchFn: FetchLike, file: string, fallback: WikiSummary['thumbnail'] = null): Promise<WikiImageData | null> {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    origin: '*',
    prop: 'imageinfo',
    iiprop: 'url|extmetadata|mime|size',
    iiurlwidth: String(IMAGE_WIDTH),
    iiextmetadatafilter: 'LicenseShortName|License|LicenseUrl|UsageTerms|Artist|Credit|NonFree|AttributionRequired',
    titles: `File:${file}`,
  });
  const { status, body } = await getJson(fetchFn, `${WIKIPEDIA_HOST}/w/api.php?${params}`);
  if (status < 200 || status >= 300) throw new TemporaryFetchError(`Wikipedia answered HTTP ${status}.`);
  const info = (body as any)?.query?.pages?.[0]?.imageinfo?.[0];
  if (!info) return null;
  const meta: Metadata = info.extmetadata ?? {};
  if (!isFreeLicence(meta)) return null;
  // The scaled copy first; Commons does not scale some files (large animated GIFs), so then the page thumbnail.
  const candidates: { url: string; width: number; height: number }[] = [];
  const scaled = info.thumburl || info.url;
  if (typeof scaled === 'string') candidates.push({ url: scaled, width: Number(info.thumbwidth || info.width) || 0, height: Number(info.thumbheight || info.height) || 0 });
  if (fallback) candidates.push(fallback);
  for (const c of candidates) {
    if (!IMAGE_HOST.test(c.url)) continue;
    let res: Response;
    try {
      res = await fetchFn(c.url, { credentials: 'omit' });
    } catch (err) {
      throw new TemporaryFetchError(`The image could not be downloaded (${(err as Error).message || 'network error'}).`);
    }
    if (res.status === 429 || res.status >= 500) throw new TemporaryFetchError(`The image server is busy (HTTP ${res.status}).`);
    if (!res.ok) continue;
    const blob = await res.blob();
    const mime = (blob.type || res.headers.get('content-type') || '').split(';')[0].trim();
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mime) || blob.size > MAX_IMAGE_BYTES || blob.size === 0) continue;
    const licence = metaValue(meta, 'LicenseShortName') || metaValue(meta, 'License') || 'Free licence';
    const licenceUrl = metaValue(meta, 'LicenseUrl');
    return {
      blob,
      mime,
      width: c.width,
      height: c.height,
      artist: (metaValue(meta, 'Artist') || metaValue(meta, 'Credit') || 'Unknown author').slice(0, 500),
      licence: licence.slice(0, 120),
      licenceUrl: /^https?:\/\//.test(licenceUrl) ? licenceUrl : '',
      sourceUrl: typeof info.descriptionurl === 'string' && /^https:\/\//.test(info.descriptionurl) ? info.descriptionurl : `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(file.replace(/ /g, '_'))}`,
    };
  }
  return null;
}

/** One row of a Wikipedia info box ("Origin", "Nerve", "Innervates", …). */
export interface WikiFact {
  label: string;
  value: string;
}

export const MAX_FACTS = 12;
const MAX_FACT_VALUE = 400;
/** Identifier rows that the structure link already shows, or that mean nothing to students. */
const SKIP_LABEL = /^(latin|greek|mesh|ta98|ta2|fma|te|th|neuronames|neurolex id|dorlands\/elsevier|gray's|anatomical terms.*|pronunciation|identifiers)$/i;

function cellText(html: string): string {
  const cleaned = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<sup[^>]*class="[^"]*reference[^"]*"[^>]*>[\s\S]*?<\/sup>/gi, '')
    .replace(/<br\s*\/?>/gi, '; ')
    .replace(/<\/li>\s*<li[^>]*>/gi, '; ');
  return stripHtml(cleaned)
    .replace(/\[\s*(\d+|[a-z]|citation needed|note \d+)\s*\]/gi, '')
    .replace(/[,;]?\s*;\s*([,;]\s*)*/g, '; ')
    .replace(/:\s*;\s*/g, ': ')
    .replace(/\.\s*;\s*/g, '; ')
    .replace(/^[;\s]+|[;\s]+$/g, '')
    .replace(/\s+([,.;])/g, '$1')
    .trim();
}

/**
 * The anatomy fields of an article's info box: the rows of its "Details" part (muscles: Origin, Insertion,
 * Artery, Nerve, Actions, Antagonist; nerves: From, Innervates; arteries: Source, Branches, Supplies; …).
 * Identifier rows (Latin, TA98, FMA, MeSH…) and images are left out.
 */
export function parseInfoboxFacts(html: string): WikiFact[] {
  const start = html.search(/<table[^>]*class="[^"]*\binfobox\b/i);
  if (start < 0) return [];
  // Rows up to the end of the first info box table (anatomy info boxes do not nest tables).
  const end = html.indexOf('</table>', start);
  const table = html.slice(start, end < 0 ? undefined : end);
  const facts: WikiFact[] = [];
  let section = '';
  for (const row of table.match(/<tr[\s\S]*?<\/tr>/gi) ?? []) {
    const header = row.match(/<th[^>]*class="[^"]*infobox-header[^"]*"[^>]*>([\s\S]*?)<\/th>/i);
    if (header) {
      section = cellText(header[1]).toLowerCase();
      continue;
    }
    if (section === 'identifiers') continue;
    const label = row.match(/<th[^>]*class="[^"]*infobox-label[^"]*"[^>]*>([\s\S]*?)<\/th>/i);
    const data = row.match(/<td[^>]*class="[^"]*infobox-data[^"]*"[^>]*>([\s\S]*?)<\/td>/i);
    if (!label || !data) continue;
    const l = cellText(label[1]).replace(/:$/, '');
    const v = cellText(data[1]);
    if (!l || !v || SKIP_LABEL.test(l) || facts.some((f) => f.label === l)) continue;
    facts.push({ label: l.slice(0, 60), value: v.length > MAX_FACT_VALUE ? `${v.slice(0, MAX_FACT_VALUE - 1).trimEnd()}…` : v });
    if (facts.length >= MAX_FACTS) break;
  }
  return facts;
}

/** The info box fields of an article (lead section only, so the request stays small). */
export async function fetchFacts(fetchFn: FetchLike, title: string): Promise<WikiFact[]> {
  const params = new URLSearchParams({
    action: 'parse',
    format: 'json',
    formatversion: '2',
    origin: '*',
    page: title,
    prop: 'text',
    section: '0',
    redirects: '1',
    disablelimitreport: '1',
    disableeditsection: '1',
  });
  const { status, body } = await getJson(fetchFn, `${WIKIPEDIA_HOST}/w/api.php?${params}`);
  if (status < 200 || status >= 300) throw new TemporaryFetchError(`Wikipedia answered HTTP ${status}.`);
  const html = (body as any)?.parse?.text;
  return typeof html === 'string' ? parseInfoboxFacts(html) : [];
}
