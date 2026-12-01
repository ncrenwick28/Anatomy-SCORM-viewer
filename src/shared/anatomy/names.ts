/**
 * Offline anatomy names index: autocomplete and part-name matching, entirely in the browser.
 *
 * The data comes from `public/anatomy/anatomy-names.v1.json.gz` (built by `scripts/build-anatomy-index.py`
 * from the FMA / Uberon / Wikidata database of the anatomy-meta-app project). The matching rules follow that
 * project's `anatomy_db.py`: side words and 3D-exporter noise are removed from part names, abbreviations are
 * expanded, and an exact name scores 1.0, a synonym 0.99, an abbreviation 0.97, an expanded abbreviation 0.94.
 */

/** The JSON stored in the index file (see the build script for the field order). */
export interface RawAnatomyIndex {
  v: 1;
  builtAt: string;
  attribution: string;
  kinds: string[];
  nodes: string[];
  /** [id, nameUk, nameUs|'' (same as UK), latin, kindIdx, wikiTitle ('' none, '=' same as US name), ta98, systemNode, regionNode] */
  s: [string, string, string, string, number, string, string, number, number][];
  /** [structureIdx, name, kind] kind: 0 English synonym, 1 Latin name, 2 Latin synonym, 3 abbreviation, 4 UK synonym */
  a: [number, string, number][];
}

export interface AnatomyEntry {
  /** Position in the index; lower = more prominent structure. */
  idx: number;
  id: string;
  name: string;
  nameUs: string;
  latin: string;
  kind: string;
  wikipediaTitle: string;
  ta98: string;
  system: string;
  region: string;
}

export interface Suggestion {
  entry: AnatomyEntry;
  /** The synonym, Latin name or abbreviation that matched, when it is not the preferred name. */
  matched: string;
  /** "left" / "right" when the side word typed was not part of the structure's name. */
  side: '' | 'left' | 'right';
}

export interface MatchCandidate extends Suggestion {
  confidence: number;
}

/** A match at or above this is a confident link (still never applied without the author's click). */
export const CONFIDENT = 0.9;

const LEFT_WORDS = new Set(['left', 'l', 'lt', 'sinister', 'sinistra', 'sinistrum', 'sinistri', 'sinistrae', 'sin']);
const RIGHT_WORDS = new Set(['right', 'r', 'rt', 'dexter', 'dextra', 'dextrum', 'dextri', 'dextrae', 'dex']);
const NOISE_WORD = /^(\d+|mesh|geo|geom|geometry|obj|grp|group|lod\d*|shape|node|part|polysurface\d*)$/;
const ENGLISH_ABBREVIATIONS: Record<string, string> = {
  a: 'artery', art: 'artery', aa: 'arteries', v: 'vein', ven: 'vein', vv: 'veins', n: 'nerve', nn: 'nerves', m: 'muscle',
  mm: 'muscles', lig: 'ligament', ligg: 'ligaments', br: 'branch', sup: 'superior', inf: 'inferior', ant: 'anterior',
  post: 'posterior', med: 'medial', lat: 'lateral', int: 'internal', ext: 'external', prox: 'proximal', dist: 'distal',
  superf: 'superficial', supf: 'superficial', comm: 'common', proc: 'process',
};
const LATIN_ABBREVIATIONS: Record<string, string> = {
  a: 'arteria', aa: 'arteriae', v: 'vena', vv: 'venae', n: 'nervus', nn: 'nervi', m: 'musculus', mm: 'musculi',
  lig: 'ligamentum', ligg: 'ligamenta', proc: 'processus',
};
/** Name kinds held per name: preferred UK, preferred US, then the alternative kinds of the index file. */
const PREFERRED_UK = 0;
const PREFERRED_US = 1;
const ALT_OFFSET = 2;
const ALT_ABBREVIATION = 3 + ALT_OFFSET;
const SUGGEST_SCAN = 20000;

