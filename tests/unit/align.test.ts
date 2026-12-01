import { describe, expect, it } from 'vitest';
import {
  applySimilarity,
  autoAlign,
  axisRotations,
  editAboutPivot,
  eulerXYZToMatrix,
  fitSimilarity,
  KdTree,
  matrixToEulerXYZ,
  similarityToTransform,
  transformToSimilarity,
  type Similarity,
} from '../../src/shared/align';

/** Deterministic pseudo-random numbers. */
function rng(seed = 7) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** Points on the surface of an irregular, asymmetric "torso": a box with a bump and a tilted cylinder. */
function torso(n: number, rand = rng(3)): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const kind = rand();
    if (kind < 0.55) {
      // box 2 × 4 × 1, one random face
      const f = Math.floor(rand() * 6);
      const u = rand() - 0.5, v = rand() - 0.5;
      const p = [u * 2, v * 4, (f % 2 ? 0.5 : -0.5)];
      if (f >= 2 && f < 4) { p[0] = f % 2 ? 1 : -1; p[2] = u; }
      if (f >= 4) { p[1] = f % 2 ? 2 : -2; p[2] = v; }
      out.push(p[0], p[1], p[2]);
    } else if (kind < 0.8) {
      // hemisphere bump on one side
      const a = rand() * Math.PI * 2, b = rand() * Math.PI / 2;
      out.push(0.6 + 0.4 * Math.cos(a) * Math.sin(b), 1.2 + 0.4 * Math.sin(a) * Math.sin(b), 0.5 + 0.4 * Math.cos(b));
    } else {
      // "arm": cylinder along x at one corner
      const a = rand() * Math.PI * 2, t = rand();
      out.push(-1 - t * 1.5, -1.5 + 0.25 * Math.cos(a), 0.25 * Math.sin(a));
    }
  }
  return out;
}

function transformAll(pts: number[], T: Similarity): number[] {
  const out: number[] = [];
  for (let i = 0; i < pts.length; i += 3) out.push(...applySimilarity(T, pts[i], pts[i + 1], pts[i + 2]));
  return out;
}

function inverse(T: Similarity): Similarity {
  const Rt = [T.R[0], T.R[3], T.R[6], T.R[1], T.R[4], T.R[7], T.R[2], T.R[5], T.R[8]];
  const s = 1 / T.s;
  const mt = applySimilarity({ R: Rt, s, t: [0, 0, 0] }, T.t[0], T.t[1], T.t[2]);
  return { R: Rt, s, t: [-mt[0], -mt[1], -mt[2]] };
}

function maxError(pts: number[], A: Similarity, B: Similarity): number {
  let worst = 0;
  for (let i = 0; i < pts.length; i += 3) {
    const a = applySimilarity(A, pts[i], pts[i + 1], pts[i + 2]);
    const b = applySimilarity(B, pts[i], pts[i + 1], pts[i + 2]);
    worst = Math.max(worst, Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]));
  }
  return worst;
}

describe('alignment maths', () => {
  it('converts Euler angles and matrices both ways', () => {
    for (const e of [[10, 20, 30], [-45, 80, 170], [0, 0, 0], [90, 0, -90]] as [number, number, number][]) {
      const back = eulerXYZToMatrix(matrixToEulerXYZ(eulerXYZToMatrix(e)));
      const R = eulerXYZToMatrix(e);
      back.forEach((v, i) => expect(v).toBeCloseTo(R[i], 6));
    }
    const t = { position: [1, 2, 3] as [number, number, number], rotation: [12, -30, 75] as [number, number, number], scale: 2.5 };
    const r = similarityToTransform(transformToSimilarity(t));
    expect(r.scale).toBeCloseTo(2.5, 6);
    r.rotation.forEach((v, i) => expect(v).toBeCloseTo(t.rotation[i], 3));
  });

  it('lists the 24 axis rotations, identity first', () => {
    const rs = axisRotations();
    expect(rs).toHaveLength(24);
    expect(rs[0]).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });

  it('fits a similarity transform to paired points exactly', () => {
    const pts = torso(200);
    const T: Similarity = { R: eulerXYZToMatrix([20, -35, 110]), s: 1.7, t: [3, -2, 0.5] };
    const fit = fitSimilarity(pts, transformAll(pts, T));
    expect(maxError(pts, fit, T)).toBeLessThan(1e-6);
  });

  it('finds nearest neighbours like a brute-force search', () => {
    const pts = torso(500, rng(11));
    const tree = new KdTree(pts);
    const rand = rng(5);
    for (let q = 0; q < 50; q++) {
      const x = rand() * 4 - 2, y = rand() * 6 - 3, z = rand() * 2 - 1;
      let best = Infinity;
      for (let i = 0; i < pts.length; i += 3) best = Math.min(best, (pts[i] - x) ** 2 + (pts[i + 1] - y) ** 2 + (pts[i + 2] - z) ** 2);
      expect(tree.nearest(x, y, z).d2).toBeCloseTo(best, 10);
    }
  });

  it('aligns a moved, turned and rescaled copy (different samples) automatically', () => {
    const surface = torso(3000, rng(1));
    const truth: Similarity = { R: eulerXYZToMatrix([0, 90, 0]), s: 0.04, t: [12, 5, -3] }; // layer file in other units, turned 90°
    // The layer is a different sampling of the same shape, stored in its own (transformed) space.
    const layer = transformAll(torso(3000, rng(2)), truth);
    const r = autoAlign(layer, surface);
    expect(r.relativeError).toBeLessThan(0.01);
    expect(maxError(layer, r.transform, inverse(truth))).toBeLessThan(0.1);
  });

  it('aligns a deeper layer that lacks part of the surface (partial overlap)', () => {
    const surface = torso(4000, rng(1));
    // The deeper layer has the "arm" removed and a new inner structure exposed.
    const full = torso(4000, rng(9));
    const kept: number[] = [];
    for (let i = 0; i < full.length; i += 3) if (full[i] > -1.05) kept.push(full[i], full[i + 1], full[i + 2]);
    const rand = rng(4);
    for (let i = 0; i < 600; i++) kept.push((rand() - 0.5) * 1.2, (rand() - 0.5) * 2, 0.2 * (rand() - 0.5));
    const truth: Similarity = { R: eulerXYZToMatrix([4, -6, 3]), s: 1.02, t: [0.3, -0.2, 0.1] };
    const layer = transformAll(kept, truth);
    const r = autoAlign(layer, surface, { searchOrientation: false });
    expect(maxError(kept.slice(0, 3000), r.transform, inverse(truth))).toBeLessThan(0.08);
  });

  it('keeps the pivot in place when rotating or scaling', () => {
    const t = { position: [1, 2, 3] as [number, number, number], rotation: [0, 0, 0] as [number, number, number], scale: 1 };
    const pivot = [5, 0, 0];
    const before = applySimilarity(transformToSimilarity(t), 5, 0, 0);
    const next = editAboutPivot(t, { rotation: [0, 45, 10], scale: 2 }, pivot);
    const after = applySimilarity(transformToSimilarity(next), 5, 0, 0);
    after.forEach((v, i) => expect(v).toBeCloseTo(before[i], 5));
  });
});
