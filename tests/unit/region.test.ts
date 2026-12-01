import { describe, expect, it } from 'vitest';
import { distanceToEdge, insideWithAllowance, outlineSize, pointInPolygon, projectToOutline, simplifyOutline, type Pt } from '../../src/shared/region';
import { answerRegionSchema } from '../../src/shared/schema';
import { repairAnnotation } from '../../src/shared/repair';

const square: Pt[] = [[0, 0], [1, 0], [1, 1], [0, 1]];

describe('answer area geometry', () => {
  it('tests points inside and outside a polygon', () => {
    expect(pointInPolygon([0.5, 0.5], square)).toBe(true);
    expect(pointInPolygon([1.5, 0.5], square)).toBe(false);
    expect(distanceToEdge([1.05, 0.5], square)).toBeCloseTo(0.05);
    expect(outlineSize([[0, 0], [2, 0], [2, 1]])).toBe(2);
  });

  it('grows the area by a positive allowance and shrinks it by a negative one', () => {
    expect(insideWithAllowance([1.04, 0.5], square, 0)).toBe(false);
    expect(insideWithAllowance([1.04, 0.5], square, 5)).toBe(true);
    expect(insideWithAllowance([1.06, 0.5], square, 5)).toBe(false);
    expect(insideWithAllowance([0.97, 0.5], square, 0)).toBe(true);
    expect(insideWithAllowance([0.97, 0.5], square, -5)).toBe(false);
    expect(insideWithAllowance([0.5, 0.5], square, -5)).toBe(true);
  });

  it('projects points in perspective from the eye', () => {
    const o = { eye: [0, 0, 10] as [number, number, number], forward: [0, 0, -1] as [number, number, number], up: [0, 1, 0] as [number, number, number] };
    expect(projectToOutline(o, [1, 2, 0])).toEqual([0.1, 0.2]);
    expect(projectToOutline(o, [1, 2, 5])![0]).toBeCloseTo(0.2);
    expect(projectToOutline(o, [0, 0, 11])).toBeNull();
  });

  it('tidies a freehand loop and rejects a stroke that encloses nothing', () => {
    const loop: Pt[] = Array.from({ length: 2000 }, (_, i) => [Math.cos((i / 2000) * Math.PI * 2), Math.sin((i / 2000) * Math.PI * 2)]);
    const out = simplifyOutline(loop)!;
    expect(out.length).toBeLessThanOrEqual(240);
    expect(pointInPolygon([0, 0], out)).toBe(true);
    expect(simplifyOutline([[0, 0], [1, 0], [2, 0.0001], [3, 0]])).toBeNull();
    expect(answerRegionSchema.safeParse({ outlines: [{ eye: [0, 0, 1], forward: [0, 0, -1], up: [0, 1, 0], points: out, hidden: [] }] }).success).toBe(true);
  });

  it('drops an unreadable answer area when repairing, keeping the annotation', () => {
    const a: Record<string, unknown> = { label: 'X', description: '', category: '', link: null, anchor: { meshName: 'm' }, region: { outlines: [{ points: 'bad' }] } };
    const report = { warnings: [] as string[] };
    repairAnnotation(a, 0, 'Model', report);
    expect(a.region).toBeNull();
    expect(report.warnings.length).toBe(1);
  });
});
