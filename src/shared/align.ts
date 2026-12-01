/**
 * Automatic alignment of a dissection layer with the surface model.
 *
 * Both models are reduced to clouds of points sampled on their surfaces. A similarity transform (uniform scale,
 * rotation, translation) that maps the layer's points onto the surface's is then found with trimmed ICP
 * (iterative closest point): each round pairs every layer point with its nearest surface point, keeps only the
 * best-matching share of pairs (a deeper layer has parts the surface hides, and lacks parts that were removed),
 * and solves for the best transform of those pairs in closed form (Horn's quaternion method).
 *
 * ICP only finds the nearest good fit, so it is started from the bounding boxes matched in each of the 24
 * axis-aligned orientations (models exported from different tools or scans often differ by 90° turns), and the
 * best start is refined. Pure numeric code: no Three.js, no DOM, so it is unit-tested directly.
 */

/** Row-major 3 × 3 rotation, uniform scale and translation: p' = s R p + t. */
export interface Similarity {
  R: number[];
  s: number;
  t: [number, number, number];
}

export const IDENTITY_SIMILARITY: Similarity = { R: [1, 0, 0, 0, 1, 0, 0, 0, 1], s: 1, t: [0, 0, 0] };

export function applySimilarity(T: Similarity, x: number, y: number, z: number, out: number[] = [0, 0, 0]): number[] {
  const R = T.R;
  out[0] = T.s * (R[0] * x + R[1] * y + R[2] * z) + T.t[0];
  out[1] = T.s * (R[3] * x + R[4] * y + R[5] * z) + T.t[1];
  out[2] = T.s * (R[6] * x + R[7] * y + R[8] * z) + T.t[2];
  return out;
}

/** a ∘ b: first b, then a. */
export function composeSimilarity(a: Similarity, b: Similarity): Similarity {
  const R = mul3(a.R, b.R);
  const t = applySimilarity({ R: a.R, s: a.s, t: a.t }, b.t[0], b.t[1], b.t[2]) as [number, number, number];
  return { R, s: a.s * b.s, t };
}

function mul3(a: number[], b: number[]): number[] {
  const o = new Array(9).fill(0);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) o[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
  return o;
}

// ───────────────────────────── closed-form fit ─────────────────────────────

/** Eigen-decomposition of a symmetric 4 × 4 matrix (cyclic Jacobi). Returns the eigenvector of the largest eigenvalue. */
function largestEigenvector4(A: number[][]): number[] {
  const a = A.map((r) => r.slice());
  const v = [
    [1, 0, 0, 0],
    [0, 1, 0, 0],
    [0, 0, 1, 0],
    [0, 0, 0, 1],
  ];
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0;
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 4; q++) off += a[p][q] * a[p][q];
    if (off < 1e-22) break;
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 4; q++) {
        if (Math.abs(a[p][q]) < 1e-300) continue;
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q]);
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
        const c = 1 / Math.sqrt(t * t + 1);
        const s = t * c;
        for (let k = 0; k < 4; k++) {
          const akp = a[k][p];
          const akq = a[k][q];
          a[k][p] = c * akp - s * akq;
          a[k][q] = s * akp + c * akq;
        }
        for (let k = 0; k < 4; k++) {
          const apk = a[p][k];
          const aqk = a[q][k];
          a[p][k] = c * apk - s * aqk;
          a[q][k] = s * apk + c * aqk;
        }
        for (let k = 0; k < 4; k++) {
          const vkp = v[k][p];
          const vkq = v[k][q];
          v[k][p] = c * vkp - s * vkq;
          v[k][q] = s * vkp + c * vkq;
        }
      }
    }
  }
  let best = 0;
  for (let i = 1; i < 4; i++) if (a[i][i] > a[best][best]) best = i;
  return [v[0][best], v[1][best], v[2][best], v[3][best]];
}

function quatToMatrix(w: number, x: number, y: number, z: number): number[] {
  const n = Math.hypot(w, x, y, z) || 1;
  w /= n;
  x /= n;
  y /= n;
  z /= n;
  return [
    1 - 2 * (y * y + z * z), 2 * (x * y - w * z), 2 * (x * z + w * y),
    2 * (x * y + w * z), 1 - 2 * (x * x + z * z), 2 * (y * z - w * x),
    2 * (x * z - w * y), 2 * (y * z + w * x), 1 - 2 * (x * x + y * y),
  ];
}