/** Lower-case ASCII words: accents folded, punctuation and underscores to spaces. */
export function normaliseName(value: string): string {
  return (value ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function splitSide(tokens: string[]): { stripped: string[]; side: '' | 'left' | 'right' } {
  const sides = new Set<'left' | 'right'>();
  const stripped: string[] = [];
  for (const t of tokens) {
    if (LEFT_WORDS.has(t)) sides.add('left');
    else if (RIGHT_WORDS.has(t)) sides.add('right');
    else stripped.push(t);
  }
  return { stripped, side: sides.size === 1 ? [...sides][0] : '' };
}

/** Words of a 3D part name with exporter noise removed ("Radial_artery_R.001" → radial artery r). */
export function partNameTokens(text: string): string[] {
  const tokens = normaliseName(String(text ?? '').replace(/([a-z])([A-Z])/g, '$1 $2')).split(' ').filter(Boolean);
  const cleaned = tokens.filter((t) => !NOISE_WORD.test(t));
  return cleaned.length ? cleaned : tokens;
}

export class AnatomyIndex {
  readonly size: number;
  readonly attribution: string;
  private readonly raw: RawAnatomyIndex;
  /** Per name: structure index, text, kind, normalised text. */
  private readonly nameStruct: Int32Array;
  private readonly nameText: string[];
  private readonly nameKind: Uint8Array;
  private readonly nameNorm: string[];
  /** All words of all names, sorted, with the name they belong to and their position in it. */
  private readonly words: string[];
  private readonly wordName: Int32Array;
  private readonly wordPos: Uint8Array;
  private readonly exact = new Map<string, number[]>();
  private readonly byId = new Map<string, number>();
  private readonly entries: (AnatomyEntry | undefined)[];

  constructor(raw: RawAnatomyIndex) {
    if (!raw || raw.v !== 1 || !Array.isArray(raw.s) || !Array.isArray(raw.a)) throw new Error('Unsupported anatomy index file.');
    this.raw = raw;
    this.size = raw.s.length;
    this.attribution = raw.attribution;
    this.entries = new Array(raw.s.length);
    const structs: number[] = [];
    const texts: string[] = [];
    const kinds: number[] = [];
    raw.s.forEach((row, i) => {
      this.byId.set(row[0], i);
      structs.push(i);
      texts.push(row[1]);
      kinds.push(PREFERRED_UK);
      if (row[2]) {
        structs.push(i);
        texts.push(row[2]);
        kinds.push(PREFERRED_US);
      }
    });
    for (const [si, name, kind] of raw.a) {
      structs.push(si);
      texts.push(name);
      kinds.push(kind + ALT_OFFSET);
    }
    this.nameStruct = Int32Array.from(structs);
    this.nameText = texts;
    this.nameKind = Uint8Array.from(kinds);
    this.nameNorm = texts.map(normaliseName);

    const wordList: { w: string; n: number; p: number }[] = [];
    this.nameNorm.forEach((norm, n) => {
      const list = this.exact.get(norm);
      if (list) list.push(n);
      else this.exact.set(norm, [n]);
      norm.split(' ').forEach((w, p) => w && wordList.push({ w, n, p: Math.min(p, 255) }));
    });
    wordList.sort((x, y) => (x.w < y.w ? -1 : x.w > y.w ? 1 : x.n - y.n));
    this.words = wordList.map((x) => x.w);
    this.wordName = Int32Array.from(wordList.map((x) => x.n));
    this.wordPos = Uint8Array.from(wordList.map((x) => x.p));
  }

  entry(idx: number): AnatomyEntry {
    let e = this.entries[idx];
    if (!e) {
      const [id, name, nameUs, latin, kind, wiki, ta98, system, region] = this.raw.s[idx];
      const us = nameUs || name;
      e = {
        idx,
        id,
        name,
        nameUs: us,
        latin,
        kind: this.raw.kinds[kind] ?? 'other',
        wikipediaTitle: wiki === '=' ? us : wiki,
        ta98,
        system: system >= 0 ? this.raw.nodes[system] ?? '' : '',
        region: region >= 0 ? this.raw.nodes[region] ?? '' : '',
      };
      this.entries[idx] = e;
    }
    return e;
  }

  byStructureId(id: string): AnatomyEntry | null {
    const i = this.byId.get(id);
    return i === undefined ? null : this.entry(i);
  }

  /**
   * Autocomplete: every typed word must be the start of a word of the same name (preferred name, synonym, Latin
   * name or abbreviation). One result per structure; an exact name first, then preferred names, then more
   * prominent structures. A side word that is not part of a name ("left radial a") is reported as `side`.
   */
  suggest(text: string, limit = 8): Suggestion[] {
    const tokens = normaliseName(text).split(' ').filter(Boolean);
    if (!tokens.length) return [];
    const whole = tokens.join(' ');
    const found: Suggestion[] = this.suggestTokens(tokens, whole, limit).map((s) => {
      // The database keeps sided names ("Left radial artery") as synonyms of the side-neutral structure: report
      // the side instead, so the label keeps it.
      if (s.matched) {
        const own = splitSide(normaliseName(s.matched).split(' '));
        const name = splitSide(normaliseName(s.entry.name).split(' '));
        if (own.side && !name.side && own.stripped.join(' ') === normaliseName(s.entry.name)) return { ...s, matched: '', side: own.side };
      }
      return { ...s, side: '' };
    });
    const { stripped, side } = splitSide(tokens);
    if (side && stripped.length && found.length < limit) {
      const have = new Set(found.map((f) => f.entry.idx));
      for (const s of this.suggestTokens(stripped, stripped.join(' '), limit)) {
        if (found.length >= limit) break;
        if (!have.has(s.entry.idx)) found.push({ ...s, side });
      }
    }
    return found;
  }

  private suggestTokens(tokens: string[], whole: string, limit: number): Omit<Suggestion, 'side'>[] {
    const probe = tokens.reduce((a, b) => (b.length > a.length ? b : a));
    const others = [...tokens];
    others.splice(others.indexOf(probe), 1);
    // Binary search for the first word >= probe.
    let lo = 0;
    let hi = this.words.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.words[mid] < probe) lo = mid + 1;
      else hi = mid;
    }
    const best = new Map<number, { key: number[]; name: number }>();
    const less = (a: number[], b: number[]) => {
      for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i];
      return false;
    };
    for (let i = lo, scanned = 0; i < this.words.length && scanned < SUGGEST_SCAN && this.words[i].startsWith(probe); i++, scanned++) {
      const n = this.wordName[i];
      if (others.length) {
        const words = this.nameNorm[n].split(' ');
        // Each other token must prefix a word of this name (a token may not reuse the probe's own word only when it is the same token).
        if (!others.every((t) => words.some((w) => w.startsWith(t)))) continue;
      }
      const kind = this.nameKind[n];
      // Exact name, then names that begin with what was typed, then preferred names, then prominence.
      const key: [number, number, number, number, number] = [this.nameNorm[n] === whole ? 0 : 1, this.nameNorm[n].startsWith(tokens[0]) ? 0 : 1, kind <= PREFERRED_US ? 0 : 1, this.nameStruct[n], this.wordPos[i]];
      const s = this.nameStruct[n];
      const cur = best.get(s);
      if (!cur || less(key, cur.key)) best.set(s, { key, name: n });
    }
    return [...best.values()]
      .sort((a, b) => (less(a.key, b.key) ? -1 : less(b.key, a.key) ? 1 : 0))
      .slice(0, limit)
      .map(({ name }) => {
        const entry = this.entry(this.nameStruct[name]);
        const kind = this.nameKind[name];
        return { entry, matched: kind <= PREFERRED_US ? '' : this.nameText[name] };
      });
  }

  /**
   * Ranked structures for a free part name or mesh name ("Radial_artery_R.001", "a. radialis dextra").
   * Exact lookups only (no fuzzy matching), so anything returned is a plausible link; the author still confirms.
   */
  match(text: string, limit = 5): MatchCandidate[] {
    const tokens = partNameTokens(text);
    if (!tokens.length) return [];
    const split = splitSide(tokens);
    const stripped = split.stripped.length ? split.stripped : tokens;
    const side = split.side;
    const variants: { words: string[]; base: number; full: boolean }[] = [{ words: tokens, base: 1, full: true }];
    if (stripped.join(' ') !== tokens.join(' ')) {
      if (side) variants.push({ words: [side, ...stripped], base: 1, full: false });
      variants.push({ words: stripped, base: 1, full: false });
    }
    for (const table of [ENGLISH_ABBREVIATIONS, LATIN_ABBREVIATIONS]) {
      const expanded = stripped.map((t) => table[t] ?? t);
      if (expanded.join(' ') !== stripped.join(' ')) variants.push({ words: expanded, base: 0.94, full: false });
    }
    const found = new Map<number, MatchCandidate>();
    for (const { words, base, full } of variants) {
      for (const n of this.exact.get(words.join(' ')) ?? []) {
        const kind = this.nameKind[n];
        const confidence = Math.round((base - (kind <= PREFERRED_US ? 0 : kind === ALT_ABBREVIATION ? 0.03 : 0.01)) * 1000) / 1000;
        const s = this.nameStruct[n];
        const cur = found.get(s);
        if (!cur || confidence > cur.confidence) {
          // A side word that was part of the matched name ("Right atrium") is not a separate side.
          const nameSide = full || words[0] === side ? '' : side;
          found.set(s, { entry: this.entry(s), matched: kind <= PREFERRED_US ? '' : this.nameText[n], side: nameSide, confidence });
        }
      }
    }
    return [...found.values()].sort((a, b) => b.confidence - a.confidence || a.entry.idx - b.entry.idx).slice(0, limit);
  }
}

/** Label for an annotation linked to `entry`, with the side the author typed ("Left radial artery"). */
export function labelFor(entry: AnatomyEntry, side: '' | 'left' | 'right'): string {
  if (!side) return entry.name;
  const rest = /^[A-Z][a-z]/.test(entry.name) ? entry.name[0].toLowerCase() + entry.name.slice(1) : entry.name;
  return `${side === 'left' ? 'Left' : 'Right'} ${rest}`;
}

/** Category suggested for a structure kind ("artery" → "Artery"); '' for generic kinds. */
export function categoryForKind(kind: string): string {
  const map: Record<string, string> = {
    artery: 'Artery', bone: 'Bone', cartilage: 'Cartilage', fascia: 'Fascia', gland: 'Gland', joint: 'Joint',
    ligament: 'Ligament', lymphatic: 'Lymphatic', muscle: 'Muscle', nerve: 'Nerve', organ: 'Organ', region: 'Region',
    space: 'Space', tendon: 'Tendon', vein: 'Vein', vessel: 'Vessel',
  };
  return map[kind] ?? '';
}
