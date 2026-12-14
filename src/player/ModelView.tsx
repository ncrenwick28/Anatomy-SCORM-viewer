import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import * as Tabs from '@radix-ui/react-tabs';
import { ArrowLeft, Eye, EyeOff, MapPin, Info, Layers, GraduationCap, Maximize2, Minimize2 } from 'lucide-react';
import type { PackageContent, PackageModel } from '../shared/content';
import { annotationLayer, DEFAULT_QUIZ_ALLOWANCE, quizOutline, DEFAULT_SURFACE_LAYER_NAME, SURFACE_LAYER_ID, type Annotation } from '../shared/types';
import { DissectionSlider } from '../ui/DissectionSlider';
import { AnnotationDetail, AnnotationList } from '../ui/AnnotationPanel';
import { AssetResolverContext } from '../ui/Assets';
import { useFullscreen } from '../ui/hooks';
import { RichText } from '../ui/RichText';
import { StructurePanel } from '../ui/StructurePanel';
import { Viewport, type ViewportLayer } from '../ui/Viewport';
import type { StructureNode } from '../viewer/meshKeys';
import type { MarkerState, ModelSource } from '../viewer/types';
import type { ViewerCore } from '../viewer/ViewerCore';
import type { ProgressTracker, TrackerState } from './tracker';
import { QuizPanel, useQuiz } from './Quiz';

interface Props {
  content: PackageContent;
  model: PackageModel;
  index: number;
  state: TrackerState;
  tracker: ProgressTracker;
  dracoPath?: string;
  onBack: () => void;
  onNavigate: (id: string) => void;
}