/**
 * Best similarity transform mapping src[i] onto dst[i] for paired points (least squares, Horn 1987).
 * `src`/`dst` are flat xyz arrays; `idx` optionally restricts to some pairs. With `scale: false` the scale stays 1.
 */
export function fitSimilarity(src: ArrayLike<number>, dst: ArrayLike<number>, idx?: ArrayLike<number>, opts: { scale?: boolean } = {}): Similarity {
  const n = idx ? idx.length : src.length / 3;
  if (n < 3) return { ...IDENTITY_SIMILARITY };
  const at = (k: number) => (idx ? idx[k] : k) * 3;
  let csx = 0, csy = 0, csz = 0, cdx = 0, cdy = 0, cdz = 0;
  for (let k = 0; k < n; k++) {
    const i = at(k);
    csx += src[i]; csy += src[i + 1]; csz += src[i + 2];
    cdx += dst[i]; cdy += dst[i + 1]; cdz += dst[i + 2];
  }
  csx /= n; csy /= n; csz /= n; cdx /= n; cdy /= n; cdz /= n;
  let Sxx = 0, Sxy = 0, Sxz = 0, Syx = 0, Syy = 0, Syz = 0, Szx = 0, Szy = 0, Szz = 0, ss = 0;
  for (let k = 0; k < n; k++) {
    const i = at(k);
    const ax = src[i] - csx, ay = src[i + 1] - csy, az = src[i + 2] - csz;
    const bx = dst[i] - cdx, by = dst[i + 1] - cdy, bz = dst[i + 2] - cdz;
    Sxx += ax * bx; Sxy += ax * by; Sxz += ax * bz;
    Syx += ay * bx; Syy += ay * by; Syz += ay * bz;
    Szx += az * bx; Szy += az * by; Szz += az * bz;
    ss += ax * ax + ay * ay + az * az;
  }
  const N = [
    [Sxx + Syy + Szz, Syz - Szy, Szx - Sxz, Sxy - Syx],
    [Syz - Szy, Sxx - Syy - Szz, Sxy + Syx, Szx + Sxz],
    [Szx - Sxz, Sxy + Syx, -Sxx + Syy - Szz, Syz + Szy],
    [Sxy - Syx, Szx + Sxz, Syz + Szy, -Sxx - Syy + Szz],
  ];
  const q = largestEigenvector4(N);
  const R = quatToMatrix(q[0], q[1], q[2], q[3]);
  let s = 1;
  if (opts.scale !== false && ss > 1e-300) {
    // s = Σ b · (R a) / Σ |a|² = trace(R M) / Σ |a|², with M = Σ a bᵀ.
    const M = [Sxx, Sxy, Sxz, Syx, Syy, Syz, Szx, Szy, Szz];
    let tr = 0;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) tr += R[i * 3 + j] * M[j * 3 + i];
    s = tr > 0 ? tr / ss : 1;
  }
  const rc = applySimilarity({ R, s, t: [0, 0, 0] }, csx, csy, csz);
  return { R, s, t: [cdx - rc[0], cdy - rc[1], cdz - rc[2]] };
}

// ───────────────────────────── nearest neighbours ─────────────────────────────

/** Static 3-d tree over a flat xyz point array, for nearest-neighbour queries. */
export class KdTree {
  private readonly order: Uint32Array;
  private readonly axis: Uint8Array;
  constructor(readonly pts: ArrayLike<number>) {
    const n = pts.length / 3;
    this.order = new Uint32Array(n);
    for (let i = 0; i < n; i++) this.order[i] = i;
    this.axis = new Uint8Array(n);
    this.build(0, n, 0);
  }

  private build(lo: number, hi: number, depth: number): void {
    if (hi - lo <= 1) return;
    // Split on the axis with the largest extent.
    let minx = Infinity, miny = Infinity, minz = Infinity, maxx = -Infinity, maxy = -Infinity, maxz = -Infinity;
    for (let k = lo; k < hi; k++) {
      const i = this.order[k] * 3;
      const x = this.pts[i], y = this.pts[i + 1], z = this.pts[i + 2];
      if (x < minx) minx = x; if (x > maxx) maxx = x;
      if (y < miny) miny = y; if (y > maxy) maxy = y;
      if (z < minz) minz = z; if (z > maxz) maxz = z;
    }
    const ex = maxx - minx, ey = maxy - miny, ez = maxz - minz;
    const ax = ex >= ey && ex >= ez ? 0 : ey >= ez ? 1 : 2;
    const mid = (lo + hi) >> 1;
    this.select(lo, hi - 1, mid, ax);
    this.axis[mid] = ax;
    this.build(lo, mid, depth + 1);
    this.build(mid + 1, hi, depth + 1);
  }

