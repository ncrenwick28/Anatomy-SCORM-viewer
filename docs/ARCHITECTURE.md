# Architecture and extension guide

## Deployment model
A **static, client-only web application**. There is no server, database or account system. The only third-party service is Wikipedia, contacted by the authoring app (never by packages) when an annotation is linked to an anatomy structure. Build once (`npm run build`) and host `dist/` on any static web server (a folder on a web host, a university web space, GitHub Pages, `npx serve dist`). It needs a modern browser with WebGL 2 and IndexedDB. Use HTTPS (or `localhost`) so the browser may grant persistent storage; it also works over plain HTTP.

The same repository builds two artefacts:

| Artefact | Entry | Output |
|---|---|---|
| Authoring application | `index.html` → `src/authoring/main.tsx` | `dist/` (ES modules; includes `dist/player/*` and `dist/lib/draco/*` as static files) |
| Student player | `src/player/main.tsx` | `public/player/player.js` (**classic IIFE script**) and `player.css` (via `vite.player.config.ts`). The exporter fetches these two files from the app's own origin and writes them into each package. |

`npm run build` builds the player first, then the app, so the exporter always finds `player/player.js`.

## Source layout

```
src/
  shared/      framework-free logic shared by everything (unit-tested)
    types.ts          data model + limits + defaults (the single source of truth)
    schema.ts         zod schemas used to validate backups on restore
    richtext.ts       safe description format → AST (no HTML ever interpreted)
    completion.ts     completion rules and the Progress structure
    progressCodec.ts  compact bit-mask encoding for cmi.suspend_data
    gltfInspect.ts    GLB/glTF header validation, dependency discovery, URI rewriting
    zip.ts            streaming ZIP read/write with zip-bomb limits (fflate)
    content.ts        PackageContent: the exporter ↔ player contract
  viewer/      Three.js viewer (no React)
    ViewerCore.ts     load, orbit, lighting, structure visibility, picking, markers, occlusion, thumbnails
    MarkerLayer.ts    DOM markers, clustering, "+n" popover
    meshKeys.ts       stable mesh identifiers and anchor ↔ world conversion
    framing.ts        camera framing maths (shared with the demo generator)
    loader.ts         GLTFLoader (+ Draco, Meshopt), BVH preparation, disposal
  storage/     ProjectStore (IndexedDB), backup/restore, importer
  export/      manifest, launch page, package builder, preflight checks, preview content
  player/      student app: Player, Gallery, ModelView, SCORM client, tracker
  authoring/   authoring app: store, pipeline (import/thumbnail/anchor checks), pages, components
  ui/          components shared by both apps (Viewport, annotation list/detail, structure panel, CSS tokens)
scripts/       demo-model generator, static package server
tests/         unit (Vitest), e2e (Playwright), fixtures
```

## Storage architecture (authoring)
IndexedDB database `anatomy-scorm-studio` with three object stores:

| Store | Key | Holds |
|---|---|---|
| `meta` | `"project"` | `Project`: region and system lists, export configuration (incl. selected model ids and their order) |
| `models` | model id | `ModelRecord`: metadata, annotations, saved view, stats, references to assets |
| `assets` | asset id | `AssetRecord`: the binary `Blob` (model files, thumbnails, logo) |

The Zustand store (`authoring/state/store.ts`) holds the working copy and writes dirty records after 450 ms (or on Ctrl+S / navigation). Every record carries a `rev` token that changes on each save; `ProjectStore.commitChanges` writes only if the stored `rev` still equals the one this tab last read (all-or-nothing). If another tab saved first, the tab enters a *conflict* state, stops saving, and offers *load the latest* or *overwrite*; a BroadcastChannel also tells other tabs immediately that something changed. Orphaned asset files (e.g. from an import interrupted by a reload) older than 10 minutes are removed at start-up, and replaced thumbnails/logos are deleted only after the record pointing at their replacement has been saved. The header shows *Saved / Saving / Unsaved changes / Save failed*; failures are retried by the user and a `beforeunload` prompt guards unsaved work. Duplicating a model shares its immutable asset files; deleting a model removes only assets nothing else references.

**Backup format** (`.zip`): `project.json` (validated with zod on restore) + `assets/<id>/<name>`. A backup is repaired and re-validated *when it is created* (`shared/repair.ts`: empty/over-long text and unusable links are fixed in the copy, never in the live project), so it is always restorable; restore applies the same repair to older files and reports what it changed. Restore verifies the ZIP signature, expansion limits, schema, file presence and sizes *before* changing anything; *replace* is a single IndexedDB transaction (all or nothing); *merge* mints fresh ids.

