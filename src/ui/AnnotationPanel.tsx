import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight, Crosshair, EyeOff, ExternalLink, GripVertical, Search, X } from 'lucide-react';
import type { Annotation } from '../shared/types';
import { sanitiseUrl, toPlainText } from '../shared/richtext';
import type { MarkerState } from '../viewer/types';
import { RichText } from './RichText';
import { StructureNames, WikiCredit, WikiFacts, WikiFigure } from './StructureInfo';

export interface AnnotationListProps {
  annotations: Annotation[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  states: Record<string, MarkerState>;
  viewed?: Set<string>;
  /** Names are hidden (self-study) unless revealed. */
  isConcealed?: (a: Annotation) => boolean;
  searchable?: boolean;
  empty?: ReactNode;
  idPrefix?: string;
  /** Name of the dissection layer an annotation is on, shown as a tag (models with layers only). */
  layerName?: (a: Annotation) => string | null;
  /**
   * Authoring only: lets the author reorder the list (drag handle, Move up/down buttons, Alt+ArrowUp/Down).
   * Called with the annotation and its new 0-based position. Off while a search or category filter is active,
   * because positions in a filtered list are not positions in the whole list.
   */
  onMove?: (id: string, toIndex: number) => void;
}

/** Searchable, keyboard-navigable annotation list (ArrowUp/Down, Home/End). */
export function AnnotationList({ annotations, selectedId, onSelect, states, viewed, isConcealed, searchable = true, empty, idPrefix = 'ann', layerName, onMove }: AnnotationListProps) {
  const [q, setQ] = useState('');
  const listRef = useRef<HTMLUListElement>(null);
  const [cat, setCat] = useState<string | null>(null);
  const categories = useMemo(() => [...new Set(annotations.map((a) => a.category).filter(Boolean))].sort((a, b) => a.localeCompare(b)), [annotations]);
  const anyConcealed = !!isConcealed && annotations.some((a) => isConcealed(a));

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return annotations
      .map((a, i) => ({ a, i }))
      .filter(({ a, i }) => {
        if (cat && a.category !== cat) return false;
        if (!needle) return true;
        if (String(i + 1) === needle) return true;
        if (isConcealed?.(a)) return false; // searching must not leak concealed names
        return a.label.toLowerCase().includes(needle) || a.category.toLowerCase().includes(needle) || (a.structure?.latin ?? '').toLowerCase().includes(needle) || toPlainText(a.description).toLowerCase().includes(needle);
      });
  }, [annotations, q, cat, isConcealed]);

  const canMove = !!onMove && !q.trim() && !cat && annotations.length > 1;
  const [drag, setDrag] = useState<{ id: string; over: number | null } | null>(null);
  /** Moves an annotation and keeps keyboard focus on the control that was used, now in its new row. */
  const move = (id: string, to: number, focusSel?: string) => {
    if (!onMove || to < 0 || to >= annotations.length) return;
    onMove(id, to);
    if (focusSel) requestAnimationFrame(() => listRef.current?.querySelector<HTMLElement>(`[data-ann-id="${id}"] ${focusSel}`)?.focus());
  };
  const dropIndex = (e: DragEvent<HTMLLIElement>, i: number) => {
    const r = e.currentTarget.getBoundingClientRect();
    return e.clientY > r.top + r.height / 2 ? i + 1 : i;
  };

  // Keep the selected row visible when selection comes from the model or the detail card's Next/Previous.
  useEffect(() => {
    if (!selectedId) return;
    const el = listRef.current?.querySelector<HTMLElement>('.ann-item.is-selected');
    el?.scrollIntoView({ block: 'nearest' });
  }, [selectedId, rows.length]);

  const onKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (canMove && e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      const id = (document.activeElement as HTMLElement | null)?.closest<HTMLElement>('[data-ann-id]')?.dataset.annId;
      const from = annotations.findIndex((a) => a.id === id);
      if (id && from >= 0) {
        e.preventDefault();
        move(id, from + (e.key === 'ArrowUp' ? -1 : 1), 'button.ann-item');
      }
      return;
    }
    const items = Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('button.ann-item') ?? []);
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    let next = -1;
    if (e.key === 'ArrowDown') next = Math.min(items.length - 1, idx + 1);
    else if (e.key === 'ArrowUp') next = Math.max(0, idx - 1);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = items.length - 1;
    if (next >= 0) {
      e.preventDefault();
      items[next]?.focus();
    }
  };

  return (
    <div className="ann-list">
      {searchable && annotations.length > 3 && (
        <div className="ann-search">
          <Search size={16} aria-hidden="true" />
          <label className="sr-only" htmlFor={`${idPrefix}-search`}>Search annotations</label>
          <input id={`${idPrefix}-search`} className="input" type="search" placeholder={anyConcealed ? 'Search by number…' : 'Search annotations…'} value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
      )}
      {categories.length > 1 && !anyConcealed && (
        <div className="ann-cats" role="group" aria-label="Filter by category">
          <button type="button" className="chip" aria-pressed={cat === null} onClick={() => setCat(null)}>All</button>
          {categories.map((c) => (
            <button key={c} type="button" className="chip" aria-pressed={cat === c} onClick={() => setCat(cat === c ? null : c)}>{c}</button>
          ))}
        </div>
      )}
      {!annotations.length ? (
        <div className="ann-empty">{empty ?? 'No annotations yet.'}</div>
      ) : !rows.length ? (
        <div className="ann-empty" role="status">No annotations match your search.</div>
      ) : (
        <ul
          className={`ann-items ${canMove ? 'ann-items--reorder' : ''}`}
          ref={listRef}
          onKeyDown={onKey}
          aria-label={`Annotations, ${rows.length} shown`}
          aria-describedby={canMove ? `${idPrefix}-reorder-hint` : undefined}
        >
          {rows.map(({ a, i }) => {
            const hidden = isConcealed?.(a) ?? false;
            const st = states[a.id];
            const selected = a.id === selectedId;
            const name = hidden ? `Structure ${i + 1}` : a.label || `Annotation ${i + 1}`;
            const dropCls = drag && drag.id !== a.id && drag.over !== null ? (drag.over === i ? 'is-drop-before' : drag.over === i + 1 && i === annotations.length - 1 ? 'is-drop-after' : '') : '';
            return (
              <li
                key={a.id}
                data-ann-id={a.id}
                className={`ann-row ${drag?.id === a.id ? 'is-dragging' : ''} ${dropCls}`}
                onDragOver={canMove && drag ? (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; const over = dropIndex(e, i); if (over !== drag.over) setDrag({ ...drag, over }); } : undefined}
                onDrop={canMove && drag ? (e) => {
                  e.preventDefault();
                  const from = annotations.findIndex((x) => x.id === drag.id);
                  const over = dropIndex(e, i);
                  setDrag(null);
                  if (from >= 0) move(drag.id, over > from ? over - 1 : over);
                } : undefined}
              >
                {canMove && (
                  <span
                    className="ann-grip"
                    draggable
                    title="Drag to reorder"
                    aria-hidden="true"
                    data-testid="ann-grip"
                    onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', a.id); setDrag({ id: a.id, over: null }); }}
                    onDragEnd={() => setDrag(null)}
                  >
                    <GripVertical size={16} />
                  </span>
                )}
                <button type="button" id={`${idPrefix}-item-${a.id}`} className={`ann-item ${selected ? 'is-selected' : ''}`} aria-current={selected ? 'true' : undefined} onClick={() => onSelect(a.id)}>
                  <span className="ann-num" aria-hidden="true">{i + 1}</span>
                  <span className="ann-text">
                    <span className="ann-label">{hidden ? `Structure ${i + 1}` : a.label}</span>
                    {!hidden && a.category && <span className="ann-cat">{a.category}</span>}
                    {layerName?.(a) && <span className="ann-layer" title="Dissection layer">{layerName(a)}</span>}
                  </span>
                  <span className="ann-flags">
                    {viewed?.has(a.id) && <span title="Viewed" className="ann-flag ann-flag--ok"><Check size={15} aria-hidden="true" /><span className="sr-only">Viewed</span></span>}
                    {(st === 'occluded' || st === 'structure-hidden') && (
                      <span className="ann-flag" title={st === 'occluded' ? 'Hidden behind the surface from this angle' : 'Its structure is hidden'}>
                        <EyeOff size={15} aria-hidden="true" />
                        <span className="sr-only">{st === 'occluded' ? 'Hidden behind the surface from this angle' : 'Structure hidden'}</span>
                      </span>
                    )}
                  </span>
                </button>
                {canMove && (
                  <span className="ann-move">
                    <button type="button" className="btn btn--ghost btn--icon btn--xs ann-move-up" disabled={i === 0} onClick={() => move(a.id, i - 1, i - 1 === 0 ? '.ann-move-down' : '.ann-move-up')} aria-label={`Move ${name} up`} title="Move up"><ArrowUp size={14} /></button>
                    <button type="button" className="btn btn--ghost btn--icon btn--xs ann-move-down" disabled={i === annotations.length - 1} onClick={() => move(a.id, i + 1, i + 1 === annotations.length - 1 ? '.ann-move-up' : '.ann-move-down')} aria-label={`Move ${name} down`} title="Move down"><ArrowDown size={14} /></button>
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {canMove && <p id={`${idPrefix}-reorder-hint`} className="sr-only">To reorder, use the Move up and Move down buttons, or press Alt with the Up or Down arrow key on an annotation.</p>}
      {onMove && annotations.length > 1 && (q.trim() || cat) && <p className="hint ann-reorder-off">Clear the search and filter to reorder annotations.</p>}
    </div>
  );
}

export interface AnnotationDetailProps {
  annotation: Annotation;
  index: number;
  total: number;
  concealed: boolean;
  onReveal?: () => void;
  state?: MarkerState;
  onPrev?: () => void;
  onNext?: () => void;
  onClose?: () => void;
  onFocusOnModel?: () => void;
  onShowStructure?: () => void;
  actions?: ReactNode;
  showRequired?: boolean;
}

/** The information panel for the selected annotation. Stays beside the list so the learner never loses their place. */
export function AnnotationDetail({ annotation: a, index, total, concealed, onReveal, state, onPrev, onNext, onClose, onFocusOnModel, onShowStructure, actions, showRequired }: AnnotationDetailProps) {
  const link = a.link && sanitiseUrl(a.link.url);
  return (
    <section className="ann-detail" aria-label="Annotation details" aria-live="polite" aria-atomic="true" tabIndex={-1} data-testid="annotation-detail">
      <header className="ann-detail__head">
        <span className="ann-num ann-num--lg" aria-hidden="true">{index + 1}</span>
        <div className="ann-detail__title">
          <h3>{concealed ? `Structure ${index + 1}` : a.label}</h3>
          {!concealed && <StructureNames annotation={a} />}
          <div className="ann-detail__meta">
            <span className="hint">{index + 1} of {total}</span>
            {!concealed && a.category && <span className="chip chip--accent">{a.category}</span>}
            {showRequired && !a.required && <span className="chip">Optional</span>}
          </div>
        </div>
        {onClose && (
          <button type="button" className="btn btn--ghost btn--icon btn--sm" onClick={onClose} aria-label="Close annotation details" title="Close"><X /></button>
        )}
      </header>
      {state === 'occluded' && (
        <div className="callout callout--info ann-note" role="note">
          <EyeOff aria-hidden="true" />
          <span>This point is on a hidden side of the model.{onFocusOnModel && ' Turn the model to bring it into view.'}</span>
          {onFocusOnModel && <button type="button" className="btn btn--sm" onClick={onFocusOnModel}><Crosshair /> Turn to it</button>}
        </div>
      )}
      {state === 'structure-hidden' && (
        <div className="callout callout--warn ann-note" role="note">
          <EyeOff aria-hidden="true" />
          <span>The structure this marker sits on is currently hidden.</span>
          {onShowStructure && <button type="button" className="btn btn--sm" onClick={onShowStructure}>Show structures</button>}
        </div>
      )}
      <div className="ann-detail__body">
        {concealed ? (
          <div className="ann-conceal">
            <p>Name and description are hidden for self-study. Can you identify structure {index + 1}?</p>
            <button type="button" className="btn btn--primary" onClick={onReveal}>Reveal name and description</button>
          </div>
        ) : (
          <>
            <WikiFigure annotation={a} />
            {a.description.trim() ? <RichText text={a.description} /> : <p className="hint">No description has been added for this annotation.</p>}
            <WikiFacts annotation={a} />
            <WikiCredit annotation={a} />
            {link && a.link && (
              <p className="ann-link">
                <a href={link} target="_blank" rel="noopener noreferrer">
                  <ExternalLink size={15} aria-hidden="true" /> {a.link.title || link}
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              </p>
            )}
          </>
        )}
      </div>
      <footer className="ann-detail__foot">
        <div className="ann-nav">
          <button type="button" className="btn btn--sm" onClick={onPrev} disabled={!onPrev}><ChevronLeft /> Previous</button>
          <button type="button" className="btn btn--sm" onClick={onNext} disabled={!onNext}>Next <ChevronRight /></button>
        </div>
        {onFocusOnModel && state !== 'occluded' && state !== 'structure-hidden' && (
          <button type="button" className="btn btn--sm btn--ghost" onClick={onFocusOnModel} title="Centre the view on this marker"><Crosshair /> Centre on model</button>
        )}
        {actions}
      </footer>
    </section>
  );
}
