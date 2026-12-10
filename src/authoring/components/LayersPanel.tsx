import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Ghost, Hand, MousePointerClick, Move, Rotate3d, RotateCcw, Scaling, Trash2, Upload, Wand2 } from 'lucide-react';
import { autoAlign, editAboutPivot, fitSimilarity, similarityToTransform, transformToSimilarity } from '../../shared/align';
import {
  annotationLayer,
  DEFAULT_SURFACE_LAYER_NAME,
  IDENTITY_LAYER_TRANSFORM,
  LIMITS,
  MAX_LAYERS,
  SURFACE_LAYER_ID,
  type LayerTransform,
  type ModelLayer,
  type ModelRecord,
  type Vec3,
} from '../../shared/types';
import { humaniseFileName, planImports } from '../../storage/importer';
import type { LayerDragTool, ViewerCore } from '../../viewer/ViewerCore';
import { addLayerFromCandidate, removeLayer } from '../pipeline';
import { useStudio } from '../state/store';
import { toast } from '../state/toasts';
import { useConfirm } from './Modal';

/** Point pairs picked to align a layer by hand: the same landmark clicked on the surface and on the layer. */
export interface MatchState {
  layerId: string;
  pairs: { surface?: Vec3; layer?: Vec3 }[];
}

/** Which side the next click of a point-matching session lands on. */
export function matchSide(m: MatchState): 'surface' | 'layer' {
  const last = m.pairs[m.pairs.length - 1];
  return !last || (last.surface && last.layer) ? 'surface' : last.surface ? 'layer' : 'surface';
}

export function completePairs(m: MatchState): { surface: Vec3; layer: Vec3 }[] {
  return m.pairs.filter((p): p is { surface: Vec3; layer: Vec3 } => !!p.surface && !!p.layer);
}

const DRAG_TOOLS: { tool: LayerDragTool; label: string; icon: typeof Move; title: string }[] = [
  { tool: 'move', label: 'Move', icon: Move, title: 'Drag to slide the layer across the screen' },
  { tool: 'rotate', label: 'Turn', icon: Rotate3d, title: 'Drag to turn the layer about its centre (drag near the edge of the view to spin it)' },
  { tool: 'scale', label: 'Resize', icon: Scaling, title: 'Drag up to enlarge the layer, down to shrink it' },
];

/** Move / Turn / Resize buttons for dragging a layer into line in the viewport. */
export function LayerDragTools({ tool, onTool }: { tool: LayerDragTool | null; onTool: (t: LayerDragTool) => void }) {
  return (
    <span className="seg" role="group" aria-label="What dragging the layer does">
      {DRAG_TOOLS.map(({ tool: t, label, icon: Icon, title }) => (
        <button key={t} type="button" className="btn btn--sm" aria-pressed={tool === t} title={title} onClick={() => onTool(t)} data-testid={`drag-tool-${t}`}>
          <Icon /> {label}
        </button>
      ))}
    </span>
  );
}

const fmtPct = (v: number) => (v < 0.001 ? '< 0.1 %' : `${(v * 100).toFixed(1)} %`);

interface Props {
  model: ModelRecord;
  viewer: ViewerCore | null;
  activeLayer: string;
  shownLayer: string;
  onShowLayer: (id: string) => void;
  alignId: string | null;
  onAlignId: (id: string | null) => void;
  ghost: { on: boolean; opacity: number };
  onGhost: (g: { on: boolean; opacity: number }) => void;
  match: MatchState | null;
  onMatch: (m: MatchState | null) => void;
  /** Dragging the aligned layer in the viewport (null: drags move the camera). */
  dragTool: LayerDragTool | null;
  onDragTool: (t: LayerDragTool | null) => void;
}

