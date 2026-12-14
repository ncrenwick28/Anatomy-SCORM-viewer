/**
 * Core data model shared by the authoring application, the exporter and the student player.
 * Everything here is plain JSON-serialisable data (no class instances) so it can be stored in
 * IndexedDB, written into project backups and embedded in an exported package unchanged.
 */

export type Vec3 = [number, number, number];
export type Vec4 = [number, number, number, number];

/** Current schema version of project backups and exported content. Bump on breaking changes. */
export const SCHEMA_VERSION = 1;

/** A saved camera. `aspect` lets the player preserve framing on screens of a different shape. */
export interface CameraView {
  position: Vec3;
  target: Vec3;
  up: Vec3;
  quaternion: Vec4;
  zoom: number;
  fov: number;
  aspect: number;
}

export type BackgroundSetting =
  | { type: 'solid'; color: string }
  | { type: 'gradient'; top: string; bottom: string };

export interface LightingSettings {
  /** Tone-mapping exposure, 0.3 – 2.5. */
  exposure: number;
  /** Ambient/hemisphere fill, 0 – 2. */
  ambient: number;
  /** Key (directional) light intensity, 0 – 4. */
  key: number;
  /** Key light direction in degrees; 0 = from the viewer's left. */
  keyAzimuth: number;
  keyElevation: number;
  /** When true the key light travels with the camera so the visible side is always lit. */
  headlight: boolean;
  /** Soft studio reflections (generated locally; no HDRI download). */
  environment: boolean;
  /**
   * Colour adjustments of the model, each −100 … 100 with 0 unchanged (see viewer/colorGrade.ts). Optional:
   * projects and packages made before they existed have none, which means unchanged.
   */
  contrast?: number;
  /** White balance: positive is warmer, negative cooler. */
  temperature?: number;
  /** White balance: positive is more magenta, negative more green. */
  tint?: number;
  saturation?: number;
  /** Like saturation, but boosts muted colours more than colours that are already strong. */
  vibrance?: number;
}

export interface ViewSettings {
  camera: CameraView | null;
  background: BackgroundSetting;
  lighting: LightingSettings;
  /** Structure keys hidden in the default view. */
  hiddenMeshKeys: string[];
}

/**
 * Where an annotation is attached. The position and normal are in the *local* space of the mesh
 * identified by `meshKey`, so the marker stays on the structure whatever the camera or the
 * visibility of other structures does.
 */
export interface AnnotationAnchor {
  /** Child-index path from the scene root, e.g. "0/3/1". See viewer/meshKeys.ts. */
  meshKey: string;
  /** Node name at the time of placement; used as a consistency check and for diagnostics. */
  meshName: string;
  position: Vec3;
  normal: Vec3;
}

export interface AnnotationLink {
  url: string;
  title: string;
}

/**
 * A structure from the bundled anatomy names database (FMA, Uberon, Wikidata) that an annotation is linked to.
 * Saved with the annotation, so it needs neither the database nor a network connection afterwards.
 */
export interface AnatomyStructureRef {
  /** Database id, e.g. "FMA:7088". */
  id: string;
  /** Preferred English name (UK spelling). */
  name: string;
  latin: string;
  /** Kind of structure: artery, bone, muscle, nerve, organ, … */
  kind: string;
  /** Terminologia Anatomica (TA98) id, or ''. */
  ta98: string;
  /** Body system or region it belongs to, or ''. */
  group: string;
  /** English Wikipedia article title, or '' when the structure has none. */
  wikipediaTitle: string;
}

/** An image from Wikimedia Commons, stored as a project asset so packages never contact Wikipedia. */
export interface WikiImage {
  assetId: string;
  /**
   * Path the student player loads. Not stored in the project: the exporter sets it to the file inside the
   * package and the preview to an `asset:<id>` pseudo-path.
   */
  src?: string;
  width: number;
  height: number;
  /** Author / creator as plain text. */
  artist: string;
  /** Licence short name, e.g. "CC BY-SA 4.0" or "Public domain". */
  licence: string;
  licenceUrl: string;
  /** Commons file description page. */
  sourceUrl: string;
}

/** Wikipedia summary attached to an annotation when its structure is picked from the database. */
export interface WikiReference {
  title: string;
  url: string;
  /** Article revision the summary came from. */
  revision: string;
  /** Plain-text summary (lead paragraph). */
  extract: string;
  /** True when the summary text was put into the annotation's description (so the text credit is shown). */
  textUsed: boolean;
  /** Info box fields ("Origin", "Nerve", "Innervates"…), shown under the description. Absent on older projects. */
  facts?: { label: string; value: string }[];
  image: WikiImage | null;
  fetchedAt: string;
}

