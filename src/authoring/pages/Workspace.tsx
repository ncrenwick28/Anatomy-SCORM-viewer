import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { ArrowLeft, Camera, Crosshair, Eye, EyeOff, Info, Layers, Layers3, MapPin, Pencil, PlayCircle, Plus, Redo2, Save, Sun, Undo2 } from 'lucide-react';
import { buildPreviewContent } from '../../export/previewContent';
import { Player } from '../../player/Player';
import { ProgressTracker } from '../../player/tracker';
import { newId, nowIso } from '../../shared/ids';
import { annotationLayer, DEFAULT_SURFACE_LAYER_NAME, LIMITS, listViewOf, MAX_REGION_OUTLINES, quizOutline, SURFACE_LAYER_ID, type Annotation, type AnnotationAnchor, type LayerTransform } from '../../shared/types';
import { DissectionSlider } from '../../ui/DissectionSlider';
import { AnnotationList } from '../../ui/AnnotationPanel';
import { moveItem } from '../../shared/reorder';
import { useFullscreen } from '../../ui/hooks';
import { StructurePanel } from '../../ui/StructurePanel';
import { Viewport, type ViewportLayer } from '../../ui/Viewport';
import type { StructureNode } from '../../viewer/meshKeys';
import type { MarkerState, ModelSource, PickResult } from '../../viewer/types';
import type { LayerDragTool, ViewerCore } from '../../viewer/ViewerCore';
import { AnnotationEditor } from '../components/AnnotationEditor';
import { AppearancePanel } from '../components/AppearancePanel';
import { completePairs, LayerDragTools, LayersPanel, matchSide, type MatchState } from '../components/LayersPanel';
import { useConfirm } from '../components/Modal';
import { ModelFormDialog, ModelInfoList } from '../components/ModelFormDialog';
import { regenerateThumbnail } from '../pipeline';
import { assetUrl, openModelSource } from '../state/assets';
import { useStudio } from '../state/store';
import { toast } from '../state/toasts';
import { patchAnnotation, useAnnotationHistory } from '../state/useHistory';

type Mode = 'view' | 'place' | 'move' | 'draw';

