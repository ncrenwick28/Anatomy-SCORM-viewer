import { describe, expect, it } from 'vitest';
import { Coverage, layoutTags, type LayoutItem, type Rect } from '../../src/viewer/labelLayout';

const overlaps = (a: Rect, b: Rect) => Math.min(a.x1, b.x1) > Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) > Math.max(a.y0, b.y0);
const item = (key: string, x: number, y: number, extra: Partial<LayoutItem> = {}): LayoutItem => ({ key, x, y, width: 90, height: 28, reserve: true, ...extra });

describe('Coverage', () => {
  it('reports the covered fraction of a rectangle and the centre of the model', () => {
    const c = new Coverage(400, 300, [{ x0: 100, y0: 100, x1: 200, y1: 200 }]);
    expect(c.fraction({ x0: 100, y0: 100, x1: 200, y1: 200 })).toBeCloseTo(1);
    expect(c.fraction({ x0: 0, y0: 0, x1: 50, y1: 50 })).toBe(0);
    expect(c.fraction({ x0: 150, y0: 100, x1: 250, y1: 200 })).toBeCloseTo(0.5);
    expect(c.centre!.x).toBeCloseTo(150, 0);
    expect(c.centre!.y).toBeCloseTo(150, 0);
  });
});

describe('layoutTags', () => {
  const model = [{ x0: 300, y0: 200, x1: 500, y1: 500 }];
  const opts = { width: 800, height: 700, obstacles: model };

  it('moves the label off the anchor point, outwards from the model', () => {
    const p = layoutTags([item('a', 480, 350)], opts).get('a')!;
    expect(480 > p.rect.x0 && 480 < p.rect.x1 && 350 > p.rect.y0 && 350 < p.rect.y1).toBe(false);
    expect(p.cx).toBeGreaterThan(480); // anchor is right of centre, so the label goes right
    expect(p.rect.x0).toBeGreaterThanOrEqual(500 - 1); // and clears the model
    // the leader line ends on the label's edge
    expect(Math.abs(p.lx - (p.cx - 45)) < 1.5 || Math.abs(Math.abs(p.ly - p.cy) - 14) < 1.5).toBe(true);
  });

  it('keeps labels apart and off other anchors when points are crowded', () => {
    const items = [item('a', 490, 300), item('b', 490, 320), item('c', 490, 340), item('d', 470, 330)];
    const out = layoutTags(items, opts);
    const placed = items.map((i) => out.get(i.key)!);
    for (let i = 0; i < placed.length; i++)
      for (let j = i + 1; j < placed.length; j++) expect(overlaps(placed[i].rect, placed[j].rect)).toBe(false);
    for (const p of placed) for (const o of items) expect(o.x > p.rect.x0 && o.x < p.rect.x1 && o.y > p.rect.y0 && o.y < p.rect.y1).toBe(false);
  });

  it('keeps a reserved label off other dots, while unreserved previews do not block it', () => {
    const out = layoutTags([item('hover', 490, 300, { reserve: false }), item('sel', 490, 320)], opts);
    const sel = out.get('sel')!;
    expect(490 > sel.rect.x0 - 7 && 490 < sel.rect.x1 + 7 && 300 > sel.rect.y0 - 7 && 300 < sel.rect.y1 + 7).toBe(false);
    expect(out.get('hover')).toBeDefined();
  });

  it('keeps the selected label inside the viewport and out from under toolbars', () => {
    const ui = [{ x0: 0, y0: 0, x1: 800, y1: 60 }];
    const p = layoutTags([item('s', 760, 70, { width: 160 })], { ...opts, ui }).get('s')!;
    expect(p.rect.x0).toBeGreaterThanOrEqual(0);
    expect(p.rect.x1).toBeLessThanOrEqual(800);
    expect(p.rect.y0).toBeGreaterThanOrEqual(60);
    expect(p.cx).toBeLessThan(760);
  });

  it("keeps last frame's slot when it is still good, so labels do not flicker", () => {
    const first = layoutTags([item('a', 480, 350)], opts).get('a')!;
    const previous = new Map([['a', first.slot]]);
    const again = layoutTags([item('a', 481, 351)], { ...opts, previous }).get('a')!;
    expect(again.slot).toBe(first.slot);
  });
});