/**
 * An outline the author drew around a structure, as seen from one camera position. It defines the quiz's
 * answer area: a click counts when its point lies inside the outline as seen from that same position and
 * was visible from there (so the far side of the model does not count).
 *
 * Everything is in the model's own (scene-root) space, so it is the same in the authoring app and the player.
 * `points` are perspective-projected coordinates: for a direction d from the eye,
 * x = (d · right) / (d · forward) and y = (d · up) / (d · forward), where right = forward × up.
 */
export interface RegionOutline {
  eye: Vec3;
  /** Unit view direction. */
  forward: Vec3;
  /** Unit camera up, perpendicular to `forward`. */
  up: Vec3;
  /** Closed polygon (the last point joins the first). */
  points: [number, number][];
  /** Mesh keys that were hidden while the outline was drawn: they neither count nor block the view. */
  hidden: string[];
  /** The camera when the outline was drawn; the quiz shows the structure from exactly this view (absent in outlines from before this was stored). */
  view?: CameraView;
}

/** The quiz answer area of an annotation: the union of one or more drawn outlines. */
export interface AnswerRegion {
  outlines: RegionOutline[];
}

export interface Annotation {
  id: string;
  label: string;
  description: string;
  category: string;
  link: AnnotationLink | null;
  /** Counts towards the "view all required annotations" completion rule. */
  required: boolean;
  anchor: AnnotationAnchor;
  /** Linked structure from the anatomy database (optional). */
  structure?: AnatomyStructureRef | null;
  /** Wikipedia description and image fetched for the linked structure (optional). */
  wiki?: WikiReference | null;
  /** Quiz answer area drawn around the structure (optional; without one the quiz uses the nearest marker on the clicked part). */
  region?: AnswerRegion | null;
  /**
   * The camera the quiz shows this structure from (locked while a question about it is open). Saved when the
   * annotation is added, replaced by the view the answer area is drawn in (so the drawn outline lines up), and can
   * be reset from the editor. Absent in annotations from before this existed: the view the first area was drawn
   * from is used instead.
   */
  quizView?: CameraView | null;
  /**
   * The camera students are turned to when they choose this annotation in the Annotations tab (outside the quiz).
   * Saved when the annotation is added and can be reset from the editor. Absent in annotations from before this
   * existed: the quiz view is used instead (see listViewOf).
   */
  listView?: CameraView | null;
  /**
   * Dissection layer the annotation is placed on (see ModelRecord.layers). Absent or null = the model's own
   * (surface) layer. The anchor, answer area and mesh keys all refer to that layer's model file.
   */
  layerId?: string | null;
  createdAt: string;
  updatedAt: string;
}

/**
 * The first answer-area outline with the view the quiz shows it from: the annotation's own quiz view when it has
 * one, otherwise the view the outline was drawn from. Null without an answer area.
 */
export function quizOutline(a: Pick<Annotation, 'region' | 'quizView'>): RegionOutline | null {
  const first = a.region?.outlines[0];
  if (!first) return null;
  return a.quizView ? { ...first, view: a.quizView } : first;
}

/**
 * The view students see an annotation from when they choose it in the Annotations tab: its own list view, else its
 * quiz view, else the view its first answer area was drawn in. Null when it has none of these.
 */
export function listViewOf(a: Pick<Annotation, 'region' | 'quizView' | 'listView'>): CameraView | null {
  return a.listView ?? a.quizView ?? a.region?.outlines[0]?.view ?? null;
}

/** Licence of Wikipedia article text. */
export const WIKIPEDIA_TEXT_LICENCE = { name: 'CC BY-SA 4.0', url: 'https://creativecommons.org/licenses/by-sa/4.0/' } as const;

/** Every asset a model refers to: its files, its dissection layers' files, its thumbnail and annotation images. */
export function modelAssetIds(m: Pick<ModelRecord, 'assets' | 'thumbnailAssetId' | 'annotations' | 'layers'>): string[] {
  const ids = m.assets.map((a) => a.id);
  for (const l of m.layers ?? []) for (const a of l.assets) ids.push(a.id);
  if (m.thumbnailAssetId) ids.push(m.thumbnailAssetId);
  for (const a of m.annotations ?? []) if (a.wiki?.image?.assetId) ids.push(a.wiki.image.assetId);
  return ids;
}