  /** Quickselect so that order[k] holds the k-th smallest along `ax`. */
  private select(lo: number, hi: number, k: number, ax: number): void {
    const o = this.order;
    const p = this.pts;
    while (hi > lo) {
      const pivot = p[o[(lo + hi) >> 1] * 3 + ax];
      let i = lo;
      let j = hi;
      while (i <= j) {
        while (p[o[i] * 3 + ax] < pivot) i++;
        while (p[o[j] * 3 + ax] > pivot) j--;
        if (i <= j) {
          const t = o[i]; o[i] = o[j]; o[j] = t;
          i++;
          j--;
        }
      }
      if (k <= j) hi = j;
      else if (k >= i) lo = i;
      else return;
    }
  }

  /** Squared distance to, and index of, the nearest point. */
  nearest(x: number, y: number, z: number): { index: number; d2: number } {
    const best = { index: -1, d2: Infinity };
    this.search(0, this.order.length, x, y, z, best);
    return best;
  }

  private search(lo: number, hi: number, x: number, y: number, z: number, best: { index: number; d2: number }): void {
    if (hi <= lo) return;
    const mid = (lo + hi) >> 1;
    const idx = this.order[mid];
    const i = idx * 3;
    const dx = this.pts[i] - x, dy = this.pts[i + 1] - y, dz = this.pts[i + 2] - z;
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 < best.d2) {
      best.d2 = d2;
      best.index = idx;
    }
    if (hi - lo === 1) return;
    const ax = this.axis[mid];
    const diff = (ax === 0 ? x : ax === 1 ? y : z) - this.pts[i + ax];
    const [first, second] = diff < 0 ? [[lo, mid], [mid + 1, hi]] : [[mid + 1, hi], [lo, mid]];
    this.search(first[0], first[1], x, y, z, best);
    if (diff * diff < best.d2) this.search(second[0], second[1], x, y, z, best);
  }
}

// ───────────────────────────── ICP ─────────────────────────────

export interface IcpOptions {
  iterations?: number;
  /** Share of point pairs kept each round (the closest ones), 0.2 – 1. */
  keep?: number;
  /** Estimate a uniform scale as well (default true). */
  scale?: boolean;
}

export interface IcpResult {
  transform: Similarity;
  /** Root-mean-square distance of the kept pairs, in surface-model units. */
  rms: number;
  iterations: number;
}

/** Trimmed ICP from a starting transform. `src` is moved onto the cloud indexed by `tree`. */
export function icp(src: ArrayLike<number>, tree: KdTree, start: Similarity, opts: IcpOptions = {}): IcpResult {
  const n = src.length / 3;
  const iterations = opts.iterations ?? 30;
  const keep = Math.min(1, Math.max(0.2, opts.keep ?? 0.7));
  const paired = new Float64Array(n * 3);
  const d2 = new Float64Array(n);
  const order = new Uint32Array(n);
  const p = [0, 0, 0];
  let T = start;
  let rms = Infinity;
  let it = 0;
  for (; it < iterations; it++) {
    for (let k = 0; k < n; k++) {
      applySimilarity(T, src[k * 3], src[k * 3 + 1], src[k * 3 + 2], p);
      const nn = tree.nearest(p[0], p[1], p[2]);
      const j = nn.index * 3;
      paired[k * 3] = tree.pts[j];
      paired[k * 3 + 1] = tree.pts[j + 1];
      paired[k * 3 + 2] = tree.pts[j + 2];
      d2[k] = nn.d2;
      order[k] = k;
    }
    const m = Math.max(3, Math.floor(n * keep));
    const kept = order.sort((a, b) => d2[a] - d2[b]).subarray(0, m);
    let sum = 0;
    for (let k = 0; k < m; k++) sum += d2[kept[k]];
    const next = Math.sqrt(sum / m);
    const improved = rms - next;
    rms = Math.min(rms, next);
    T = fitSimilarity(src, paired, kept, { scale: opts.scale });
    if (improved >= 0 && improved < rms * 1e-4) break;
  }
  // Final error of the returned transform.
  let sum = 0;
  for (let k = 0; k < n; k++) {
    applySimilarity(T, src[k * 3], src[k * 3 + 1], src[k * 3 + 2], p);
    d2[k] = tree.nearest(p[0], p[1], p[2]).d2;
    order[k] = k;
  }
  const m = Math.max(3, Math.floor(n * keep));
  const kept = order.sort((a, b) => d2[a] - d2[b]).subarray(0, m);
  for (let k = 0; k < m; k++) sum += d2[kept[k]];
  return { transform: T, rms: Math.sqrt(sum / m), iterations: it };
}

