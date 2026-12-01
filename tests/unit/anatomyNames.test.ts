import { readFileSync } from 'node:fs';
import { gunzipSync, strFromU8 } from 'fflate';
import { beforeAll, describe, expect, it } from 'vitest';
import { AnatomyIndex, categoryForKind, labelFor, normaliseName, partNameTokens, type RawAnatomyIndex } from '../../src/shared/anatomy/names';

let index: AnatomyIndex;

beforeAll(() => {
  const raw = JSON.parse(strFromU8(gunzipSync(readFileSync('public/anatomy/anatomy-names.v1.json.gz')))) as RawAnatomyIndex;
  const t = performance.now();
  index = new AnatomyIndex(raw);
  console.log(`index built in ${Math.round(performance.now() - t)} ms`);
});

const names = (q: string, n = 8) => index.suggest(q, n).map((s) => s.entry.name);

describe('anatomy names index', () => {
  it('loads every structure', () => {
    expect(index.size).toBeGreaterThan(17000);
    expect(index.byStructureId('FMA:7088')?.name).toBe('Heart');
  });

  it('normalises names and 3D part names', () => {
    expect(normaliseName('  Músculo_Bíceps-brachii ')).toBe('musculo biceps brachii');
    expect(partNameTokens('Radial_artery_R.001')).toEqual(['radial', 'artery', 'r']);
    expect(partNameTokens('leftVentricle_mesh')).toEqual(['left', 'ventricle']);
  });

  it('suggests an exact name first', () => {
    expect(names('heart')[0]).toBe('Heart');
    expect(names('femur')[0]).toBe('Femur');
  });

  it('ranks names that begin with the typed words first', () => {
    expect(names('left ventr')[0]).toBe('Left ventricle');
    expect(names('radial a')[0]).toBe('Radial artery');
  });

  it('matches word prefixes in any order', () => {
    expect(names('radial art')).toContain('Radial artery');
    expect(names('art radial', 20)).toContain('Radial artery');
  });

  it('finds structures by Latin name and reports the matched synonym', () => {
    const s = index.suggest('musculus biceps brachii', 3)[0];
    expect(s.entry.name).toMatch(/Biceps brachii/i);
    expect(s.matched.toLowerCase()).toContain('musculus');
  });

  it('keeps a side word typed before a side-neutral structure', () => {
    const all = index.suggest('left radial artery', 8);
    const radial = all.find((s) => s.entry.name === 'Radial artery');
    expect(radial?.side).toBe('left');
    expect(labelFor(radial!.entry, 'left')).toBe('Left radial artery');
  });

  it('returns one result per structure', () => {
    const ids = index.suggest('ventricle', 20).map((s) => s.entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('returns nothing for empty input', () => {
    expect(index.suggest('   ')).toEqual([]);
  });

  it('matches exporter part names with side words and abbreviations', () => {
    const m = index.match('Radial_artery_R.001')[0];
    expect(m.entry.name).toBe('Radial artery');
    expect(m.side).toBe('right');
    expect(m.confidence).toBe(1);
    const ab = index.match('R radial a')[0];
    expect(ab.entry.name).toBe('Radial artery');
    expect(ab.confidence).toBeCloseTo(0.94);
    const latin = index.match('a. radialis dextra')[0];
    expect(latin.entry.name).toBe('Radial artery');
  });

  it('keeps sided structure names whole', () => {
    const m = index.match('Right_atrium')[0];
    expect(m.entry.name).toMatch(/right atrium/i);
    expect(m.side).toBe('');
  });

  it('maps kinds to categories', () => {
    expect(categoryForKind('artery')).toBe('Artery');
    expect(categoryForKind('organ_part')).toBe('');
  });

  it('carries Wikipedia titles for well-known structures', () => {
    expect(index.byStructureId('FMA:7088')?.wikipediaTitle).toBe('Human heart');
  });
});
