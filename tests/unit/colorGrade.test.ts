import { describe, expect, it } from 'vitest';
import { lightingSchema } from '../../src/shared/schema';
import { DEFAULT_LIGHTING } from '../../src/shared/types';
import { gradeColor, gradeOf, NEUTRAL_GRADE, whiteBalanceGains } from '../../src/viewer/colorGrade';

const luma = (c: number[]) => c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722;

describe('model colour adjustments', () => {
  it('leaves colours unchanged at neutral', () => {
    const c: [number, number, number] = [0.4, 0.2, 0.1];
    gradeColor(c, NEUTRAL_GRADE).forEach((v, i) => expect(v).toBeCloseTo(c[i], 6));
  });

  it('warms, cools and tints while keeping grey at the same brightness', () => {
    const warm = whiteBalanceGains(100, 0);
    expect(warm[0]).toBeGreaterThan(warm[2]);
    const cool = whiteBalanceGains(-100, 0);
    expect(cool[2]).toBeGreaterThan(cool[0]);
    const magenta = whiteBalanceGains(0, 100);
    expect(magenta[1]).toBeLessThan(magenta[0]);
    for (const g of [warm, cool, magenta, whiteBalanceGains(-60, -80)]) expect(luma(g)).toBeCloseTo(1, 6);
  });

  it('raises contrast around mid grey', () => {
    const g = { ...NEUTRAL_GRADE, contrast: 60 };
    expect(gradeColor([0.18, 0.18, 0.18], g)[0]).toBeCloseTo(0.18, 6);
    expect(gradeColor([0.05, 0.05, 0.05], g)[0]).toBeLessThan(0.05);
    expect(gradeColor([0.6, 0.6, 0.6], g)[0]).toBeGreaterThan(0.6);
  });

  it('desaturates fully at saturation −100 and vibrance boosts muted colours more', () => {
    const grey = gradeColor([0.5, 0.2, 0.1], { ...NEUTRAL_GRADE, saturation: -100 });
    expect(grey[0]).toBeCloseTo(grey[2], 6);
    const spread = (c: number[]) => Math.max(...c) - Math.min(...c);
    const vib = { ...NEUTRAL_GRADE, vibrance: 80 };
    const muted: [number, number, number] = [0.3, 0.27, 0.25];
    const strong: [number, number, number] = [0.6, 0.05, 0.02];
    const mutedGain = spread(gradeColor(muted, vib)) / spread(muted);
    const strongGain = spread(gradeColor(strong, vib)) / spread(strong);
    expect(mutedGain).toBeGreaterThan(strongGain);
  });

  it('accepts lighting saved before the adjustments existed, and rejects out-of-range values', () => {
    const { contrast, temperature, tint, saturation, vibrance, ...old } = DEFAULT_LIGHTING;
    void [contrast, temperature, tint, saturation, vibrance];
    expect(lightingSchema.safeParse(old).success).toBe(true);
    expect(gradeOf(old)).toEqual(NEUTRAL_GRADE);
    expect(lightingSchema.safeParse({ ...DEFAULT_LIGHTING, tint: 40 }).success).toBe(true);
    expect(lightingSchema.safeParse({ ...DEFAULT_LIGHTING, saturation: 140 }).success).toBe(false);
  });
});
