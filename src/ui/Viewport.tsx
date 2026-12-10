import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode, type MutableRefObject } from 'react';
import { AlertTriangle, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Maximize2, Minimize2, Move, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { annotationLayer, SURFACE_LAYER_ID, type Annotation, type AnswerRegion, type BackgroundSetting, type LayerTransform, type LightingSettings, type ViewSettings } from '../shared/types';
import { ViewerCore, type LayerDragTool } from '../viewer/ViewerCore';
import { ModelLoadError } from '../viewer/loader';
import type { LoadProgress, LoadedModelInfo, MarkerState, ModelSource, PickResult } from '../viewer/types';
import '../viewer/viewer.css';

/** A dissection layer the viewport can show instead of the surface model. */
export interface ViewportLayer {
  id: string;
  /** Null while its files are still being prepared. */
  source: ModelSource | null;
  /** Changes when the layer's files change (forces a reload). */
  sourceKey: string;
  transform: LayerTransform;
  hiddenMeshKeys: string[];
}

export interface ViewportProps {
  source: ModelSource | null;
  /** Used to key a (re)load, e.g. the model id + file ids. */
  sourceKey: string;
  annotations: Annotation[];
  selectedId: string | null;
  showMarkers: boolean;
  showHiddenMarkers: boolean;
  view: ViewSettings;
  /** When true, `view.camera` is applied after load (default framing otherwise). */
  applySavedView?: boolean;
  labelFor?: (a: Annotation, index: number) => string;
  pickMode?: boolean;
  /** Quiz answer area drawn as an outline on the model. */
  region?: AnswerRegion | null;
  /** How `region` is drawn: its outline (default) or a filled highlight. */
  regionStyle?: 'outline' | 'fill';
  /** Fixes the camera (no rotate, pan or zoom) and hides the view controls. */
  cameraLocked?: boolean;
  /** When set, dragging over the model draws a freehand loop (instead of moving the camera); called with the loop in client coordinates. */
  onDrawLoop?: ((points: { x: number; y: number }[]) => void) | null;
  dracoPath?: string;
  viewerRef?: MutableRefObject<ViewerCore | null>;
  onLoaded?: (info: LoadedModelInfo, viewer: ViewerCore) => void;
  onMarkerClick?: (id: string) => void;
  onPick?: (r: PickResult | null) => void;
  onBackgroundClick?: () => void;
  onMarkerStates?: (s: Record<string, MarkerState>) => void;
  onVisibility?: () => void;
  onCameraMoved?: () => void;
  fullscreen?: { active: boolean; toggle: () => void } | null;
  overlay?: ReactNode;
  /** More overlay content (e.g. the dissection slider), shown once the model is ready. */
  overlayExtra?: ReactNode;
  className?: string;
  ariaLabel?: string;
  /** Deeper dissection layers (loaded in the background after the surface model). */
  layers?: ViewportLayer[];
  /** Layer to show (SURFACE_LAYER_ID or a layer id). Annotations of other layers are not drawn. */
  activeLayer?: string;
  /** Layer `region` belongs to (defaults to the surface); the area is drawn only while that layer is shown. */
  regionLayer?: string;
  /** Draws this layer as a translucent ghost over the shown one (alignment aid). */
  ghostLayer?: string | null;
  ghostOpacity?: number;
  /** While set, a left-button drag moves, turns or resizes this layer instead of the camera (alignment by hand). */
  layerDrag?: { id: string; tool: LayerDragTool } | null;
  /** Called as a layer is dragged into line (`done` when the button is released). */
  onLayerDrag?: (id: string, transform: LayerTransform, done: boolean) => void;
  /** Called when a layer is shown (after loading if needed), with its structure tree. */
  onLayerShown?: (id: string, info: LoadedModelInfo, viewer: ViewerCore) => void;
}

type LoadState = { status: 'loading'; progress: LoadProgress } | { status: 'ready' } | { status: 'error'; message: string };

const stageText: Record<string, string> = {
  downloading: 'Loading model',
  parsing: 'Reading model',
  preparing: 'Preparing model for interaction',
  ready: 'Ready',
};

/** React wrapper around ViewerCore with loading and error states and keyboard-accessible view controls. */
export function Viewport(props: ViewportProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<ViewerCore | null>(null);
  const [load, setLoad] = useState<LoadState>({ status: 'loading', progress: { stage: 'downloading', fraction: null } });
  const [retry, setRetry] = useState(0);
  const [contextLost, setContextLost] = useState(false);
  const [panMode, setPanMode] = useState(false);
  /** Layer the viewer is showing now (lags `activeLayer` while that layer loads), and a counter of layers loaded. */
  const [shownLayer, setShownLayer] = useState(SURFACE_LAYER_ID);
  const [layerLoads, setLayerLoads] = useState(0);
  const [layerError, setLayerError] = useState<string | null>(null);
  const loadedKeys = useRef(new Map<string, string>());
  const latest = useRef(props);
  latest.current = props;
  const visibleAnnotations = useMemo(() => props.annotations.filter((a) => annotationLayer(a) === shownLayer), [props.annotations, shownLayer]);
  // Markers keep the numbers of the full list even when only one layer's annotations are drawn.
  const numbers = useMemo(() => new Map(props.annotations.map((a, i) => [a.id, i + 1])), [props.annotations]);
  const regionShown = (props.regionLayer ?? SURFACE_LAYER_ID) === shownLayer ? props.region ?? null : null;

  // Create / dispose the viewer.
  useEffect(() => {
    const host = hostRef.current!;
    let viewer: ViewerCore;
    try {
      viewer = new ViewerCore(host, {
        dracoPath: props.dracoPath,
        labelFor: (a, i) => latest.current.labelFor?.(a, i) ?? a.label,
      });
    } catch (err) {
      setLoad({ status: 'error', message: 'This browser could not start 3D graphics (WebGL). Try another browser, enable hardware acceleration, or update your graphics drivers.' });
      console.error(err);
      return;
    }
    viewerRef.current = viewer;
    if (props.viewerRef) props.viewerRef.current = viewer;
    const offs = [
      viewer.on('markerClick', ({ id }) => latest.current.onMarkerClick?.(id)),
      viewer.on('pick', (r) => latest.current.onPick?.(r)),
      viewer.on('backgroundClick', () => latest.current.onBackgroundClick?.()),
      viewer.on('markerStates', (s) => latest.current.onMarkerStates?.(s)),
      viewer.on('visibility', () => latest.current.onVisibility?.()),
      viewer.on('cameraMoved', () => latest.current.onCameraMoved?.()),
      viewer.on('contextLost', () => setContextLost(true)),
      viewer.on('layerDrag', ({ id, transform, done }) => latest.current.onLayerDrag?.(id, transform, done)),
    ];
    return () => {
      offs.forEach((o) => o());
      viewer.dispose();
      viewerRef.current = null;
      if (props.viewerRef) props.viewerRef.current = null;
    };

  }, []);

  // Load the model whenever the source changes.
  useEffect(() => {
    const viewer = viewerRef.current;
    const src = props.source;
    if (!viewer || !src) return;
    const ctrl = new AbortController();
    setLoad({ status: 'loading', progress: { stage: 'downloading', fraction: null } });
    loadedKeys.current.clear();
    setShownLayer(SURFACE_LAYER_ID);
    setLayerError(null);
    viewer
      .loadModel(src, { signal: ctrl.signal, onProgress: (p) => !ctrl.signal.aborted && setLoad({ status: 'loading', progress: p }) })
      .then((info) => {
        if (ctrl.signal.aborted) return;
        const p = latest.current;
        viewer.setBackground(p.view.background);
        viewer.setLighting(p.view.lighting);
        viewer.setDefaultView(p.view.camera);
        viewer.setHiddenKeys(p.view.hiddenMeshKeys);
        viewer.setAnnotations(p.annotations.filter((a) => annotationLayer(a) === SURFACE_LAYER_ID), new Map(p.annotations.map((a, i) => [a.id, i + 1])));
        viewer.setSelected(p.selectedId);
        viewer.setMarkersVisible(p.showMarkers);
        viewer.setShowHiddenMarkers(p.showHiddenMarkers);
        viewer.setPickMode(!!p.pickMode);
        viewer.setRegionOverlay((p.regionLayer ?? SURFACE_LAYER_ID) === SURFACE_LAYER_ID ? p.region ?? null : null, p.regionStyle);
        viewer.setCameraLocked(!!p.cameraLocked);
        if (p.applySavedView !== false) viewer.resetView(false);
        setLoad({ status: 'ready' });
        setLayerLoads((n) => n + 1);
        p.onLoaded?.(info, viewer);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || (err as { name?: string })?.name === 'AbortError') return;
        setLoad({ status: 'error', message: err instanceof ModelLoadError ? err.message : `The model could not be shown: ${(err as Error).message}` });
      });
    return () => ctrl.abort();

  }, [props.sourceKey, props.source, retry]);

  // Dissection layers: load each in the background once the surface is ready (the one asked for first), drop
  // removed ones, keep alignment transforms in step.
  const layerSig = (props.layers ?? []).map((l) => `${l.id}=${l.source ? l.sourceKey : ''}`).join('|');
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || load.status !== 'ready') return;
    const layers = latest.current.layers ?? [];
    for (const id of [...loadedKeys.current.keys()]) {
      const l = layers.find((x) => x.id === id);
      if (!l || (l.source && l.sourceKey !== loadedKeys.current.get(id))) {
        viewer.removeLayer(id);
        loadedKeys.current.delete(id);
        if (shownLayer === id) setShownLayer(SURFACE_LAYER_ID);
      }
    }
    const want = latest.current.activeLayer ?? SURFACE_LAYER_ID;
    const todo = layers.filter((l) => l.source && !loadedKeys.current.has(l.id)).sort((a, b) => Number(b.id === want) - Number(a.id === want));
    const next = todo[0];
    if (!next) return;
    const ctrl = new AbortController();
    viewer
      .loadLayer(next.id, next.source!, next.transform, { signal: ctrl.signal })
      .then(() => {
        if (ctrl.signal.aborted) return;
        loadedKeys.current.set(next.id, next.sourceKey);
        setLayerLoads((n) => n + 1);
      })
      .catch((err) => {
        if (ctrl.signal.aborted || (err as { name?: string })?.name === 'AbortError') return;
        loadedKeys.current.set(next.id, `error:${next.sourceKey}`);
        setLayerError(`The layer could not be loaded: ${err instanceof ModelLoadError ? err.message : (err as Error).message}`);
        setLayerLoads((n) => n + 1);
      });
    return () => ctrl.abort();
  }, [load.status, layerSig, layerLoads]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer) return;
    for (const l of props.layers ?? []) if (viewer.hasLayer(l.id)) viewer.setLayerTransform(l.id, l.transform);
  }, [props.layers, layerLoads]);

  // Show the requested layer as soon as it is loaded.
  const wantLayer = props.activeLayer ?? SURFACE_LAYER_ID;
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || load.status !== 'ready') return;
    if (viewer.getActiveLayer() === wantLayer && shownLayer === wantLayer) return;
    if (!viewer.setActiveLayer(wantLayer)) return;
    const p = latest.current;
    const hidden = wantLayer === SURFACE_LAYER_ID ? p.view.hiddenMeshKeys : p.layers?.find((l) => l.id === wantLayer)?.hiddenMeshKeys ?? [];
    viewer.setHiddenKeys(hidden);
    viewer.setAnnotations(p.annotations.filter((a) => annotationLayer(a) === wantLayer), new Map(p.annotations.map((a, i) => [a.id, i + 1])));
    viewer.setRegionOverlay((p.regionLayer ?? SURFACE_LAYER_ID) === wantLayer ? p.region ?? null : null, p.regionStyle);
    setShownLayer(wantLayer);
    const info = viewer.getLayerInfo(wantLayer);
    if (info) p.onLayerShown?.(wantLayer, info, viewer);
  }, [wantLayer, load.status, layerLoads]);

  useEffect(() => void viewerRef.current?.setGhostLayer(load.status === 'ready' ? props.ghostLayer ?? null : null, props.ghostOpacity), [props.ghostLayer, props.ghostOpacity, shownLayer, layerLoads, load.status]);
  const dragId = props.layerDrag?.id ?? null;
  const dragTool = props.layerDrag?.tool ?? null;
  useEffect(() => void viewerRef.current?.setLayerDrag(load.status === 'ready' && dragId && dragTool ? { id: dragId, tool: dragTool } : null), [dragId, dragTool, layerLoads, load.status]);
  const layerLoading = load.status === 'ready' && wantLayer !== shownLayer && !loadedKeys.current.get(wantLayer)?.startsWith('error:');

  // Keep the viewer in step with props.
  useEffect(() => void viewerRef.current?.setAnnotations(visibleAnnotations, numbers), [visibleAnnotations, numbers]);
  useEffect(() => void viewerRef.current?.setSelected(props.selectedId), [props.selectedId]);
  useEffect(() => void viewerRef.current?.setMarkersVisible(props.showMarkers), [props.showMarkers]);
  useEffect(() => void viewerRef.current?.setShowHiddenMarkers(props.showHiddenMarkers), [props.showHiddenMarkers]);
  useEffect(() => void viewerRef.current?.setPickMode(!!props.pickMode), [props.pickMode]);
  useEffect(() => void viewerRef.current?.setRegionOverlay(regionShown, props.regionStyle), [regionShown, props.regionStyle]);
  useEffect(() => void viewerRef.current?.setCameraLocked(!!props.cameraLocked), [props.cameraLocked]);
  useEffect(() => void viewerRef.current?.setBackground(props.view.background as BackgroundSetting), [props.view.background]);
  useEffect(() => void viewerRef.current?.setLighting(props.view.lighting as LightingSettings), [props.view.lighting]);
  useEffect(() => void viewerRef.current?.setDefaultView(props.view.camera), [props.view.camera]);
  useEffect(() => void viewerRef.current?.refreshMarkers(), [props.labelFor]);

  const v = () => viewerRef.current;
  const step = 15;
  const rot = (a: number, p: number) => (panMode ? v()?.panBy(a / 100, p / 100) : v()?.rotateBy(a, p));
  const ready = load.status === 'ready';

  return (
    <div className={`vp ${props.className ?? ''}`} role="region" aria-label={props.ariaLabel ?? '3D model'}>
      <div ref={hostRef} className="vp__host" />
      {ready && props.onDrawLoop && <DrawLayer onLoop={props.onDrawLoop} />}
      {/* Overlay toolbar comes first in the DOM so keyboard order matches the visual order (top toolbar, then view controls). */}
      {props.overlay}
      {ready && props.overlayExtra}
      {load.status === 'loading' && (
        <div className="av-loading" role="status" aria-live="polite">
          <strong>{stageText[load.progress.stage]}…</strong>
          <div className={`av-loading__bar ${load.progress.fraction === null ? 'av-loading__bar--indeterminate' : ''}`} aria-hidden="true">
            <i style={load.progress.fraction === null ? undefined : { width: `${Math.round(load.progress.fraction * 100)}%` }} />
          </div>
        </div>
      )}
      {layerLoading && (
        <div className="av-loading av-loading--layer" role="status" aria-live="polite">
          <strong>Loading layer…</strong>
          <div className="av-loading__bar av-loading__bar--indeterminate" aria-hidden="true"><i /></div>
        </div>
      )}
      {layerError && (
        <div className="callout callout--error vp__layer-error" role="alert">
          <span>{layerError}</span>
          <button type="button" className="btn btn--sm" onClick={() => { loadedKeys.current.forEach((v, k) => v.startsWith('error:') && loadedKeys.current.delete(k)); setLayerError(null); setLayerLoads((n) => n + 1); }}>Try again</button>
        </div>
      )}
      {load.status === 'error' && (
        <div className="av-loading av-error" role="alert">
          <AlertTriangle size={32} aria-hidden="true" />
          <strong>The model could not be shown</strong>
          <span style={{ maxWidth: 460 }}>{load.message}</span>
          <button className="btn btn--primary" type="button" onClick={() => setRetry((n) => n + 1)}>
            Try again
          </button>
        </div>
      )}
      {contextLost && (
        <div className="av-loading av-error" role="alert">
          <AlertTriangle size={32} aria-hidden="true" />
          <strong>3D graphics were interrupted</strong>
          <span>The browser released the graphics resources, which can happen when the device is low on memory.</span>
          <button className="btn btn--primary" type="button" onClick={() => location.reload()}>Reload</button>
        </div>
      )}
      {ready && (props.cameraLocked ? props.fullscreen : true) && (
        <div className="vp__controls" role="toolbar" aria-label="View controls">
          {!props.cameraLocked && (<>
          <div className="vp__group">
            <button type="button" className="btn btn--icon btn--sm" aria-label={panMode ? 'Pan left' : 'Rotate left'} title={panMode ? 'Pan left' : 'Rotate left'} onClick={() => rot(-step, 0)}><ArrowLeft /></button>
            <button type="button" className="btn btn--icon btn--sm" aria-label={panMode ? 'Pan right' : 'Rotate right'} title={panMode ? 'Pan right' : 'Rotate right'} onClick={() => rot(step, 0)}><ArrowRight /></button>
            <button type="button" className="btn btn--icon btn--sm" aria-label={panMode ? 'Pan up' : 'Rotate up'} title={panMode ? 'Pan up' : 'Rotate up'} onClick={() => rot(0, step)}><ArrowUp /></button>
            <button type="button" className="btn btn--icon btn--sm" aria-label={panMode ? 'Pan down' : 'Rotate down'} title={panMode ? 'Pan down' : 'Rotate down'} onClick={() => rot(0, -step)}><ArrowDown /></button>
            <button type="button" className="btn btn--icon btn--sm" aria-pressed={panMode} aria-label="Arrow buttons pan instead of rotate" title="Switch the arrow buttons between rotate and pan" onClick={() => setPanMode((p) => !p)}><Move /></button>
          </div>
          <div className="vp__group">
            <button type="button" className="btn btn--icon btn--sm" aria-label="Zoom in" title="Zoom in" onClick={() => v()?.zoomBy(0.8)}><ZoomIn /></button>
            <button type="button" className="btn btn--icon btn--sm" aria-label="Zoom out" title="Zoom out" onClick={() => v()?.zoomBy(1.25)}><ZoomOut /></button>
          </div>
          </>)}
          <div className="vp__group">
            {!props.cameraLocked && <button type="button" className="btn btn--sm" onClick={() => v()?.resetView(true)} title="Return to the default view (0)"><RotateCcw /> Reset view</button>}
            {props.fullscreen && (
              <button type="button" className="btn btn--icon btn--sm" aria-label={props.fullscreen.active ? 'Exit full screen' : 'Full screen'} title={props.fullscreen.active ? 'Exit full screen' : 'Full screen'} onClick={props.fullscreen.toggle}>
                {props.fullscreen.active ? <Minimize2 /> : <Maximize2 />}
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * Transparent layer over the model that turns a drag into a freehand loop. It takes the pointer, so the camera
 * cannot be moved while it is shown; the wheel still reaches the model so the author can zoom.
 * While a loop is being drawn it carries `data-drawing`, which hides the menus over the model (see viewer.css and
 * authoring.css) so they don't cover the structure; they come back when the pointer is released.
 */
function DrawLayer({ onLoop }: { onLoop: (points: { x: number; y: number }[]) => void }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [pts, setPts] = useState<{ x: number; y: number }[]>([]);
  const drawing = useRef<{ id: number; pts: { x: number; y: number }[] } | null>(null);
  const [active, setActive] = useState(false);
  const toLocal = (p: { x: number; y: number }) => {
    const r = svgRef.current!.getBoundingClientRect();
    return `${p.x - r.left},${p.y - r.top}`;
  };
  const finish = () => {
    const d = drawing.current;
    drawing.current = null;
    setPts([]);
    setActive(false);
    if (d && d.pts.length >= 3) onLoop(d.pts);
  };
  return (
    <svg
      ref={svgRef}
      className="vp__draw"
      data-testid="region-draw-layer"
      data-drawing={active || undefined}
      aria-hidden="true"
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        (e.currentTarget as Element).setPointerCapture(e.pointerId);
        drawing.current = { id: e.pointerId, pts: [{ x: e.clientX, y: e.clientY }] };
        setPts(drawing.current.pts.slice());
        setActive(true);
      }}
      onPointerMove={(e) => {
        const d = drawing.current;
        if (!d || d.id !== e.pointerId) return;
        const events = typeof e.nativeEvent.getCoalescedEvents === 'function' ? e.nativeEvent.getCoalescedEvents() : [];
        for (const c of events.length ? events : [e.nativeEvent]) d.pts.push({ x: c.clientX, y: c.clientY });
        setPts(d.pts.slice());
      }}
      onPointerUp={finish}
      onPointerCancel={() => {
        drawing.current = null;
        setPts([]);
        setActive(false);
      }}
      onWheel={(e) => {
        // Let the author zoom while drawing: hand the wheel to the canvas underneath.
        const canvas = svgRef.current?.parentElement?.querySelector('canvas');
        canvas?.dispatchEvent(new WheelEvent('wheel', e.nativeEvent));
      }}
    >
      {pts.length > 1 && <polygon points={pts.map(toLocal).join(' ')} />}
    </svg>
  );
}

export function useViewerRef() {
  return useRef<ViewerCore | null>(null);
}

export function useVisibilityTick() {
  const [tick, setTick] = useState(0);
  const bump = useCallback(() => setTick((t) => t + 1), []);
  return [tick, bump] as const;
}
