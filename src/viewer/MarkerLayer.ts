/**
 * Imperative DOM layer that draws annotation markers over the 3D canvas.
 *
 * Each annotation is just a small, slightly see-through dot on the structure, so the model stays clear.
 * Selecting a dot draws a thin leader line out to a label with the structure's name, placed by
 * `layoutTags` off the model, away from other dots and inside the viewport. Hovering or focusing a dot
 * previews its line and name the same way. Markers are real <button> elements (screen-reader and pointer
 * friendly). Dots that sit on top of each other are merged into a small "+n" cluster that opens a short list.
 */

import { layoutTags, type LayoutItem, type Rect } from './labelLayout';

export interface DisplayMarker {
  id: string;
  /** 1-based number shown on the marker (matches the list). */
  num: number;
  label: string;
  x: number;
  y: number;
  selected: boolean;
  /** Drawn as a faint dashed "behind the surface" marker. */
  ghost: boolean;
}

interface Cluster {
  leader: DisplayMarker;
  members: DisplayMarker[];
}

export interface MarkerRenderOptions {
  /** Screen rectangles of the visible model parts, so tags can be placed off the model. */
  obstacles?: Rect[];
}

const CLUSTER_RADIUS = 12;
const LABEL_H = 28;

export class MarkerLayer {
  readonly el: HTMLDivElement;
  private elements = new Map<string, HTMLButtonElement>();
  private slots = new Map<string, number>();
  private uiCache: { at: number; rects: Rect[] } | null = null;
  private measurer: HTMLSpanElement | null = null;
  private widths = new Map<string, number>();
  private popover: HTMLDivElement | null = null;
  private popoverOwner: string | null = null;
  private readonly onDocPointerDown = (e: PointerEvent) => {
    if (this.popover && !this.popover.contains(e.target as Node) && !(e.target as HTMLElement).closest?.('.av-marker--cluster')) this.closePopover();
  };

  constructor(
    container: HTMLElement,
    private readonly onSelect: (id: string) => void,
  ) {
    this.el = document.createElement('div');
    this.el.className = 'av-markers';
    this.el.setAttribute('role', 'group');
    this.el.setAttribute('aria-label', 'Annotation markers');
    container.appendChild(this.el);
    document.addEventListener('pointerdown', this.onDocPointerDown, true);
  }

  render(markers: DisplayMarker[], width: number, height = 0, opts: MarkerRenderOptions = {}): void {
    const seen = new Set<string>();
    const clusters = this.cluster(markers);
    const keyOf = (c: Cluster) => (c.members.length === 1 ? c.leader.id : `cluster:${c.leader.id}`);
    const maxLabel = Math.max(80, Math.min(240, width * 0.5));
    // Every single annotation gets a slot for its name label (shown when selected, previewed on hover or focus);
    // only the selected one reserves its space so the others steer clear of it.
    const items: LayoutItem[] = [];
    for (const c of clusters) {
      if (c.members.length !== 1) continue;
      items.push({ key: keyOf(c), x: c.leader.x, y: c.leader.y, width: Math.min(maxLabel, this.labelWidth(c.leader.label)), height: LABEL_H, reserve: c.leader.selected });
    }
    // Clusters' dots are avoided too, but have no label of their own.
    const dots: LayoutItem[] = clusters.filter((c) => c.members.length > 1).map((c) => ({ key: keyOf(c), x: c.leader.x, y: c.leader.y, width: 0, height: 0, reserve: false }));
    const placements =
      width > 0 && height > 0 && items.length
        ? layoutTags(items, { width, height, obstacles: opts.obstacles ?? [], previous: this.slots, ui: this.uiRects(), dots })
        : new Map();
    this.slots = new Map([...placements].map(([k, p]) => [k, p.slot]));
    for (const c of clusters) {
      const solo = c.members.length === 1;
      const key = keyOf(c);
      seen.add(key);
      let btn = this.elements.get(key);
      if (!btn) {
        btn = this.create(solo);
        this.elements.set(key, btn);
        this.el.appendChild(btn);
      }
      this.update(btn, c, solo);
      if (!solo) continue;
      const p = placements.get(key);
      const line = btn.children[0] as HTMLElement;
      const label = btn.children[2] as HTMLElement;
      const { x, y } = c.leader;
      const w = Math.min(maxLabel, this.labelWidth(c.leader.label));
      const cx = p ? p.cx : x + 28 + w / 2;
      const cy = p ? p.cy : y;
      const lx = p ? p.lx : x + 28;
      const ly = p ? p.ly : y;
      label.style.width = `${w.toFixed(1)}px`;
      label.style.transform = `translate(${(cx - x - w / 2).toFixed(1)}px, ${(cy - y - LABEL_H / 2).toFixed(1)}px)`;
      line.style.width = `${Math.hypot(lx - x, ly - y).toFixed(1)}px`;
      line.style.transform = `rotate(${Math.atan2(ly - y, lx - x).toFixed(4)}rad)`;
    }
    for (const [key, btn] of this.elements) {
      if (!seen.has(key)) {
        if (this.popoverOwner === key) this.closePopover();
        btn.remove();
        this.elements.delete(key);
      }
    }
  }

