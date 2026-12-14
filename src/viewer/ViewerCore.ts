import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { LineMaterial } from 'three/examples/jsm/lines/LineMaterial.js';
import { LineSegments2 } from 'three/examples/jsm/lines/LineSegments2.js';
import { LineSegmentsGeometry } from 'three/examples/jsm/lines/LineSegmentsGeometry.js';
import { insideWithAllowance, pointInPolygon, projectToOutline, simplifyOutline, type Pt } from '../shared/region';
import type { Annotation, AnnotationAnchor, AnswerRegion, BackgroundSetting, CameraView, LayerTransform, LightingSettings, RegionOutline, Vec3 } from '../shared/types';
import { DEFAULT_BACKGROUND, DEFAULT_LIGHTING, SURFACE_LAYER_ID } from '../shared/types';
import { DEFAULT_FOV, DEFAULT_VIEW_DIRECTION, fitFov, frameBox } from './framing';
import { applyGradeToModel, createGradeUniforms, gradeOf, updateGradeUniforms } from './colorGrade';
import { disposeModel, loadModelSource } from './loader';
import { RegionFill } from './regionFill';
import { MarkerLayer, type DisplayMarker } from './MarkerLayer';
import { anchorFromHit, anchorNormalToWorld, anchorToWorld, findByKey, keyOf, resolveAnchorMesh, type StructureNode } from './meshKeys';
import type { LoadProgress, LoadedModelInfo, MarkerState, ModelSource, PickResult, ViewerEvents, ViewerOptions } from './types';

type Listener<K extends keyof ViewerEvents> = (payload: ViewerEvents[K]) => void;

const reducedMotion = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

/** What a left-button drag does to the layer being aligned. */
export type LayerDragTool = 'move' | 'rotate' | 'scale';

/** A loaded model file: the surface model or one of its dissection layers. */
interface LoadedLayer {
  /** Carries the layer's alignment transform; the file's own scene is its only child. */
  holder: THREE.Group;
  root: THREE.Group;
  info: LoadedModelInfo;
  /** Centre of the file's bounds in its own space (the pivot for manual rotation and scaling). */
  localCenter: Vec3;
  /** The alignment transform last applied. */
  transform?: LayerTransform;
}

interface Flight {
  start: number;
  duration: number;
  fromPos: THREE.Vector3;
  toPos: THREE.Vector3;
  fromTarget: THREE.Vector3;
  toTarget: THREE.Vector3;
}

/**
 * Framework-independent 3D viewer used by both the authoring application and the student player.
 *
 * Responsibilities: loading a glTF/GLB, orbit/pan/zoom with sensible limits, lighting and background,
 * the structure tree (visibility / isolate), picking surface points, drawing annotation markers with
 * occlusion handling, saved camera views, thumbnails and clean disposal.
 */
export class ViewerCore {
  static readonly instances = new Set<ViewerCore>();

  readonly container: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly controls: OrbitControls;
  private readonly hemi = new THREE.HemisphereLight(0xffffff, 0x8794a3, DEFAULT_LIGHTING.ambient);
  private readonly key = new THREE.DirectionalLight(0xffffff, DEFAULT_LIGHTING.key);
  private readonly markers: MarkerLayer;
  private readonly previewEl: HTMLDivElement;
  private readonly resizeObserver: ResizeObserver | null = null;
  private pmrem: THREE.PMREMGenerator | null = null;
  private envTexture: THREE.Texture | null = null;

  /** Scene of the layer being shown (the surface model unless the dissection slider moved). */
  private root: THREE.Group | null = null;
  private wrapper = new THREE.Group();
  private layers = new Map<string, LoadedLayer>();
  private activeLayer = SURFACE_LAYER_ID;
  private ghost: { id: string; materials: Map<THREE.Mesh, THREE.Material | THREE.Material[]>; material: THREE.Material } | null = null;
  private box = new THREE.Box3();
  private radius = 1;
  private boundsCenter = new THREE.Vector3();
  private structure: StructureNode[] = [];
  private initialView: CameraView | null = null;
  private defaultView: CameraView | null = null;
  /** Field of view and viewport shape of the last saved view applied; the field of view is refitted from it on resize. */
  private frameRef: { fov: number; aspect: number } | null = null;
  private lighting: LightingSettings = { ...DEFAULT_LIGHTING };
  private readonly grade = createGradeUniforms();
  private background: BackgroundSetting = { ...DEFAULT_BACKGROUND };

  private hiddenKeys = new Set<string>();
  private isolatedKey: string | null = null;
  private pickables: THREE.Mesh[] = [];
  /** Every mesh of the model with its key, whether shown or not. */
  private meshKeyOf = new Map<THREE.Mesh, string>();
  private region: AnswerRegion | null = null;
  private regionStyle: 'outline' | 'fill' = 'outline';
  private regionFill: RegionFill | null = null;
  private regionGroup: THREE.Group | null = null;
  private regionMaterials: LineMaterial[] = [];

  private annotations: Annotation[] = [];
  /** Numbers shown on markers, when they differ from the position in `annotations` (e.g. only one layer's are shown). */
  private annotationNumbers = new Map<string, number>();
  private anchorMeshes = new Map<string, THREE.Mesh>();
  private selectedId: string | null = null;
  private showMarkers = true;
  private showHiddenMarkers = false;
  private occlusion = new Map<string, boolean>();
  private markerStates: Record<string, MarkerState> = {};
  private markerStateSig = '';
  private occlusionDirty = true;
  private lastOcclusion = 0;

  private pickMode = false;
  /** While true the learner cannot rotate, pan or zoom (the quiz shows a structure from the view its answer area was drawn in). */
  private cameraLocked = false;
  private width = 1;
  private height = 1;
  private dirty = true;
  private raf = 0;
  private disposed = false;
  private flight: Flight | null = null;
  private readonly listeners = new Map<string, Set<(p: never) => void>>();
  private readonly raycaster = new THREE.Raycaster();
  private readonly tmpV = new THREE.Vector3();
  private down: { x: number; y: number; t: number; pointers: number } | null = null;
  private activePointers = new Set<number>();
  private previewRaf = 0;
  private lastPointer: { x: number; y: number } | null = null;
  private pixelRatioCap = 2;
  private readonly onKeyDown = (e: KeyboardEvent) => this.handleKey(e);

