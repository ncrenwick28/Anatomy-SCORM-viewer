/**
 * Imperative DOM layer that draws annotation markers over the 3D canvas.
 *
 * Each annotation is a small, slightly see-through dot on the structure with a thin leader line out to
 * its numbered tag, so nothing large sits on the structure being labelled. Tags are laid out by
 * `layoutTags` to avoid the model, each other and the viewport edges. Only numbers show; the full name
 * appears for the selected annotation or on hover/focus, so crowded models never fill the viewport with
 * text. Markers are real <button> elements (screen-reader and pointer friendly); the dot and the tag are
 * both part of the button, so either can be clicked. Dots that sit on top of each other are merged into
 * a "+n" cluster that opens a short list.
 */

import { BADGE_R, layoutTags, type LayoutItem, type Rect } from './labelLayout';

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
const LABEL_FONT = "600 13px system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const LABEL_PAD = 20;

let measureCtx: CanvasRenderingContext2D | null | undefined;
const widthCache = new Map<string, number>();
function labelWidth(text: string): number {
  let w = widthCache.get(text);
  if (w !== undefined) return w;
  if (measureCtx === undefined) measureCtx = document.createElement('canvas').getContext('2d');
  if (measureCtx) {
    measureCtx.font = LABEL_FONT;
    w = measureCtx.measureText(text).width + LABEL_PAD;
  } else w = text.length * 7.6 + LABEL_PAD;
  if (widthCache.size > 500) widthCache.clear();
  widthCache.set(text, w);
  return w;
}

export class MarkerLayer {
  readonly el: HTMLDivElement;
  private elements = new Map<string, HTMLButtonElement>();
  private slots = new Map<string, number>();
  private uiCache: { at: number; rects: Rect[] } | null = null;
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
    // The name of the selected annotation is always shown, so its tag is laid out with the name's width.
    const maxLabel = Math.max(80, Math.min(240, width * 0.5));
    const items: LayoutItem[] = clusters.map((c) => ({
      key: keyOf(c),
      x: c.leader.x,
      y: c.leader.y,
      selected: c.members.length === 1 && c.leader.selected,
      labelWidth: c.members.length === 1 && c.leader.selected ? Math.min(maxLabel, labelWidth(c.leader.label)) : 0,
    }));
    const placements =
      width > 0 && height > 0
        ? layoutTags(items, { width, height, obstacles: opts.obstacles ?? [], previous: this.slots, ui: this.uiRects() })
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
      const p = placements.get(key);
      const line = btn.children[0] as HTMLElement;
      const tag = btn.children[2] as HTMLElement;
      const { x, y } = c.leader;
      const bx = p ? p.bx : x + 24 + BADGE_R;
      const by = p ? p.by : y;
      const lx = p ? p.lx : x + 24;
      const ly = p ? p.ly : y;
      tag.style.transform = `translate(${(bx - x).toFixed(1)}px, ${(by - y).toFixed(1)}px)`;
      line.style.width = `${Math.hypot(lx - x, ly - y).toFixed(1)}px`;
      line.style.transform = `rotate(${Math.atan2(ly - y, lx - x).toFixed(4)}rad)`;
      if (solo) (tag.lastElementChild as HTMLElement).style.maxWidth = `${maxLabel}px`;
      btn.classList.toggle('av-marker--left', (p?.side ?? 'right') === 'left');
      if (this.popoverOwner === key && this.popover) this.popover.style.transform = `translate3d(${bx.toFixed(1)}px, ${by.toFixed(1)}px, 0)`;
    }
    for (const [key, btn] of this.elements) {
      if (!seen.has(key)) {
        if (this.popoverOwner === key) this.closePopover();
        btn.remove();
        this.elements.delete(key);
      }
    }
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

  /** Builds: leader line, dot on the structure, and the tag (number badge plus name). */
  private create(solo: boolean): HTMLButtonElement {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.tabIndex = -1;
    btn.className = 'av-marker';
    const line = document.createElement('span');
    line.className = 'av-marker__line';
    const dot = document.createElement('span');
    dot.className = 'av-marker__dot';
    const tag = document.createElement('span');
    tag.className = 'av-marker__tag';
    const num = document.createElement('span');
    num.className = 'av-marker__num';
    tag.appendChild(num);
    if (solo) {
      const label = document.createElement('span');
      label.className = 'av-marker__label';
      tag.appendChild(label);
    }
    btn.append(line, dot, tag);
    return btn;
  }

  private update(btn: HTMLButtonElement, c: Cluster, solo: boolean): void {
    const { leader } = c;
    btn.style.transform = `translate3d(${leader.x.toFixed(1)}px, ${leader.y.toFixed(1)}px, 0)`;
    btn.style.zIndex = leader.selected ? '3' : leader.ghost ? '1' : '2';
    const tag = btn.children[2] as HTMLElement;
    const num = tag.firstElementChild as HTMLElement;
    if (solo) {
      const text = String(leader.num);
      if (num.textContent !== text) num.textContent = text;
      const label = tag.lastElementChild as HTMLElement;
      if (label.textContent !== leader.label) label.textContent = leader.label;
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
      const text = `+${c.members.length}`;
      if (num.textContent !== text) num.textContent = text;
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
    // Opens beside the cluster's tag rather than on the structure.
    const tag = anchor.children[2] as HTMLElement | undefined;
    const r = tag?.getBoundingClientRect();
    const host = this.el.getBoundingClientRect();
    pop.style.transform = r ? `translate3d(${(r.left + r.width / 2 - host.left).toFixed(1)}px, ${(r.top + r.height / 2 - host.top).toFixed(1)}px, 0)` : anchor.style.transform;
    this.el.appendChild(pop);
    this.popover = pop;
    this.popoverOwner = key;
    (pop.querySelector('button') as HTMLButtonElement | null)?.focus();
  }
}