  /** Rendered width of a name label, measured once per text with the label's own styles. */
  private labelWidth(text: string): number {
    let w = this.widths.get(text);
    if (w !== undefined) return w;
    if (!this.measurer) {
      this.measurer = document.createElement('span');
      this.measurer.className = 'av-marker__label';
      this.measurer.setAttribute('aria-hidden', 'true');
      this.measurer.style.cssText = 'display:block;visibility:hidden;position:absolute;left:0;top:0;width:auto;max-width:none;';
      this.el.appendChild(this.measurer);
    }
    this.measurer.textContent = text;
    w = Math.ceil(this.measurer.getBoundingClientRect().width) + 1;
    if (!w || w < 2) return text.length * 7.6 + 24; // not laid out yet (hidden viewer): estimate, don't cache
    if (this.widths.size > 500) this.widths.clear();
    this.widths.set(text, w);
    return w;
  }

  /**
   * Buttons and toolbars laid over the viewport (view controls, the authoring toolbar, banners), in this layer's
   * coordinates. Measured at most a few times a second, before this frame's writes, so it costs no extra layout.
   */
  private uiRects(): Rect[] {
    const now = performance.now();
    if (this.uiCache && now - this.uiCache.at < 400) return this.uiCache.rects;
    const rects: Rect[] = [];
    const vp = this.el.closest('.vp') ?? this.el.parentElement;
    const root = vp?.parentElement ?? vp;
    if (root) {
      const host = this.el.getBoundingClientRect();
      for (const node of root.querySelectorAll<HTMLElement>('button, a[href], input, select, [role="toolbar"], [role="status"], [role="alert"]')) {
        if (this.el.contains(node) || node.closest('.vp__host')) continue;
        const r = node.getBoundingClientRect();
        if (!r.width || !r.height) continue;
        if (r.right < host.left || r.left > host.right || r.bottom < host.top || r.top > host.bottom) continue;
        rects.push({ x0: r.left - host.left - 4, y0: r.top - host.top - 4, x1: r.right - host.left + 4, y1: r.bottom - host.top + 4 });
      }
    }
    this.uiCache = { at: now, rects };
    return rects;
  }

  clear() {
    this.render([], 0);
  }

  closePopover() {
    this.popover?.remove();
    this.popover = null;
    this.popoverOwner = null;
  }

  destroy() {
    document.removeEventListener('pointerdown', this.onDocPointerDown, true);
    this.closePopover();
    this.el.remove();
    this.elements.clear();
  }