export function ModelView({ content, model, index, state, tracker, dracoPath, onBack, onNavigate }: Props) {
  const f = content.features;
  const resolve = useContext(AssetResolverContext);
  const stageRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<ViewerCore | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const detailWrapRef = useRef<HTMLDivElement>(null);
  const fullscreen = useFullscreen(stageRef);
  const [source, setSource] = useState<ModelSource | null>(null);
  const [structure, setStructure] = useState<StructureNode[]>([]);
  const [tick, setTick] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [states, setStates] = useState<Record<string, MarkerState>>({});
  const [showMarkers, setShowMarkers] = useState(true);
  const [showHidden, setShowHidden] = useState(false);
  const [tab, setTab] = useState('about');
  /** The reader hid the list so the selected annotation's card can use the whole panel. */
  const [detailExpanded, setDetailExpanded] = useState(false);
  // A newly selected annotation starts at the top of its card.
  useEffect(() => {
    detailWrapRef.current?.querySelector('.ann-detail')?.scrollTo?.({ top: 0 });
  }, [selectedId]);
  const annotations = model.annotations;
  const hasAnnotations = annotations.length > 0;

  // Dissection layers: the surface model, then each deeper layer. The slider shows one at a time.
  const layerList = useMemo(() => [{ id: SURFACE_LAYER_ID, name: model.surfaceName?.trim() || DEFAULT_SURFACE_LAYER_NAME }, ...(model.layers ?? []).map((l) => ({ id: l.id, name: l.name }))], [model]);
  const hasLayers = layerList.length > 1;
  const [activeLayer, setActiveLayer] = useState(SURFACE_LAYER_ID);
  /** Layer the viewer actually shows (lags while a layer loads). */
  const [shownLayer, setShownLayer] = useState(SURFACE_LAYER_ID);
  const [layerSources, setLayerSources] = useState<Record<string, ModelSource>>({});
  const pendingFocus = useRef<string | null>(null);
  const layerNameOf = useCallback((a: Annotation) => (hasLayers ? layerList.find((l) => l.id === annotationLayer(a))?.name ?? null : null), [hasLayers, layerList]);
  const hiddenFor = useCallback((layer: string) => (layer === SURFACE_LAYER_ID ? model.view.hiddenMeshKeys : model.layers?.find((l) => l.id === layer)?.hiddenMeshKeys ?? []), [model]);
  const labelsFor = (layer: string) => (layer === SURFACE_LAYER_ID ? model.meshLabels : model.layers?.find((l) => l.id === layer)?.meshLabels ?? {});

  // The quiz only asks about structures that are visible in the author's default view (of their layer), so every
  // question can be answered.
  const quizPool = useMemo(() => {
    return annotations.filter((a) => {
      const layer = annotationLayer(a);
      if (layer !== SURFACE_LAYER_ID && !model.layers?.some((l) => l.id === layer)) return false;
      const hidden = hiddenFor(layer);
      return !hidden.some((k) => a.anchor.meshKey === k || a.anchor.meshKey.startsWith(`${k}/`));
    });
  }, [annotations, model.layers, hiddenFor]);
  const allowance = content.quizAllowance ?? DEFAULT_QUIZ_ALLOWANCE;
  const inRegion = useCallback(
    (a: Annotation, hit: { meshKey: string; position: [number, number, number] }) => viewerRef.current?.regionContainsPoint(a.region, hit, allowance) ?? false,
    [allowance],
  );
  const quiz = useQuiz(quizPool, inRegion);
  const quizAvailable = f.selfStudy && quizPool.length > 0;
  const quizOn = quizAvailable && tab === 'quiz';
  // A question (or the answer being reviewed) about a structure on another layer brings that layer up.
  const quizLayer = quizOn && (quiz.current || quiz.selectedId) ? annotationLayer(quiz.current ?? quizPool.find((a) => a.id === quiz.selectedId) ?? {}) : null;
  useEffect(() => {
    if (quizLayer) setActiveLayer(quizLayer);
  }, [quizLayer]);
  const viewed = useMemo(() => new Set(state.progress.viewed[model.id] ?? []), [state.progress.viewed, model.id]);

  // Reset per-model state when switching models.
  useEffect(() => {
    setSelectedId(null);
    quiz.reset();
    setShowHidden(false);
    setShowMarkers(true);
    setStructure([]);
    setStates({});
    setTab('about');
    setActiveLayer(SURFACE_LAYER_ID);
    setShownLayer(SURFACE_LAYER_ID);
    pendingFocus.current = null;
    headingRef.current?.focus();
    document.title = `${model.title} – ${content.title}`;
    return () => void (document.title = content.title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model.id, model.title, content.title]);

  // Resolve every file of the model to a loadable URL.
  useEffect(() => {
    let alive = true;
    setSource(null);
    Promise.all(Object.entries(model.files).map(async ([name, path]) => [name, await resolve(path)] as const)).then((pairs) => {
      if (alive) setSource({ entryName: Object.keys(model.files).find((n) => model.files[n] === model.entry) ?? model.entry.split('/').pop()!, format: model.format, urls: Object.fromEntries(pairs) });
    });
    return () => {
      alive = false;
    };
  }, [model, resolve]);

  // …and every file of each dissection layer.
  useEffect(() => {
    let alive = true;
    setLayerSources({});
    for (const l of model.layers ?? []) {
      Promise.all(Object.entries(l.files).map(async ([name, path]) => [name, await resolve(path)] as const)).then((pairs) => {
        if (!alive) return;
        const entryName = Object.keys(l.files).find((n) => l.files[n] === l.entry) ?? l.entry.split('/').pop()!;
        setLayerSources((s) => ({ ...s, [l.id]: { entryName, format: l.format, urls: Object.fromEntries(pairs) } }));
      });
    }
    return () => {
      alive = false;
    };
  }, [model, resolve]);
  const vpLayers = useMemo<ViewportLayer[]>(
    () => (model.layers ?? []).map((l) => ({ id: l.id, source: layerSources[l.id] ?? null, sourceKey: `${model.id}:${l.id}`, transform: l.transform, hiddenMeshKeys: l.hiddenMeshKeys })),
    [model, layerSources],
  );

  // An annotation counts as "viewed" only once its label and description are actually on screen: the detail
  // card lives in the Annotations tab, so that tab must be showing. (The quiz does not count towards completion.)
  useEffect(() => {
    if (!selectedId || tab !== 'annotations') return;
    if (annotations.some((x) => x.id === selectedId)) tracker.viewAnnotation(model.id, selectedId);
  }, [selectedId, tab, annotations, tracker, model.id]);

  // Quiz feedback: make sure the answer is in view (the marker is drawn by the Viewport on the next effect pass).
  const quizShownId = quizOn ? quiz.selectedId : null;
  const quizPhase = quiz.state.phase;
  useEffect(() => {
    if (!quizShownId) return;
    const t = setTimeout(() => viewerRef.current?.ensureMarkerVisible(quizShownId), 60);
    return () => clearTimeout(t);
  }, [quizShownId, quizPhase]);
  /**
   * Turns the camera to an annotation's saved view. For the Annotations tab ('list') that is its list view, falling
   * back to the quiz view; for the quiz, its quiz view, else the view its answer area was drawn in. False when it has
   * none (annotations from before views were saved).
   */
  const goToSavedView = useCallback(
    (id: string, v: ViewerCore | null = viewerRef.current, kind: 'list' | 'quiz' = 'list'): boolean => {
      const a = annotations.find((x) => x.id === id);
      if (!a || !v) return false;
      if (kind === 'list' && a.listView) {
        v.applyView(a.listView, { animate: true, preserveFraming: true });
        return true;
      }
      if (a.quizView) {
        v.applyView(a.quizView, { animate: true, preserveFraming: true });
        return true;
      }
      const outline = quizOutline(a);
      if (outline) {
        v.showOutlineView(outline, true);
        return true;
      }
      return false;
    },
    [annotations],
  );
  const showOnModel = useCallback(
    (id: string) => {
      // In the quiz a structure is shown from its quiz view (the view its answer area was drawn in).
      setTimeout(() => {
        if (!goToSavedView(id, viewerRef.current, 'quiz')) viewerRef.current?.focusAnnotation(id, true);
      }, 80);
    },
    [goToSavedView],
  );

  // While a question about a structure with a drawn answer area is open, the model is fixed in the structure's quiz
  // view (with the structures that were hidden when the area was drawn hidden again), so the learner cannot rotate
  // it. (The question's layer must be showing first.)
  const lockAnnotation = quizOn && (quizPhase === 'asking' || quizPhase === 'feedback') && quiz.current && annotationLayer(quiz.current) === shownLayer ? quiz.current : null;
  const lockOutline = useMemo(() => (lockAnnotation ? quizOutline(lockAnnotation) : null), [lockAnnotation?.region, lockAnnotation?.quizView]);
  const savedVisibility = useRef<{ hidden: string[]; isolated: string | null; layer: string } | null>(null);
  useEffect(() => {
    const v = viewerRef.current;
    if (!v) return;
    if (lockOutline) {
      if (savedVisibility.current && savedVisibility.current.layer !== v.getActiveLayer()) savedVisibility.current = null;
      savedVisibility.current ??= { hidden: v.getHiddenKeys(), isolated: v.getIsolatedKey(), layer: v.getActiveLayer() };
      v.isolate(null);
      v.setHiddenKeys(lockOutline.hidden);
      v.showOutlineView(lockOutline, true);
    } else if (savedVisibility.current) {
      const saved = savedVisibility.current;
      savedVisibility.current = null;
      // Only put back what was hidden on this same layer (another layer starts from its own default).
      if (saved.layer === v.getActiveLayer()) {
        v.setHiddenKeys(saved.hidden);
        if (saved.isolated) v.isolate(saved.isolated);
      }
    }
  }, [lockOutline]);

  const select = useCallback(
    (id: string | null, fromList = false) => {
      setSelectedId(id);
      // The detail card is in the Annotations tab (with or without the list), so always show it.
      if (id) setTab('annotations');
      // An annotation on another dissection layer brings that layer up first.
      const layer = id ? annotationLayer(annotations.find((a) => a.id === id) ?? {}) : null;
      if (id && layer && layer !== viewerRef.current?.getActiveLayer()) {
        pendingFocus.current = id;
        setActiveLayer(layer);
      } else if (id && fromList && !goToSavedView(id)) viewerRef.current?.ensureMarkerVisible(id);
      if (id) requestAnimationFrame(() => detailWrapRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
    },
    [annotations, goToSavedView],
  );

  const selectedIdx = selectedId ? annotations.findIndex((a) => a.id === selectedId) : -1;
  const selected = selectedIdx >= 0 ? annotations[selectedIdx] : null;
  const prevNext = (d: number) => {
    const n = annotations.length;
    if (!n) return;
    const next = annotations[(selectedIdx + d + n) % n];
    select(next.id, true);
  };

  const modelIdx = content.models.findIndex((m) => m.id === model.id);
  const showStructures = f.structureList && structure.length > 0 && (model.stats.meshCount > 1 || hasLayers);
  const quizBusy = quizOn && (quizPhase === 'asking' || quizPhase === 'feedback');
  const regionNames = content.regions.filter((r) => model.regionIds.includes(r.id)).map((r) => r.name);
  const systemNames = content.systems.filter((s) => model.systemIds.includes(s.id)).map((s) => s.name);

  const overlay = (
    <div className="pl-vp-tools">
      {hasAnnotations && !quizOn && (
        <>
          <button type="button" className={`btn btn--sm ${showMarkers ? 'is-on' : ''}`} onClick={() => setShowMarkers((v) => !v)}>
            <MapPin /> {showMarkers ? 'Hide annotations' : 'Show annotations'}
          </button>
          {showMarkers && (
            <button type="button" className="btn btn--sm" aria-pressed={showHidden} onClick={() => setShowHidden((v) => !v)} title="Also show markers that are on the far side of the model, as faint dashed circles">
              {showHidden ? <Eye /> : <EyeOff />} Markers behind the model
            </button>
          )}
        </>
      )}
    </div>
  );
  const slider = hasLayers ? (
    <DissectionSlider
      layers={layerList}
      value={activeLayer}
      onChange={setActiveLayer}
      disabled={quizBusy}
      disabledReason="The quiz shows the layer each question is about."
    />
  ) : null;

  return (
    <div className="pl-modelview">
      <div className="pl-modelbar">
        <button type="button" className="btn" onClick={onBack}><ArrowLeft /> Back to gallery</button>
        <div className="pl-modelbar__title">
          <h1 ref={headingRef} tabIndex={-1}>{model.title}</h1>
          <span className="hint">Model {modelIdx + 1} of {content.models.length}</span>
        </div>
        {content.models.length > 1 && (
          <div className="pl-modelnav">
            <button type="button" className="btn btn--sm" disabled={modelIdx <= 0} onClick={() => onNavigate(content.models[modelIdx - 1].id)}>Previous model</button>
            <button type="button" className="btn btn--sm" disabled={modelIdx >= content.models.length - 1} onClick={() => onNavigate(content.models[modelIdx + 1].id)}>Next model</button>
          </div>
        )}
      </div>

      <div className="pl-stage" ref={stageRef}>
        <Viewport
          className="pl-stage__vp"
          ariaLabel={`3D model: ${model.title}`}
          source={source}
          sourceKey={`${model.id}`}
          annotations={quizOn ? quiz.viewAnnotations : annotations}
          selectedId={quizOn ? quiz.selectedId : selectedId}
          showMarkers={quizOn || showMarkers}
          showHiddenMarkers={!quizOn && showHidden}
          pickMode={quizOn && quiz.picking}
          cameraLocked={!!lockOutline}
          regionStyle="fill"
          region={quizOn && quiz.selectedId ? quizPool.find((a) => a.id === quiz.selectedId)?.region ?? null : null}
          onPick={(r) => quizOn && quiz.picking && quiz.pick(r ? { meshKey: r.anchor.meshKey, position: r.anchor.position } : null)}
          view={model.view}
          dracoPath={dracoPath}
          viewerRef={viewerRef}
          fullscreen={f.fullscreen ? fullscreen : null}
          overlay={<>{overlay}{slider}</>}
          layers={vpLayers}
          activeLayer={activeLayer}
          regionLayer={quizOn && quiz.selectedId ? annotationLayer(quizPool.find((a) => a.id === quiz.selectedId) ?? {}) : undefined}
          onLoaded={(info) => {
            setStructure(info.structure);
            tracker.openModel(model.id);
          }}
          onLayerShown={(id, info, v) => {
            setShownLayer(id);
            setStructure(info.structure);
            setTick((t) => t + 1);
            const focus = pendingFocus.current;
            pendingFocus.current = null;
            if (focus) setTimeout(() => goToSavedView(focus, v) || v.ensureMarkerVisible(focus), 60);
          }}
          onMarkerClick={(id) => !quizOn && select(id)}
          onBackgroundClick={() => undefined}
          onMarkerStates={setStates}
          onVisibility={() => setTick((t) => t + 1)}
        />
        <aside className="pl-panel" aria-label="Model information">
          <Tabs.Root value={tab} onValueChange={setTab} className="pl-tabs">
            <Tabs.List className="tabs-list" aria-label="Model panels">
              <Tabs.Trigger className="tab" value="about"><Info size={16} aria-hidden="true" /> About</Tabs.Trigger>
              {hasAnnotations && <Tabs.Trigger className="tab" value="annotations"><MapPin size={16} aria-hidden="true" /> Annotations <span className="pl-count">{annotations.length}</span></Tabs.Trigger>}
              {quizAvailable && <Tabs.Trigger className="tab" value="quiz"><GraduationCap size={16} aria-hidden="true" /> Quiz</Tabs.Trigger>}
              {showStructures && <Tabs.Trigger className="tab" value="structures"><Layers size={16} aria-hidden="true" /> Structures</Tabs.Trigger>}
            </Tabs.List>

            <Tabs.Content value="about" className="pl-tabpanel">
              <div className="pl-about">
                {model.isDemo && <div className="callout callout--warn"><span><strong>Demonstration model.</strong> Simplified shape for software demonstration, not for teaching.</span></div>}
                {model.description.trim() ? <RichText text={model.description} /> : <p className="hint">No description provided.</p>}
                {(regionNames.length > 0 || systemNames.length > 0) && (
                  <dl className="pl-facts">
                    {regionNames.length > 0 && (<><dt>Body region</dt><dd>{regionNames.join(', ')}</dd></>)}
                    {systemNames.length > 0 && (<><dt>Body system</dt><dd>{systemNames.join(', ')}</dd></>)}
                  </dl>
                )}
                <details className="pl-howto">
                  <summary>How to move the model</summary>
                  <ul>
                    <li><strong>Rotate:</strong> drag with the mouse or one finger.</li>
                    <li><strong>Zoom:</strong> scroll wheel, pinch, or the zoom buttons.</li>
                    <li><strong>Pan:</strong> right-drag, two fingers, or Shift + drag.</li>
                    <li><strong>Keyboard:</strong> focus the model, then use the arrow keys to rotate, Shift + arrows to pan, + and − to zoom, 0 to reset.</li>
                  </ul>
                </details>
                {model.credit && <p className="hint pl-credit">Model credit: {model.credit}</p>}
              </div>
            </Tabs.Content>

            {hasAnnotations && (
              <Tabs.Content value="annotations" className={`pl-tabpanel pl-tabpanel--ann ${selected ? 'has-selection' : ''} ${selected && detailExpanded ? 'is-expanded' : ''}`}>
                {f.annotationList && !(selected && detailExpanded) && (
                  <div className="pl-ann-scroll">
                    <AnnotationList annotations={annotations} selectedId={selectedId} onSelect={(id) => select(id, true)} states={states} viewed={content.completion === 'launch' ? undefined : viewed} idPrefix="pl-ann" layerName={hasLayers ? layerNameOf : undefined} />
                  </div>
                )}
                <div className="pl-ann-detail" ref={detailWrapRef}>
                  {selected ? (
                    <AnnotationDetail
                      annotation={selected}
                      index={selectedIdx}
                      total={annotations.length}
                      concealed={false}
                      state={states[selected.id]}
                      onPrev={annotations.length > 1 ? () => prevNext(-1) : undefined}
                      onNext={annotations.length > 1 ? () => prevNext(1) : undefined}
                      onClose={() => setSelectedId(null)}
                      onFocusOnModel={() => goToSavedView(selected.id) || viewerRef.current?.focusAnnotation(selected.id, true)}
                      onShowStructure={() => viewerRef.current?.showAllStructures()}
                      actions={
                        f.annotationList ? (
                          <button type="button" className="btn btn--sm btn--ghost" aria-pressed={detailExpanded} onClick={() => setDetailExpanded((v) => !v)} data-testid="detail-expand">
                            {detailExpanded ? <><Minimize2 /> Show list</> : <><Maximize2 /> Expand</>}
                          </button>
                        ) : undefined
                      }
                    />
                  ) : (
                    <p className="hint pl-ann-prompt">{f.annotationList ? 'Choose an annotation from the list or select a numbered marker on the model.' : 'Select a numbered marker on the model to read about it.'}</p>
                  )}
                </div>
              </Tabs.Content>
            )}

            {quizAvailable && (
              <Tabs.Content value="quiz" className="pl-tabpanel">
                <QuizPanel quiz={quiz} annotations={quizPool} onShowOnModel={showOnModel} />
              </Tabs.Content>
            )}

            {showStructures && (
              <Tabs.Content value="structures" className="pl-tabpanel">
                {hasLayers && <p className="hint">Structures of the layer shown now: <strong>{layerList.find((l) => l.id === shownLayer)?.name}</strong>.</p>}
                <StructurePanel viewer={viewerRef.current} structure={structure} labels={labelsFor(shownLayer)} tick={tick} />
              </Tabs.Content>
            )}
          </Tabs.Root>
        </aside>
      </div>
      <p className="sr-only" role="status" aria-live="polite">{state.completed ? 'Package completed.' : ''}</p>
      <p className="hint pl-trackhint">{index >= 0 ? '' : ''}</p>
    </div>
  );
}