export interface AssetRef {
  id: string;
  /** Flat, filesystem-safe file name. For glTF this is also the URI used inside the .gltf. */
  name: string;
  size: number;
  mime: string;
}

export interface ModelStats {
  /** Size of all model files in bytes. */
  totalBytes: number;
  triangles: number;
  vertices: number;
  meshCount: number;
  materialCount: number;
  textureCount: number;
  boundsSize: Vec3;
  extensionsUsed: string[];
}

/**
 * Places a dissection layer's model in the space of the surface model: the layer's file is scaled (uniformly),
 * rotated (Euler XYZ, degrees) and then moved by `position`.
 */
export interface LayerTransform {
  position: Vec3;
  /** Euler angles in degrees, applied in XYZ order. */
  rotation: Vec3;
  scale: number;
}

export const IDENTITY_LAYER_TRANSFORM: LayerTransform = { position: [0, 0, 0], rotation: [0, 0, 0], scale: 1 };

/**
 * A deeper dissection layer of a model: a separate model file (for example a scan of the same anatomical model
 * with its outer parts removed) shown in place of the surface model when the learner moves the dissection
 * slider. Layers are ordered from the surface inwards.
 */
export interface ModelLayer {
  id: string;
  name: string;
  format: 'glb' | 'gltf';
  entryName: string;
  assets: AssetRef[];
  stats: ModelStats;
  /** Alignment with the surface model. */
  transform: LayerTransform;
  /** Structure keys (of this layer's file) hidden in the default view. */
  hiddenMeshKeys: string[];
  /** Author-supplied display names for this layer's structures (key → name). */
  meshLabels: Record<string, string>;
}

/** Id used for the model's own (surface) layer wherever a layer id is needed. */
export const SURFACE_LAYER_ID = 'surface';
export const DEFAULT_SURFACE_LAYER_NAME = 'Surface';
/** Most dissection layers one model can have (besides its surface). */
export const MAX_LAYERS = 8;

/** The layer an annotation belongs to, as a layer id (the surface layer is SURFACE_LAYER_ID). */
export function annotationLayer(a: Pick<Annotation, 'layerId'>): string {
  return a.layerId || SURFACE_LAYER_ID;
}

export interface ModelRecord {
  id: string;
  title: string;
  description: string;
  /** Attribution / licence text for the 3D model, shown to students. */
  credit: string;
  /** True for the demonstration models shipped with the application. */
  isDemo: boolean;
  regionIds: string[];
  systemIds: string[];
  format: 'glb' | 'gltf';
  /** Name (within `assets`) of the .glb or .gltf file. */
  entryName: string;
  assets: AssetRef[];
  thumbnailAssetId: string | null;
  stats: ModelStats;
  view: ViewSettings;
  annotations: Annotation[];
  /** Optional author-supplied display names for structures (key → name). */
  meshLabels: Record<string, string>;
  /** Deeper dissection layers, from the surface inwards (optional; absent = none). */
  layers?: ModelLayer[];
  /** Name of the model's own (outermost) layer on the dissection slider. Absent = "Surface". */
  surfaceName?: string;
  createdAt: string;
  updatedAt: string;
  /** Storage revision token, changed on every save; lets a stale browser tab detect that another tab saved first. */
  rev?: string;
}

export interface Category {
  id: string;
  name: string;
}

export type CompletionRule = 'launch' | 'open-all' | 'open-all-and-annotations';

export interface PlayerFeatures {
  search: boolean;
  browseByCategory: boolean;
  annotationList: boolean;
  selfStudy: boolean;
  structureList: boolean;
  fullscreen: boolean;
}

export interface ExportConfig {
  title: string;
  description: string;
  intro: string;
  logoAssetId: string | null;
  accent: string;
  features: PlayerFeatures;
  completion: CompletionRule;
  /** Minutes of active use (summed over visits) also required for completion; 0 = no time requirement. */
  minActiveMinutes: number;
  /**
   * Quiz: how far the drawn answer areas are grown (positive) or shrunk (negative) around their edge, as a
   * percentage of each outline's size. Absent in older projects (treated as the default).
   */
  quizAllowance?: number;
  /** Ordered list of model ids chosen for export. */
  selectedModelIds: string[];
}

export interface Project {
  regions: Category[];
  systems: Category[];
  exportConfig: ExportConfig;
  /** Storage revision token (see ModelRecord.rev). */
  rev?: string;
}