  constructor(container: HTMLElement, private readonly options: ViewerOptions = {}) {
    this.container = container;
    container.classList.add('av-viewer');
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, this.pixelRatioCap));
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.canvas = this.renderer.domElement;
    this.canvas.tabIndex = 0;
    this.canvas.setAttribute('role', 'group');
    this.canvas.setAttribute('aria-roledescription', '3D model viewer');
    this.canvas.setAttribute(
      'aria-label',
      '3D model viewer. Arrow keys rotate, Shift plus arrow keys pan, plus and minus zoom, 0 resets the view.',
    );
    container.appendChild(this.canvas);

    this.camera = new THREE.PerspectiveCamera(DEFAULT_FOV, 1, 0.01, 1000);
    this.camera.position.set(0, 0, 5);
    this.scene.add(this.hemi, this.key, this.key.target, this.wrapper);

    this.controls = new OrbitControls(this.camera, this.canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.screenSpacePanning = true;
    this.controls.zoomToCursor = true;
    this.controls.rotateSpeed = 0.8;
    this.controls.zoomSpeed = 0.9;
    this.controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
    this.controls.addEventListener('change', () => this.onCameraChange());
    this.controls.addEventListener('start', () => {
      this.flight = null;
      this.markers.closePopover();
    });

    this.markers = new MarkerLayer(container, (id) => this.emit('markerClick', { id }));
    this.previewEl = document.createElement('div');
    this.previewEl.className = 'av-preview';
    this.previewEl.setAttribute('aria-hidden', 'true');
    container.appendChild(this.previewEl);

    // Capture on the container runs before the camera controls see the press.
    container.addEventListener('pointerdown', this.onLayerDragDown, { capture: true });
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('pointercancel', this.onPointerCancel);
    this.canvas.addEventListener('pointermove', this.onPointerMove);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    this.canvas.addEventListener('keydown', this.onKeyDown);
    this.canvas.addEventListener('webglcontextlost', this.onContextLost);

    if (!options.offscreen && typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.resize());
      this.resizeObserver.observe(container);
    }
    this.setLighting(DEFAULT_LIGHTING);
    this.setBackground(DEFAULT_BACKGROUND);
    this.resize();
    ViewerCore.instances.add(this);
    this.loop = this.loop.bind(this);
    this.raf = requestAnimationFrame(this.loop);
  }

  // ───────────────────────────── events ─────────────────────────────
  on<K extends keyof ViewerEvents>(type: K, fn: Listener<K>): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    set.add(fn as (p: never) => void);
    return () => set!.delete(fn as (p: never) => void);
  }

  private emit<K extends keyof ViewerEvents>(type: K, payload: ViewerEvents[K]): void {
    this.listeners.get(type)?.forEach((fn) => (fn as Listener<K>)(payload));
  }

  // ───────────────────────────── loading ─────────────────────────────
  async loadModel(source: ModelSource, opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {}): Promise<LoadedModelInfo> {
    this.clearModel();
    const result = await loadModelSource(source, { dracoPath: this.options.dracoPath, ...opts });
    if (this.disposed) {
      disposeModel(result.root);
      throw new DOMException('Viewer disposed', 'AbortError');
    }
    applyGradeToModel(result.root, this.grade);
    const holder = new THREE.Group();
    holder.name = `layer:${SURFACE_LAYER_ID}`;
    holder.add(result.root);
    this.wrapper.add(holder);
    this.box = new THREE.Box3().setFromObject(result.root);
    const c = this.box.getCenter(new THREE.Vector3());
    this.layers.set(SURFACE_LAYER_ID, { holder, root: result.root, info: result.info, localCenter: [c.x, c.y, c.z] });
    this.activeLayer = SURFACE_LAYER_ID;
    this.root = result.root;
    this.structure = result.info.structure;
    const sphere = this.box.getBoundingSphere(new THREE.Sphere());
    this.radius = Math.max(sphere.radius, 1e-4);
    this.boundsCenter.copy(sphere.center);
    this.controls.minDistance = this.radius * 0.08;
    this.controls.maxDistance = this.radius * 12;
    this.hiddenKeys.clear();
    this.isolatedKey = null;
    this.initialView = frameBox(this.box, DEFAULT_VIEW_DIRECTION, this.camera.fov, this.camera.aspect);
    this.meshKeyOf.clear();
    result.root.traverse((o) => {
      if (!(o as THREE.Mesh).isMesh) return;
      const k = keyOf(result.root, o);
      if (k !== null) this.meshKeyOf.set(o as THREE.Mesh, k);
    });
    this.rebuildPickables();
    this.resolveAnchors();
    this.resetView(false);
    this.buildRegionOverlay();
    this.markDirty(true);
    return result.info;
  }

  hasModel(): boolean {
    return !!this.root;
  }

  getStructure(): StructureNode[] {
    return this.structure;
  }

  getRoot(): THREE.Group | null {
    return this.root;
  }

  getBounds(): { center: Vec3; size: Vec3; radius: number } {
    const c = this.box.getCenter(new THREE.Vector3());
    const s = this.box.getSize(new THREE.Vector3());
    return { center: [c.x, c.y, c.z], size: [s.x, s.y, s.z], radius: this.radius };
  }

  clearModel(): void {
    this.setGhostLayer(null);
    this.setLayerDrag(null);
    for (const l of this.layers.values()) {
      this.wrapper.remove(l.holder);
      disposeModel(l.root);
    }
    this.layers.clear();
    this.activeLayer = SURFACE_LAYER_ID;
    this.root = null;
    this.structure = [];
    this.pickables = [];
    this.meshKeyOf.clear();
    this.disposeRegionOverlay();
    this.anchorMeshes.clear();
    this.occlusion.clear();
    this.markers.clear();
    this.markerStates = {};
    this.markerStateSig = '';
  }

  // ─────────────────────────── dissection layers ───────────────────────────
  /**
   * Loads a deeper dissection layer (hidden until `setActiveLayer`). Its file is placed with `transform` so it
   * lines up with the surface model. The camera, framing and bounds stay those of the surface model.
   */
  async loadLayer(id: string, source: ModelSource, transform: LayerTransform, opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {}): Promise<LoadedModelInfo> {
    if (id === SURFACE_LAYER_ID) throw new Error('The surface layer is loaded with loadModel().');
    const result = await loadModelSource(source, { dracoPath: this.options.dracoPath, ...opts });
    if (this.disposed || !this.layers.has(SURFACE_LAYER_ID)) {
      disposeModel(result.root);
      throw new DOMException(this.disposed ? 'Viewer disposed' : 'Surface model unloaded', 'AbortError');
    }
    this.removeLayer(id);
    applyGradeToModel(result.root, this.grade);
    const holder = new THREE.Group();
    holder.name = `layer:${id}`;
    holder.visible = false;
    holder.add(result.root);
    const c = new THREE.Box3().setFromObject(result.root).getCenter(new THREE.Vector3());
    this.wrapper.add(holder);
    this.layers.set(id, { holder, root: result.root, info: result.info, localCenter: [c.x, c.y, c.z] });
    this.setLayerTransform(id, transform);
    return result.info;
  }

  hasLayer(id: string): boolean {
    return this.layers.has(id);
  }

  getActiveLayer(): string {
    return this.activeLayer;
  }

  /** Centre of a layer file's bounds in its own space (before its alignment transform). */
  getLayerCenter(id: string): Vec3 | null {
    return this.layers.get(id)?.localCenter ?? null;
  }

  removeLayer(id: string): void {
    if (id === SURFACE_LAYER_ID) return;
    const l = this.layers.get(id);
    if (!l) return;
    if (this.ghost?.id === id) this.setGhostLayer(null);
    if (this.layerDrag?.id === id) this.setLayerDrag(null);
    if (this.activeLayer === id) this.setActiveLayer(SURFACE_LAYER_ID);
    this.wrapper.remove(l.holder);
    disposeModel(l.root);
    this.layers.delete(id);
    this.markDirty(true);
  }

  /** Moves a layer into line with the surface model (see LayerTransform). */
  setLayerTransform(id: string, t: LayerTransform): void {
    const l = this.layers.get(id);
    if (!l || id === SURFACE_LAYER_ID) return;
    l.transform = { position: [...t.position], rotation: [...t.rotation], scale: t.scale };
    l.holder.position.set(t.position[0], t.position[1], t.position[2]);
    l.holder.rotation.set(rad(t.rotation[0]), rad(t.rotation[1]), rad(t.rotation[2]), 'XYZ');
    l.holder.scale.setScalar(t.scale);
    l.holder.updateMatrixWorld(true);
    if (id === this.activeLayer) {
      this.buildRegionOverlay();
      this.occlusionDirty = true;
    }
    this.markDirty(true);
  }

  /**
   * Shows one layer in place of the others (the dissection slider). Structures, picking, markers and answer
   * areas then refer to that layer's file; the camera does not move. Returns false if the layer is not loaded.
   * Hidden structures are reset: the host applies the layer's own with setHiddenKeys().
   */
  setActiveLayer(id: string): boolean {
    const next = this.layers.get(id);
    if (!next) return false;
    if (id === this.activeLayer && this.root === next.root) return true;
    const prev = this.layers.get(this.activeLayer);
    if (prev && this.ghost?.id !== this.activeLayer) prev.holder.visible = false;
    if (this.ghost?.id === id) this.setGhostLayer(null);
    next.holder.visible = true;
    this.activeLayer = id;
    this.root = next.root;
    this.structure = next.info.structure;
    this.meshKeyOf.clear();
    next.root.traverse((o) => {
      if (!(o as THREE.Mesh).isMesh) return;
      const k = keyOf(next.root, o);
      if (k !== null) this.meshKeyOf.set(o as THREE.Mesh, k);
    });
    this.hiddenKeys.clear();
    this.isolatedKey = null;
    next.root.traverse((o) => (o.visible = true));
    this.rebuildPickables();
    this.resolveAnchors();
    this.occlusion.clear();
    this.markers.clear();
    this.markerStateSig = '';
    this.buildRegionOverlay();
    this.markDirty(true);
    return true;
  }

  getLayerInfo(id: string): LoadedModelInfo | null {
    return this.layers.get(id)?.info ?? null;
  }

  /**
   * Draws another layer as a translucent "ghost" over the one being shown, to judge alignment (null removes it).
   * The ghost is never picked and does not hide markers.
   */
  setGhostLayer(id: string | null, opacity = 0.35): void {
    if (this.ghost && this.ghost.id !== id) {
      const g = this.ghost;
      const l = this.layers.get(g.id);
      if (l) {
        for (const [m, mat] of g.materials) m.material = mat;
        if (g.id !== this.activeLayer) l.holder.visible = false;
        // Restores per-structure visibility the ghost forced on.
        if (g.id !== this.activeLayer) l.root.traverse((o) => (o.visible = true));
      }
      g.material.dispose();
      this.ghost = null;
    }
    if (id && id !== this.activeLayer) {
      const l = this.layers.get(id);
      if (!l) return void this.markDirty();
      if (!this.ghost) {
        const material = new THREE.MeshStandardMaterial({ color: 0x4fb3ff, transparent: true, opacity, depthWrite: false, roughness: 0.6, side: THREE.DoubleSide });
        const materials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
        l.root.traverse((o) => {
          const m = o as THREE.Mesh;
          if (!m.isMesh) return;
          materials.set(m, m.material);
          m.material = material;
          m.renderOrder = 5;
        });
        this.ghost = { id, materials, material };
      }
      (this.ghost.material as THREE.MeshStandardMaterial).opacity = opacity;
      l.holder.visible = true;
    }
    this.markDirty();
  }

  /**
   * Points spread evenly (by area) over a layer's surfaces, in the layer file's own space (before its alignment
   * transform), as a flat xyz array. Used for automatic alignment. Deterministic for a given model.
   */
  sampleLayerPoints(id: string, count = 6000): Float64Array {
    const l = this.layers.get(id);
    if (!l) return new Float64Array(0);
    l.holder.updateMatrixWorld(true);
    const toLocal = l.holder.matrixWorld.clone().invert();
    const tris: { a: THREE.Vector3; b: THREE.Vector3; c: THREE.Vector3; area: number }[] = [];
    const meshes: THREE.Mesh[] = [];
    l.root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && (m.geometry as THREE.BufferGeometry).getAttribute('position')) meshes.push(m);
    });
    let total = 0;
    // Cap the work on dense models: sample triangles with a stride, then by area.
    const triCount = meshes.reduce((n, m) => n + (m.geometry.index ? m.geometry.index.count : m.geometry.getAttribute('position').count) / 3, 0);
    const stride = Math.max(1, Math.floor(triCount / 200_000));
    for (const m of meshes) {
      const mat = toLocal.clone().multiply(m.matrixWorld);
      const pos = m.geometry.getAttribute('position');
      const idx = m.geometry.index;
      const n = (idx ? idx.count : pos.count) / 3;
      for (let t = 0; t < n; t += stride) {
        const i0 = idx ? idx.getX(t * 3) : t * 3;
        const i1 = idx ? idx.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = idx ? idx.getX(t * 3 + 2) : t * 3 + 2;
        const a = new THREE.Vector3().fromBufferAttribute(pos, i0).applyMatrix4(mat);
        const b = new THREE.Vector3().fromBufferAttribute(pos, i1).applyMatrix4(mat);
        const c = new THREE.Vector3().fromBufferAttribute(pos, i2).applyMatrix4(mat);
        const area = new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).length() / 2;
        if (!(area > 0)) continue;
        total += area;
        tris.push({ a, b, c, area });
      }
    }
    const out = new Float64Array(tris.length ? count * 3 : 0);
    if (!tris.length) return out;
    let seed = 12345;
    const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
    const cum = new Float64Array(tris.length);
    let acc = 0;
    tris.forEach((t, i) => (cum[i] = acc += t.area));
    for (let k = 0; k < count; k++) {
      const r = rand() * total;
      let lo = 0;
      let hi = cum.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid] < r) lo = mid + 1;
        else hi = mid;
      }
      const t = tris[lo];
      let u = rand();
      let v = rand();
      if (u + v > 1) {
        u = 1 - u;
        v = 1 - v;
      }
      out[k * 3] = t.a.x + u * (t.b.x - t.a.x) + v * (t.c.x - t.a.x);
      out[k * 3 + 1] = t.a.y + u * (t.b.y - t.a.y) + v * (t.c.y - t.a.y);
      out[k * 3 + 2] = t.a.z + u * (t.b.z - t.a.z) + v * (t.c.z - t.a.z);
    }
    return out;
  }

  /**
   * The surface point under a client position on a given layer (shown or ghosted), in that layer file's own
   * space and in world space. Used to pick matching points for alignment.
   */
  pickLayerPoint(id: string, clientX: number, clientY: number): { local: Vec3; world: Vec3 } | null {
    const l = this.layers.get(id);
    if (!l) return null;
    const meshes: THREE.Mesh[] = [];
    l.root.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && this.effectivelyVisible(o)) meshes.push(o as THREE.Mesh);
    });
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(this.pointerToNdc(clientX, clientY), this.camera);
    (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
    const hit = this.raycaster.intersectObjects(meshes, false)[0];
    if (!hit) return null;
    l.holder.updateMatrixWorld(true);
    const local = hit.point.clone().applyMatrix4(l.holder.matrixWorld.clone().invert());
    return { local: [local.x, local.y, local.z], world: [hit.point.x, hit.point.y, hit.point.z] };
  }

  /** Client position of a point in a layer file's own space (null when behind the camera). */
  projectLayerPoint(id: string, local: Vec3): { x: number; y: number } | null {
    const l = this.layers.get(id);
    if (!l) return null;
    l.holder.updateMatrixWorld(true);
    const p = new THREE.Vector3(...local).applyMatrix4(l.holder.matrixWorld).project(this.camera);
    if (p.z > 1) return null;
    return { x: ((p.x + 1) / 2) * this.width, y: ((1 - p.y) / 2) * this.height };
  }

  // ─────────────────────────── camera & views ───────────────────────────
  /** Camera as it is right now. */
  getCameraView(): CameraView {
    const q = this.camera.quaternion;
    const t = this.controls.target;
    return {
      position: this.camera.position.toArray() as Vec3,
      target: [t.x, t.y, t.z],
      up: this.camera.up.toArray() as Vec3,
      quaternion: [q.x, q.y, q.z, q.w],
      zoom: this.camera.zoom,
      fov: this.camera.fov,
      aspect: this.camera.aspect,
    };
  }

  /** The view students see first: the saved default, else an automatic frame of the whole model. */
  setDefaultView(view: CameraView | null): void {
    this.defaultView = view;
  }

  getEffectiveDefaultView(): CameraView | null {
    return this.defaultView ?? this.initialView;
  }

  resetView(animate = true): void {
    if (this.cameraLocked) return;
    const v = this.getEffectiveDefaultView();
    if (v) this.applyView(v, { animate });
  }

  /**
   * Moves the camera to a saved view. The camera goes exactly where the view was saved (so anything laid over
   * the model from that eye, such as a drawn answer area, stays lined up). With "preserveFraming" the field of
   * view then follows this viewport's shape so that everything the author saw stays in view and the model
   * fills the screen the way it did for them, also when the viewport is resized later.
   */
  applyView(view: CameraView, opts: { animate?: boolean; preserveFraming?: boolean } = {}): void {
    const { animate = false, preserveFraming = true } = opts;
    const target = new THREE.Vector3(...view.target);
    const pos = new THREE.Vector3(...view.position);
    this.frameRef = preserveFraming ? { fov: view.fov, aspect: view.aspect } : null;
    this.camera.up.set(...view.up);
    this.camera.fov = this.frameRef ? fitFov(this.frameRef, this.camera.aspect) : view.fov;
    this.camera.zoom = view.zoom;
    this.camera.updateProjectionMatrix();
    this.flyTo(pos, target, animate && !reducedMotion() ? 550 : 0);
  }

  private flyTo(pos: THREE.Vector3, target: THREE.Vector3, duration: number): void {
    if (duration <= 0) {
      this.flight = null;
      this.camera.position.copy(pos);
      this.controls.target.copy(target);
      this.camera.lookAt(target);
      this.controls.update();
      this.updateClipping();
      this.markDirty(true);
      return;
    }
    this.flight = {
      start: performance.now(),
      duration,
      fromPos: this.camera.position.clone(),
      toPos: pos,
      fromTarget: this.controls.target.clone(),
      toTarget: target,
    };
    this.markDirty();
  }

  rotateBy(azimuthDeg: number, polarDeg: number): void {
    if (this.cameraLocked) return;
    const offset = this.camera.position.clone().sub(this.controls.target);
    const sph = new THREE.Spherical().setFromVector3(offset);
    sph.theta -= rad(azimuthDeg);
    sph.phi = THREE.MathUtils.clamp(sph.phi - rad(polarDeg), 0.05, Math.PI - 0.05);
    offset.setFromSpherical(sph);
    this.flight = null;
    this.camera.position.copy(this.controls.target).add(offset);
    this.camera.lookAt(this.controls.target);
    this.controls.update();
    this.markDirty(true);
  }

  zoomBy(factor: number): void {
    if (this.cameraLocked) return;
    const offset = this.camera.position.clone().sub(this.controls.target);
    const d = THREE.MathUtils.clamp(offset.length() * factor, this.controls.minDistance, this.controls.maxDistance);
    offset.setLength(d);
    this.flight = null;
    this.camera.position.copy(this.controls.target).add(offset);
    this.controls.update();
    this.markDirty(true);
  }

  /** Pan in screen space; dx/dy are fractions of the visible height. */
  panBy(dx: number, dy: number): void {
    if (this.cameraLocked) return;
    const dist = this.camera.position.distanceTo(this.controls.target);
    const visibleH = 2 * Math.tan(rad(this.camera.fov / 2)) * dist;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 0);
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrix, 1);
    const move = right.multiplyScalar(-dx * visibleH).add(up.multiplyScalar(dy * visibleH));
    this.flight = null;
    this.camera.position.add(move);
    this.controls.target.add(move);
    this.controls.update();
    this.markDirty(true);
  }

  private clampTarget(): void {
    if (!this.root) return;
    const t = this.controls.target;
    const pad = this.radius * 0.9;
    const min = this.box.min.clone().subScalar(pad);
    const max = this.box.max.clone().addScalar(pad);
    const clamped = t.clone().clamp(min, max);
    if (!clamped.equals(t)) {
      const delta = clamped.clone().sub(t);
      t.copy(clamped);
      this.camera.position.add(delta);
    }
  }

  private updateClipping(): void {
    // Clip planes come from the distance to the model's bounding sphere, not to the orbit target: panning moves
    // the target away from the model's centre, and a target-based far plane would then cut off the far side.
    const d = this.camera.position.distanceTo(this.boundsCenter);
    const near = Math.max(this.radius * 0.001, (d - this.radius) * 0.9);
    const far = d + this.radius * 1.15;
    if (Math.abs(this.camera.near - near) > 1e-9 || Math.abs(this.camera.far - far) > 1e-9) {
      this.camera.near = near;
      this.camera.far = far;
      this.camera.updateProjectionMatrix();
    }
  }

  private onCameraChange(): void {
    this.clampTarget();
    this.updateClipping();
    this.occlusionDirty = true;
    this.markDirty();
    this.emit('cameraMoved', undefined);
  }

  // ─────────────────────── appearance: light & background ───────────────────────
  setBackground(bg: BackgroundSetting): void {
    this.background = bg;
    this.container.style.background =
      bg.type === 'solid' ? bg.color : `linear-gradient(180deg, ${bg.top} 0%, ${bg.bottom} 100%)`;
    this.markDirty();
  }

  setLighting(l: LightingSettings): void {
    this.lighting = { ...l };
    this.renderer.toneMappingExposure = l.exposure;
    updateGradeUniforms(this.grade, gradeOf(l));
    this.hemi.intensity = l.ambient;
    this.key.intensity = l.key;
    if (l.environment && !this.envTexture) {
      this.pmrem ??= new THREE.PMREMGenerator(this.renderer);
      const env = new RoomEnvironment();
      this.envTexture = this.pmrem.fromScene(env, 0.04).texture;
      env.dispose();
    }
    this.scene.environment = l.environment ? this.envTexture : null;
    this.scene.environmentIntensity = 0.45;
    this.updateKeyLight();
    this.markDirty();
  }

  getLighting(): LightingSettings {
    return { ...this.lighting };
  }

  getBackground(): BackgroundSetting {
    return this.background;
  }

  private updateKeyLight(): void {
    const az = rad(this.lighting.keyAzimuth);
    const el = rad(this.lighting.keyElevation);
    const v = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
    if (this.lighting.headlight) v.applyQuaternion(this.camera.quaternion);
    this.key.position.copy(this.controls.target).addScaledVector(v, this.radius * 4);
    this.key.target.position.copy(this.controls.target);
    this.key.target.updateMatrixWorld();
  }

  // ───────────────────────────── structure ─────────────────────────────
  getHiddenKeys(): string[] {
    return [...this.hiddenKeys];
  }

  getIsolatedKey(): string | null {
    return this.isolatedKey;
  }

  setHiddenKeys(keys: string[]): void {
    this.hiddenKeys = new Set(keys);
    this.applyVisibility();
  }

  setNodeHidden(key: string, hidden: boolean): void {
    if (hidden) this.hiddenKeys.add(key);
    else this.hiddenKeys.delete(key);
    this.applyVisibility();
  }

  isolate(key: string | null): void {
    this.isolatedKey = key;
    this.applyVisibility();
  }

  showAllStructures(): void {
    this.hiddenKeys.clear();
    this.isolatedKey = null;
    this.applyVisibility();
  }

  /** Keys of every mesh that is not currently drawn (hidden directly, via a group, or by isolation). */
  getEffectiveHiddenMeshKeys(): string[] {
    const out: string[] = [];
    const root = this.root;
    root?.traverse((o) => {
      if ((o as THREE.Mesh).isMesh && !this.effectivelyVisible(o)) {
        const k = keyOf(root, o);
        if (k !== null) out.push(k);
      }
    });
    return out;
  }

  isNodeVisible(key: string): boolean {
    if (!this.root) return false;
    const node = findByKey(this.root, key);
    return !!node && this.effectivelyVisible(node);
  }

  private effectivelyVisible(obj: THREE.Object3D): boolean {
    let cur: THREE.Object3D | null = obj;
    // Stop at the layer holder: a layer can be hidden (another one is shown) without its structures counting as hidden.
    while (cur && cur !== this.wrapper && cur !== this.root?.parent) {
      if (!cur.visible) return false;
      cur = cur.parent;
    }
    return true;
  }

  private applyVisibility(): void {
    const root = this.root;
    if (!root) return;
    root.traverse((o) => (o.visible = true));
    let keep: Set<THREE.Object3D> | null = null;
    if (this.isolatedKey !== null) {
      const target = findByKey(root, this.isolatedKey);
      if (target) {
        keep = new Set<THREE.Object3D>();
        target.traverse((o) => keep!.add(o));
        let p: THREE.Object3D | null = target;
        while (p) {
          keep.add(p);
          p = p.parent;
        }
        root.traverse((o) => {
          if (o !== root && !keep!.has(o)) o.visible = false;
        });
      } else {
        this.isolatedKey = null;
      }
    }
    for (const k of this.hiddenKeys) {
      const node = findByKey(root, k);
      if (!node) continue;
      if (keep && keep.has(node) && this.isolatedKey !== null) {
        // Hiding something inside the isolated structure is allowed, but never the isolated node itself or its ancestors.
        const iso = findByKey(root, this.isolatedKey);
        let isAncestorOrSelf = false;
        let p: THREE.Object3D | null = iso;
        while (p) {
          if (p === node) isAncestorOrSelf = true;
          p = p.parent;
        }
        if (isAncestorOrSelf) continue;
      }
      node.visible = false;
    }
    this.rebuildPickables();
    this.occlusionDirty = true;
    this.markDirty(true);
    this.emit('visibility', { hiddenKeys: this.getHiddenKeys(), isolatedKey: this.isolatedKey });
  }

  private rebuildPickables(): void {
    const list: THREE.Mesh[] = [];
    this.root?.traverse((o) => {
      const m = o as THREE.Mesh;
      if (m.isMesh && this.effectivelyVisible(m)) list.push(m);
    });
    this.pickables = list;
  }

  // ───────────────────────────── annotations ─────────────────────────────
  setAnnotations(list: Annotation[], numbers?: Map<string, number>): void {
    this.annotations = list;
    this.annotationNumbers = numbers ?? new Map();
    this.resolveAnchors();
    this.occlusionDirty = true;
    this.markDirty(true);
  }

  private resolveAnchors(): void {
    this.anchorMeshes.clear();
    if (!this.root) return;
    for (const a of this.annotations) {
      const m = resolveAnchorMesh(this.root, a.anchor);
      if (m) this.anchorMeshes.set(a.id, m);
    }
  }

  /** True when every annotation's mesh can be found in the loaded model. */
  anchorsResolved(): { id: string; ok: boolean }[] {
    return this.annotations.map((a) => ({ id: a.id, ok: this.anchorMeshes.has(a.id) }));
  }

  /**
   * Checks that every annotation still sits on its structure: the mesh must exist and the stored point
   * must lie on (within 1% of the model radius of) that mesh's surface.
   */
  verifyAnchors(): { id: string; label: string; ok: boolean; reason?: string }[] {
    return this.annotations.map((a) => {
      const mesh = this.anchorMeshes.get(a.id);
      if (!mesh) return { id: a.id, label: a.label, ok: false, reason: `the structure "${a.anchor.meshName || a.anchor.meshKey}" it was attached to was not found in the model file.` };
      const bvh = (mesh.geometry as THREE.BufferGeometry & { boundsTree?: { closestPointToPoint: (p: THREE.Vector3, t?: object) => { distance: number } | null } }).boundsTree;
      if (!bvh) return { id: a.id, label: a.label, ok: true };
      mesh.updateWorldMatrix(true, false);
      const hit = bvh.closestPointToPoint(new THREE.Vector3(a.anchor.position[0], a.anchor.position[1], a.anchor.position[2]), {});
      const dist = (hit?.distance ?? 0) * mesh.matrixWorld.getMaxScaleOnAxis();
      if (dist > Math.max(this.radius * 0.01, 1e-6)) {
        return { id: a.id, label: a.label, ok: false, reason: `its position no longer lies on the surface of the model (it is ${dist.toPrecision(2)} units away), so it would appear to float.` };
      }
      return { id: a.id, label: a.label, ok: true };
    });
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
    this.occlusionDirty = true;
    this.markDirty(true);
  }

  setMarkersVisible(v: boolean): void {
    this.showMarkers = v;
    this.markDirty(true);
  }

  setShowHiddenMarkers(v: boolean): void {
    this.showHiddenMarkers = v;
    this.markDirty(true);
  }

  /** Re-renders marker labels (e.g. after self-study conceal/reveal changes). */
  refreshMarkers(): void {
    this.markDirty(true);
  }

  getMarkerStates(): Record<string, MarkerState> {
    return this.markerStates;
  }

  /** World position of an annotation, if resolvable. */
  getAnnotationWorldPosition(id: string): THREE.Vector3 | null {
    const a = this.annotations.find((x) => x.id === id);
    if (!a || !this.root) return null;
    return anchorToWorld(this.root, a.anchor);
  }

  /**
   * Turns the camera to look at an annotation along its surface normal, so a marker on the far side of
   * the model comes into view. Keeps the current distance within sensible bounds.
   */
  focusAnnotation(id: string, animate = true): boolean {
    if (this.cameraLocked) return false;
    const a = this.annotations.find((x) => x.id === id);
    if (!a || !this.root) return false;
    const mesh = this.anchorMeshes.get(id);
    if (!mesh || !this.effectivelyVisible(mesh)) return false;
    const p = anchorToWorld(this.root, a.anchor);
    const n = anchorNormalToWorld(this.root, a.anchor);
    if (!p || !n) return false;
    const dist = THREE.MathUtils.clamp(this.camera.position.distanceTo(this.controls.target), this.radius * 0.6, this.radius * 2.2);
    // Blend the normal with the current view direction so the turn is never disorienting.
    const current = this.camera.position.clone().sub(this.controls.target).normalize();
    const dir = n.clone().multiplyScalar(0.85).addScaledVector(current, 0.15).normalize();
    const pos = p.clone().addScaledVector(dir, dist);
    this.flyTo(pos, p.clone(), animate && !reducedMotion() ? 600 : 0);
    return true;
  }

  /** Called when a selection should make sure the marker can be seen. */
  ensureMarkerVisible(id: string): void {
    this.updateOcclusionNow();
    const state = this.markerStates[id];
    if (state === 'occluded' || state === 'offscreen') this.focusAnnotation(id, true);
  }

  // ───────────────────── dragging a layer into line ─────────────────────
  /**
   * Lets the author line a layer up by hand: while set, a left-button drag on the model moves, turns or resizes
   * that layer (shown or ghosted) instead of the camera. Shift turns and Alt/Option resizes whatever the tool;
   * the right button and the wheel still move the camera. Turning and resizing pivot about the layer's centre.
   * Each change is reported with the `layerDrag` event (`done` on release). Pass null to stop.
   */
  setLayerDrag(opts: { id: string; tool: LayerDragTool } | null): void {
    if (opts && (opts.id === SURFACE_LAYER_ID || !this.layers.has(opts.id))) opts = null;
    if (this.layerDragging && (!opts || opts.id !== this.layerDragging.id)) this.endLayerDrag(true);
    this.layerDrag = opts;
    this.container.classList.toggle('av-viewer--layer-drag', !!opts);
    this.container.dataset.layerTool = opts?.tool ?? '';
    // The right button turns the camera while the left one is busy with the layer.
    this.controls.mouseButtons = opts ? { LEFT: null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE } : { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN };
    this.controls.touches = { ONE: opts ? null : THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN } as typeof this.controls.touches;
  }

  getLayerDrag(): { id: string; tool: LayerDragTool } | null {
    return this.layerDrag;
  }

  private layerDrag: { id: string; tool: LayerDragTool } | null = null;
  private layerDragging: {
    id: string;
    pointerId: number;
    tool: LayerDragTool;
    start: LayerTransform;
    startQuat: THREE.Quaternion;
    x: number;
    y: number;
    /** Layer centre in its file's own space, in its parent's space, and in the world. */
    pivotLocal: THREE.Vector3;
    pivotParent: THREE.Vector3;
    pivotWorld: THREE.Vector3;
    parentInv: THREE.Matrix4;
    parentQuat: THREE.Quaternion;
    planeHit: THREE.Vector3 | null;
    last: LayerTransform;
  } | null = null;

  private readonly onLayerDragDown = (e: PointerEvent) => {
    const d = this.layerDrag;
    if (!d || e.target !== this.canvas || e.button !== 0 || this.cameraLocked || this.layerDragging) return;
    const l = this.layers.get(d.id);
    if (!l) return;
    // Keeps the camera controls and click picking out of this drag.
    e.stopPropagation();
    e.preventDefault();
    this.canvas.focus({ preventScroll: true });
    const tool: LayerDragTool = e.altKey ? 'scale' : e.shiftKey ? 'rotate' : d.tool;
    l.holder.updateMatrixWorld(true);
    const parent = l.holder.parent!;
    parent.updateMatrixWorld(true);
    const pivotLocal = new THREE.Vector3(...l.localCenter);
    const pivotWorld = pivotLocal.clone().applyMatrix4(l.holder.matrixWorld);
    const parentInv = parent.matrixWorld.clone().invert();
    const start: LayerTransform = l.transform ?? {
      position: [l.holder.position.x, l.holder.position.y, l.holder.position.z],
      rotation: [deg(l.holder.rotation.x), deg(l.holder.rotation.y), deg(l.holder.rotation.z)],
      scale: l.holder.scale.x,
    };
    this.layerDragging = {
      id: d.id,
      pointerId: e.pointerId,
      tool,
      start,
      startQuat: l.holder.quaternion.clone(),
      x: e.clientX,
      y: e.clientY,
      pivotLocal,
      pivotParent: pivotWorld.clone().applyMatrix4(parentInv),
      pivotWorld,
      parentInv,
      parentQuat: parent.getWorldQuaternion(new THREE.Quaternion()),
      planeHit: tool === 'move' ? this.layerDragPlaneHit(pivotWorld, e.clientX, e.clientY) : null,
      last: start,
    };
    this.flight = null;
    this.markers.closePopover();
    this.container.classList.add('av-viewer--layer-dragging');
    window.addEventListener('pointermove', this.onLayerDragMove);
    window.addEventListener('pointerup', this.onLayerDragUp);
    window.addEventListener('pointercancel', this.onLayerDragUp);
  };

  private readonly onLayerDragMove = (e: PointerEvent) => {
    const s = this.layerDragging;
    if (!s || e.pointerId !== s.pointerId) return;
    const l = this.layers.get(s.id);
    if (!l) return void this.endLayerDrag(false);
    let quat = s.startQuat.clone();
    let scale = s.start.scale;
    let position = new THREE.Vector3(...s.start.position);
    if (s.tool === 'move') {
      const hit = this.layerDragPlaneHit(s.pivotWorld, e.clientX, e.clientY);
      if (!hit || !s.planeHit) return;
      const a = s.planeHit.clone().applyMatrix4(s.parentInv);
      const b = hit.applyMatrix4(s.parentInv);
      position.add(b.sub(a));
    } else {
      if (s.tool === 'rotate') {
        // Virtual trackball centred on the layer: dragging across the middle tumbles it, around the rim spins it.
        const r = this.canvas.getBoundingClientRect();
        const c = s.pivotWorld.clone().project(this.camera);
        const cx = r.left + ((c.x + 1) / 2) * r.width;
        const cy = r.top + ((1 - c.y) / 2) * r.height;
        const R = Math.max(40, 0.45 * Math.min(r.width, r.height));
        const ball = (x: number, y: number) => {
          const v = new THREE.Vector3((x - cx) / R, -(y - cy) / R, 0);
          const d2 = v.x * v.x + v.y * v.y;
          if (d2 < 1) v.z = Math.sqrt(1 - d2);
          return v.normalize();
        };
        const qCam = new THREE.Quaternion().setFromUnitVectors(ball(s.x, s.y), ball(e.clientX, e.clientY));
        // Camera space → world → the layer's parent space.
        const camQ = this.camera.quaternion;
        const qWorld = camQ.clone().multiply(qCam).multiply(camQ.clone().invert());
        const qParent = s.parentQuat.clone().invert().multiply(qWorld).multiply(s.parentQuat);
        quat = qParent.multiply(s.startQuat);
      } else {
        // Up (or right) grows the layer, down (or left) shrinks it.
        const d = (e.clientX - s.x) - (e.clientY - s.y);
        scale = THREE.MathUtils.clamp(s.start.scale * Math.exp(d * 0.004), 1e-6, 1e6);
      }
      // Turn and resize about the layer's centre, so it stays under the pointer.
      position = s.pivotParent.clone().sub(s.pivotLocal.clone().multiplyScalar(scale).applyQuaternion(quat));
    }
    const e3 = new THREE.Euler().setFromQuaternion(quat, 'XYZ');
    const r6 = (v: number) => Math.round(v * 1e6) / 1e6 || 0;
    const r4 = (v: number) => Math.round(v * 1e4) / 1e4 || 0;
    const t: LayerTransform = {
      position: [r6(position.x), r6(position.y), r6(position.z)],
      // Moving leaves the turn and size exactly as they were.
      rotation: s.tool === 'rotate' ? [r4(deg(e3.x)), r4(deg(e3.y)), r4(deg(e3.z))] : s.start.rotation,
      scale: s.tool === 'scale' ? Number(scale.toPrecision(7)) : s.start.scale,
    };
    s.last = t;
    this.setLayerTransform(s.id, t);
    this.emit('layerDrag', { id: s.id, transform: t, done: false });
  };

  private readonly onLayerDragUp = (e: PointerEvent) => {
    if (this.layerDragging && e.pointerId === this.layerDragging.pointerId) this.endLayerDrag(true);
  };

  private endLayerDrag(report: boolean): void {
    const s = this.layerDragging;
    this.layerDragging = null;
    window.removeEventListener('pointermove', this.onLayerDragMove);
    window.removeEventListener('pointerup', this.onLayerDragUp);
    window.removeEventListener('pointercancel', this.onLayerDragUp);
    this.container.classList.remove('av-viewer--layer-dragging');
    if (s && report) this.emit('layerDrag', { id: s.id, transform: s.last, done: true });
  }

  /** Where a client position meets the plane through `p` facing the camera. */
  private layerDragPlaneHit(p: THREE.Vector3, clientX: number, clientY: number): THREE.Vector3 | null {
    this.raycaster.setFromCamera(this.pointerToNdc(clientX, clientY), this.camera);
    const n = this.camera.getWorldDirection(new THREE.Vector3());
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(n, p);
    return this.raycaster.ray.intersectPlane(plane, new THREE.Vector3());
  }

  // ──────────────────────── quiz answer areas ────────────────────────
  /** An outline's eye and axes in world space (outlines are stored in the model's own space). */
  private outlineBasis(o: RegionOutline) {
    const m = this.root!.matrixWorld;
    const eye = new THREE.Vector3(...o.eye).applyMatrix4(m);
    const forward = new THREE.Vector3(...o.forward).transformDirection(m);
    const up = new THREE.Vector3(...o.up).transformDirection(m);
    const right = forward.clone().cross(up).normalize();
    return { eye, forward, up, right };
  }

  /** Stops (or allows again) every way of moving the camera: mouse, touch, keyboard and the view buttons. */
  setCameraLocked(on: boolean): void {
    this.cameraLocked = on;
    this.controls.enabled = !on;
    this.container.classList.toggle('av-viewer--locked', on);
  }

  isCameraLocked(): boolean {
    return this.cameraLocked;
  }

  /**
   * Moves the camera to the view an outline was drawn from (works while the camera is locked). Outlines saved
   * before views were stored are rebuilt from their eye and direction.
   */
  showOutlineView(o: RegionOutline, animate = true): void {
    if (!this.root) return;
    if (o.view) {
      this.applyView(o.view, { animate, preserveFraming: true });
      return;
    }
    const b = this.outlineBasis(o);
    const dist = Math.max(b.eye.distanceTo(this.boundsCenter), this.radius * 0.1);
    this.camera.up.copy(b.up);
    this.flyTo(b.eye.clone(), b.eye.clone().addScaledVector(b.forward, dist), animate && !reducedMotion() ? 550 : 0);
  }

  /** Meshes that were shown while an outline was drawn (only these count and block the view). */
  private outlineMeshes(o: RegionOutline): THREE.Mesh[] {
    const hidden = new Set(o.hidden);
    const out: THREE.Mesh[] = [];
    for (const [m, k] of this.meshKeyOf) if (!hidden.has(k)) out.push(m);
    return out;
  }

  /**
   * Turns a freehand loop drawn over the viewport (client coordinates) into an answer-area outline, seen from
   * the current camera. Null when the loop is too small or no model is loaded.
   */
  outlineFromClientPoints(points: { x: number; y: number }[]): RegionOutline | null {
    const root = this.root;
    if (!root) return null;
    this.camera.updateMatrixWorld();
    root.updateWorldMatrix(true, false);
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    const forward = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 2).normalize().negate();
    const raw: Pt[] = [];
    for (const p of points) {
      this.raycaster.setFromCamera(this.pointerToNdc(p.x, p.y), this.camera);
      const d = this.raycaster.ray.direction;
      const f = d.dot(forward);
      if (f > 1e-9) raw.push([d.dot(right) / f, d.dot(up) / f]);
    }
    const poly = simplifyOutline(raw);
    if (!poly) return null;
    const inv = root.matrixWorld.clone().invert();
    const eye = this.camera.position.clone().applyMatrix4(inv);
    const fl = forward.clone().transformDirection(inv);
    const ul = up.clone().transformDirection(inv);
    const r6 = (v: number) => Math.round(v * 1e6) / 1e6;
    return {
      eye: [eye.x, eye.y, eye.z].map(r6) as Vec3,
      forward: [fl.x, fl.y, fl.z].map(r6) as Vec3,
      up: [ul.x, ul.y, ul.z].map(r6) as Vec3,
      points: poly,
      hidden: this.getEffectiveHiddenMeshKeys(),
      view: this.getCameraView(),
    };
  }

  /** True when nothing (that was shown while the outline was drawn) lies between the eye and the point. */
  private seenFrom(eye: THREE.Vector3, p: THREE.Vector3, meshes: THREE.Mesh[]): boolean {
    const dir = p.clone().sub(eye);
    const dist = dir.length();
    if (dist < 1e-9) return true;
    const eps = Math.max(this.radius * 0.01, 1e-6);
    (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
    this.raycaster.set(eye, dir.divideScalar(dist));
    this.raycaster.near = 0;
    this.raycaster.far = dist + eps;
    const hits = this.raycaster.intersectObjects(meshes, false);
    this.raycaster.far = Infinity;
    return !hits.length || hits[0].distance >= dist - eps;
  }

  /**
   * Whether a surface point (mesh key + position in that mesh's space, as the quiz receives a click) lies in
   * an answer area: inside one of its outlines, grown or shrunk by `allowancePercent` of the outline's size,
   * and visible from where that outline was drawn.
   */
  regionContainsPoint(region: AnswerRegion | null | undefined, hit: { meshKey: string; position: Vec3 }, allowancePercent = 0): boolean {
    const root = this.root;
    if (!root || !region?.outlines.length) return false;
    const mesh = findByKey(root, hit.meshKey) as THREE.Mesh | null;
    if (!mesh || !mesh.isMesh) return false;
    root.updateWorldMatrix(true, true);
    const p = new THREE.Vector3(...hit.position).applyMatrix4(mesh.matrixWorld);
    for (const o of region.outlines) {
      if (o.hidden.includes(hit.meshKey)) continue;
      const b = this.outlineBasis(o);
      const pt = projectToOutline({ eye: b.eye.toArray() as Vec3, forward: b.forward.toArray() as Vec3, up: b.up.toArray() as Vec3 }, p.toArray() as Vec3);
      if (!pt || !insideWithAllowance(pt, o.points, allowancePercent)) continue;
      if (this.seenFrom(b.eye, p, this.outlineMeshes(o))) return true;
    }
    return false;
  }

  /**
   * Shows an answer area on the model's surface (null removes it): as the drawn outline (for editing) or as a
   * filled highlight of the area (for the quiz).
   */
  setRegionOverlay(region: AnswerRegion | null | undefined, style: 'outline' | 'fill' = 'outline'): void {
    const next = region?.outlines.length ? region : null;
    if (next === this.region && style === this.regionStyle) return;
    this.region = next;
    this.regionStyle = style;
    this.buildRegionOverlay();
  }

  private disposeRegionOverlay(): void {
    if (this.regionFill) {
      this.regionFill.dispose();
      this.regionFill = null;
      this.markDirty();
    }
    if (!this.regionGroup) return;
    this.scene.remove(this.regionGroup);
    this.regionGroup.traverse((o) => (o as LineSegments2).geometry?.dispose());
    this.regionMaterials.forEach((m) => m.dispose());
    this.regionGroup = null;
    this.regionMaterials = [];
    this.markDirty();
  }

  private buildRegionOverlay(): void {
    this.disposeRegionOverlay();
    const root = this.root;
    if (!root || !this.region) return;
    root.updateWorldMatrix(true, true);
    if (this.regionStyle === 'fill') {
      (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
      this.raycaster.near = 0;
      this.raycaster.far = Infinity;
      const outlines = this.region.outlines.map((outline) => {
        const basis = this.outlineBasis(outline);
        return { outline, basis, depth: this.outlineDepth(outline, basis) };
      });
      this.regionFill = new RegionFill(outlines);
      this.scene.add(this.regionFill.group);
      this.markDirty();
      return;
    }
    // The outline is the loop exactly as drawn, laid flat facing the view it was drawn from (a 2D overlay in
    // that view), at the depth of the structure inside it. So no part of it is lost where the pen went just off
    // the model, and from the drawing / quiz view it sits on the screen exactly where the author drew it.
    const positions: number[] = [];
    (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
    this.raycaster.near = 0;
    this.raycaster.far = Infinity;
    for (const o of this.region.outlines) {
      if (o.points.length < 2) continue;
      const b = this.outlineBasis(o);
      const depth = this.outlineDepth(o, b);
      const at = ([x, y]: [number, number]) => b.eye.clone().addScaledVector(b.forward, depth).addScaledVector(b.right, x * depth).addScaledVector(b.up, y * depth);
      for (let i = 0; i < o.points.length; i++) {
        const p = at(o.points[i]);
        const q = at(o.points[(i + 1) % o.points.length]);
        positions.push(p.x, p.y, p.z, q.x, q.y, q.z);
      }
    }
    if (!positions.length) return;
    const group = new THREE.Group();
    group.name = 'answer-area';
    const make = (color: number, width: number, order: number) => {
      const geo = new LineSegmentsGeometry();
      geo.setPositions(positions);
      // Drawn over the model (no depth test): it is an overlay of the drawn loop, not a line on the surface.
      const mat = new LineMaterial({ color, linewidth: width, worldUnits: false, depthWrite: false, depthTest: false });
      mat.resolution.set(this.width, this.height);
      this.regionMaterials.push(mat);
      const line = new LineSegments2(geo, mat);
      line.renderOrder = order;
      line.raycast = () => undefined;
      group.add(line);
    };
    make(0x062b38, 6, 10);
    make(0x34d6ff, 3, 11);
    this.regionGroup = group;
    this.scene.add(group);
    this.markDirty();
  }

  /**
   * Distance along the view direction at which an outline's flat overlay is placed: the median depth of the
   * model surface inside the loop as seen from its eye (falling back to the model's centre).
   */
  private outlineDepth(o: RegionOutline, b: ReturnType<ViewerCore['outlineBasis']>): number {
    const meshes = this.outlineMeshes(o);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of o.points) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    const depths: number[] = [];
    const n = 9;
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        const pt: [number, number] = [minX + ((maxX - minX) * (i + 0.5)) / n, minY + ((maxY - minY) * (j + 0.5)) / n];
        if (!pointInPolygon(pt, o.points)) continue;
        const dir = b.forward.clone().addScaledVector(b.right, pt[0]).addScaledVector(b.up, pt[1]);
        this.raycaster.set(b.eye, dir.clone().normalize());
        const hit = this.raycaster.intersectObjects(meshes, false)[0];
        if (hit) depths.push(hit.point.clone().sub(b.eye).dot(b.forward));
      }
    if (depths.length) return depths.sort((a, c) => a - c)[depths.length >> 1];
    return Math.max(this.boundsCenter.clone().sub(b.eye).dot(b.forward), this.radius * 0.1);
  }

  /**
   * Whether the camera looks at the model the way the answer area's outlines were drawn (all of an area's
   * outlines share one view): same direction and roll. The flat outline overlay only lines up with the model
   * from there, so it is hidden as soon as the model is turned (zooming and panning keep it).
   */
  private inOutlineView(): boolean {
    const o = this.region?.outlines[0];
    if (!o || !this.root) return false;
    const b = this.outlineBasis(o);
    const fwd = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 2).normalize().negate();
    const up = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 1).normalize();
    const cosTol = Math.cos(rad(0.3));
    return fwd.dot(b.forward) >= cosTol && up.dot(b.up) >= cosTol;
  }

  /** True while the answer-area outline overlay is shown (for tests). */
  regionOverlayVisible(): boolean {
    return !!this.regionGroup?.visible && this.regionGroup.children.length > 0;
  }

  /** Number of drawn line segments of the answer-area overlay (for tests). */
  regionFillMeshes(): number {
    return this.regionFill?.group.children.length ?? 0;
  }

  regionOverlaySegments(): number {
    const line = this.regionGroup?.children[0] as LineSegments2 | undefined;
    return line ? (line.geometry as LineSegmentsGeometry).attributes.instanceStart.count : 0;
  }

  // ───────────────────────────── picking ─────────────────────────────
  setPickMode(on: boolean): void {
    this.pickMode = on;
    this.container.classList.toggle('av-viewer--picking', on);
    if (!on) this.previewEl.style.display = 'none';
  }

  private pointerToNdc(clientX: number, clientY: number): THREE.Vector2 {
    const r = this.canvas.getBoundingClientRect();
    return new THREE.Vector2(((clientX - r.left) / r.width) * 2 - 1, -(((clientY - r.top) / r.height) * 2 - 1));
  }

  private raycastNdc(ndc: THREE.Vector2): THREE.Intersection | null {
    if (!this.root) return null;
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, this.camera);
    (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    return hits[0] ?? null;
  }

  /** Picks the surface point under a client position. */
  pickAt(clientX: number, clientY: number): AnnotationAnchor | null {
    const hit = this.raycastNdc(this.pointerToNdc(clientX, clientY));
    return hit && this.root ? anchorFromHit(this.root, hit) : null;
  }

  /** Keyboard / precision-free alternative: the surface point at the centre of the viewport. */
  pickAtCentre(): AnnotationAnchor | null {
    const hit = this.raycastNdc(new THREE.Vector2(0, 0));
    return hit && this.root ? anchorFromHit(this.root, hit) : null;
  }

  private readonly onPointerDown = (e: PointerEvent) => {
    this.activePointers.add(e.pointerId);
    this.down = { x: e.clientX, y: e.clientY, t: performance.now(), pointers: this.activePointers.size };
    if (this.activePointers.size > 1 && this.down) this.down.pointers = 2;
  };

  private readonly onPointerCancel = (e: PointerEvent) => {
    this.activePointers.delete(e.pointerId);
    this.down = null;
  };

  private readonly onPointerUp = (e: PointerEvent) => {
    this.activePointers.delete(e.pointerId);
    const d = this.down;
    this.down = null;
    if (!d || d.pointers > 1 || e.button !== 0) return;
    if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 6 || performance.now() - d.t > 700) return;
    if (this.pickMode) {
      const anchor = this.pickAt(e.clientX, e.clientY);
      const result: PickResult | null = anchor ? { anchor, clientX: e.clientX, clientY: e.clientY } : null;
      this.emit('pick', result);
    } else {
      this.emit('backgroundClick', undefined);
    }
  };

  private readonly onPointerMove = (e: PointerEvent) => {
    if (!this.pickMode || e.buttons) {
      if (e.buttons) this.previewEl.style.display = 'none';
      return;
    }
    this.lastPointer = { x: e.clientX, y: e.clientY };
    if (this.previewRaf) return;
    this.previewRaf = requestAnimationFrame(() => {
      this.previewRaf = 0;
      if (!this.lastPointer || !this.pickMode) return;
      const hit = this.raycastNdc(this.pointerToNdc(this.lastPointer.x, this.lastPointer.y));
      if (!hit) {
        this.previewEl.style.display = 'none';
        return;
      }
      const r = this.canvas.getBoundingClientRect();
      const p = hit.point.clone().project(this.camera);
      this.previewEl.style.display = 'block';
      this.previewEl.style.transform = `translate3d(${((p.x + 1) / 2) * r.width}px, ${((1 - p.y) / 2) * r.height}px, 0)`;
    });
  };

  private readonly onPointerLeave = () => {
    this.previewEl.style.display = 'none';
  };

  private handleKey(e: KeyboardEvent): void {
    if (this.cameraLocked) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    const step = e.shiftKey ? 0.06 : 7;
    let handled = true;
    switch (e.key) {
      case 'ArrowLeft':
        e.shiftKey ? this.panBy(-step, 0) : this.rotateBy(-step, 0);
        break;
      case 'ArrowRight':
        e.shiftKey ? this.panBy(step, 0) : this.rotateBy(step, 0);
        break;
      case 'ArrowUp':
        e.shiftKey ? this.panBy(0, step) : this.rotateBy(0, step);
        break;
      case 'ArrowDown':
        e.shiftKey ? this.panBy(0, -step) : this.rotateBy(0, -step);
        break;
      case '+':
      case '=':
        this.zoomBy(0.85);
        break;
      case '-':
      case '_':
        this.zoomBy(1 / 0.85);
        break;
      case '0':
      case 'Home':
        this.resetView(true);
        break;
      default:
        handled = false;
    }
    if (handled) e.preventDefault();
  }

  private readonly onContextLost = (e: Event) => {
    e.preventDefault();
    this.emit('contextLost', undefined);
  };

  // ───────────────────────── render loop & markers ─────────────────────────
  resize(width?: number, height?: number): void {
    const w = Math.max(1, Math.floor(width ?? this.container.clientWidth));
    const h = Math.max(1, Math.floor(height ?? this.container.clientHeight));
    if (w === this.width && h === this.height && width === undefined) return;
    this.width = w;
    this.height = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    if (this.frameRef) this.camera.fov = fitFov(this.frameRef, this.camera.aspect);
    this.camera.updateProjectionMatrix();
    this.regionMaterials.forEach((m) => m.resolution.set(w, h));
    this.markDirty(true);
  }

  private markDirty(occlusion = false): void {
    this.dirty = true;
    if (occlusion) this.occlusionDirty = true;
  }

  private loop(now: number): void {
    if (this.disposed) return;
    this.raf = requestAnimationFrame(this.loop);
    if (this.flight) {
      const f = this.flight;
      const t = Math.min(1, (now - f.start) / f.duration);
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      this.camera.position.lerpVectors(f.fromPos, f.toPos, e);
      this.controls.target.lerpVectors(f.fromTarget, f.toTarget, e);
      this.camera.lookAt(this.controls.target);
      if (t >= 1) this.flight = null;
      this.markDirty(true);
    }
    if (this.regionFill?.tick(now, reducedMotion())) this.dirty = true;
    const moved = this.controls.update();
    if (moved || this.dirty) {
      this.updateKeyLight();
      this.camera.updateMatrixWorld();
      if (this.regionGroup) this.regionGroup.visible = this.inOutlineView();
      if (this.occlusionDirty && now - this.lastOcclusion > 70) this.updateOcclusionNow(now);
      this.renderer.render(this.scene, this.camera);
      this.updateMarkers();
      this.dirty = false;
    } else if (this.occlusionDirty && now - this.lastOcclusion > 70) {
      this.updateOcclusionNow(now);
      this.updateMarkers();
    }
  }

  private updateOcclusionNow(now = performance.now()): void {
    this.lastOcclusion = now;
    this.occlusionDirty = false;
    if (!this.root) return;
    this.camera.updateMatrixWorld();
    const camPos = this.camera.position;
    const eps = Math.max(1e-5, this.radius * 0.004);
    (this.raycaster as THREE.Raycaster & { firstHitOnly?: boolean }).firstHitOnly = true;
    for (const a of this.annotations) {
      const mesh = this.anchorMeshes.get(a.id);
      if (!mesh || !this.effectivelyVisible(mesh)) {
        this.occlusion.delete(a.id);
        continue;
      }
      mesh.updateWorldMatrix(true, false);
      const p = this.tmpV.set(a.anchor.position[0], a.anchor.position[1], a.anchor.position[2]).applyMatrix4(mesh.matrixWorld);
      const dir = p.clone().sub(camPos);
      const dist = dir.length();
      if (dist < 1e-9) {
        this.occlusion.set(a.id, false);
        continue;
      }
      dir.divideScalar(dist);
      this.raycaster.set(camPos, dir);
      this.raycaster.near = 0;
      this.raycaster.far = dist + eps;
      const hits = this.raycaster.intersectObjects(this.pickables, false);
      this.occlusion.set(a.id, !!hits.length && hits[0].distance < dist - eps);
    }
    this.raycaster.far = Infinity;
  }

  /** Screen rectangles of the visible meshes (their projected bounding boxes), so marker tags can avoid the model. */
  private screenObstacles(): { x0: number; y0: number; x1: number; y1: number }[] {
    const out: { x0: number; y0: number; x1: number; y1: number }[] = [];
    const v = this.tmpV;
    for (const mesh of this.pickables) {
      const geo = mesh.geometry;
      if (!geo.boundingBox) geo.computeBoundingBox();
      const b = geo.boundingBox;
      if (!b || b.isEmpty()) continue;
      mesh.updateWorldMatrix(true, false);
      let x0 = Infinity;
      let y0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      let behind = false;
      for (let i = 0; i < 8; i++) {
        v.set(i & 1 ? b.max.x : b.min.x, i & 2 ? b.max.y : b.min.y, i & 4 ? b.max.z : b.min.z).applyMatrix4(mesh.matrixWorld).project(this.camera);
        if (v.z > 1) behind = true;
        const x = ((v.x + 1) / 2) * this.width;
        const y = ((1 - v.y) / 2) * this.height;
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
      if (!behind) out.push({ x0, y0, x1, y1 });
    }
    return out;
  }

  private updateMarkers(): void {
    if (!this.root) return;
    const display: DisplayMarker[] = [];
    const states: Record<string, MarkerState> = {};
    const labelFor = this.options.labelFor ?? ((a: Annotation) => a.label);
    this.annotations.forEach((a, i) => {
      const mesh = this.anchorMeshes.get(a.id);
      if (!mesh || !this.effectivelyVisible(mesh)) {
        states[a.id] = 'structure-hidden';
        return;
      }
      mesh.updateWorldMatrix(true, false);
      const p = this.tmpV.set(a.anchor.position[0], a.anchor.position[1], a.anchor.position[2]).applyMatrix4(mesh.matrixWorld);
      const ndc = p.clone().project(this.camera);
      if (ndc.z > 1 || ndc.z < -1 || Math.abs(ndc.x) > 1.03 || Math.abs(ndc.y) > 1.03) {
        states[a.id] = 'offscreen';
        return;
      }
      const occluded = this.occlusion.get(a.id) === true;
      states[a.id] = occluded ? 'occluded' : 'visible';
      if (!this.showMarkers) return;
      const selected = a.id === this.selectedId;
      if (occluded && !selected && !this.showHiddenMarkers) return;
      const num = this.annotationNumbers.get(a.id) ?? i + 1;
      display.push({
        id: a.id,
        num,
        label: labelFor(a, num - 1),
        x: ((ndc.x + 1) / 2) * this.width,
        y: ((1 - ndc.y) / 2) * this.height,
        selected,
        ghost: occluded,
      });
    });
    this.markers.render(display, this.width, this.height, { obstacles: display.length ? this.screenObstacles() : [] });
    const sig = Object.entries(states)
      .map(([k, v]) => k + v)
      .join('|');
    if (sig !== this.markerStateSig) {
      this.markerStateSig = sig;
      this.markerStates = states;
      this.emit('markerStates', states);
    }
  }

  // ───────────────────────────── thumbnails ─────────────────────────────
  /**
   * Renders the current scene from `view` (default: the saved default view) to a JPEG. Works by
   * temporarily resizing the canvas, so no second WebGL context is needed.
   */
  async captureThumbnail(opts: { width?: number; height?: number; view?: CameraView | null; quality?: number } = {}): Promise<Blob> {
    const width = opts.width ?? 640;
    const height = opts.height ?? 480;
    if (!this.root) throw new Error('No model is loaded.');
    const saved = {
      pos: this.camera.position.clone(),
      target: this.controls.target.clone(),
      up: this.camera.up.clone(),
      fov: this.camera.fov,
      zoom: this.camera.zoom,
      near: this.camera.near,
      far: this.camera.far,
      aspect: this.camera.aspect,
      pr: this.renderer.getPixelRatio(),
      w: this.width,
      h: this.height,
    };
    const view = opts.view ?? this.getEffectiveDefaultView();
    // The answer-area outline is an editing aid, never part of a thumbnail.
    const overlay = this.regionGroup ?? this.regionFill?.group ?? null;
    if (overlay) overlay.visible = false;
    try {
      this.renderer.setPixelRatio(1);
      this.renderer.setSize(width, height, false);
      this.camera.aspect = width / height;
      if (view) {
        const target = new THREE.Vector3(...view.target);
        const pos = new THREE.Vector3(...view.position);
        this.camera.up.set(...view.up);
        this.camera.fov = fitFov(view, this.camera.aspect);
        this.camera.zoom = view.zoom;
        this.camera.position.copy(pos);
        this.controls.target.copy(target);
        this.camera.lookAt(target);
      }
      this.updateClipping();
      this.camera.updateProjectionMatrix();
      this.camera.updateMatrixWorld();
      this.updateKeyLight();
      this.renderer.render(this.scene, this.camera);
      const out = document.createElement('canvas');
      out.width = width;
      out.height = height;
      const ctx = out.getContext('2d');
      if (!ctx) throw new Error('2D canvas is not available.');
      if (this.background.type === 'solid') ctx.fillStyle = this.background.color;
      else {
        const g = ctx.createLinearGradient(0, 0, 0, height);
        g.addColorStop(0, this.background.top);
        g.addColorStop(1, this.background.bottom);
        ctx.fillStyle = g;
      }
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(this.canvas, 0, 0, width, height);
      return await new Promise<Blob>((resolve, reject) => out.toBlob((b) => (b ? resolve(b) : reject(new Error('Thumbnail encoding failed.'))), 'image/jpeg', opts.quality ?? 0.86));
    } finally {
      if (overlay) overlay.visible = true;
      this.renderer.setPixelRatio(saved.pr);
      this.renderer.setSize(saved.w, saved.h, false);
      this.camera.aspect = saved.aspect;
      this.camera.up.copy(saved.up);
      this.camera.fov = saved.fov;
      this.camera.zoom = saved.zoom;
      this.camera.position.copy(saved.pos);
      this.controls.target.copy(saved.target);
      this.camera.near = saved.near;
      this.camera.far = saved.far;
      this.camera.lookAt(saved.target);
      this.camera.updateProjectionMatrix();
      this.markDirty();
    }
  }

  // ───────────────────────────── diagnostics ─────────────────────────────
  /** Compact state snapshot used by automated tests and support diagnostics. */
  debugState() {
    const markerEls = Array.from(this.container.querySelectorAll<HTMLButtonElement>('.av-marker'));
    return {
      camera: this.getCameraView(),
      hiddenKeys: this.getHiddenKeys(),
      isolatedKey: this.isolatedKey,
      markerStates: this.markerStates,
      selectedId: this.selectedId,
      radius: this.radius,
      size: { width: this.width, height: this.height },
      renderer: { geometries: this.renderer.info.memory.geometries, textures: this.renderer.info.memory.textures },
      markers: markerEls.map((el) => {
        const m = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(el.style.transform);
        const r = this.canvas.getBoundingClientRect();
        return { label: el.getAttribute('aria-label'), x: m ? Number(m[1]) + r.left : null, y: m ? Number(m[2]) + r.top : null, selected: el.classList.contains('av-marker--selected'), ghost: el.classList.contains('av-marker--ghost'), cluster: el.classList.contains('av-marker--cluster') };
      }),
      annotationWorld: Object.fromEntries(this.annotations.map((a) => [a.id, this.getAnnotationWorldPosition(a.id)?.toArray() ?? null])),
    };
  }

  /** Screen position (client space) of an annotation, for tests. */
  getAnnotationClientPosition(id: string): { x: number; y: number } | null {
    const p = this.getAnnotationWorldPosition(id);
    if (!p) return null;
    const ndc = p.clone().project(this.camera);
    const r = this.canvas.getBoundingClientRect();
    return { x: r.left + ((ndc.x + 1) / 2) * r.width, y: r.top + ((1 - ndc.y) / 2) * r.height };
  }

  /** Screen position (client space) of any anchor of the loaded model, for tests. */
  projectAnchor(anchor: AnnotationAnchor): { x: number; y: number } | null {
    const p = this.root ? anchorToWorld(this.root, anchor) : null;
    if (!p) return null;
    this.camera.updateMatrixWorld();
    const ndc = p.project(this.camera);
    const r = this.canvas.getBoundingClientRect();
    return { x: r.left + ((ndc.x + 1) / 2) * r.width, y: r.top + ((1 - ndc.y) / 2) * r.height };
  }

  // ───────────────────────────── disposal ─────────────────────────────
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    cancelAnimationFrame(this.raf);
    cancelAnimationFrame(this.previewRaf);
    ViewerCore.instances.delete(this);
    this.resizeObserver?.disconnect();
    this.endLayerDrag(false);
    this.container.removeEventListener('pointerdown', this.onLayerDragDown, { capture: true });
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('pointercancel', this.onPointerCancel);
    this.canvas.removeEventListener('pointermove', this.onPointerMove);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    this.canvas.removeEventListener('keydown', this.onKeyDown);
    this.canvas.removeEventListener('webglcontextlost', this.onContextLost);
    this.controls.dispose();
    this.clearModel();
    this.markers.destroy();
    this.previewEl.remove();
    this.envTexture?.dispose();
    this.pmrem?.dispose();
    this.scene.environment = null;
    this.renderer.dispose();
    this.renderer.forceContextLoss();
    this.canvas.remove();
    this.listeners.clear();
    this.container.classList.remove('av-viewer', 'av-viewer--picking');
  }
}
