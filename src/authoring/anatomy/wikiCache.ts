import type { WikiFact, WikiSummary } from '../../shared/anatomy/wikipedia';

/**
 * Per-browser cache of Wikipedia summaries and images, keyed by structure id. Kept in its own IndexedDB
 * database so it never touches project data and can be cleared freely.
 */
export interface CachedImage {
  blob: Blob;
  mime: string;
  width: number;
  height: number;
  artist: string;
  licence: string;
  licenceUrl: string;
  sourceUrl: string;
}

export interface WikiCacheEntry {
  structureId: string;
  /** 'ok' = summary stored; 'none' = no usable article, do not retry until it is stale. */
  status: 'ok' | 'none';
  /** When the article (and its revision) was last checked, ms since epoch. */
  checkedAt: number;
  summary: WikiSummary | null;
  image: CachedImage | null;
  /** Info box fields; undefined when not fetched yet (entries from older versions) or the fetch failed. */
  facts?: WikiFact[];
}

/** Re-check the article revision after this long. */
export const WIKI_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const DB_NAME = 'anatomy-wiki-cache';
const STORE = 'cards';
let opening: Promise<IDBDatabase | null> | null = null;

function open(): Promise<IDBDatabase | null> {
  if (!opening) {
    opening = new Promise((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'structureId' });
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
        req.onblocked = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return opening;
}

/** A cache failure is never fatal: it only means fetching again. */
export async function getCached(structureId: string): Promise<WikiCacheEntry | null> {
  const db = await open();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(structureId);
      req.onsuccess = () => resolve((req.result as WikiCacheEntry | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function putCached(entry: WikiCacheEntry): Promise<void> {
  const db = await open();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}
