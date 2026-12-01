import { gunzipSync, strFromU8 } from 'fflate';
import { AnatomyIndex, type RawAnatomyIndex } from '../../shared/anatomy/names';

/** Relative to the app, so it works from any sub-folder. Built by scripts/build-anatomy-index.py. */
export const ANATOMY_INDEX_URL = `${import.meta.env.BASE_URL}anatomy/anatomy-names.v1.json.gz`;

let loading: Promise<AnatomyIndex> | null = null;

/**
 * Loads the offline anatomy names index once per session, on first use. Works whether or not the web server
 * already decompressed the file (some servers send .gz files with Content-Encoding: gzip).
 */
export function loadAnatomyIndex(): Promise<AnatomyIndex> {
  if (!loading) {
    loading = (async () => {
      const res = await fetch(ANATOMY_INDEX_URL);
      if (!res.ok) throw new Error(`The anatomy names database could not be loaded (HTTP ${res.status}).`);
      let bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes[0] === 0x1f && bytes[1] === 0x8b) bytes = gunzipSync(bytes);
      return new AnatomyIndex(JSON.parse(strFromU8(bytes)) as RawAnatomyIndex);
    })();
    loading.catch(() => {
      loading = null; // allow another attempt later
    });
  }
  return loading;
}