  private cluster(markers: DisplayMarker[]): Cluster[] {
    const clusters: Cluster[] = [];
    // The selected marker is never merged; everything else is grouped greedily by screen distance.
    const selected = markers.filter((m) => m.selected);
    const others = markers.filter((m) => !m.selected);
    for (const m of selected) clusters.push({ leader: m, members: [m] });
    const grouped: Cluster[] = [];
    for (const m of others) {
      const hit = grouped.find((c) => Math.hypot(c.leader.x - m.x, c.leader.y - m.y) < CLUSTER_RADIUS);
      if (hit) hit.members.push(m);
      else grouped.push({ leader: m, members: [m] });
    }
    return clusters.concat(grouped);
  }

  /** Builds: leader line, dot on the structure, and the name label (or, for a cluster, its "+n" count). */
  private create(solo: boolean): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.className = 'av-marker';
    const line = document.createElement('span');
    line.className = 'av-marker__line';
    const dot = document.createElement('span');
    dot.className = 'av-marker__dot';
    btn.append(line, dot);
    const label = document.createElement('span');
    label.className = solo ? 'av-marker__label' : 'av-marker__count';
    btn.appendChild(label);
    return btn;
  }

  private update(btn: HTMLButtonElement, c: Cluster, solo: boolean): void {
    const { leader } = c;
    btn.style.transform = `translate3d(${leader.x.toFixed(1)}px, ${leader.y.toFixed(1)}px, 0)`;
    btn.style.zIndex = leader.selected ? '3' : leader.ghost ? '1' : '2';
    const text = btn.children[2] as HTMLElement;
    if (solo) {
      if (text.textContent !== leader.label) text.textContent = leader.label;
      text.title = leader.label;
      const aria = `${leader.num}. ${leader.label}${leader.ghost ? ' (behind the surface)' : ''}`;
      if (btn.getAttribute('aria-label') !== aria) btn.setAttribute('aria-label', aria);
      btn.setAttribute('aria-pressed', String(leader.selected));
      btn.classList.toggle('av-marker--selected', leader.selected);
      btn.classList.toggle('av-marker--ghost', leader.ghost);
      btn.classList.remove('av-marker--cluster');
      btn.onclick = (e) => {
        e.stopPropagation();
        this.closePopover();
        this.onSelect(leader.id);
      };
    } else {
      const count = `+${c.members.length}`;
      if (text.textContent !== count) text.textContent = count;
      btn.classList.add('av-marker--cluster');
      btn.classList.remove('av-marker--selected', 'av-marker--ghost');
      btn.setAttribute('aria-label', `${c.members.length} annotations close together. Open a list to choose one.`);
      btn.removeAttribute('aria-pressed');
      btn.onclick = (e) => {
        e.stopPropagation();
        this.openPopover(`cluster:${leader.id}`, c, btn);
      };
    }
  }

  private openPopover(key: string, c: Cluster, anchor: HTMLElement) {
    if (this.popoverOwner === key) {
      this.closePopover();
      return;
    }
    this.closePopover();
    const pop = document.createElement('div');
    pop.className = 'av-cluster-pop';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', 'Annotations at this spot');
    const ordered = [...c.members].sort((a, b) => a.num - b.num);
    for (const m of ordered) {
      const item = document.createElement('button');
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.className = 'av-cluster-pop__item';
      const n = document.createElement('span');
      n.className = 'av-cluster-pop__num';
      n.textContent = String(m.num);
      const t = document.createElement('span');
      t.textContent = m.label;
      item.append(n, t);
      item.onclick = (e) => {
        e.stopPropagation();
        this.closePopover();
        this.onSelect(m.id);
      };
      pop.appendChild(item);
    }
    pop.onkeydown = (e) => {
      const items = Array.from(pop.querySelectorAll<HTMLButtonElement>('button'));
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        this.closePopover();
        anchor.focus();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        items[(i + 1) % items.length]?.focus();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        items[(i - 1 + items.length) % items.length]?.focus();
      }
    };
    pop.style.transform = anchor.style.transform;
    this.el.appendChild(pop);
    this.popover = pop;
    this.popoverOwner = key;
    (pop.querySelector('button') as HTMLButtonElement | null)?.focus();
  }
}