export function LayersPanel({ model, viewer, activeLayer, shownLayer, onShowLayer, alignId, onAlignId, ghost, onGhost, match, onMatch, dragTool, onDragTool }: Props) {
  const updateModel = useStudio((s) => s.updateModel);
  const confirm = useConfirm();
  const fileInput = useRef<HTMLInputElement>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [aligning, setAligning] = useState(false);
  const [pendingAlign, setPendingAlign] = useState<string | null>(null);
  const [lastFit, setLastFit] = useState<Record<string, number>>({});
  const [searchTurns, setSearchTurns] = useState(true);
  const [fitScale, setFitScale] = useState(true);
  const layers = model.layers ?? [];
  const aligned = layers.find((l) => l.id === alignId) ?? null;
  const radius = viewer?.getBounds().radius ?? 1;

  const setLayer = (id: string, fn: (l: ModelLayer) => ModelLayer) => updateModel(model.id, (m) => ({ ...m, layers: (m.layers ?? []).map((l) => (l.id === id ? fn(l) : l)) }));
  const setTransform = (id: string, t: LayerTransform) => setLayer(id, (l) => ({ ...l, transform: t }));

  const addFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    try {
      const plan = await planImports(Array.from(files).map((file) => ({ file, path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || undefined })));
      const c = plan.candidates.find((x) => !x.errors.length) ?? plan.candidates[0];
      if (!c) return void toast.error(plan.ignored[0]?.reason ?? 'Choose a .glb or .gltf file.');
      if (c.errors.length) return void toast.error(c.errors[0]);
      if (plan.candidates.length > 1) toast.info('Several models were chosen: only the first was added. Add each layer separately, from the surface inwards.');
      setAdding('Checking files');
      const layer = await addLayerFromCandidate(model.id, c, humaniseFileName(c.entry.file.name), (stage) => setAdding(stage));
      toast.ok(`Layer “${layer.name}” added. Aligning it with the surface…`);
      onAlignId(layer.id);
      onShowLayer(layer.id);
      setPendingAlign(layer.id);
    } catch (e) {
      toast.error(`The layer could not be added: ${(e as Error).message}`);
    } finally {
      setAdding(null);
    }
  };

  const runAutoAlign = async (layer: ModelLayer, opts: { fromCurrent: boolean; searchTurns: boolean; scale: boolean }) => {
    if (!viewer?.hasLayer(layer.id) || !viewer.hasLayer(SURFACE_LAYER_ID)) return void toast.info('The layer is still loading. Try again in a moment.');
    setAligning(true);
    // Let the "Aligning…" state paint before the (synchronous) fit runs.
    await new Promise((r) => setTimeout(r, 30));
    try {
      const surface = viewer.sampleLayerPoints(SURFACE_LAYER_ID, 6000);
      const pts = viewer.sampleLayerPoints(layer.id, 6000);
      if (!surface.length || !pts.length) throw new Error('one of the models has no surfaces to compare.');
      const r = autoAlign(pts, surface, { start: transformToSimilarity(layer.transform), searchOrientation: opts.searchTurns && !opts.fromCurrent, scale: opts.scale });
      setTransform(layer.id, similarityToTransform(r.transform));
      setLastFit((f) => ({ ...f, [layer.id]: r.relativeError }));
      if (r.relativeError < 0.01) toast.ok(`Aligned: the layer matches the surface to within ${fmtPct(r.relativeError)} of the model’s size. Move the slider to check.`);
      else toast.info(`Aligned as well as possible (average gap ${fmtPct(r.relativeError)} of the model’s size). Check it with the ghost and fine-tune it, or align by matching points.`);
    } catch (e) {
      toast.error(`Automatic alignment failed: ${(e as Error).message}`);
    } finally {
      setAligning(false);
    }
  };

  // A newly added layer is aligned automatically as soon as it is loaded next to the surface.
  useEffect(() => {
    if (!pendingAlign || shownLayer !== pendingAlign) return;
    const layer = layers.find((l) => l.id === pendingAlign);
    setPendingAlign(null);
    if (layer) void runAutoAlign(layer, { fromCurrent: false, searchTurns: true, scale: true });
  }, [pendingAlign, shownLayer]);

  const move = (id: string, d: -1 | 1) =>
    updateModel(model.id, (m) => {
      const list = [...(m.layers ?? [])];
      const i = list.findIndex((l) => l.id === id);
      const j = i + d;
      if (i < 0 || j < 0 || j >= list.length) return m;
      [list[i], list[j]] = [list[j], list[i]];
      return { ...m, layers: list };
    });

  const remove = async (layer: ModelLayer) => {
    const n = model.annotations.filter((a) => annotationLayer(a) === layer.id).length;
    const ok = await confirm({
      title: `Remove the layer “${layer.name}”?`,
      message: `Its model file${n ? ` and its ${n} annotation${n === 1 ? '' : 's'}` : ''} will be deleted. This cannot be undone.`,
      confirmLabel: 'Remove layer',
      danger: true,
    });
    if (!ok) return;
    if (activeLayer === layer.id) onShowLayer(SURFACE_LAYER_ID);
    if (alignId === layer.id) onAlignId(null);
    if (match?.layerId === layer.id) onMatch(null);
    await removeLayer(model.id, layer.id);
    toast.ok(`Layer “${layer.name}” removed.`);
  };

  // Manual fine-tuning: rotation and scale turn about the centre of the layer, so it does not swing away.
  const pivot = (l: ModelLayer) => viewer?.getLayerCenter(l.id) ?? [0, 0, 0];
  const nudgeStep = radius * 0.01;

  const applyPoints = (layer: ModelLayer, refine: boolean) => {
    if (!match) return;
    const pairs = completePairs(match);
    if (pairs.length < 3) return void toast.info('Pick at least three matching points.');
    const src = pairs.flatMap((p) => p.layer);
    const dst = pairs.flatMap((p) => p.surface);
    const T = fitSimilarity(src, dst, undefined, { scale: fitScale });
    const t = similarityToTransform(T);
    setTransform(layer.id, t);
    onMatch(null);
    if (refine) {
      // Refine from the point-based alignment, without trying other orientations.
      setTimeout(() => void runAutoAlign({ ...layer, transform: t }, { fromCurrent: true, searchTurns: false, scale: fitScale }), 50);
    } else toast.ok('Aligned from the matching points.');
  };

  return (
    <div className="layers-panel" data-testid="layers-panel">
      <p className="hint">
        Add scans of the same anatomical model with outer parts removed, from the surface inwards. Students step through them with the dissection slider. Each layer must line up with the surface: it is aligned automatically when added, and you can fine-tune it below.
      </p>

      <ol className="layer-list">
        <li className={`layer-row ${activeLayer === SURFACE_LAYER_ID ? 'is-active' : ''}`}>
          <span className="layer-row__num" aria-hidden="true">1</span>
          <input
            className="input input--sm"
            aria-label="Name of the surface layer"
            value={model.surfaceName ?? ''}
            placeholder={DEFAULT_SURFACE_LAYER_NAME}
            maxLength={LIMITS.maxTitle}
            onChange={(e) => updateModel(model.id, (m) => ({ ...m, surfaceName: e.target.value || undefined }))}
            data-testid="layer-name-surface"
          />
          <button type="button" className="btn btn--sm" aria-pressed={activeLayer === SURFACE_LAYER_ID} onClick={() => onShowLayer(SURFACE_LAYER_ID)}>Show</button>
        </li>
        {layers.map((l, i) => (
          <li key={l.id} className={`layer-row ${activeLayer === l.id ? 'is-active' : ''}`} data-testid={`layer-row-${i + 1}`}>
            <span className="layer-row__num" aria-hidden="true">{i + 2}</span>
            <input className="input input--sm" aria-label={`Name of layer ${i + 2}`} value={l.name} maxLength={LIMITS.maxTitle} onChange={(e) => setLayer(l.id, (x) => ({ ...x, name: e.target.value }))} onBlur={(e) => !e.target.value.trim() && setLayer(l.id, (x) => ({ ...x, name: `Layer ${i + 2}` }))} />
            <button type="button" className="btn btn--sm" aria-pressed={activeLayer === l.id} onClick={() => onShowLayer(l.id)}>Show</button>
            <button type="button" className="btn btn--sm" aria-pressed={alignId === l.id} onClick={() => { onAlignId(alignId === l.id ? null : l.id); if (alignId !== l.id) onShowLayer(l.id); }} data-testid={`layer-align-${i + 1}`}>Align</button>
            <span className="layer-row__tools">
              <button type="button" className="btn btn--sm btn--icon" aria-label={`Move “${l.name}” up`} disabled={i === 0} onClick={() => move(l.id, -1)}><ChevronUp /></button>
              <button type="button" className="btn btn--sm btn--icon" aria-label={`Move “${l.name}” down`} disabled={i === layers.length - 1} onClick={() => move(l.id, 1)}><ChevronDown /></button>
              <button type="button" className="btn btn--sm btn--icon btn--danger-outline" aria-label={`Remove “${l.name}”`} onClick={() => void remove(l)}><Trash2 /></button>
            </span>
          </li>
        ))}
      </ol>

      <div className="btn-row">
        <button type="button" className="btn btn--sm btn--primary" disabled={!!adding || layers.length >= MAX_LAYERS} onClick={() => fileInput.current?.click()} data-testid="add-layer">
          <Upload /> {adding ? `${adding}…` : 'Add deeper layer…'}
        </button>
        <input ref={fileInput} type="file" multiple accept=".glb,.gltf,.bin,.png,.jpg,.jpeg,.webp" hidden data-testid="layer-input" onChange={(e) => { void addFiles(e.target.files); e.target.value = ''; }} />
      </div>
      {layers.length >= MAX_LAYERS && <p className="hint">A model can have at most {MAX_LAYERS} dissection layers.</p>}

      {aligned && (
        <section className="align-box" aria-label={`Align “${aligned.name}”`} data-testid="align-box">
          <h4>Align “{aligned.name}” with the surface</h4>

          <div className="btn-row">
            <button type="button" className="btn btn--sm btn--primary" disabled={aligning || !viewer?.hasLayer(aligned.id)} onClick={() => void runAutoAlign(aligned, { fromCurrent: false, searchTurns, scale: fitScale })} data-testid="auto-align">
              <Wand2 /> {aligning ? 'Aligning…' : 'Auto-align'}
            </button>
            <button type="button" className="btn btn--sm" disabled={aligning || !viewer?.hasLayer(aligned.id)} onClick={() => void runAutoAlign(aligned, { fromCurrent: true, searchTurns: false, scale: fitScale })} title="Improves the current alignment without trying other orientations">
              Refine current
            </button>
            <button type="button" className="btn btn--sm" onClick={() => setTransform(aligned.id, { ...IDENTITY_LAYER_TRANSFORM })} title="Puts the layer back as stored in its file"><RotateCcw /> Reset</button>
          </div>
          {lastFit[aligned.id] !== undefined && <p className="hint" data-testid="align-fit">Average gap after the last automatic alignment: {fmtPct(lastFit[aligned.id])} of the model’s size{lastFit[aligned.id] < 0.01 ? ' (good).' : '. Check it with the ghost.'}</p>}
          <label className="check"><input type="checkbox" checked={searchTurns} onChange={(e) => setSearchTurns(e.target.checked)} /> Also try the layer turned by 90° and 180° (for files exported in another orientation)</label>
          <label className="check"><input type="checkbox" checked={fitScale} onChange={(e) => setFitScale(e.target.checked)} /> Adjust the size (turn off if both files use the same units)</label>

          <div className="align-ghost">
            <label className="check"><input type="checkbox" checked={ghost.on} onChange={(e) => onGhost({ ...ghost, on: e.target.checked })} data-testid="align-ghost" /> <Ghost size={16} aria-hidden="true" /> Show the {activeLayer === aligned.id ? 'surface' : 'layer'} as a see-through ghost</label>
            {ghost.on && (
              <label className="align-range">Ghost opacity <input type="range" min={0.1} max={0.8} step={0.05} value={ghost.opacity} onChange={(e) => onGhost({ ...ghost, opacity: Number(e.target.value) })} /></label>
            )}
            <span className="hint">Compare with the slider: switch between “{model.surfaceName?.trim() || DEFAULT_SURFACE_LAYER_NAME}” and “{aligned.name}”. Shared parts should not move.</span>
          </div>

          <div className="align-drag" data-testid="align-drag">
            <h5><Hand size={16} aria-hidden="true" /> Line it up by dragging</h5>
            <p className="hint">Pick a tool, then drag on the model in the view until “{aligned.name}” sits on the ghost. Hold Shift to turn and Alt/Option to resize at any time; right-drag (or two-finger click and drag) still turns the camera. Check from a few angles. The numbers below follow along.</p>
            <div className="btn-row">
              <LayerDragTools tool={dragTool} onTool={(t) => onDragTool(dragTool === t ? null : t)} />
              {dragTool && <button type="button" className="btn btn--sm" onClick={() => onDragTool(null)}>Done</button>}
            </div>
          </div>

          <fieldset className="align-fields">
            <legend>Fine-tune</legend>
            {(['X', 'Y', 'Z'] as const).map((axis, k) => (
              <div className="align-row" key={`p${axis}`}>
                <span>Move {axis}</span>
                <button type="button" className="btn btn--sm btn--icon" aria-label={`Move ${axis} minus`} onClick={() => setTransform(aligned.id, { ...aligned.transform, position: aligned.transform.position.map((v, j) => (j === k ? v - nudgeStep : v)) as Vec3 })}>−</button>
                <input className="input input--sm" type="number" step={nudgeStep.toPrecision(2)} aria-label={`Position ${axis}`} value={Number(aligned.transform.position[k].toPrecision(6))} onChange={(e) => Number.isFinite(e.target.valueAsNumber) && setTransform(aligned.id, { ...aligned.transform, position: aligned.transform.position.map((v, j) => (j === k ? e.target.valueAsNumber : v)) as Vec3 })} />
                <button type="button" className="btn btn--sm btn--icon" aria-label={`Move ${axis} plus`} onClick={() => setTransform(aligned.id, { ...aligned.transform, position: aligned.transform.position.map((v, j) => (j === k ? v + nudgeStep : v)) as Vec3 })}>+</button>
              </div>
            ))}
            {(['X', 'Y', 'Z'] as const).map((axis, k) => {
              const turn = (deg: number) => setTransform(aligned.id, editAboutPivot(aligned.transform, { rotation: aligned.transform.rotation.map((v, j) => (j === k ? deg : v)) as Vec3 }, pivot(aligned)));
              return (
                <div className="align-row" key={`r${axis}`}>
                  <span>Turn {axis} (°)</span>
                  <button type="button" className="btn btn--sm btn--icon" aria-label={`Turn ${axis} minus 1 degree`} onClick={() => turn(aligned.transform.rotation[k] - 1)}>−</button>
                  <input className="input input--sm" type="number" step={0.5} aria-label={`Rotation ${axis} in degrees`} value={aligned.transform.rotation[k]} onChange={(e) => Number.isFinite(e.target.valueAsNumber) && turn(e.target.valueAsNumber)} />
                  <button type="button" className="btn btn--sm btn--icon" aria-label={`Turn ${axis} plus 1 degree`} onClick={() => turn(aligned.transform.rotation[k] + 1)}>+</button>
                </div>
              );
            })}
            <div className="align-row">
              <span>Size</span>
              <button type="button" className="btn btn--sm btn--icon" aria-label="Smaller by 1 %" onClick={() => setTransform(aligned.id, editAboutPivot(aligned.transform, { scale: aligned.transform.scale * 0.99 }, pivot(aligned)))}>−</button>
              <input className="input input--sm" type="number" step={0.001} min={0.000001} aria-label="Scale" value={Number(aligned.transform.scale.toPrecision(6))} onChange={(e) => e.target.valueAsNumber > 0 && setTransform(aligned.id, editAboutPivot(aligned.transform, { scale: e.target.valueAsNumber }, pivot(aligned)))} />
              <button type="button" className="btn btn--sm btn--icon" aria-label="Larger by 1 %" onClick={() => setTransform(aligned.id, editAboutPivot(aligned.transform, { scale: aligned.transform.scale * 1.01 }, pivot(aligned)))}>+</button>
            </div>
          </fieldset>

          <div className="align-points">
            <h5>Align by matching points</h5>
            {!match || match.layerId !== aligned.id ? (
              <>
                <p className="hint">Click the same landmark (a screw, a notch, the tip of a bone) on the surface and then on the layer, at least three times, spread across the model.</p>
                <button type="button" className="btn btn--sm" onClick={() => { onMatch({ layerId: aligned.id, pairs: [] }); onShowLayer(SURFACE_LAYER_ID); }} data-testid="match-start"><MousePointerClick /> Pick matching points</button>
              </>
            ) : (
              <>
                <p className="hint" role="status">
                  {matchSide(match) === 'surface' ? `Point ${completePairs(match).length + 1}: click a landmark on the surface.` : `Point ${completePairs(match).length + 1}: click the same landmark on “${aligned.name}”.`} {completePairs(match).length} pair{completePairs(match).length === 1 ? '' : 's'} so far.
                </p>
                <div className="btn-row">
                  <button type="button" className="btn btn--sm btn--primary" disabled={completePairs(match).length < 3} onClick={() => applyPoints(aligned, true)}>Align (and refine)</button>
                  <button type="button" className="btn btn--sm" disabled={completePairs(match).length < 3} onClick={() => applyPoints(aligned, false)}>Align from points only</button>
                  <button type="button" className="btn btn--sm" disabled={!match.pairs.length} onClick={() => { const pairs = match.pairs.slice(0, -1); onMatch({ ...match, pairs }); onShowLayer(SURFACE_LAYER_ID); }}>Undo last pair</button>
                  <button type="button" className="btn btn--sm" onClick={() => onMatch(null)}>Cancel</button>
                </div>
              </>
            )}
          </div>
        </section>
      )}

      <p className="hint" style={{ marginTop: 12 }}>
        Annotations belong to the layer they are placed on: show a layer, then use “Add annotation”. Hidden structures and structure names are kept per layer.
      </p>
    </div>
  );
}