export function WorkspacePage({ modelId, onBack, onGoExport }: { modelId: string; onBack: () => void; onGoExport: () => void }) {
  const model = useStudio((s) => s.models.find((m) => m.id === modelId) ?? null);
  const project = useStudio((s) => s.project);
  const updateModel = useStudio((s) => s.updateModel);
  const confirm = useConfirm();
  const history = useAnnotationHistory(modelId);
  const viewerRef = useRef<ViewerCore | null>(null);
  /** Camera as applied when the model opened or the view was last saved (after aspect compensation). */
  const baselineRef = useRef<{ position: number[]; target: number[] } | null>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLInputElement>(null);
  const fullscreen = useFullscreen(stageRef);

  const [source, setSource] = useState<ModelSource | null>(null);
  const [sourceError, setSourceError] = useState<string | null>(null);
  const [structure, setStructure] = useState<StructureNode[]>([]);
  const [tick, setTick] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [states, setStates] = useState<Record<string, MarkerState>>({});
  const [mode, setMode] = useState<Mode>('view');
  const [showMarkers, setShowMarkers] = useState(true);
  const [showHidden, setShowHidden] = useState(false);
  const [tab, setTab] = useState('annotations');
  const [editOpen, setEditOpen] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [savingView, setSavingView] = useState(false);
  const [viewDirty, setViewDirty] = useState(false);
  const [cameraChanged, setCameraChanged] = useState(false);
  const [structureChanged, setStructureChanged] = useState(false);
  const [announce, setAnnounce] = useState('');
  /** While drawing an answer area: whose, whether it adds to the existing outlines, whether the annotation was just added, and whether drags move the camera instead. */
  const [draw, setDraw] = useState<{ id: string; add: boolean; isNew: boolean; moveView: boolean } | null>(null);
  /** Just after an answer area is drawn: the annotation, so the next steps (add another area, set the list view) are offered. */
  const [afterDraw, setAfterDraw] = useState<string | null>(null);

  // Dissection layers: the layer asked for, the one the viewer shows (lags while loading), alignment aids.
  const [activeLayer, setActiveLayer] = useState(SURFACE_LAYER_ID);
  const [shownLayer, setShownLayer] = useState(SURFACE_LAYER_ID);
  const [alignId, setAlignId] = useState<string | null>(null);
  const [ghost, setGhost] = useState({ on: false, opacity: 0.35 });
  const [match, setMatch] = useState<MatchState | null>(null);
  /** Dragging the layer being aligned in the viewport: the tool, and the transforms before each drag (for undo). */
  const [dragTool, setDragTool] = useState<LayerDragTool | null>(null);
  const dragUndo = useRef<{ id: string; transform: LayerTransform }[]>([]);
  const dragging = useRef(false);
  const [, setDragUndoCount] = useState(0);
  const [layerSources, setLayerSources] = useState<Record<string, ModelSource>>({});
  const [camTick, setCamTick] = useState(0);
  const pendingFocus = useRef<string | null>(null);
  const layers = model?.layers ?? [];
  const layerKey = layers.map((l) => `${l.id}:${l.assets.map((a) => a.id).join(',')}`).join('|');
  const layerList = useMemo(() => [{ id: SURFACE_LAYER_ID, name: model?.surfaceName?.trim() || DEFAULT_SURFACE_LAYER_NAME }, ...layers.map((l) => ({ id: l.id, name: l.name.trim() || 'Layer' }))], [model?.surfaceName, layers]);
  const shownLayerRecord = layers.find((l) => l.id === shownLayer) ?? null;
  const dragLayer = dragTool && alignId && !match && mode === 'view' ? layers.find((l) => l.id === alignId) ?? null : null;
  // Dragging stops when the layer is no longer being aligned.
  useEffect(() => {
    if (!alignId || !layers.some((l) => l.id === alignId)) setDragTool(null);
    dragUndo.current = [];
    setDragUndoCount(0);
  }, [alignId, modelId]);
  const setLayerTransform = (id: string, transform: LayerTransform) => updateModel(modelId, (m) => ({ ...m, layers: (m.layers ?? []).map((l) => (l.id === id ? { ...l, transform } : l)) }));
  const onLayerDrag = (id: string, transform: LayerTransform, done: boolean) => {
    const before = layers.find((l) => l.id === id)?.transform;
    const stack = dragUndo.current;
    // The first change of a drag remembers where the layer was.
    if (before && !dragging.current) {
      dragging.current = true;
      stack.push({ id, transform: before });
      if (stack.length > 50) stack.shift();
      setDragUndoCount(stack.length);
    }
    if (done) dragging.current = false;
    setLayerTransform(id, transform);
  };
  const undoDrag = () => {
    const last = dragUndo.current.pop();
    setDragUndoCount(dragUndo.current.length);
    if (last) setLayerTransform(last.id, last.transform);
  };

  // Open each layer's files as blob URLs too.
  useEffect(() => {
    if (!model) return;
    let alive = true;
    const disposers: (() => void)[] = [];
    setLayerSources({});
    for (const l of model.layers ?? []) {
      openModelSource(l).then(
        (r) => {
          if (!alive) return r.dispose();
          disposers.push(r.dispose);
          setLayerSources((s) => ({ ...s, [l.id]: r.source }));
        },
        (e) => alive && toast.error(`The layer “${l.name}” could not be opened: ${(e as Error).message}`),
      );
    }
    return () => {
      alive = false;
      disposers.forEach((d) => d());
    };
  }, [modelId, layerKey]);
  const vpLayers = useMemo<ViewportLayer[]>(
    () => layers.map((l) => ({ id: l.id, source: layerSources[l.id] ?? null, sourceKey: `${l.id}:${l.assets.map((a) => a.id).join(',')}`, transform: l.transform, hiddenMeshKeys: l.hiddenMeshKeys })),
    [layers, layerSources],
  );
  // A removed layer cannot stay shown.
  useEffect(() => {
    if (activeLayer !== SURFACE_LAYER_ID && !layers.some((l) => l.id === activeLayer)) setActiveLayer(SURFACE_LAYER_ID);
  }, [activeLayer, layerKey]);

  // Open the model's files as blob URLs for the viewer.
  useEffect(() => {
    if (!model) return;
    let alive = true;
    let dispose: (() => void) | null = null;
    setSource(null);
    setSourceError(null);
    openModelSource(model).then(
      (r) => {
        if (!alive) return r.dispose();
        dispose = r.dispose;
        setSource(r.source);
      },
      (e) => alive && setSourceError((e as Error).message),
    );
    return () => {
      alive = false;
      dispose?.();
    };

  }, [modelId, model?.assets.map((a) => a.id).join()]);

  useEffect(() => {
    setSelectedId(null);
    setMode('view');
    setViewDirty(false);
    setActiveLayer(SURFACE_LAYER_ID);
    setShownLayer(SURFACE_LAYER_ID);
    setAlignId(null);
    setMatch(null);
  }, [modelId]);

  const annotations = model?.annotations ?? [];
  const selectedIdx = annotations.findIndex((a) => a.id === selectedId);
  const selected = selectedIdx >= 0 ? annotations[selectedIdx] : null;
  const categories = useMemo(() => [...new Set(annotations.map((a) => a.category).filter(Boolean))], [annotations]);

  const place = useCallback(
    (anchor: AnnotationAnchor) => {
      if (!model) return;
      if (model.annotations.length >= LIMITS.maxAnnotationsPerModel) return void toast.error(`A model can have at most ${LIMITS.maxAnnotationsPerModel} annotations.`);
      const now = nowIso();
      // The marker sits on the layer being shown (its anchor refers to that layer's model file).
      const layerId = viewerRef.current?.getActiveLayer() ?? SURFACE_LAYER_ID;
      // Both saved views start as the view it was added in: drawing its answer area replaces the quiz view (so the
      // outline lines up), and the list view can be set separately.
      const view = viewerRef.current?.getCameraView();
      const a: Annotation = { id: newId('ann'), label: `New annotation ${model.annotations.length + 1}`, description: '', category: '', link: null, required: true, anchor, ...(view ? { quizView: view, listView: view } : {}), ...(layerId !== SURFACE_LAYER_ID ? { layerId } : {}), createdAt: now, updatedAt: now };
      // Typing the first label straight after creating merges into the creation step, so one Undo removes it.
      history.commit([...model.annotations, a], `${a.id}:label`);
      setSelectedId(a.id);
      setTab('annotations');
      // Next step: draw around the structure to define the quiz answer area (can be skipped).
      setDraw({ id: a.id, add: false, isNew: true, moveView: false });
      setMode('draw');
      setAnnounce(`Annotation ${model.annotations.length + 1} added. Now draw around the edge of the structure, or skip this step. Then edit its label and description.`);
      requestAnimationFrame(() => {
        labelRef.current?.focus();
        labelRef.current?.select();
      });
    },
    [model, history],
  );

  const reposition = useCallback(
    (anchor: AnnotationAnchor) => {
      if (!model || !selectedId) return;
      history.commit(patchAnnotation(model.annotations, selectedId, { anchor }));
      setMode('view');
      setAnnounce('Annotation moved.');
    },
    [model, selectedId, history],
  );

  const startDraw = (add: boolean) => {
    if (!selectedId) return;
    setAfterDraw(null);
    if (mode === 'draw' && draw?.id === selectedId) return endDraw();
    const first = add ? annotations.find((x) => x.id === selectedId)?.region?.outlines[0] : undefined;
    // Further areas are drawn in the first area's view (locked), so they share its eye and hidden structures.
    if (first) viewerRef.current?.showOutlineView(first, false);
    setDraw({ id: selectedId, add: !!first, isNew: false, moveView: false });
    setMode('draw');
  };

  const endDraw = () => {
    setDraw(null);
    setMode('view');
  };

  const onDrawLoop = (points: { x: number; y: number }[]) => {
    const v = viewerRef.current;
    const target = draw && model?.annotations.find((x) => x.id === draw.id);
    if (!v || !model || !draw || !target) return endDraw();
    let outline = v.outlineFromClientPoints(points);
    const first = draw.add ? target.region?.outlines[0] : undefined;
    // An added area shares the first area's view and hidden structures, which the quiz uses.
    if (outline && first) outline = { ...outline, hidden: first.hidden, ...(first.view ? { view: first.view } : {}) };
    if (!outline) return void toast.info('That loop was too small. Drag all the way around the edge of the structure.');
    const outlines = draw.add && target.region ? [...target.region.outlines, outline] : [outline];
    const region = { outlines };
    // The first area's view becomes the quiz view, so the quiz shows the structure exactly as it was drawn around.
    const quizView = draw.add ? null : outline.view ?? v.getCameraView();
    history.commit(patchAnnotation(model.annotations, target.id, quizView ? { region, quizView } : { region }));
    if (!v.regionContainsPoint(region, target.anchor, 0)) toast.info('The marker is outside the area you drew. Check that you drew around the right structure, or reposition the marker.');
    else toast.ok(draw.add ? `Area added: a click in any of the ${outlines.length} areas counts.` : 'Quiz answer area saved.');
    setAnnounce('Quiz answer area saved. Add another area, or move the model to the view students see when they choose this annotation in the list and set it.');
    const wasNew = draw.isNew;
    endDraw();
    setAfterDraw(target.id);
    if (wasNew) requestAnimationFrame(() => { labelRef.current?.focus(); labelRef.current?.select(); });
  };

  const onPick = (r: PickResult | null) => {
    if (match) return onMatchPick(r);
    if (!r) {
      toast.info('That click did not land on the model. Click directly on its surface.');
      return;
    }
    if (mode === 'place') place(r.anchor);
    else if (mode === 'move') reposition(r.anchor);
  };

  /** Point matching for alignment: clicks alternate between the surface and the layer being aligned. */
  const onMatchPick = (r: PickResult | null) => {
    const v = viewerRef.current;
    if (!v || !match || !r) return void toast.info('That click did not land on the model.');
    const side = matchSide(match);
    const id = side === 'surface' ? SURFACE_LAYER_ID : match.layerId;
    if (v.getActiveLayer() !== id) return;
    const p = v.pickLayerPoint(id, r.clientX, r.clientY);
    if (!p) return void toast.info('That click did not land on the model.');
    const pairs = match.pairs.slice();
    if (side === 'surface') pairs.push({ surface: p.local });
    else pairs[pairs.length - 1] = { ...pairs[pairs.length - 1], layer: p.local };
    setMatch({ ...match, pairs });
    setActiveLayer(side === 'surface' ? match.layerId : SURFACE_LAYER_ID);
  };

  const pickCentre = (kind: 'place' | 'move') => {
    const anchor = viewerRef.current?.pickAtCentre();
    if (!anchor) return toast.error('The centre of the view is not on the model. Rotate or zoom so the model is in the middle of the viewport.');
    if (kind === 'place') place(anchor);
    else reposition(anchor);
  };

  const deleteSelected = async () => {
    if (!model || !selected) return;
    const ok = await confirm({ title: `Delete annotation “${selected.label || selectedIdx + 1}”?`, message: 'You can bring it back with Undo straight afterwards.', confirmLabel: 'Delete annotation', danger: true });
    if (!ok) return;
    history.commit(model.annotations.filter((a) => a.id !== selected.id));
    setSelectedId(null);
    setAnnounce('Annotation deleted. Use Undo to restore it.');
  };

  /** Moves to the view an annotation's answer area was drawn in (where its outline shows). False without one. */
  const showDrawingView = (id: string): boolean => {
    const o = annotations.find((a) => a.id === id)?.region?.outlines[0];
    if (!o || !viewerRef.current) return false;
    viewerRef.current.showOutlineView(o, true);
    return true;
  };

  const select = (id: string | null, fromList = false) => {
    setSelectedId(id);
    if (id !== afterDraw) setAfterDraw(null);
    if (mode === 'move' || (mode === 'draw' && draw?.id !== id)) {
      setMode('view');
      setDraw(null);
    }
    if (id) {
      setTab('annotations');
      // An annotation on another layer brings that layer up first.
      const layer = annotationLayer(annotations.find((a) => a.id === id) ?? {});
      if (layer !== viewerRef.current?.getActiveLayer()) {
        pendingFocus.current = id;
        setMatch(null);
        setActiveLayer(layer);
      } else if (!showDrawingView(id) && fromList) viewerRef.current?.ensureMarkerVisible(id);
    }
  };

  const setListView = (id: string) => {
    const listView = viewerRef.current?.getCameraView();
    if (!model || !listView) return;
    history.commit(patchAnnotation(model.annotations, id, { listView }), `${id}:listView`);
    toast.ok('List view set to the current view.');
    setAnnounce('List view set to the current view.');
  };

  const showLayer = (id: string) => {
    setActiveLayer(id);
    if (mode === 'move' || mode === 'draw') {
      setMode('view');
      setDraw(null);
    }
    if (selected && annotationLayer(selected) !== id) setSelectedId(null);
  };

  const saveView = async () => {
    const v = viewerRef.current;
    if (!v || !model) return;
    setSavingView(true);
    try {
      const camera = v.getCameraView();
      const hidden = v.getIsolatedKey() !== null ? v.getEffectiveHiddenMeshKeys() : v.getHiddenKeys();
      // Hidden structures belong to the layer shown; the camera and thumbnail to the model (from its surface).
      const layerId = v.getActiveLayer();
      updateModel(model.id, (m) =>
        layerId === SURFACE_LAYER_ID
          ? { ...m, view: { ...m.view, camera, hiddenMeshKeys: hidden } }
          : { ...m, view: { ...m.view, camera }, layers: (m.layers ?? []).map((l) => (l.id === layerId ? { ...l, hiddenMeshKeys: hidden } : l)) },
      );
      v.setDefaultView(camera);
      await regenerateThumbnail(model.id, layerId === SURFACE_LAYER_ID && !ghost.on ? v : null);
      setViewDirty(false);
      setCameraChanged(false);
      setStructureChanged(false);
      baselineRef.current = { position: camera.position, target: camera.target };
      toast.ok('Default view saved and thumbnail updated. Students will open the model from this view.');
    } catch (e) {
      toast.error(`The default view could not be saved: ${(e as Error).message}`);
    } finally {
      setSavingView(false);
    }
  };

  // Keyboard: Escape cancels placing; Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y undo and redo (outside text fields).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable);
      if (e.key === 'Escape' && mode !== 'view') {
        setMode('view');
        setDraw(null);
        e.stopPropagation();
      } else if (e.key === 'Escape' && dragTool) {
        setDragTool(null);
      } else if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'z' && dragTool && dragUndo.current.length) {
        e.preventDefault();
        undoDrag();
      } else if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        (e.shiftKey ? history.redo : history.undo)();
      } else if ((e.ctrlKey || e.metaKey) && !typing && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        history.redo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode, history, dragTool, layers]);

  // Leave drawing if the annotation disappears (deleted, or undone).
  useEffect(() => {
    if (draw && !annotations.some((a) => a.id === draw.id)) endDraw();
  });

  const previewContent = useMemo(() => (model ? buildPreviewContent(project.exportConfig, project.regions, project.systems, [model]) : null), [model, project]);
  const previewTracker = useMemo(() => new ProgressTracker(previewContent ?? ({ packageId: 'x', contentHash: 'x', completion: 'open-all', models: [] } as never), { api: null, storage: null }), [previewContent]);
  useEffect(() => {
    if (!previewing) return;
    previewTracker.start();
    return () => previewTracker.terminate();
  }, [previewing, previewTracker]);
  const resolveAsset = useCallback(async (path: string) => (path.startsWith('asset:') ? (await assetUrl(path.slice(6))) ?? '' : path), []);

  if (!model) {
    return (
      <div className="empty-state">
        <h2>This model no longer exists</h2>
        <p>It may have been deleted in another tab.</p>
        <button type="button" className="btn btn--primary" onClick={onBack}>Back to the library</button>
      </div>
    );
  }

  if (previewing && previewContent) {
    return <Player content={previewContent} tracker={previewTracker} resolveAsset={resolveAsset} dracoPath={`${import.meta.env.BASE_URL}lib/draco/`} initialModelId={model.id} preview={{ onExit: () => setPreviewing(false), label: 'Student preview' }} />;
  }

  const labelFor = (a: Annotation, i: number) => a.label.trim() || `Annotation ${i + 1}`;
  const savedCamera = model.view.camera;

  return (
    <div className="ws">
      <div className="ws-bar">
        <button type="button" className="btn btn--sm" onClick={onBack}><ArrowLeft /> Library</button>
        <div className="ws-bar__title">
          <h1>{model.title}</h1>
          <span className="hint">{model.annotations.length} annotation{model.annotations.length === 1 ? '' : 's'} · {savedCamera ? (cameraChanged || structureChanged ? 'View differs from the saved default (camera or structures): use “Save as default view” to keep it' : 'Default view saved') : 'No default view saved yet'}</span>
        </div>
        <div className="ws-bar__actions">
          <button type="button" className="btn btn--sm" onClick={() => setEditOpen(true)} data-testid="edit-details"><Pencil /> Details</button>
          <button type="button" className="btn btn--sm" onClick={() => setPreviewing(true)} data-testid="student-preview"><PlayCircle /> Student preview</button>
          <button type="button" className="btn btn--sm btn--primary" onClick={() => void saveView()} disabled={savingView || !source} data-testid="save-view"><Save /> {savingView ? 'Saving…' : 'Save as default view'}</button>
          <button type="button" className="btn btn--sm" onClick={onGoExport}>Export…</button>
        </div>
      </div>

      <div className="ws-main" ref={stageRef}>
        <div className="ws-col">
        {/* Prompts for the current tool sit above the model, never over it, so they cannot cover where the author needs to click or draw. */}
        <div className="ws-banners">
          {(mode === 'place' || mode === 'move') && (
            <div className="ws-banner" role="status" data-testid="mode-banner">
              <strong>{mode === 'place' ? 'Click on the model to place the marker' : `Click the model to move “${selected?.label ?? 'the marker'}”`}</strong>
              <span>Drag to rotate first if the spot is not visible. Press Esc to cancel.</span>
              <button type="button" className="btn btn--sm" onClick={() => setMode('view')}>Cancel</button>
            </div>
          )}
          {dragLayer && dragTool && (
            <div className="ws-banner" role="status" data-testid="drag-banner">
              <strong>Drag on the view to {dragTool === 'move' ? 'move' : dragTool === 'rotate' ? 'turn' : 'resize'} “{dragLayer.name}”</strong>
              <span>Hold Shift to turn, Alt/Option to resize. Right-drag (or two-finger click and drag) turns the camera, scroll zooms.</span>
              <span className="btn-row">
                <LayerDragTools tool={dragTool} onTool={setDragTool} />
                <button type="button" className="btn btn--sm" disabled={!dragUndo.current.length} onClick={undoDrag} data-testid="drag-undo">Undo</button>
                <button type="button" className="btn btn--sm" onClick={() => setDragTool(null)} data-testid="drag-done">Done</button>
              </span>
            </div>
          )}
          {match && (
            <div className="ws-banner" role="status" data-testid="match-banner">
              <strong>{matchSide(match) === 'surface' ? `Point ${completePairs(match).length + 1}: click a landmark on the surface` : `Now click the same landmark on “${layers.find((l) => l.id === match.layerId)?.name ?? 'the layer'}”`}</strong>
              <span>Rotate and zoom as needed; the view switches between the two models after each click.</span>
              <button type="button" className="btn btn--sm" onClick={() => setMatch(null)}>Cancel</button>
            </div>
          )}
          {mode === 'draw' && draw && (
            <div className="ws-banner" role="status" data-testid="draw-banner">
              <strong>{draw.moveView ? 'Rotate or zoom to see the whole structure, then choose “Draw”' : draw.add ? `Draw around another area of “${annotations.find((x) => x.id === draw.id)?.label ?? 'the structure'}”` : `Draw around the edge of “${annotations.find((x) => x.id === draw.id)?.label ?? 'the structure'}”`}</strong>
              <span>{draw.moveView ? 'Drawing is paused while you move the view.' : draw.add ? 'The view is fixed to the one the first area was drawn in. Press and drag one loop: a click in any area counts as correct.' : 'Press and drag one loop around the structure: inside it becomes the answer area. The view you draw in becomes the quiz view, so students see the outline from exactly here in the quiz. Use “Move the view” to rotate or zoom first.'}</span>
              <span className="btn-row">
                {!draw.add && <button type="button" className="btn btn--sm" aria-pressed={draw.moveView} onClick={() => setDraw({ ...draw, moveView: !draw.moveView })} data-testid="draw-move-view">{draw.moveView ? 'Draw' : 'Move the view'}</button>}
                <button type="button" className="btn btn--sm" onClick={() => { const wasNew = draw.isNew; endDraw(); if (wasNew) labelRef.current?.focus(); }} data-testid="draw-skip">{draw.isNew ? 'Skip for now' : 'Cancel'}</button>
              </span>
            </div>
          )}
          {mode !== 'draw' && afterDraw && afterDraw === selectedId && selected?.region?.outlines.length ? (
            <div className="ws-banner" role="status" data-testid="after-draw-banner">
              <strong>Answer area saved for “{selected.label || 'the structure'}”</strong>
              <span>This view is now its quiz view. Add another area if the structure appears more than once, or rotate and move the model to the view students should see when they choose this annotation in the Annotations list (outside the quiz), then set that view.</span>
              <span className="btn-row">
                <button type="button" className="btn btn--sm" disabled={selected.region.outlines.length >= MAX_REGION_OUTLINES} onClick={() => startDraw(true)} data-testid="after-draw-add"><Plus /> Add another area</button>
                <button type="button" className="btn btn--sm" onClick={() => { setListView(selected.id); setAfterDraw(null); }} data-testid="after-draw-set-list-view"><Camera /> Set list view</button>
                <button type="button" className="btn btn--sm" onClick={() => setAfterDraw(null)} data-testid="after-draw-done">Done</button>
              </span>
            </div>
          ) : null}
        </div>
        <div className={`ws-stage${mode === 'draw' && draw ? ' is-drawing-area' : ''}`}>
          {sourceError ? (
            <div className="callout callout--error" role="alert" style={{ margin: 24 }}><span>{sourceError}</span></div>
          ) : (
            <Viewport
              ariaLabel={`3D model: ${model.title}`}
              source={source}
              sourceKey={`${model.id}:${model.assets.map((a) => a.id).join()}`}
              annotations={annotations}
              selectedId={selectedId}
              showMarkers={showMarkers}
              showHiddenMarkers={showHidden}
              view={model.view}
              labelFor={labelFor}
              pickMode={mode === 'place' || mode === 'move' || !!match}
              cameraLocked={mode === 'draw' && !!draw?.add}
              region={selected?.region ?? null}
              regionLayer={selected ? annotationLayer(selected) : undefined}
              layers={vpLayers}
              activeLayer={activeLayer}
              ghostLayer={ghost.on && alignId ? (shownLayer === alignId ? SURFACE_LAYER_ID : shownLayer === SURFACE_LAYER_ID ? alignId : null) : null}
              ghostOpacity={ghost.opacity}
              layerDrag={dragLayer && dragTool ? { id: dragLayer.id, tool: dragTool } : null}
              onLayerDrag={onLayerDrag}
              onLayerShown={(id, info, v) => {
                setShownLayer(id);
                setStructure(info.structure);
                setTick((t) => t + 1);
                setStructureChanged(false);
                const focus = pendingFocus.current;
                pendingFocus.current = null;
                if (focus) setTimeout(() => {
                  const o = annotations.find((a) => a.id === focus)?.region?.outlines[0];
                  if (o) v.showOutlineView(o, true);
                  else v.ensureMarkerVisible(focus);
                }, 60);
              }}
              onDrawLoop={mode === 'draw' && draw && !draw.moveView ? onDrawLoop : null}
              viewerRef={viewerRef}
              dracoPath={`${import.meta.env.BASE_URL}lib/draco/`}
              fullscreen={fullscreen}
              onLoaded={(info, v) => {
                setStructure(info.structure);
                const c = v.getCameraView();
                baselineRef.current = { position: c.position, target: c.target };
              }}
              onMarkerClick={(id) => select(id)}
              onBackgroundClick={() => undefined}
              onPick={onPick}
              onMarkerStates={setStates}
              onVisibility={() => {
                setTick((t) => t + 1);
                setViewDirty(true);
                const v = viewerRef.current;
                const saved = shownLayerRecord ? shownLayerRecord.hiddenMeshKeys : model.view.hiddenMeshKeys;
                if (v) setStructureChanged(v.getIsolatedKey() !== null || JSON.stringify([...v.getHiddenKeys()].sort()) !== JSON.stringify([...saved].sort()));
              }}
              onCameraMoved={() => {
                if (match) setCamTick((t) => t + 1);
                const v = viewerRef.current;
                const base = baselineRef.current;
                if (!v || !base) return;
                const c = v.getCameraView();
                const d = Math.hypot(c.position[0] - base.position[0], c.position[1] - base.position[1], c.position[2] - base.position[2]) + Math.hypot(c.target[0] - base.target[0], c.target[1] - base.target[1], c.target[2] - base.target[2]);
                setCameraChanged(d > 1e-3 * Math.max(1, v.getBounds().radius));
              }}
              overlay={
                <div className="ws-tools" role="toolbar" aria-label="Annotation tools">
                  <button type="button" className="btn btn--sm btn--primary" aria-pressed={mode === 'place'} onClick={() => { setDraw(null); setMode((m) => (m === 'place' ? 'view' : 'place')); }} data-testid="add-annotation"><Plus /> Add annotation</button>
                  <button type="button" className="btn btn--sm" onClick={() => pickCentre('place')} title="Adds a marker at the point in the centre of the viewport. A keyboard-friendly alternative to clicking." data-testid="add-at-centre"><Crosshair /> Add at centre</button>
                  <button type="button" className="btn btn--sm btn--icon" onClick={history.undo} disabled={!history.canUndo} aria-label="Undo annotation change" title="Undo (Ctrl+Z)" data-testid="undo"><Undo2 /></button>
                  <button type="button" className="btn btn--sm btn--icon" onClick={history.redo} disabled={!history.canRedo} aria-label="Redo annotation change" title="Redo (Ctrl+Shift+Z)" data-testid="redo"><Redo2 /></button>
                  <button type="button" className={`btn btn--sm ${showMarkers ? 'is-on' : ''}`} onClick={() => setShowMarkers((v) => !v)}><MapPin /> {showMarkers ? 'Hide markers' : 'Show markers'}</button>
                  {showMarkers && <button type="button" className="btn btn--sm" aria-pressed={showHidden} onClick={() => setShowHidden((v) => !v)} title="Show markers on the far side of the model as faint dashed circles">{showHidden ? <Eye /> : <EyeOff />} Markers behind</button>}
                </div>
              }
              overlayExtra={
                <>
                  <DissectionSlider layers={layerList} value={activeLayer} onChange={showLayer} disabled={!!match} disabledReason="Finish or cancel picking matching points first." />
                  {match && <MatchDots match={match} viewer={viewerRef.current} tick={camTick} shown={shownLayer} />}
                </>
              }
            />
          )}
          <p className="sr-only" role="status" aria-live="polite">{announce}</p>
        </div>
        </div>

        <aside className="ws-panel" aria-label="Model tools">
          <Tabs.Root value={tab} onValueChange={setTab} className="ws-tabs">
            <Tabs.List className="tabs-list" aria-label="Panels">
              <Tabs.Trigger className="tab" value="annotations" data-testid="tab-annotations"><MapPin size={16} aria-hidden="true" /> Annotations <span className="pl-count">{annotations.length}</span></Tabs.Trigger>
              <Tabs.Trigger className="tab" value="structures" data-testid="tab-structures"><Layers size={16} aria-hidden="true" /> Structures</Tabs.Trigger>
              <Tabs.Trigger className="tab" value="layers" data-testid="tab-layers"><Layers3 size={16} aria-hidden="true" /> Layers {layers.length > 0 && <span className="pl-count">{layers.length + 1}</span>}</Tabs.Trigger>
              <Tabs.Trigger className="tab" value="appearance" data-testid="tab-appearance"><Sun size={16} aria-hidden="true" /> Appearance</Tabs.Trigger>
              <Tabs.Trigger className="tab" value="info" data-testid="tab-info"><Info size={16} aria-hidden="true" /> Info</Tabs.Trigger>
            </Tabs.List>

            <Tabs.Content value="annotations" className="ws-tabpanel ws-tabpanel--ann">
              <div className="ws-ann-list">
                <AnnotationList
                  annotations={annotations}
                  layerName={layers.length ? (a) => layerList.find((l) => l.id === annotationLayer(a))?.name ?? 'Missing layer' : undefined}
                  selectedId={selectedId}
                  onSelect={(id) => select(id, true)}
                  states={states}
                  idPrefix="ws-ann"
                  onMove={(id, to) => {
                    const from = model.annotations.findIndex((a) => a.id === id);
                    if (from < 0 || from === to) return;
                    updateModel(model.id, (m) => ({ ...m, annotations: moveItem(m.annotations, m.annotations.findIndex((a) => a.id === id), to) }));
                    const a = model.annotations[from]!;
                    setAnnounce(`${a.label || 'Annotation'} moved to position ${to + 1} of ${model.annotations.length}.`);
                  }}
                  empty={
                    <div className="ann-empty-state">
                      <MapPin size={28} aria-hidden="true" />
                      <p><strong>No annotations yet</strong></p>
                      <p className="hint">Choose “Add annotation”, then click the point on the model you want to label. Use “Add at centre” if you prefer the keyboard.</p>
                    </div>
                  }
                />
              </div>
              {selected && (
                <div className="ws-ann-edit">
                  <AnnotationEditor
                    key={selected.id}
                    modelId={model.id}
                    annotation={selected}
                    index={selectedIdx}
                    categories={categories}
                    state={states[selected.id]}
                    moving={mode === 'move'}
                    labelRef={labelRef}
                    onChange={(patch, key) => history.commit(patchAnnotation(model.annotations, selected.id, patch), key)}
                    onDelete={() => void deleteSelected()}
                    onToggleMove={() => { setDraw(null); setMode((m) => (m === 'move' ? 'view' : 'move')); }}
                    onMoveToCentre={() => pickCentre('move')}
                    onFocusOnModel={() => viewerRef.current?.focusAnnotation(selected.id, true)}
                    onSetQuizView={() => {
                      const quizView = viewerRef.current?.getCameraView();
                      if (!quizView) return;
                      history.commit(patchAnnotation(model.annotations, selected.id, { quizView }), `${selected.id}:quizView`);
                      toast.ok('Quiz view set to the current view.');
                      setAnnounce('Quiz view set to the current view.');
                    }}
                    onShowQuizView={() => {
                      const v = viewerRef.current;
                      const o = quizOutline(selected);
                      if (o) v?.showOutlineView(o, true);
                      else if (selected.quizView) v?.applyView(selected.quizView, { animate: true, preserveFraming: true });
                    }}
                    onSetListView={() => setListView(selected.id)}
                    onShowListView={() => {
                      const view = listViewOf(selected);
                      if (view) viewerRef.current?.applyView(view, { animate: true, preserveFraming: true });
                    }}
                    onClearListView={() => history.commit(patchAnnotation(model.annotations, selected.id, { listView: null }), `${selected.id}:listView`)}
                    drawing={mode === 'draw' && draw?.id === selected.id}
                    onDrawRegion={startDraw}
                  />
                </div>
              )}
            </Tabs.Content>

            <Tabs.Content value="structures" className="ws-tabpanel">
              {layers.length > 0 && <p className="hint" style={{ marginBottom: 8 }}>Structures of the layer shown: <strong>{layerList.find((l) => l.id === shownLayer)?.name}</strong>. Use the dissection slider to edit another layer’s.</p>}
              <StructurePanel
                viewer={viewerRef.current}
                structure={structure}
                labels={shownLayerRecord ? shownLayerRecord.meshLabels : model.meshLabels}
                tick={tick}
                onRename={(key, name) => {
                  const edit = (labels: Record<string, string>) => { const next = { ...labels }; if (name) next[key] = name; else delete next[key]; return next; };
                  const layerId = shownLayer;
                  updateModel(model.id, (m) => (layerId === SURFACE_LAYER_ID ? { ...m, meshLabels: edit(m.meshLabels) } : { ...m, layers: (m.layers ?? []).map((l) => (l.id === layerId ? { ...l, meshLabels: edit(l.meshLabels) } : l)) }));
                }}
              />
              <p className="hint" style={{ marginTop: 12 }}>Hidden structures are saved with the default view. Annotations on hidden structures are hidden too. Renaming only changes the name students see.</p>
            </Tabs.Content>

            <Tabs.Content value="layers" className="ws-tabpanel">
              <LayersPanel
                model={model}
                viewer={viewerRef.current}
                activeLayer={activeLayer}
                shownLayer={shownLayer}
                onShowLayer={showLayer}
                alignId={alignId}
                onAlignId={setAlignId}
                ghost={ghost}
                onGhost={setGhost}
                match={match}
                onMatch={(m) => { setMatch(m); if (m) setDragTool(null); }}
                dragTool={dragTool}
                onDragTool={(t) => {
                  setDragTool(t);
                  // The other model is needed to line up against.
                  if (t && !ghost.on) setGhost({ ...ghost, on: true });
                  if (t) setMode('view');
                }}
              />
            </Tabs.Content>

            <Tabs.Content value="appearance" className="ws-tabpanel">
              <AppearancePanel
                background={model.view.background}
                lighting={model.view.lighting}
                onBackground={(background) => { updateModel(model.id, (m) => ({ ...m, view: { ...m.view, background } })); viewerRef.current?.setBackground(background); setViewDirty(true); }}
                onLighting={(lighting) => { updateModel(model.id, (m) => ({ ...m, view: { ...m.view, lighting } })); viewerRef.current?.setLighting(lighting); setViewDirty(true); }}
              />
              {viewDirty && <div className="callout callout--info" role="status"><span>Appearance changes are saved automatically. Choose “Save as default view” to refresh the thumbnail.</span></div>}
            </Tabs.Content>

            <Tabs.Content value="info" className="ws-tabpanel">
              <div className="btn-row" style={{ marginBottom: 12 }}>
                <button type="button" className="btn btn--sm" onClick={() => setEditOpen(true)}><Pencil /> Edit title, description and categories</button>
              </div>
              <ModelInfoList model={model} />
              <h4 style={{ margin: '16px 0 8px' }}>Default view</h4>
              <p className="hint">{savedCamera ? 'A default view is saved. “Reset view” returns to it, and students open the model from it.' : 'No default view saved yet. Rotate and zoom to a good starting view, then choose “Save as default view”.'}</p>
            </Tabs.Content>
          </Tabs.Root>
        </aside>
      </div>
      <ModelFormDialog modelId={model.id} open={editOpen} onOpenChange={setEditOpen} />
    </div>
  );
}

/** Numbered dots on the points picked so far while aligning by matching points (on the model being shown). */
function MatchDots({ match, viewer, tick, shown }: { match: MatchState; viewer: ViewerCore | null; tick: number; shown: string }) {
  void tick;
  if (!viewer) return null;
  const side = shown === SURFACE_LAYER_ID ? 'surface' : 'layer';
  return (
    <>
      {match.pairs.map((p, i) => {
        const pt = p[side];
        const at = pt ? viewer.projectLayerPoint(shown, pt) : null;
        return at ? <span key={i} className={`match-dot match-dot--${side}`} style={{ left: at.x, top: at.y }} aria-hidden="true">{i + 1}</span> : null;
      })}
    </>
  );
}