## Main data structures (`src/shared/types.ts`)
- **`ModelRecord`** – `id`, `title`, `description` (rich-text string), `credit`, `regionIds[]`, `systemIds[]` (many-to-many), `format`, `entryName`, `assets[]` (`AssetRef`: flat safe file names), `thumbnailAssetId`, `stats`, `view` (`ViewSettings`), `annotations[]`, `meshLabels`.
- **`ViewSettings`** – `camera` (`CameraView`: position, target, up, quaternion, zoom, fov, **aspect**), `background`, `lighting` (lights, exposure, and the optional colour adjustments `contrast`, `temperature`, `tint`, `saturation`, `vibrance`, each −100…100, applied in the model materials before tone mapping by `viewer/colorGrade.ts`), `hiddenMeshKeys[]`.
- **`Annotation`** – `label`, `description`, `category`, `link {url,title}|null`, `required`, and `anchor`.
- **`AnnotationAnchor`** – `{ meshKey, meshName, position, normal }` in the **local space of the mesh**. `meshKey` is the child-index path from the scene root ("0/3/1"; `viewer/meshKeys.ts`). Because the stored model file is shipped byte-for-byte in the package, the same keys resolve in the player. A name check and a unique-name fallback guard against re-ordered files.
- **`ExportConfig`** – title/description/intro, logo asset, accent, `features`, `completion` (`launch` | `open-all` | `open-all-and-annotations`), `selectedModelIds`.
- **`PackageContent`** (`shared/content.ts`) – what `data/content.js` assigns to `window.__ANATOMY_CONTENT__`: package metadata, used categories, and `PackageModel[]` with relative paths and the same `view` / `annotations`.
- **`Progress`** (`shared/completion.ts`) – `{ opened[], viewed{modelId: annotationId[]}, lastModelId }`.

### Default views and "same view"
A saved `CameraView` includes the `aspect` of the viewport it was saved in. When a screen is narrower, `ViewerCore.applyView` backs the camera off along the same line of sight by `savedAspect / currentAspect` (max ×3) so the same *width* of the model stays visible; target, direction, up and fov are identical. The e2e suite asserts this relationship.

### Annotation occlusion, clustering, crowding
Each frame the markers' world positions are projected. Every ≈70 ms after the camera moves, a BVH-accelerated ray is cast from the camera to each marker; if geometry is hit first the marker is *occluded*. Occluded markers are not drawn (so they never look attached to the front surface), can be shown as dashed ghosts on request, are flagged in the list, and selecting one turns the camera to its surface normal. Markers within 20 px merge into a "+n" badge that opens a keyboard-navigable list; the selected marker is never merged. Only numbers sit on the model; the label appears for the selected marker or on hover/focus.

## SCORM runtime (`src/player/`)
`scorm12.ts` – API discovery (this window → parents → opener), a defensive client wrapper (every call try/caught, errors read via `LMSGetLastError`), session-time formatting. `tracker.ts` – modes `lms | browse | standalone`, health `ok | degraded`, debounced saves, immediate completion commit, retry timer, idempotent `terminate()`. `useTracker.ts` exposes state to React. The UI (`StatusBar.tsx`) only claims LMS tracking when `mode === 'lms' && health === 'ok'`.

## Student quiz (`src/shared/quiz.ts`, `src/player/Quiz.tsx`)
The "Quiz" tab (the `selfStudy` feature flag, kept under that name so old projects and backups still load) asks the learner to click on a named structure. `useQuiz` is a small state machine (`intro → asking → feedback → results`); while a question is open the viewer is given **no annotations** (nothing gives the answer away) and is put in pick mode. A click is turned into an anchor (`mesh key + local position`) and judged by `judgePick`: right if the nearest annotation on the clicked mesh is the target. Feedback draws only the answer's marker and turns the camera to it. The results screen shows the score, offers "retry the ones I missed", and a recap filterable by right / wrong-or-skipped; selecting a recap row shows that structure on the model. The logic in `quiz.ts` is pure and unit-tested; the whole journey is covered by the exported-package e2e test. The quiz does not change completion and is not sent to the LMS.

