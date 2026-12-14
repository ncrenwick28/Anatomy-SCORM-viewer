import { useEffect, useId, useMemo, useState } from 'react';
import { BookOpen, Camera, ListX, Crosshair, Eraser, Eye, ImageOff, Lasso, Link2, Link2Off, Loader2, Move, Plus, RefreshCw, Trash2 } from 'lucide-react';
import { CONFIDENT, categoryForKind, labelFor, type AnatomyEntry, type Suggestion } from '../../shared/anatomy/names';
import { LIMITS, listViewOf, MAX_REGION_OUTLINES, type AnatomyStructureRef, type Annotation } from '../../shared/types';
import { sanitiseUrl } from '../../shared/richtext';
import { AssetResolverContext } from '../../ui/Assets';
import { RichText } from '../../ui/RichText';
import { StructureNames, WikiCredit, WikiFacts, WikiFigure } from '../../ui/StructureInfo';
import type { MarkerState } from '../../viewer/types';
import { backfillFacts, enrichAnnotation, useWikiStatus } from '../anatomy/enrich';
import { assetUrl } from '../state/assets';
import { StructureAutocomplete, useAnatomyIndex } from './StructureAutocomplete';

const resolveStored = async (p: string) => (p.startsWith('asset:') ? (await assetUrl(p.slice(6))) ?? '' : p);

function structureRef(e: AnatomyEntry): AnatomyStructureRef {
  return { id: e.id, name: e.name, latin: e.latin, kind: e.kind, ta98: e.ta98, group: e.system || e.region, wikipediaTitle: e.wikipediaTitle };
}

interface Props {
  modelId: string;
  annotation: Annotation;
  index: number;
  categories: string[];
  state?: MarkerState;
  moving: boolean;
  onChange: (patch: Partial<Annotation>, coalesceKey: string) => void;
  onDelete: () => void;
  onToggleMove: () => void;
  onMoveToCentre: () => void;
  onFocusOnModel: () => void;
  /** True while the author is drawing this annotation's quiz answer area. */
  drawing: boolean;
  /** Start drawing the answer area; `add` keeps the existing areas and adds another, drawn in the same view. */
  onDrawRegion: (add: boolean) => void;
  /** Saves the current camera as the view the quiz shows this structure from. */
  onSetQuizView: () => void;
  /** Moves the camera to the structure's quiz view. */
  onShowQuizView: () => void;
  onSetListView: () => void;
  onShowListView: () => void;
  onClearListView: () => void;
  labelRef?: React.RefObject<HTMLInputElement | null>;
}

