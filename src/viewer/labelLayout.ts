/**
 * Places annotation tags (the numbered badge, and for the selected annotation its name) away from the
 * point they label, joined to it by a leader line, so the tag does not sit on the structure itself.
 *
 * Pure screen-space geometry so it can be unit tested. Each frame the viewer passes the anchors and the
 * screen rectangles of the visible meshes; the layout greedily places tags (selected first) at the
 * cheapest of a ring of candidate angles and lengths, scoring:
 *  - overlap with tags already placed, other anchor dots and leader lines (strongly avoided),
 *  - running off the viewport or under buttons and toolbars drawn over it,
 *  - how much of the tag covers the model (so tags drift out to empty background where there is room),
 *  - a small cost for longer lines and for turning away from "outwards from the model's centre",
 *  - a bonus for keeping last frame's slot, so tags do not flicker from side to side while the model turns.
 */

export interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface LayoutItem {
  key: string;
  /** Anchor (the point on the structure), in viewport pixels. */
  x: number;
  y: number;
  /** Width of the name shown beside the badge (0 when only the number shows). */
  labelWidth: number;
  /** Placed first and weighs covering the model more. */
  selected: boolean;
}

export type TagSide = 'left' | 'right';

export interface Placement {
  /** Centre of the numbered badge. */
  bx: number;
  by: number;
  /** Which side of the badge the name grows to. */
  side: TagSide;
  /** Where the leader line ends (the badge's edge). */
  lx: number;
  ly: number;
  /** The tag's whole box (badge plus name). */
  rect: Rect;
  /** Candidate slot, kept between frames for stability. */
  slot: number;
}

export interface LayoutOptions {
  width: number;
  height: number;
  /** Screen rectangles of the visible model parts. */
  obstacles: Rect[];
  /** Slots chosen last frame, by key. */
  previous?: Map<string, number>;
  /** Screen rectangles of buttons and toolbars drawn over the viewport, which would hide a tag. */
  ui?: Rect[];
}

/** Badge radius in pixels. */
export const BADGE_R = 11;
const LABEL_GAP = 5;
const LABEL_H = 26;
const CELL = 10;

const ANGLE_OFFSETS = [0, 22, -22, 45, -45, 70, -70, 95, -95, 125, -125, 155, -155, 180].map((d) => (d * Math.PI) / 180);
const LENGTHS = [30, 52, 80, 115];

/** Coverage of the screen by the model, on a coarse grid with a summed-area table for O(1) rectangle queries. */
export class Coverage {
  private readonly cols: number;
  private readonly rows: number;
  private readonly sat: Int32Array;
  /** Centroid of the covered cells (the model's visual centre), or null when nothing is covered. */
  readonly centre: { x: number; y: number } | null;

  constructor(width: number, height: number, rects: Rect[]) {
    const cols = Math.max(1, Math.ceil(width / CELL));
    const rows = Math.max(1, Math.ceil(height / CELL));
    this.cols = cols;
    this.rows = rows;
    // 2D difference array: each rectangle costs four writes however large it is.
    const diff = new Int32Array((cols + 1) * (rows + 1));
    for (const r of rects) {
      const c0 = Math.max(0, Math.floor(r.x0 / CELL));
      const c1 = Math.min(cols, Math.ceil(r.x1 / CELL));
      const r0 = Math.max(0, Math.floor(r.y0 / CELL));
      const r1 = Math.min(rows, Math.ceil(r.y1 / CELL));
      if (c1 <= c0 || r1 <= r0) continue;
      diff[r0 * (cols + 1) + c0]++;
      diff[r0 * (cols + 1) + c1]--;
      diff[r1 * (cols + 1) + c0]--;
      diff[r1 * (cols + 1) + c1]++;
    }
    const sat = new Int32Array((cols + 1) * (rows + 1));
    let sx = 0;
    let sy = 0;
    let n = 0;
    const run = new Int32Array(cols + 1);
    for (let y = 0; y < rows; y++) {
      let acc = 0;
      let rowCovered = 0;
      for (let x = 0; x < cols; x++) {
        acc += diff[y * (cols + 1) + x];
        run[x] += acc; // running column sums of the difference array give the coverage count
        const covered = run[x] > 0 ? 1 : 0;
        if (covered) {
          sx += x;
          sy += y;
          n++;
        }
        rowCovered += covered;
        sat[(y + 1) * (cols + 1) + (x + 1)] = sat[y * (cols + 1) + (x + 1)] + rowCovered;
      }
    }
    this.sat = sat;
    this.centre = n ? { x: (sx / n + 0.5) * CELL, y: (sy / n + 0.5) * CELL } : null;
  }

  /** Fraction (0–1) of a rectangle that covers the model. */
  fraction(r: Rect): number {
    const c0 = Math.max(0, Math.min(this.cols, Math.floor(r.x0 / CELL)));
    const c1 = Math.max(0, Math.min(this.cols, Math.ceil(r.x1 / CELL)));
    const r0 = Math.max(0, Math.min(this.rows, Math.floor(r.y0 / CELL)));
    const r1 = Math.max(0, Math.min(this.rows, Math.ceil(r.y1 / CELL)));
    const area = (c1 - c0) * (r1 - r0);
    if (area <= 0) return 0;
    const w = this.cols + 1;
    const s = this.sat[r1 * w + c1] - this.sat[r0 * w + c1] - this.sat[r1 * w + c0] + this.sat[r0 * w + c0];
    return s / area;
  }
}