export const DEFAULT_LIGHTING: LightingSettings = {
  exposure: 1,
  ambient: 0.55,
  key: 1.6,
  keyAzimuth: -35,
  keyElevation: 40,
  headlight: true,
  environment: true,
  contrast: 0,
  temperature: 0,
  tint: 0,
  saturation: 0,
  vibrance: 0,
};

export const DEFAULT_BACKGROUND: BackgroundSetting = { type: 'gradient', top: '#eef2f6', bottom: '#cfd8e2' };

export function defaultViewSettings(): ViewSettings {
  return {
    camera: null,
    background: { ...DEFAULT_BACKGROUND },
    lighting: { ...DEFAULT_LIGHTING },
    hiddenMeshKeys: [],
  };
}

export const DEFAULT_FEATURES: PlayerFeatures = {
  search: true,
  browseByCategory: true,
  annotationList: true,
  selfStudy: true,
  structureList: true,
  fullscreen: true,
};

export const DEFAULT_ACCENT = '#0b6e8a';
export const DEFAULT_MIN_ACTIVE_MINUTES = 5;
export const MAX_MIN_ACTIVE_MINUTES = 240;
export const DEFAULT_QUIZ_ALLOWANCE = 5;
export const MIN_QUIZ_ALLOWANCE = -50;
export const MAX_QUIZ_ALLOWANCE = 100;
/** Most outlines one annotation's answer area can have. */
export const MAX_REGION_OUTLINES = 6;
/** Most points kept in one drawn outline. */
export const MAX_OUTLINE_POINTS = 240;

export function defaultExportConfig(): ExportConfig {
  return {
    title: 'Anatomy 3D models',
    description: '',
    intro: '',
    logoAssetId: null,
    accent: DEFAULT_ACCENT,
    features: { ...DEFAULT_FEATURES },
    completion: 'open-all',
    minActiveMinutes: DEFAULT_MIN_ACTIVE_MINUTES,
    quizAllowance: DEFAULT_QUIZ_ALLOWANCE,
    selectedModelIds: [],
  };
}

export const DEFAULT_REGIONS: Category[] = [
  { id: 'region-head-neck', name: 'Head and neck' },
  { id: 'region-thorax', name: 'Thorax' },
  { id: 'region-abdomen', name: 'Abdomen' },
  { id: 'region-pelvis', name: 'Pelvis and perineum' },
  { id: 'region-back', name: 'Back and spine' },
  { id: 'region-upper-limb', name: 'Upper limb' },
  { id: 'region-lower-limb', name: 'Lower limb' },
];

export const DEFAULT_SYSTEMS: Category[] = [
  { id: 'system-skeletal', name: 'Skeletal' },
  { id: 'system-muscular', name: 'Muscular' },
  { id: 'system-cardiovascular', name: 'Cardiovascular' },
  { id: 'system-respiratory', name: 'Respiratory' },
  { id: 'system-digestive', name: 'Digestive' },
  { id: 'system-urinary', name: 'Urinary' },
  { id: 'system-reproductive', name: 'Reproductive' },
  { id: 'system-nervous', name: 'Nervous' },
  { id: 'system-endocrine', name: 'Endocrine' },
  { id: 'system-lymphatic', name: 'Lymphatic and immune' },
  { id: 'system-integumentary', name: 'Integumentary' },
  { id: 'system-special-senses', name: 'Special senses' },
];

/** Hard and soft limits. Soft limits warn; hard limits refuse. */
export const LIMITS = {
  /** Warn when a single model's files exceed this many bytes. */
  modelWarnBytes: 25 * 1024 * 1024,
  /** Refuse single model imports larger than this. */
  modelMaxBytes: 300 * 1024 * 1024,
  /** Warn above this triangle count (rendering may be slow on tablets). */
  trianglesWarn: 1_500_000,
  /** Warn when a package is larger than this many bytes. */
  packageWarnBytes: 150 * 1024 * 1024,
  /** Most LMSs impose their own upload limit; this is only an advisory ceiling. */
  packageMaxBytes: 1024 * 1024 * 1024,
  maxTitle: 120,
  maxDescription: 8000,
  maxAnnotationLabel: 80,
  maxAnnotationDescription: 4000,
  maxCategory: 40,
  maxCredit: 400,
  maxAnnotationsPerModel: 500,
  maxModels: 1000,
  maxLogoBytes: 1024 * 1024,
  maxCompanionFiles: 400,
  /** Maximum total size accepted when restoring a project backup. */
  maxBackupBytes: 2 * 1024 * 1024 * 1024,
} as const;

export const LMS_SUSPEND_DATA_LIMIT = 4096;