/** Edit form plus a live preview of what students will read. */
export function AnnotationEditor({ modelId, annotation: a, index, categories, state, moving, onChange, onDelete, onToggleMove, onMoveToCentre, onFocusOnModel, drawing, onDrawRegion, onSetQuizView, onShowQuizView, onSetListView, onShowListView, onClearListView, labelRef }: Props) {
  const uid = useId();
  const [linkUrl, setLinkUrl] = useState(a.link?.url ?? '');
  const [linkTitle, setLinkTitle] = useState(a.link?.title ?? '');
  const [touched, setTouched] = useState(false);
  useEffect(() => {
    setLinkUrl(a.link?.url ?? '');
    setLinkTitle(a.link?.title ?? '');
    setTouched(false);
  }, [a.id]);

  const { index: anatomy, error: anatomyError } = useAnatomyIndex();
  const wikiState = useWikiStatus((st) => st.byAnnotation[a.id]);
  // Annotations linked before info box details existed get them when opened.
  useEffect(() => backfillFacts(modelId, a.id), [modelId, a.id]);
  // Suggest a link from the 3D part's own name ("Radial_artery_R.001"), never applied without a click.
  const partMatch = useMemo(() => {
    if (!anatomy || a.structure || !a.anchor.meshName) return null;
    const best = anatomy.match(a.anchor.meshName, 1)[0];
    return best && best.confidence >= CONFIDENT ? best : null;
  }, [anatomy, a.structure, a.anchor.meshName]);

  const link = (s: Suggestion) => {
    const patch: Partial<Annotation> = {
      label: labelFor(s.entry, s.side).slice(0, LIMITS.maxAnnotationLabel),
      structure: structureRef(s.entry),
      wiki: null,
    };
    if (!a.category.trim()) patch.category = categoryForKind(s.entry.kind);
    // Text that came from the previous structure's article is replaced by the new structure's.
    if (a.wiki?.textUsed && a.description.trim() === a.wiki.extract.trim()) patch.description = '';
    // Saved at once, with no network; the description and image follow in the background.
    onChange(patch, `${a.id}:structure`);
    void enrichAnnotation(modelId, a.id);
  };
  const unlink = () => {
    const patch: Partial<Annotation> = { structure: null, wiki: null };
    if (a.wiki?.textUsed && a.description.trim() === a.wiki.extract.trim()) patch.description = '';
    onChange(patch, `${a.id}:structure`);
    useWikiStatus.getState().set(a.id, null);
  };
  const previewAnnotation = useMemo<Annotation>(
    () => (a.wiki?.image ? { ...a, wiki: { ...a.wiki, image: { ...a.wiki.image, src: `asset:${a.wiki.image.assetId}` } } } : a),
    [a],
  );

  const labelErr = !a.label.trim() ? 'Enter a short label. An empty label is replaced by “Annotation n” when you leave the field.' : null;
  const linkErr = linkUrl.trim() && !sanitiseUrl(linkUrl) ? 'Enter a full web address starting with http:// or https:// (it is not saved until valid).' : null;

  const commitLink = (url: string, title: string) => {
    const t = url.trim();
    if (!t) return onChange({ link: null }, `${a.id}:link`);
    const clean = sanitiseUrl(t);
    if (clean) onChange({ link: { url: clean, title: title.trim().slice(0, 120) } }, `${a.id}:link`);
  };

  return (
    <section className="ann-edit" aria-label={`Edit annotation ${index + 1}`} data-testid="annotation-editor">
      <div className="ann-edit__head">
        <span className="ann-num ann-num--lg" aria-hidden="true">{index + 1}</span>
        <h3>Annotation {index + 1}</h3>
        <button type="button" className="btn btn--sm btn--danger-outline" onClick={onDelete} data-testid="annotation-delete"><Trash2 /> Delete</button>
      </div>

      {state === 'occluded' && <div className="callout callout--info ann-edit__note"><span>This marker is on a hidden side of the model.</span><button type="button" className="btn btn--sm" onClick={onFocusOnModel}><Crosshair /> Turn to it</button></div>}
      {state === 'structure-hidden' && <div className="callout callout--warn ann-edit__note"><span>Its structure is currently hidden in the viewer.</span></div>}

      <div className="field">
        <label htmlFor={`${uid}-label`}>Label</label>
        <StructureAutocomplete
          id={`${uid}-label`}
          inputRef={labelRef}
          index={anatomy}
          value={a.label}
          maxLength={LIMITS.maxAnnotationLabel}
          onTextChange={(text) => onChange({ label: text }, `${a.id}:label`)}
          onPick={link}
          onBlur={() => { setTouched(true); const t = a.label.trim(); if (!t) onChange({ label: `Annotation ${index + 1}` }, `${a.id}:label`); else if (t !== a.label) onChange({ label: t }, `${a.id}:label`); }}
          aria-invalid={touched && !!labelErr}
          aria-describedby={`${uid}-label-err ${uid}-label-hint`}
          data-testid="annotation-label"
        />
        <span id={`${uid}-label-err`} className="error-text" role={touched && labelErr ? 'alert' : undefined}>{touched ? labelErr : ''}</span>
        <span id={`${uid}-label-hint`} className="hint">
          A short anatomical name, e.g. “Left ventricle”. {anatomyError ? 'Suggestions are unavailable: the anatomy names database could not be loaded.' : 'Start typing to choose from the anatomy database (English, Latin or abbreviations).'} {a.label.length}/{LIMITS.maxAnnotationLabel}
        </span>
      </div>

      {partMatch && (
        <div className="callout callout--info ann-edit__note" data-testid="part-match">
          <span>The part name “{a.anchor.meshName}” matches <strong>{labelFor(partMatch.entry, partMatch.side)}</strong>{partMatch.entry.latin ? <> (<i lang="la">{partMatch.entry.latin}</i>)</> : null}.</span>
          <button type="button" className="btn btn--sm" onClick={() => link(partMatch)}><Link2 /> Link</button>
        </div>
      )}

      {a.structure && (
        <div className="ann-struct" data-testid="linked-structure">
          <div className="ann-struct__head">
            <Link2 size={16} aria-hidden="true" />
            <div className="ann-struct__names">
              <strong>{a.structure.name}</strong>
              {a.structure.latin && <span className="ann-struct__latin" lang="la">{a.structure.latin}</span>}
              <span className="hint">
                {a.structure.kind.replace('_', ' ')}
                {a.structure.group && ` · ${a.structure.group}`} · {a.structure.id}
                {a.structure.ta98 && ` · TA98 ${a.structure.ta98}`}
              </span>
            </div>
            <button type="button" className="btn btn--sm btn--ghost" onClick={unlink} title="Remove the link to the anatomy database (the label and description stay)" data-testid="structure-unlink"><Link2Off /> Unlink</button>
          </div>
          <div className="ann-struct__wiki" aria-live="polite">
            {wikiState?.state === 'loading' ? (
              <span className="hint"><Loader2 className="spin-icon" size={14} aria-hidden="true" /> Fetching the description and image from Wikipedia… You can keep working.</span>
            ) : wikiState?.state === 'error' ? (
              <span className="error-text" role="alert">
                {wikiState.message} The structure link is saved.{' '}
                <button type="button" className="btn btn--sm" onClick={() => void enrichAnnotation(modelId, a.id)}><RefreshCw /> Try again</button>
              </span>
            ) : a.wiki ? (
              <div className="btn-row">
                {!a.wiki.textUsed && (
                  <button type="button" className="btn btn--sm" onClick={() => a.wiki && onChange({ description: a.wiki.extract, wiki: { ...a.wiki, textUsed: true } }, `${a.id}:description`)} data-testid="wiki-use-text"><BookOpen /> {a.description.trim() ? 'Replace description with Wikipedia summary' : 'Use Wikipedia summary'}</button>
                )}
                {a.wiki.image && (
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => a.wiki && onChange({ wiki: { ...a.wiki, image: null } }, `${a.id}:wiki`)}><ImageOff /> Remove image</button>
                )}
                {!!a.wiki.facts?.length && (
                  <button type="button" className="btn btn--sm btn--ghost" onClick={() => a.wiki && onChange({ wiki: { ...a.wiki, facts: [] } }, `${a.id}:wiki`)} data-testid="wiki-remove-facts"><ListX /> Remove details</button>
                )}
                <button type="button" className="btn btn--sm btn--ghost" onClick={() => void enrichAnnotation(modelId, a.id)} title="Fetch the current Wikipedia summary and details again (your own description text is kept)" data-testid="wiki-refresh"><RefreshCw /> Update from Wikipedia</button>
                {!a.wiki.image && <span className="hint">No freely licensed image is available.</span>}
              </div>
            ) : wikiState?.state === 'none' ? (
              <span className="hint">{wikiState.message}</span>
            ) : !a.structure.wikipediaTitle ? (
              <span className="hint">No linked Wikipedia article. Students see the names and identifiers.</span>
            ) : (
              <button type="button" className="btn btn--sm" onClick={() => void enrichAnnotation(modelId, a.id)}><RefreshCw /> Fetch description from Wikipedia</button>
            )}
          </div>
        </div>
      )}
      <div className="field">
        <label htmlFor={`${uid}-desc`}>Description</label>
        <textarea id={`${uid}-desc`} className="textarea" rows={5} value={a.description} maxLength={LIMITS.maxAnnotationDescription} onChange={(e) => onChange({ description: e.target.value }, `${a.id}:description`)} data-testid="annotation-description" />
        <span className="hint">Blank line = new paragraph; <code>- </code> for bullets; <code>**bold**</code>; <code>*italic*</code>. HTML is shown as typed, never run. {a.description.length}/{LIMITS.maxAnnotationDescription}</span>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-cat`}>Category or tag <span className="hint">(optional)</span></label>
        <input id={`${uid}-cat`} className="input" list={`${uid}-cats`} value={a.category} maxLength={LIMITS.maxCategory} onChange={(e) => onChange({ category: e.target.value }, `${a.id}:category`)} placeholder="e.g. Muscle, Nerve, Landmark" data-testid="annotation-category" />
        <datalist id={`${uid}-cats`}>{categories.map((c) => <option key={c} value={c} />)}</datalist>
      </div>
      <div className="field">
        <label htmlFor={`${uid}-url`}>Reference link <span className="hint">(optional)</span></label>
        <input id={`${uid}-url`} className="input" type="url" inputMode="url" maxLength={2000} value={linkUrl} placeholder="https://…" aria-invalid={!!linkErr} aria-describedby={`${uid}-url-err`} onChange={(e) => { setLinkUrl(e.target.value); commitLink(e.target.value, linkTitle); }} data-testid="annotation-link" />
        <span id={`${uid}-url-err`} className="error-text" role={linkErr ? 'alert' : undefined}>{linkErr ?? ''}</span>
        <label className="sr-only" htmlFor={`${uid}-ltitle`}>Link text</label>
        <input id={`${uid}-ltitle`} className="input" value={linkTitle} maxLength={120} placeholder="Link text (e.g. “Atlas page”)" disabled={!linkUrl.trim() || !!linkErr} onChange={(e) => { setLinkTitle(e.target.value); commitLink(linkUrl, e.target.value); }} />
        <span className="hint">Opens in a new tab for students. Only http(s) links are allowed.</span>
      </div>
      <label className="check" style={{ marginBottom: 14 }}>
        <input type="checkbox" checked={a.required} onChange={(e) => onChange({ required: e.target.checked }, `${a.id}:required`)} />
        <span><strong>Required for completion</strong><br /><span className="hint">Counts towards the “view all required annotations” completion rule.</span></span>
      </label>

      <div className="ann-edit__position">
        <h4>Position</h4>
        <p className="hint">The marker is attached to “{a.anchor.meshName || 'the model'}” and stays on it when the view changes.</p>
        <div className="btn-row">
          <button type="button" className="btn btn--sm" aria-pressed={moving} onClick={onToggleMove} data-testid="annotation-move"><Move /> {moving ? 'Click the model… (Esc to cancel)' : 'Reposition on the model'}</button>
          <button type="button" className="btn btn--sm" onClick={onMoveToCentre} title="Keyboard-friendly alternative to clicking: moves the marker to the point at the centre of the viewport"><Crosshair /> Move to centre of view</button>
        </div>
      </div>

      <div className="ann-edit__position" data-testid="answer-area">
        <h4>Quiz answer area</h4>
        {a.region?.outlines.length ? (
          <p className="hint" data-testid="answer-area-status">
            Drawn: {a.region.outlines.length === 1 ? '1 area' : `${a.region.outlines.length} areas`} (shown in blue on the model). In the quiz, students see the model fixed in the quiz view (the view the first area was drawn in), and a click inside any area counts as correct, adjusted by the allowance in the export settings. Use “Add another area” for a structure that appears more than once, such as left and right.
          </p>
        ) : (
          <p className="hint" data-testid="answer-area-status">
            Not drawn yet. Draw around the edge of the structure so the quiz knows exactly where a correct click is. Until then, a click counts when this is the nearest marker on the part that was clicked.
          </p>
        )}
        <div className="btn-row">
          <button type="button" className="btn btn--sm" aria-pressed={drawing} onClick={() => onDrawRegion(false)} data-testid="region-draw"><Lasso /> {drawing ? 'Drawing… (Esc to cancel)' : a.region?.outlines.length ? (a.region.outlines.length > 1 ? 'Redraw all' : 'Redraw') : 'Draw around the structure'}</button>
          {!!a.region?.outlines.length && (
            <>
              <button type="button" className="btn btn--sm" disabled={a.region.outlines.length >= MAX_REGION_OUTLINES} onClick={() => onDrawRegion(true)} title="Draw around another part that also counts as this structure, e.g. the other side. It is drawn in the same view as the first area." data-testid="region-add"><Plus /> Add another area</button>
              <button type="button" className="btn btn--sm btn--ghost" onClick={() => onChange({ region: null }, `${a.id}:region`)} data-testid="region-clear"><Eraser /> Remove</button>
            </>
          )}
        </div>
      </div>

      <div className="ann-edit__position" data-testid="list-view">
        <h4>List view</h4>
        <p className="hint" data-testid="list-view-status">
          {a.listView
            ? 'When students choose this annotation in the Annotations list (outside the quiz), the model turns to this saved view. Arrange the model and use “Set to current view” to change it.'
            : listViewOf(a)
              ? 'No list view of its own: students choosing this annotation in the Annotations list see it from its quiz view. Arrange the model and use “Set to current view” to choose a different view.'
              : 'No view saved, so students choosing this annotation in the Annotations list see the model turned towards the marker. Arrange the model and use “Set to current view” to choose a view.'}
        </p>
        <div className="btn-row">
          <button type="button" className="btn btn--sm" onClick={onSetListView} data-testid="list-view-set"><Camera /> Set to current view</button>
          {!!listViewOf(a) && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={onShowListView} data-testid="list-view-show"><Eye /> Show list view</button>
          )}
          {!!a.listView && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={onClearListView} title="Use the quiz view in the Annotations list too" data-testid="list-view-clear"><Eraser /> Use quiz view</button>
          )}
        </div>
      </div>

      <div className="ann-edit__position" data-testid="quiz-view">
        <h4>Quiz view</h4>
        <p className="hint" data-testid="quiz-view-status">
          {a.region?.outlines.length
            ? a.quizView
              ? 'In the quiz, students see this structure from its quiz view, fixed while its question is open. Drawing (or redrawing) the answer area makes the view it is drawn in the quiz view, so the outline lines up with the structure. If you set a different view here, the outline only lines up in the view it was drawn in.'
              : 'In the quiz, students see this structure from the view its answer area was drawn in. Arrange the model and use “Set to current view” to choose a different view.'
            : a.quizView
              ? 'In the quiz, students see this structure from this saved view (saved when the annotation was added). When you draw the answer area, the view you draw it in becomes the quiz view.'
              : 'No view saved, so in the quiz the model turns towards the marker. Arrange the model and use “Set to current view”, or draw the answer area: the view you draw it in becomes the quiz view.'}
        </p>
        <div className="btn-row">
          <button type="button" className="btn btn--sm" onClick={onSetQuizView} data-testid="quiz-view-set"><Camera /> Set to current view</button>
          {(!!a.quizView || !!a.region?.outlines.length) && (
            <button type="button" className="btn btn--sm btn--ghost" onClick={onShowQuizView} data-testid="quiz-view-show"><Eye /> Show quiz view</button>
          )}
        </div>
      </div>

      <div className="ann-edit__preview" aria-label="How students will see this annotation">
        <h4>Student view</h4>
        <AssetResolverContext.Provider value={resolveStored}>
          <div className="ann-edit__preview-card">
            <strong>{a.label || '(no label)'}</strong>
            {a.category && <span className="chip chip--accent" style={{ marginLeft: 8 }}>{a.category}</span>}
            <StructureNames annotation={a} />
            <WikiFigure annotation={previewAnnotation} />
            {a.description.trim() ? <RichText text={a.description} /> : <p className="hint">No description yet.</p>}
            {a.link && sanitiseUrl(a.link.url) && <p><a href={a.link.url} target="_blank" rel="noopener noreferrer">{a.link.title || a.link.url}</a></p>}
            <WikiFacts annotation={a} />
            <WikiCredit annotation={a} />
          </div>
        </AssetResolverContext.Provider>
      </div>
    </section>
  );
}
