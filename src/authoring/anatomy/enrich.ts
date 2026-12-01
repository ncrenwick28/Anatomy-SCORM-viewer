import { create } from 'zustand';
import { fetchFacts, fetchImage, fetchSummary, NoArticleError, withRetries, type FetchLike, type WikiFact, type WikiSummary } from '../../shared/anatomy/wikipedia';
import { newId, nowIso } from '../../shared/ids';
import { LIMITS, type Annotation, type WikiReference } from '../../shared/types';
import { getDb } from '../state/db';
import { useStudio } from '../state/store';
import { getCached, putCached, WIKI_CACHE_MAX_AGE_MS, type CachedImage, type WikiCacheEntry } from './wikiCache';

export type WikiFetchState = { state: 'loading' } | { state: 'done' } | { state: 'none'; message: string } | { state: 'error'; message: string };

/** Progress of background Wikipedia fetches, per annotation id (not saved). */
export const useWikiStatus = create<{ byAnnotation: Record<string, WikiFetchState>; set: (id: string, s: WikiFetchState | null) => void }>((set) => ({
  byAnnotation: {},
  set: (id, s) =>
    set((st) => {
      const next = { ...st.byAnnotation };
      if (s) next[id] = s;
      else delete next[id];
      return { byAnnotation: next };
    }),
}));

/** Overridable in tests. */
let fetchImpl: FetchLike = (url, init) => fetch(url, init);
export function setWikiFetch(f: FetchLike): void {
  fetchImpl = f;
}

const inFlight = new Map<string, Promise<WikiCacheEntry>>();

/** Cached card when fresh; otherwise re-checks the article (cheap when the revision has not changed). */
async function loadCard(structureId: string, title: string): Promise<WikiCacheEntry> {
  const cached = await getCached(structureId);
  if (cached && Date.now() - cached.checkedAt < WIKI_CACHE_MAX_AGE_MS && (cached.status === 'none' || (cached.summary?.title && cached.facts))) return cached;
  let summary: WikiSummary;
  try {
    summary = await withRetries(() => fetchSummary(fetchImpl, title));
  } catch (err) {
    if (err instanceof NoArticleError) {
      const entry: WikiCacheEntry = { structureId, status: 'none', checkedAt: Date.now(), summary: null, image: null };
      await putCached(entry);
      return entry;
    }
    // Offline or Wikipedia busy: an old card is better than none.
    if (cached?.status === 'ok') return cached;
    throw err;
  }
  let image: CachedImage | null = null;
  const sameRevision = cached?.status === 'ok' && cached.summary?.revision === summary.revision && cached.summary?.imageFile === summary.imageFile;
  if (sameRevision) {
    image = cached!.image;
  } else if (summary.imageFile) {
    try {
      image = await withRetries(() => fetchImage(fetchImpl, summary.imageFile, summary.thumbnail));
    } catch {
      image = cached?.summary?.imageFile === summary.imageFile ? cached.image : null; // keep the text even if the image failed
    }
  }
  let facts: WikiFact[] | undefined = sameRevision ? cached!.facts : undefined;
  if (!facts) {
    try {
      facts = await withRetries(() => fetchFacts(fetchImpl, summary.title));
    } catch {
      facts = undefined; // the text and image still go in; the fields are fetched again next time
    }
  }
  const entry: WikiCacheEntry = { structureId, status: 'ok', checkedAt: Date.now(), summary, image, facts };
  await putCached(entry);
  return entry;
}

function extFor(mime: string): string {
  return mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : 'jpg';
}

function findAnnotation(modelId: string, annotationId: string): Annotation | undefined {
  return useStudio.getState().models.find((m) => m.id === modelId)?.annotations.find((a) => a.id === annotationId);
}

/**
 * Fetches the Wikipedia summary and image for an annotation's linked structure in the background and adds them
 * to the annotation. The annotation (with its structure id) is already saved before this runs, and nothing here
 * can block or undo that. The text goes into the description only when the description is still empty.
 */
export async function enrichAnnotation(modelId: string, annotationId: string): Promise<void> {
  const status = useWikiStatus.getState().set;
  const ann = findAnnotation(modelId, annotationId);
  const structure = ann?.structure;
  if (!structure) return;
  if (!structure.wikipediaTitle) {
    status(annotationId, { state: 'none', message: 'This structure has no linked Wikipedia article. Its names and identifiers are saved.' });
    return;
  }
  status(annotationId, { state: 'loading' });
  let card: WikiCacheEntry;
  try {
    let p = inFlight.get(structure.id);
    if (!p) {
      p = loadCard(structure.id, structure.wikipediaTitle);
      inFlight.set(structure.id, p);
      p.finally(() => inFlight.delete(structure.id)).catch(() => undefined);
    }
    card = await p;
  } catch (err) {
    status(annotationId, { state: 'error', message: (err as Error).message || 'Wikipedia could not be reached.' });
    return;
  }
  if (card.status !== 'ok' || !card.summary) {
    status(annotationId, { state: 'none', message: `Wikipedia has no usable article for “${structure.name}”. Its names and identifiers are saved.` });
    return;
  }
  const s = card.summary;
  const before = findAnnotation(modelId, annotationId);
  // Updating an annotation that already has Wikipedia content keeps the author's image choice (kept or removed).
  const keepImage = !!before?.wiki;
  let image: WikiReference['image'] = keepImage ? before!.wiki!.image : null;
  if (card.image && !keepImage) {
    const assetId = newId('asset');
    try {
      const db = await getDb();
      await db.putAsset({ id: assetId, name: `wikipedia-image.${extFor(card.image.mime)}`, mime: card.image.mime, size: card.image.blob.size, blob: card.image.blob, createdAt: nowIso() });
      const { blob: _blob, mime: _mime, ...meta } = card.image;
      image = { assetId, ...meta };
    } catch {
      image = null;
    }
  }
  // The author may have unlinked or re-linked the annotation (or deleted it) while this was loading.
  const current = findAnnotation(modelId, annotationId);
  if (!current || current.structure?.id !== structure.id) {
    status(annotationId, null);
    return;
  }
  const extract = s.extract.slice(0, LIMITS.maxAnnotationDescription);
  const description = current.description.trim();
  // Fill an empty description, or refresh one that is still the unedited Wikipedia summary.
  const useText = !description || (!!current.wiki?.textUsed && description === current.wiki.extract.trim());
  const wiki: WikiReference = {
    title: s.title,
    url: s.url,
    revision: s.revision,
    extract,
    textUsed: useText || !!current.wiki?.textUsed,
    ...(card.facts ? { facts: card.facts } : current.wiki?.facts ? { facts: current.wiki.facts } : {}),
    image: keepImage ? current.wiki?.image ?? null : image,
    fetchedAt: nowIso(),
  };
  useStudio.getState().updateModel(modelId, (m) => ({
    ...m,
    annotations: m.annotations.map((a) => (a.id === annotationId ? { ...a, wiki, description: useText ? extract : a.description, updatedAt: nowIso() } : a)),
  }));
  status(annotationId, { state: 'done' });
}

const backfilled = new Set<string>();
/**
 * Annotations linked before info box fields existed get them once per session, in the background, when the
 * author opens them. Nothing else about the annotation changes unless its description is the unedited summary.
 */
export function backfillFacts(modelId: string, annotationId: string): void {
  const a = findAnnotation(modelId, annotationId);
  if (!a?.structure?.wikipediaTitle || !a.wiki || a.wiki.facts || backfilled.has(annotationId)) return;
  backfilled.add(annotationId);
  void enrichAnnotation(modelId, annotationId);
}