/** The 24 rotations that map the coordinate axes onto themselves (row-major). */
export function axisRotations(): number[][] {
  const out: number[][] = [];
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const pm of perms) {
    for (let signs = 0; signs < 8; signs++) {
      const R = new Array(9).fill(0);
      for (let r = 0; r < 3; r++) R[r * 3 + pm[r]] = signs & (1 << r) ? -1 : 1;
      const det = R[0] * (R[4] * R[8] - R[5] * R[7]) - R[1] * (R[3] * R[8] - R[5] * R[6]) + R[2] * (R[3] * R[7] - R[4] * R[6]);
      if (det > 0) out.push(R);
    }
  }
  // Identity first, so it wins ties.
  out.sort((a, b) => Number(b[0] === 1 && b[4] === 1 && b[8] === 1) - Number(a[0] === 1 && a[4] === 1 && a[8] === 1));
  return out;
}

function bounds(pts: ArrayLike<number>) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < pts.length; i += 3) {
    for (let a = 0; a < 3; a++) {
      const v = pts[i + a];
      if (v < min[a]) min[a] = v;
      if (v > max[a]) max[a] = v;
    }
  }
  const size = [max[0] - min[0], max[1] - min[1], max[2] - min[2]];
  return { center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2], size, diag: Math.hypot(size[0], size[1], size[2]) };
}

function centroid(pts: ArrayLike<number>): number[] {
  const c = [0, 0, 0];
  const n = pts.length / 3 || 1;
  for (let i = 0; i < pts.length; i += 3) {
    c[0] += pts[i];
    c[1] += pts[i + 1];
    c[2] += pts[i + 2];
  }
  return [c[0] / n, c[1] / n, c[2] / n];
}

function subsample(pts: ArrayLike<number>, max: number): Float64Array {
  const n = pts.length / 3;
  if (n <= max) return Float64Array.from(pts);
  const out = new Float64Array(max * 3);
  const step = n / max;
  for (let k = 0; k < max; k++) {
    const i = Math.floor(k * step) * 3;
    out[k * 3] = pts[i];
    out[k * 3 + 1] = pts[i + 1];
    out[k * 3 + 2] = pts[i + 2];
  }
  return out;
}

export interface AutoAlignOptions {
  /** Try the 24 axis-aligned orientations (default true). Off = assume both models are already oriented alike. */
  searchOrientation?: boolean;
  /** Estimate scale (default true). Off when both files are known to use the same units. */
  scale?: boolean;
  keep?: number;
}

export interface AutoAlignResult {
  transform: Similarity;
  /** Root-mean-square distance of the best-matching pairs. */
  rms: number;
  /** rms as a fraction of the surface model's size (0.01 = 1 %); below about 0.01 the fit is usually seamless. */
  relativeError: number;
}

/**
 * Finds the similarity transform that places the layer's point cloud (`layer`) onto the surface's (`surface`).
 * Both are flat xyz arrays of points sampled on the models' surfaces (a few thousand each is plenty).
 * `start` (e.g. the current manual alignment) is tried as well, and wins ties.
 */
