/**
 * Pure geometry of the quiz's drawn answer areas (see `RegionOutline` in types.ts). No Three.js, so it is
 * unit-tested directly; ViewerCore supplies the 3D parts (projection and visibility).
 */
import { MAX_OUTLINE_POINTS, type Annotation, type Vec3 } from './types';

export type Pt = [number, number];

const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];

/** True when the annotation has a usable drawn answer area. */
export function hasRegion(a: Pick<Annotation, 'region'>): boolean {
  return !!a.region && a.region.outlines.length > 0;
}

/**
 * Projects a point onto an outline's drawing plane (perspective from the eye). Null when the point is at or
 * behind the eye.
 */
export function projectToOutline(o: { eye: Vec3; forward: Vec3; up: Vec3 }, p: Vec3): Pt | null {
  const d = sub(p, o.eye);
  const f = dot(d, o.forward);
  if (f <= 1e-12) return null;
  const right = cross(o.forward, o.up);
  return [dot(d, right) / f, dot(d, o.up) / f];
}

/** Even–odd point-in-polygon test (handles self-crossing freehand loops). */
export function pointInPolygon(p: Pt, poly: readonly Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy));
}

/** Shortest distance from a point to the polygon's edge (including the closing edge). */
export function distanceToEdge(p: Pt, poly: readonly Pt[]): number {
  let best = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) best = Math.min(best, distToSegment(p, poly[j], poly[i]));
  return best;
}

/** Size of an outline: the larger of its width and height. */
export function outlineSize(poly: readonly Pt[]): number {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of poly) {
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  return poly.length ? Math.max(maxX - minX, maxY - minY) : 0;
}

/**
 * Inside the outline, grown (positive) or shrunk (negative) around its edge by `allowancePercent` of the
 * outline's size. With +5 a point up to 5% of the structure's size outside the line still counts.
 */
export function insideWithAllowance(p: Pt, poly: readonly Pt[], allowancePercent: number): boolean {
  if (poly.length < 3) return false;
  const inside = pointInPolygon(p, poly);
  if (!allowancePercent) return inside;
  const margin = (Math.abs(allowancePercent) / 100) * outlineSize(poly);
  const d = distanceToEdge(p, poly);
  return allowancePercent > 0 ? inside || d <= margin : inside && d >= margin;
}

/** Absolute area (shoelace). */
export function polygonArea(poly: readonly Pt[]): number {
  let s = 0;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) s += poly[j][0] * poly[i][1] - poly[i][0] * poly[j][1];
  return Math.abs(s) / 2;
}

/**
 * Tidies a freehand loop for storage: drops points closer than 0.5% of its size to the previous kept one,
 * thins it to at most `max` points and rounds the coordinates. Returns null when it is too small to use.
 */
export function simplifyOutline(points: readonly Pt[], max = MAX_OUTLINE_POINTS): Pt[] | null {
  const pts = points.filter((p) => Number.isFinite(p[0]) && Number.isFinite(p[1]));
  if (pts.length < 3) return null;
  const size = outlineSize(pts);
  if (!(size > 0)) return null;
  const minStep = size * 0.005;
  let kept: Pt[] = [pts[0]];
  for (const p of pts.slice(1)) {
    const last = kept[kept.length - 1];
    if (Math.hypot(p[0] - last[0], p[1] - last[1]) >= minStep) kept.push(p);
  }
  if (kept.length > max) {
    const step = kept.length / max;
    kept = Array.from({ length: max }, (_, i) => kept[Math.floor(i * step)]);
  }
  const round = (v: number) => Math.round(v * 1e6) / 1e6;
  const out = kept.map(([x, y]) => [round(x), round(y)] as Pt);
  // A loop that encloses (almost) nothing, e.g. a straight stroke, is not an area.
  if (out.length < 3 || polygonArea(out) < size * size * 0.01) return null;
  return out;
}