**Drawn answer areas** (`src/shared/region.ts`, `ViewerCore.outlineFromClientPoints / regionContainsPoint / setRegionOverlay`). After placing a marker the author is asked to drag a loop around the structure. The loop is stored on the annotation (`region.outlines[]`) as the camera's eye and axes in the model's own space plus the loop in perspective-projected coordinates, and the mesh keys hidden at the time. A quiz click counts for an annotation with an area when, projected from that eye, it falls inside an outline (grown or shrunk by the export setting `quizAllowance`, a percentage of the outline's size, default +5) and a ray from the eye reaches it unobstructed, so the far side of the model never counts. Each outline also stores the camera view it was drawn from, and the annotation stores its own quiz view (`quizView`), captured when the marker is placed (before the author zooms in to draw) and replaceable with the current camera from the editor's “Quiz view” section; `quizOutline()` picks `quizView` and falls back to the first outline's view for older annotations. While a question about that structure is open (asking and feedback), the player moves to that view, hides the structures that were hidden when it was drawn, and locks the camera (`ViewerCore.setCameraLocked`: no mouse, touch, keyboard or view buttons; full screen stays). The previous visibility is restored afterwards, and the recap shows the structure from the same view. After an answer (and in the recap) the area is revealed as a filled highlight (`src/viewer/regionFill.ts`): the meshes shown at drawing time are drawn again with a shader that keeps fragments inside the outline and visible from its eye (tested against a depth map rendered once from that eye), with an anti-aliased bright rim, an inner glow and a short fade-in. The editor keeps the line outline. An answer area can have several outlines (a union, e.g. left and right pectoralis major): further areas are drawn with the camera locked to the first area's view, and they copy its view and hidden structures, so the quiz's single locked view shows every area. Annotations without an area keep the nearest-marker rule. The outline is drawn on the surface by ray-casting points along the loop, shown for the selected annotation in the editor and for the answer in quiz feedback, and is left out of thumbnails. Face indices are deliberately not stored, so the area does not depend on the BVH's triangle order.

## Anatomy database and Wikipedia (`src/shared/anatomy/`, `src/authoring/anatomy/`)
- `scripts/build-anatomy-index.py` turns `data/anatomy/anatomy.sqlite.gz` (FMA/Uberon/Wikidata, from the anatomy-meta-app project) into `public/anatomy/anatomy-names.v1.json.gz`: structures sorted by prominence plus synonyms, Latin names and abbreviations. No Wikipedia text.
- `shared/anatomy/names.ts` (`AnatomyIndex`): word-prefix autocomplete over a sorted word list (binary search on the longest typed word), and exact part-name matching ported from `anatomy_db.py` (side words and exporter noise removed, abbreviations expanded; 1.0 exact, 0.99 synonym, 0.97 abbreviation, 0.94 expanded). Fuzzy matches are deliberately not offered.
- `shared/anatomy/wikipedia.ts`: REST `page/summary` for text and revision, action-API `imageinfo` for the image's licence and author, and `action=parse` of the lead section for the info box's "Details" rows (`parseInfoboxFacts`; identifiers, images and reference marks dropped, stored as `wiki.facts`); only free licences on Commons; temporary failures retried with backoff, missing articles reported as such.
- `authoring/anatomy/enrich.ts`: runs after the link is saved; per-browser cache in its own IndexedDB database `anatomy-wiki-cache` (by structure id, revision checked after 30 days, "no article" remembered); the image becomes a project asset; the annotation is patched only if it is still linked to the same structure.
- Data: `Annotation.structure` (`AnatomyStructureRef`) and `Annotation.wiki` (`WikiReference`, with `image.assetId`). Both optional, so older projects and backups load unchanged. `modelAssetIds()` includes annotation images wherever assets are kept, backed up, merged or deleted. The exporter copies images to `images/<model>/` and sets `image.src`; the preview uses `asset:<id>`.

## Extending
- **New student feature flag:** add it to `PlayerFeatures` and `DEFAULT_FEATURES` (`types.ts`), the zod schema (`schema.ts`), the checkbox list in `ExportPage.tsx`, and read it in `player/ModelView.tsx` / `Gallery.tsx`.
- **New completion rule:** add it to `CompletionRule`, `computeCompletion` and `COMPLETION_RULE_LABELS` (`completion.ts`), the zod enum, and unit-test it.
- **SCORM 2004:** write a manifest generator beside `export/manifest.ts`, an API client beside `scorm12.ts` (`API_1484_11`, ISO-8601 durations, `cmi.completion_status`), and pick the client in `tracker.ts` `start()`.
- **Another import format:** convert to glTF in `storage/importer.ts` (output a GLB blob and treat it like an upload) so the rest of the pipeline is unchanged.
- **Schema changes:** bump `SCHEMA_VERSION`, add a migration in `parseBackup` (`storage/backup.ts`) and keep reading older versions.
- **Debug hooks:** both apps expose `window.__ANATOMY_DEBUG__` (read-only state: camera, marker states, tracker) for automated tests and support.