export function autoAlign(layer: ArrayLike<number>, surface: ArrayLike<number>, opts: AutoAlignOptions & { start?: Similarity } = {}): AutoAlignResult {
  const tree = new KdTree(Float64Array.from(surface));
  const sb = bounds(surface);
  const lb = bounds(layer);
  const sc = centroid(surface);
  const lc = centroid(layer);
  const coarse = subsample(layer, 600);
  const fine = subsample(layer, 4000);
  const scaleOn = opts.scale !== false;
  const keep = opts.keep ?? 0.7;
  const starts: Similarity[] = [];
  if (opts.start) starts.push(opts.start);
  const rotations = opts.searchOrientation === false ? [IDENTITY_SIMILARITY.R] : axisRotations();
  for (const R of rotations) {
    // Rotated layer bounds decide the starting scale (matching the largest extents) and centre.
    const rs = [0, 1, 2].map((r) => Math.abs(R[r * 3]) * lb.size[0] + Math.abs(R[r * 3 + 1]) * lb.size[1] + Math.abs(R[r * 3 + 2]) * lb.size[2]);
    const s = scaleOn && lb.diag > 0 ? Math.hypot(sb.size[0], sb.size[1], sb.size[2]) / Math.hypot(rs[0], rs[1], rs[2]) : 1;
    // Start both from matched bounding-box centres and from matched centroids: removing an outer part shifts the
    // bounds of a deeper layer, the centroid less so (and vice versa for exposed inner parts).
    for (const [from, to] of [[lb.center, sb.center], [lc, sc]]) {
      const rc = applySimilarity({ R, s, t: [0, 0, 0] }, from[0], from[1], from[2]);
      starts.push({ R, s, t: [to[0] - rc[0], to[1] - rc[1], to[2] - rc[2]] });
    }
  }
  const tried = starts.map((st) => icp(coarse, tree, st, { iterations: 12, keep, scale: scaleOn }));
  const lowest = Math.min(...tried.map((r) => r.rms));
  // The preferred starts (the current alignment, then the unrotated ones) win unless a turned one is clearly better.
  const preferred = opts.start ? 3 : 2;
  const best = tried.slice(0, preferred).find((r) => r.rms <= lowest * 1.15) ?? tried.find((r) => r.rms === lowest)!;
  const refined = icp(fine, tree, best.transform, { iterations: 60, keep, scale: scaleOn });
  const diag = sb.diag || 1;
  return { transform: refined.transform, rms: refined.rms, relativeError: refined.rms / diag };
}

// ───────────────────────────── layer transforms ─────────────────────────────

const D2R = Math.PI / 180;

/** Rotation matrix (row-major) of Euler angles in degrees, XYZ order (as Three.js: R = Rx · Ry · Rz). */
export function eulerXYZToMatrix(deg: [number, number, number] | number[]): number[] {
  const [a, b, c] = [deg[0] * D2R, deg[1] * D2R, deg[2] * D2R];
  const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cc = Math.cos(c), sc = Math.sin(c);
  return [
    cb * cc, -cb * sc, sb,
    ca * sc + sa * sb * cc, ca * cc - sa * sb * sc, -sa * cb,
    sa * sc - ca * sb * cc, sa * cc + ca * sb * sc, ca * cb,
  ];
}

/** Euler angles in degrees (XYZ order) of a rotation matrix (row-major). */
export function matrixToEulerXYZ(R: number[]): [number, number, number] {
  const m13 = Math.max(-1, Math.min(1, R[2]));
  const y = Math.asin(m13);
  let x: number;
  let z: number;
  if (Math.abs(m13) < 0.9999999) {
    x = Math.atan2(-R[5], R[8]);
    z = Math.atan2(-R[1], R[0]);
  } else {
    x = Math.atan2(R[7], R[4]);
    z = 0;
  }
  const r = (v: number) => Math.round((v / D2R) * 1e4) / 1e4 || 0;
  return [r(x), r(y), r(z)];
}

export interface TransformLike {
  position: [number, number, number] | number[];
  rotation: [number, number, number] | number[];
  scale: number;
}

export function transformToSimilarity(t: TransformLike): Similarity {
  return { R: eulerXYZToMatrix(t.rotation), s: t.scale, t: [t.position[0], t.position[1], t.position[2]] };
}

export function similarityToTransform(T: Similarity): { position: [number, number, number]; rotation: [number, number, number]; scale: number } {
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;
  return { position: [r6(T.t[0]), r6(T.t[1]), r6(T.t[2])], rotation: matrixToEulerXYZ(T.R), scale: Math.round(T.s * 1e6) / 1e6 };
}

/**
 * Changes rotation and/or scale while keeping `pivot` (a point in the layer's own space, typically the centre
 * of its bounds) where it is now, so turning or resizing the layer does not swing it away.
 */
export function editAboutPivot<T extends TransformLike>(current: T, next: Partial<Pick<TransformLike, 'rotation' | 'scale'>>, pivot: number[]): T {
  const before = applySimilarity(transformToSimilarity(current), pivot[0], pivot[1], pivot[2]);
  const rotation = (next.rotation ?? current.rotation) as [number, number, number];
  const scale = next.scale ?? current.scale;
  const moved = applySimilarity({ R: eulerXYZToMatrix(rotation), s: scale, t: [0, 0, 0] }, pivot[0], pivot[1], pivot[2]);
  const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;
  return { ...current, rotation, scale, position: [r6(before[0] - moved[0]), r6(before[1] - moved[1]), r6(before[2] - moved[2])] };
}
