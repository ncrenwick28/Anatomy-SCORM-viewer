import { describe, expect, it } from 'vitest';
import { fitFov } from '../../src/viewer/framing';

const tanHalf = (deg: number) => Math.tan((deg * Math.PI) / 360);

describe('fitFov', () => {
  it('keeps the saved field of view on a viewport of the same shape or wider', () => {
    expect(fitFov({ fov: 40, aspect: 1.5 }, 1.5)).toBeCloseTo(40, 9);
    expect(fitFov({ fov: 40, aspect: 1.5 }, 2.4)).toBeCloseTo(40, 9);
  });

  it('widens on a narrower viewport so the saved width still fits', () => {
    const fov = fitFov({ fov: 40, aspect: 1.6 }, 0.8);
    // Visible width (tan of half the horizontal angle) matches the saved one
    expect(tanHalf(fov) * 0.8).toBeCloseTo(tanHalf(40) * 1.6, 9);
  });

  it('caps a very narrow viewport and ignores nonsense input', () => {
    expect(fitFov({ fov: 40, aspect: 3 }, 0.05)).toBe(150);
    expect(fitFov({ fov: 40, aspect: 0 }, 1)).toBe(40);
  });
});