function tagRect(bx: number, by: number, side: TagSide, labelWidth: number): Rect {
  const pad = 3;
  if (!labelWidth) return { x0: bx - BADGE_R - pad, y0: by - BADGE_R - pad, x1: bx + BADGE_R + pad, y1: by + BADGE_R + pad };
  const h = Math.max(BADGE_R * 2, LABEL_H) / 2 + pad;
  return side === 'right'
    ? { x0: bx - BADGE_R - pad, y0: by - h, x1: bx + BADGE_R + LABEL_GAP + labelWidth + pad, y1: by + h }
    : { x0: bx - BADGE_R - LABEL_GAP - labelWidth - pad, y0: by - h, x1: bx + BADGE_R + pad, y1: by + h };
}

function overlapArea(a: Rect, b: Rect): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return w > 0 && h > 0 ? w * h : 0;
}

function segmentsCross(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number): boolean {
  const d1 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  const d2 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  const d3 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  const d4 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  return d1 * d2 < 0 && d3 * d4 < 0;
}

function segmentRectHit(ax: number, ay: number, bx: number, by: number, r: Rect): boolean {
  // Samples the segment; tags are small so a handful of samples is enough.
  for (let t = 0.15; t <= 1; t += 0.17) {
    const x = ax + (bx - ax) * t;
    const y = ay + (by - ay) * t;
    if (x > r.x0 && x < r.x1 && y > r.y0 && y < r.y1) return true;
  }
  return false;
}

function pointSegmentDistance(px: number, py: number, ax: number, ay: number, bx: number, by: number): number {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy || 1;
  const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / len2));
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t));
}

export function layoutTags(items: LayoutItem[], opts: LayoutOptions): Map<string, Placement> {
  const { width, height, previous } = opts;
  const ui = opts.ui ?? [];
  const coverage = new Coverage(width, height, opts.obstacles);
  const centre = coverage.centre ?? { x: width / 2, y: height / 2 };
  // Shorter lines on small viewports (phones), longer on large ones.
  const scale = Math.max(0.65, Math.min(1.15, Math.min(width, height) / 620));
  const lengths = LENGTHS.map((l) => l * scale);

  const order = [...items].sort((a, b) => Number(b.selected) - Number(a.selected));
  const placedRects: Rect[] = [];
  const placedLines: [number, number, number, number][] = [];
  const out = new Map<string, Placement>();

  for (const it of order) {
    let base = Math.atan2(it.y - centre.y, it.x - centre.x);
    if (Math.hypot(it.x - centre.x, it.y - centre.y) < 4) base = -Math.PI / 4; // at the centre: up and to the right
    const prevSlot = previous?.get(it.key);
    let best: Placement | null = null;
    let bestCost = Infinity;
    for (let ai = 0; ai < ANGLE_OFFSETS.length; ai++) {
      const ang = base + ANGLE_OFFSETS[ai];
      const dx = Math.cos(ang);
      const dy = Math.sin(ang);
      const side: TagSide = dx < -0.2 ? 'left' : dx > 0.2 ? 'right' : it.x < centre.x ? 'left' : 'right';
      for (let li = 0; li < lengths.length; li++) {
        const slot = ai * lengths.length + li;
        const len = lengths[li];
        const bx = it.x + dx * (len + BADGE_R);
        const by = it.y + dy * (len + BADGE_R);
        const lx = it.x + dx * len;
        const ly = it.y + dy * len;
        const rect = tagRect(bx, by, side, it.labelWidth);
        let cost = len * 0.35 + Math.abs(ANGLE_OFFSETS[ai]) * 14;
        if (rect.x0 < 2 || rect.y0 < 2 || rect.x1 > width - 2 || rect.y1 > height - 2) cost += 3000;
        for (const u of ui) if (overlapArea(rect, u) > 0) cost += 1500;
        cost += coverage.fraction(rect) * (it.selected ? 140 : 70);
        for (const r of placedRects) {
          const a = overlapArea(rect, r);
          if (a > 0) cost += 900 + a;
          if (segmentRectHit(it.x, it.y, lx, ly, r)) cost += 250;
        }
        for (const l of placedLines) {
          if (segmentsCross(it.x, it.y, lx, ly, l[0], l[1], l[2], l[3])) cost += 160;
          // a tag sitting on another annotation's leader line hides where it points
          if (segmentRectHit(l[0], l[1], l[2], l[3], rect)) cost += 200;
        }
        for (const o of items) {
          if (o === it) continue;
          if (o.x > rect.x0 - 7 && o.x < rect.x1 + 7 && o.y > rect.y0 - 7 && o.y < rect.y1 + 7) cost += 350;
          else if (pointSegmentDistance(o.x, o.y, it.x, it.y, lx, ly) < 7) cost += 180;
        }
        if (slot === prevSlot) cost -= 30;
        if (cost < bestCost) {
          bestCost = cost;
          best = { bx, by, side, lx, ly, rect, slot };
        }
      }
    }
    if (best) {
      out.set(it.key, best);
      placedRects.push(best.rect);
      placedLines.push([it.x, it.y, best.lx, best.ly]);
    }
  }
  return out;
}
