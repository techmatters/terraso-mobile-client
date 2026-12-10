# Soil-color image round-trip + session restore — plan

Goal: a user captures/selects an image (DNG and/or JPEG), it uploads to S3, and
when they **leave the color screen and come back** their work is restored —
either from local state, or (if the local file was evicted) re-fetched from S3.
Plus: keep the last N images locally even after upload, and persist enough
analysis state to reconstruct the result without the image.

This doc is grounded in the current code (file paths + types below are real).

---

## 1. Current state (what exists today)

**Upload queue** — `src/model/rawColor/soilImageQueue.ts` (+ `.default.ts`), MMKV
key `colorCamera.soilImageQueue`:
```ts
type SoilImageQueueEntry = {
  id: string; siteId: string; siteName: string;
  depth: {start: number; end: number};
  files: {kind: 'raw'|'jpeg'; uri: string; contentType: string}[];
  createdAt: number;
  status: 'queued' | 'uploading' | 'failed';
  failureReason?: string;
};
```
- Dedup key = `(siteId, depth.start, depth.end)` → **only the latest is kept**;
  re-capture **deletes the prior entry's files**.
- Files live in `{cacheDirectory}/raw-captures/`.
- Upload (`soilImageUploader.ts`): per file → `requestSoilImageUploadUrl({siteId,
  depthInterval, contentType, name: 'main-raw'|'main-jpeg'})` → `{uploadUrl,
  objectKey, errors}` → `PUT` bytes to `uploadUrl`.
- **On success → `queue.remove(id)` deletes the entry AND the files.**
- **`objectKey` is returned but discarded. There is no retrieval/download path.**
- Settings trigger: `UserSettingsScreen/components/SoilImagesSection.tsx`
  (under `FF_testing`), manual **Upload / Cancel / Clear**; `runSequentialUpload()`,
  `useIsUploaderRunning()`, `useSoilImageQueue()`. No wifi/opt-in gating.
- There's already a **keep-last-N (N=10)** eviction pattern in
  `rawCaptureStore.default.ts` to mirror.

**Color-screen state** — almost entirely ephemeral React state in
`CombinedColorScreen.tsx` (`photo`, `dngUri`, `fromCamera`, `reference`, `soil`,
`overrides`, `mode`). Only the **final Munsell result** is persisted, via
`updateDepthDependentSoilData`. Relevant types:
- `CropResult` = `{photo: PhotoWithBase64 /*200px thumb*/, crop{top,left,size},
  displayRoi?{x,y,w,h} /*fractional 0..1*/}`.
- Editor (`DominantColorEditor` / `dominantHistogram.ts`): `RoiHistogram{buckets:
  ColorBucket[], preview}`, and a transient **`kept: Set<number>`** (excluded
  bucket indices). Result = `keptAverageLinear(buckets, kept)`.
- `useColorPipeline` measures `referenceLinear`, `soilLinear` (LinearRgb) and
  derives `predicted: MunsellHVC` using the selected reference card.

**Soil-data color model** (`soilDataSlice` → shared schema) — **one color slot**:
`colorHue`, `colorValue`, `colorChroma`, `colorPhotoUsed: boolean` (true=image,
false=manual), `colorPhotoLightingCondition`, `colorPhotoSoilCondition`.
Manual save sets `colorPhotoUsed:false`; image save sets `true`. **Saving either
overwrites the other** — there is no separate manual/image storage today.

**Reference card** — `referenceColorSelection.ts`, MMKV key
`colorCamera.selectedReferenceId`, `ReferenceColor{id,label,expected:LinearRgb,…}`.
Persists independently; changeable with no image present.

**Persistence** — Redux tree is persisted whole to MMKV (`persisted-redux-state`)
by `store/persistence.ts`. The rawColor stores (queue, reference, raw captures)
persist separately to MMKV via `useSyncExternalStore`.

---

## 2. Key design decisions

### 2a. Image identifier & URLs (upload + download)

The permanent, client-held **identity** of an image is just the tuple
**`(siteId, depthInterval, name)`** — `name ∈ {main-jpeg, main-raw}`, extension
follows from it. *Everything else* in the S3 object key — the bucket, the
`soil-images/…` path, the layout — is **backend-owned** and can change with no client
change. Today the key is
`terraso-local-soil-images/soil-images/<siteId>/<start>-<end>/main-jpeg-<randomGUID>.jpg`;
dropping the random GUID (§8/§11) makes it **deterministic per identity**, which is
what lets a download find what an upload wrote and makes re-capture **overwrite** the
one canonical object (matching the queue's dedup-by-`(site,depth)`).

So "prefix/postfix" is an artificial split. The real model: **the client holds the
identity tuple; the backend constructs and signs both URLs dynamically from it.** The
client therefore **stores no key or path** — it already has `siteId` + depth, and
`name` is the kind. The only durable synced bit is a per-kind **"uploaded" marker**
(`colorImageJpegUploaded` / `colorImageRawUploaded`), set on upload success, so
another device knows an image is fetchable.

Two symmetric queries — both take the identity, both return a short-lived presigned
URL the backend builds:
```
requestSoilImageUploadUrl({ siteId, depthInterval, contentType, name })    // existing
  -> { uploadUrl, … }
requestSoilImageDownloadUrl({ siteId, depthInterval, name })               // new (§8/§11)
  -> { downloadUrl, expiresAt }
```
The client never constructs an S3 URL (private objects need a signature anyway); an
S3 re-architecture only changes backend-owned path construction. Composes with
**export** (same presigned GET).

### 2b. Decouple local retention from the upload queue

Today upload success deletes the files. Change: **on success, keep the files and set
the uploaded markers**, then let a separate keep-last-N policy evict old bytes.
Three stores, by role:

1. **`soilImageQueue`** (existing, device-local) — *pending* uploads only. On
   success it no longer deletes; it sets the depth record's `colorImage*Uploaded`
   marker (§2c-A) and hands the file to the local store, then drops out of the
   **upload list** (Settings shows `status !== uploaded`).
2. **Depth record** (`DepthDependentSoilData`, synced) — holds the durable restore
   state (sample colors, ROIs, dual colors, uploaded markers). Survives eviction,
   reinstall, and cross-device (§2c-A).
3. **Local image cache** (new, device-local, **no MMKV index** — the files *are* the
   state). Capture **writes directly to the deterministic cache name**
   `<siteId>.<start>-<end>.<name>.<ext>` → `…-324b.0-5.main-jpeg.jpg`; the queue
   references that same file, so there is **no copy or rename** on save or upload. Keep
   the **last N uploaded files** (N=10): lookup = construct the path; eviction = scan
   the dir, exclude files the queue still references (pending), sort the rest by
   `modificationTime`, delete beyond N. The durable restore state on the depth record
   is untouched, so the result still shows (synced sample colors) and the image is
   re-downloadable (§2a). **Un-uploaded files are never N-evicted** — they're protected
   by the queue until uploaded, so a captured-but-not-uploaded image is never silently
   lost (§2f). A **dev/staging-only** Settings list (gated like `SoilImagesSection`
   behind `FF_testing`, **never shown in prod**) can show the cached files for
   debugging.

### 2c. Where the record lives — synced depth fields

The durable, syncable restore state is stored as **new optional fields on the existing
`DepthDependentSoilData` record** (`state.soilData.soilData[siteId].depthDependentData[]`,
keyed by `depthInterval`) — the same record that holds
`colorHue/Value/Chroma/colorPhotoUsed`, so it rides the existing Redux persistence +
server sync (cross-device + reinstall). The image file itself stays on disk (§2f). The
new synced fields are added to the backend `DepthDependentSoilData` node +
`DepthDependentSoilDataUpdateMutationInput`, mirrored in `terraso-client-shared` —
backend ships first (§8).

- `colorReferenceSample: LinearRgb?`, `colorSoilSample: LinearRgb?` — the measured
  ROI sample colors. **Source of truth for the image-derived result:** correction =
  `predict(colorReferenceSample, colorSoilSample, refCard.expected)`, so changing
  the reference card later recomputes the result with *no image present* — the
  "change ref card without an image" requirement, and it survives file eviction.
- `colorManualHue/Value/Chroma` and `colorImageHue/Value/Chroma` — all GraphQL
  `Float?`, mirroring the legacy color fields exactly: hue is the single continuous
  **0–100 encoding** (`family × 10 + substep`), **not** a string and **not** a
  family/substep pair. The dual-color storage (§2d).
- `colorReferenceRoi: Roi?`, `colorSoilRoi: Roi?` (fractional `{x,y,w,h}`) — redraw
  ROIs / re-crop.
- `colorExcludedBucketsRef: LinearRgb[]?`, `colorExcludedBucketsSoil: LinearRgb[]?`
  — the *mean colours* of the excluded buckets (content-addressed, **not indices**:
  on restore, recompute the buckets and exclude whichever recomputed bucket's mean
  is nearest each saved colour, so it survives palette-size / re-decode changes).
  This is **re-edit fidelity only** — the sample colours above are authoritative for
  the result, making this the most droppable field for v1.
- `colorImageJpegUploaded`, `colorImageRawUploaded` (`DateTime?` — the upload time) —
  "an image exists on S3" markers (§2a). **No object key stored** — the key is
  deterministic from `(siteId, depth, name)`.
- `colorReferenceCardId: string?` — provenance of the card used at capture
  (recompute still uses the *currently selected* card).
- `colorPhotoLightingCondition` / `colorPhotoSoilCondition` — the photo-conditions
  enums (already exist; shown for completeness).

The colour the rest of the app sees — the manual slot plus the **derived** manual-wins
legacy fields (§2d):

```
+------------------------------------------------+
| colorManualHue/Value/Chroma: Float?            |
+------------------------------------------------+
| colorHue/Value/Chroma: Float?   (derived)      |
| colorPhotoUsed: Boolean?        (derived)      |
+------------------------------------------------+
```

The image-measurement fields, laid out the way they appear in the capture/review UX —
reference card + upload markers on top; reference | soil in the middle (excluded buckets
→ the resulting sample colour); the corrected image colour + photo conditions at the
bottom:

```
+---------------------------------------------------------------------------------+
|                          colorReferenceCardId: string?                          |
+---------------------------------------------------------------------------------+
| colorImageJpegUploaded: DateTime?                                               |
| colorImageRawUploaded: DateTime?                                                |
+----------------------------------------+----------------------------------------+
| colorReferenceRoi: Roi?                | colorSoilRoi: Roi?                     |
+----------------------------------------+----------------------------------------+
| colorExcludedBucketsRef: LinearRgb[]?  | colorExcludedBucketsSoil: LinearRgb[]? |
+----------------------------------------+----------------------------------------+
| colorReferenceSample: LinearRgb?       | colorSoilSample: LinearRgb?            |
+----------------------------------------+----------------------------------------+
|                       colorImageHue/Value/Chroma: Float?                        |
+---------------------------------------------------------------------------------+
| colorPhotoLightingCondition: enum?                                              |
| colorPhotoSoilCondition: enum?                                                  |
+---------------------------------------------------------------------------------+
```

### 2d. Store BOTH a manual color and an image color — manual wins (Option A)

Requirement: persist a manual color **and** an image-read color simultaneously —
"none, one, or both". Add **two explicit slots** (one extra set isn't enough — when
the image is shown, the manual value would have nowhere to live):
- `colorManualHue/Value/Chroma` — the manual entry (independent of any image).
- `colorImageHue/Value/Chroma` — the image-derived color (resolved from
  `colorReferenceSample` + `colorSoilSample` + the selected card at save; stored so
  it displays without recompute and on devices that never see the image). Re-picking
  the reference card recomputes it from the samples and re-saves.

**Precedence: manual wins.** There's no "primary" flag — the legacy fields become
*derived* over the two slots:
- legacy `colorHue/Value/Chroma` = `colorManual* ?? colorImage*` (manual if present,
  else image).
- legacy `colorPhotoUsed` = `colorManual* == null && colorImage* != null` (true only
  when the shown color is the image one). This stays consistent with today's app,
  where `colorPhotoUsed` both marks the method and picks the workflow tab
  (`true → Camera`, `false → Manual`): manual present ⇒ Manual tab + manual color;
  image only ⇒ Camera tab + image color.

The backend does the resolving (a computed view, not a third stored copy).
**Old-app writes** (legacy `colorHue/Value/Chroma` + `colorPhotoUsed`) are **routed**
into `colorImage*` when `colorPhotoUsed` is true, else `colorManual*`. New-app writes
hit the explicit slots directly.

### 2e. Backward / forward compatibility

All new fields are **optional/nullable**, and the legacy `colorHue/Value/Chroma` +
`colorPhotoUsed` are always resolvable (manual-wins, §2d), so anything reading only
the legacy slot still sees a valid color + the right workflow tab.
- **Un-updated app reading new data:** reads only the legacy fields → shows the
  manual-wins color, ignores the rest. ✅
- **New app reading old data:** no sample colors / ROIs / uploaded markers → shows the
  saved color from the legacy fields; the image+ROI panel stays blank (no Load
  button, since no uploaded marker). Graceful "result-only, no session restore." ✅
- **Deploy ordering:** the backend schema must ship **before** the app writes/reads
  the new fields (GraphQL strictness), or the app must feature-detect the fields.

### 2f. Image identity, timing, and the local cache API

**Identity.** One image per `(siteId, depthInterval)`, so that pair is the join key
— the depth record and the local file store both key on it; no made-up uuid. The S3
key is deterministic (§2a), so we never store it.

**Timing (the load-bearing fact).** The image is reachable via S3 **only after a
successful upload** — upload is the manual Settings action, long after capture/save:
- capture/select → write local file + enqueue. No remote image.
- save → write restore state to the depth record (sample colors, ROIs, …). Still no
  remote image.
- upload (manual, later) → PUT to the deterministic key → on success, set
  `colorImage*Uploaded` on the depth record.
So before upload the image is **local-only**; the markers are false. ⇒ **keep-last-N
evicts only *uploaded* files**; un-uploaded files stay pinned by the queue, so the
sole copy is never auto-deleted.

**Local cache — index-free.** Device-local, **never synced** — a `file://` path is
meaningless on another device and would be clobbered on pull, so it can't live on the
synced record. No MMKV index either; the files *are* the state. Written with
deterministic names `<siteId>.<start>-<end>.<name>.<ext>` (dot-separated; `.` is
URI-unreserved and shell-safe, and splits cleanly since the UUID / depth range / name
use only hyphens — assumes **integer depths**, which this app uses). Everything
derives from disk
(+ the queue):
- `getLocalImage(siteId, depth, kind) → uri | null` — construct the deterministic
  path, check existence. Sync, no network, no list.
- `loadImage(siteId, depth, kind) → Promise<uri>` — local if present; else, if the
  depth record's uploaded marker is set, download (`requestSoilImageDownloadUrl` →
  fetch → cache under the deterministic name) and resolve; else none.
- **Eviction** = scan the dir, drop files the queue still references (pending), keep
  the N newest of the rest by `modificationTime`, delete older. Run opportunistically
  (app start / after capture). Disk is the source of truth, so OS cache eviction can't
  leave a stale index and orphans self-clean.
- Recency = capture/fetch time (mtime), not last-view. Fine in practice: viewing an
  evicted image re-downloads it → fresh file → fresh mtime, so it becomes "recent"
  again with no explicit touch.

---

## 3. Complete "restore on return" state list

Keyed by `(siteId, depthInterval)`. "Where": **D** = new field on the synced
`DepthDependentSoilData` record; **L** = device-local file store; **E** = already
exists.

| Field | Type | Where | Purpose | Survives eviction? |
|---|---|---|---|---|
| `colorHue/Value/Chroma` + `colorPhotoUsed` | Float / bool | E | legacy slot — now **derived** (manual-wins, §2d); compat anchor | ✅ |
| `colorReferenceSample` | `LinearRgb?` | D | recompute ref-corrected result for *any* card, no image | ✅ |
| `colorSoilSample` | `LinearRgb?` | D | " | ✅ |
| `colorManualHue/Value/Chroma` | `Float?` | D | manual color (independent of image) | ✅ |
| `colorImageHue/Value/Chroma` | `Float?` | D | image-derived color (also recomputable from samples) | ✅ |
| `colorReferenceRoi`, `colorSoilRoi` | `Roi?` | D | redraw ROIs / re-crop | ✅ |
| `colorExcludedBucketsRef/Soil` | `LinearRgb[]?` | D | restore editor exclusions (mean colours, nearest-match) | ✅ |
| `colorImageJpegUploaded`, `colorImageRawUploaded` | `DateTime?` | D | "image on S3" marker (key is deterministic, §2a) | ✅ |
| `colorReferenceCardId` | `string?` | D | provenance (recompute still uses *current* card) | ✅ |
| `colorPhotoLightingCondition/SoilCondition` | enum? | E | conditions selectors | ✅ |
| local image file | file on disk | L | show image without re-download; deterministic name (§2f), **no index** | ❌ (deleted on evict) |

(The selected reference card itself stays in its existing global MMKV store; we only
snapshot `colorReferenceCardId` for provenance.)

---

## 4. Restore flow (returning to the color screen)

1. Read the depth record `soilData[siteId].depthDependentData[depth]` (synced) and
   look up the local file store for `(siteId, depth)`.
2. **Result section** — if `colorReferenceSample` + `colorSoilSample` exist,
   recompute the corrected result with the **currently selected** reference card
   and render swatches + Munsell. Show the manual color (`colorManual*`) if present.
   (Works with no image file at all.) If only the legacy fields exist (old data),
   show that color and skip the panel below.
3. **Image + ROI panel**:
   - `getLocalImage` returns a file → render the image with the two ROI boxes (full
     restore; re-crop and editor available).
   - else the depth record's `colorImage*Uploaded` marker is set → render an **empty
     placeholder with a `Load` button**. Tap → `loadImage` (`requestSoilImageDownloadUrl`
     by `siteId/depth/name` → fetch to the deterministic cache path) → render as above.
   - else → blank (manual-only, or old data with no image attached).
4. **Everywhere else that would show an image** → leave blank (per the UX note).
5. **Save** stays enabled whenever there's a result (image not required).

---

## 5. Local retention & eviction

- Keep the **last N (=10) uploaded image files** globally, in the index-free local
  cache (§2f) — recency by file `modificationTime`; **un-uploaded files are protected
  by the queue** and never N-evicted.
- Eviction deletes the **image file**. The depth record keeps the sample colors +
  uploaded markers (synced), so the result persists and `Load` can re-download.
- The Settings **upload list shows only not-yet-uploaded** entries
  (`status ∈ {queued, uploading, failed}`); uploaded images are retained but
  hidden there.
- Open question: is N global, or per-site, or per-(site,depth)? (Default: global,
  like raw captures.)

---

## 5b. Cleanup & orphan handling (site deletes)

When a site is deleted — locally, or dropped by a server pull via `deleteSoilData` —
its queued uploads and cache files become orphans. Policy:

- **Stop/cancel uploads for deleted sites.** No delete-from-server for now (orphan S3
  objects are acceptable; a backend cleanup pass can come later).
- The depth-record restore fields need no cleanup — they're deleted with the site's
  soil data by `deleteSoilData`.
- A single idempotent **`reconcile(existingSiteIds)`** does the work:
  - **Upload queue:** remove entries whose `siteId` ∉ `existingSiteIds` + delete their
    files; this also stops future retries.
  - **In-flight (nice-to-have):** the uploader checks the current entry's site still
    exists before each file PUT, and skips if gone. A mid-flight PUT finishing is
    harmless — just an orphan S3 object.
  - **Cache:** largely self-heals — once a queue entry is pruned the file is no longer
    "pending", so keep-last-N ages it out; the eviction scan can also drop any file
    whose parsed `siteId` ∉ `existingSiteIds`. Proactive delete on site-delete is
    optional (frees a slot immediately; the user is fine relying on LRU).
- **Triggers** (reconcile is cheap + idempotent, so over-triggering is fine): on app
  **startup** (once site data has loaded), after a **site delete / pull-driven
  removal**, and/or **periodically**. Simplest: a small effect that reconciles
  whenever the Redux site-id set shrinks, plus a startup run.

The queue + cache are non-Redux, so `reconcile` bridges Redux → them: read the site
ids from `state.site.sites`, call `queue.reconcile(siteIds)` + the cache scan.

---

## 6. Upload initiation (now vs later)

- **Now:** unchanged — manual **Upload** button in Settings (`SoilImagesSection`).
- **Later (noted, not built):** optional **automatic** upload, **gated by (a) a
  wifi-only pref and (b) an opt-in pref**. Hook into the existing connectivity
  signal used by the sync layer; add two MMKV prefs + a trigger that calls
  `runSequentialUpload()` when online-on-wifi and opted-in. Keep the manual button
  as the always-available fallback.

---

## 7. Changes to existing code (sketch)

**Backend + shared (ships first — Option A):**
- `terraso-backend`: add the §2c-A fields to the `DepthDependentSoilData` model +
  the `DepthDependentSoilDataUpdateMutationInput`, plus the §8 download-URL query.
- `terraso-client-shared`: mirror the new fields in `soilIdTypes` + the mutation,
  and add the `requestSoilImageDownloadUrl` service call.

**Mobile:**
- `soilDataSlice` / the save path: write the new `color*` fields (incl.
  `colorManual*` / `colorImage*`) via `updateDepthDependentSoilData` — they ride the
  existing sync. The new app writes the **explicit slots only**; the backend
  *derives* legacy `colorHue/Value/Chroma` + `colorPhotoUsed` (manual-wins, §2d), so
  the app does **not** write the legacy fields directly.
- `soilImageUploader.ts`: on success, **don't delete**; set the depth record's
  `colorImage*Uploaded` marker, hand files to the local store. (Add `markUploaded`
  instead of `remove`.)
- `soilImageQueue`: add `uploaded` status (or move uploaded entries out); Settings
  list filters them out.
- New **index-free local cache** helper `colorImageCache.ts` — deterministic
  filenames from `(siteId, depth, kind)`, `getLocalImage`/`loadImage`, and a
  scan-based keep-last-N eviction (disk + queue, no MMKV index; §2f). Capture **writes
  directly to the deterministic cache name** — the queue references that same file, so
  **no copy/rename** on save or upload.
- **Dev/staging only:** a Settings cached-files list (gated behind `FF_testing` like
  `SoilImagesSection`, never in prod) for debugging the cache.
- **Cleanup** `reconcile(existingSiteIds)` (§5b): prune queue entries + cache files
  for sites that no longer exist. Wired to app startup + an effect on the Redux
  site-id set (shrink), and run inside the uploader loop's site check.
- `CombinedColorScreen.tsx`: on save, write the depth-record fields (sample colors
  from `useColorPipeline`, ROIs, excluded buckets from the editor, manual +/or image
  color, conditions). On mount, **hydrate from the depth record** (result from
  samples; image panel from `getLocalImage` / `Load`).
- `DominantColorEditor`: expose the `kept`-set (as excluded indices) to the parent
  so it can be persisted; accept an initial excluded-set to restore.
- A `Load` action that calls `requestSoilImageDownloadUrl` → fetches to cache →
  registers in the local store.

---

## 8. Backend dependencies (Option A — required, ship first)

1. **Depth-record fields** — add the §2c-A `color*` fields to `DepthDependentSoilData`
   (new nullable columns + node + update mutation input) so sample colors, ROIs, dual
   manual/image colors, excluded buckets, uploaded markers, and card id **sync and
   survive pull/reinstall**. The backbone of restore; without it those fields drop on
   pull.
2. **Legacy color = resolver + write-routing** (the only non-trivial backend logic):
   legacy `colorHue/Value/Chroma` + `colorPhotoUsed` stay in the GraphQL schema but
   become a **computed manual-wins view** over `colorManual*` / `colorImage*` (§2d) —
   no longer stored. Old-app writes to the legacy fields are **routed** into the
   `colorManual*` or `colorImage*` slot per the `colorPhotoUsed` they send.
3. **Data migration — drop / normalized** (decided):
   - For each existing row with a color, move it by the flag: `color_photo_used == true`
     → `color_image_*`, else → `color_manual_*`. New restore fields (samples, ROIs,
     uploaded markers, excluded buckets) stay null for old rows (never captured).
   - **Repoint every direct (non-GraphQL) reader** of the legacy columns — soil-ID
     algorithm, exports, reports — to the new columns or a model-level manual-wins
     property, **before dropping**. (This is the gotcha of the normalized route: the
     GraphQL resolver only covers GraphQL readers.)
   - Then **drop** `color_hue/value/chroma` + `color_photo_used` columns.
4. **Deterministic S3 key** — drop the random GUID from the upload key so it's
   `<prefix>/soil-images/<siteId>/<start>-<end>/<name>.<ext>` (§2a). Needed on the
   **upload** side (`requestSoilImageUploadUrl`) so re-upload overwrites and download
   can find the object by identity. Side effect: old GUID'd objects become orphans —
   fine, or a cleanup pass.
5. **Download URL** — a `requestSoilImageDownloadUrl({siteId, depthInterval, name})`
   query (or export URL) that builds the deterministic key + returns a short-lived
   presigned **GET** (`{downloadUrl, expiresAt}`). Without it, §4's `Load` can't work
   (local-file restore still works until evicted).

Both the fields and the migration are GraphQL-strict / schema changes, so the backend
must deploy before the app writes/reads the new fields (or the app feature-detects).
See §11 for a ready-to-hand backend task prompt.

---

## 9. Open questions / decisions for you

Resolved: **Option A** (sync the restore state via new `DepthDependentSoilData`
fields) and **dual color in the schema** (`colorManual*` + `colorImage*`; legacy
`colorHue/Value/Chroma` + `colorPhotoUsed` **derived** by the backend, manual-wins).
Remaining:

1. **Retention N & scope** — N=10 global (match raw captures), or per-site / per-depth?
2. **Retrieval ownership** — who adds `requestSoilImageDownloadUrl` on the backend,
   and is a dedicated query wanted vs leaning on export URLs?
3. **Editor-exclusion restore** — worth persisting `colorExcludedBuckets*` in v1
   (needs the image to be meaningful), or is result-from-sample-colors enough first?
4. **Record lifetime** — depth records live as long as the site (fine); confirm we
   only evict image *bytes* (keep-last-N) and never the synced fields.
5. **Scope of v1** — ship "result restores from sample colors; image shows a Load
   button" first, then add full image+ROI re-edit? (Matches the phasing below.)

---

## 10. Suggested phasing

- **P0 — backend + shared schema** (prerequisite): the §8-1 `color*` fields on
  `DepthDependentSoilData`, deployed. Nothing mobile-visible yet.
- **P1 — persist + restore the result.** On save, write sample colors + manual/image
  colors + conditions (explicit slots; backend derives the legacy slot). On return,
  rebuild the result from sample colors, incl. ref-card re-pick, with no image. Old
  data shows the legacy color and skips the image panel.
- **P2 — local retention + image/ROI restore.** Stop deleting on upload; deterministic
  filenames + index-free keep-last-N cache; Settings hides uploaded; persist ROIs +
  excluded buckets; restore the image+ROI panel from `getLocalImage`; add the §5b
  `reconcile` (startup + site-delete) for queue/cache orphans.
- **P3 — S3 round-trip.** Make the key deterministic + add the download-URL query
  (§8-4/5); set uploaded markers on upload; the `Load` button re-fetches after eviction.
- **P4 — auto-upload (optional).** Wifi + opt-in prefs gating `runSequentialUpload`.

---

## 11. Backend change prompt (terraso-backend + terraso-client-shared)

Hand this to whoever (or whatever) implements the P0 backend work. It targets the
`DepthDependentSoilData` model + its GraphQL type/mutation, with a drop/normalized
migration of the legacy color fields.

### Task

Extend `DepthDependentSoilData` to store a soil-colour measurement's full restore
state and **two independent colours** (manual + image), replacing the single
legacy colour slot with a manual-wins computed view.

### 1. New model fields (all nullable)

- Dual colour (Munsell, `Float`, hue = 0–100 `family×10+substep` encoding):
  `color_manual_hue`, `color_manual_value`, `color_manual_chroma`,
  `color_image_hue`, `color_image_value`, `color_image_chroma`.
- Measured ROI sample colours (linear sRGB, 0..1): `color_reference_sample`,
  `color_soil_sample` — each three floats (`*_r/_g/_b` columns, or a JSON `{r,g,b}`).
- ROIs (fractional 0..1): `color_reference_roi`, `color_soil_roi` — each `{x,y,w,h}`
  (JSON, or four float columns).
- Editor exclusions: `color_excluded_buckets_ref`, `color_excluded_buckets_soil` —
  JSON list of `{r,g,b}` linear-sRGB mean colours.
- Uploaded markers: `color_image_jpeg_uploaded`, `color_image_raw_uploaded`
  (`DateTime`, null until uploaded) — **no object-key column** (the key is
  deterministic, §2a). `color_reference_card_id` (`String`).

### 2. Legacy colour → resolver + write-routing

- Keep GraphQL fields `colorHue`, `colorValue`, `colorChroma`, `colorPhotoUsed` but
  make them **computed, manual-wins**:
  - `colorHue/Value/Chroma = color_manual_* ?? color_image_*`
  - `colorPhotoUsed = (color_manual_hue is null) and (color_image_hue is not null)`
  - Expose the same via a model property so ORM/direct readers can use it too.
- In the update mutation, accept the new explicit fields. Also accept the legacy
  `colorHue/Value/Chroma` + `colorPhotoUsed` inputs (old clients) and **route** them:
  `colorPhotoUsed == true` → `color_image_*`, else → `color_manual_*`.

### 3. Data migration (drop / normalized)

- For every existing row with a colour: `color_photo_used == true` → copy
  `color_hue/value/chroma` into `color_image_*`, else into `color_manual_*`.
- **Before dropping**, repoint every direct reader of the legacy columns (soil-ID
  algorithm, exports, reports, admin) to the new columns or the manual-wins property.
- Then **drop** `color_hue`, `color_value`, `color_chroma`, `color_photo_used`.

### 4. Deterministic key + retrieval query

- **Upload** (`requestSoilImageUploadUrl`): drop the random GUID so the key is
  `<prefix>/soil-images/<siteId>/<start>-<end>/<name>.<ext>` — deterministic, so a
  re-upload overwrites the one canonical object per `(site, depth, name)`.
- Add `requestSoilImageDownloadUrl(input: {siteId, depthInterval, name})` →
  `{ downloadUrl, expiresAt }`, which builds that same deterministic key and returns a
  short-lived presigned S3 **GET** (mirrors `requestSoilImageUploadUrl`;
  `name ∈ {main-raw, main-jpeg}`).

### 5. `terraso-client-shared`

- Mirror all new fields in `soilIdTypes` + the `DepthDependentSoilData` fragment and
  the update mutation input; add the `requestSoilImageDownloadUrl` service call.

### Acceptance

- Old app (legacy fields only) reads a valid colour + correct workflow tab for new
  data, and its writes land in the right slot.
- New app round-trips both colours, sample colours, ROIs, uploaded markers.
- Existing data migrates with no visible colour change; no direct reader references a
  dropped column.

---

## 12. UX: separated manual vs image entry

Replaces the old combined/workflow screens (no new flag). Tapping a depth's **soil
color** now lands on a **selector**, from which manual and image entry are distinct
paths that write distinct slots (§2d). Both can coexist; **manual wins** everywhere
except the landing.

### Screens

1. **Landing** (new entry screen). Shows the two methods *side by side* with their
   current values (e.g. `Manual 7.5YR 6/4`, `Image 6.5YR 5/4`), the note *"only the
   manual entry is used for soil identification, but having both improves our
   image-based algorithms"* (= manual-wins + image-is-supplementary), and a button per
   method. Empty method → the button reads "enter/add" with no chip. **Done** returns.
   This is the **only** place the two colours appear separately; the depth list and
   everything the soil-ID consumes show the single effective colour = `manual ?? image`.
2. **Manual** button → a **simplified** manual screen: **Delete / Save** only — no "use
   photo", no "delete data" prompt. Writes `colorManualHue/Value/Chroma` **directly**
   (not the legacy `colorHue + colorPhotoUsed` routing). Delete clears **only**
   `colorManual*`.
3. **Image** button → the bottom-sheet source picker (**Camera / Gallery / File**) →
   the capture → crop → measure pipeline (today's image path). Writes
   `colorImageHue/Value/Chroma` + the restore state (samples, ROIs, excluded buckets,
   upload markers, card id). On **Save → returns to the Landing** (for now). Delete
   clears **only** `colorImage*` (+ its restore state).

### Save → field mapping

| Action | Writes |
|---|---|
| Manual Save | `colorManualHue/Value/Chroma` (explicit slot) |
| Image Save | `colorImageHue/Value/Chroma` + `colorReference/SoilSample`, `color*Roi`, `colorExcludedBuckets*`, `colorReferenceCardId`, (markers on upload) |
| Manual Delete | `colorManual*` → null |
| Image Delete | `colorImage*` + restore fields → null |

Legacy `colorHue/Value/Chroma` + `colorPhotoUsed` are **never written by the new app**
— the backend derives them (manual-wins). The old `colorPhotoUsed`/`colorWorkflow`
tab-selection logic is **retired**.

### Decisions still open
- Image Save → Landing vs straight back (chose Landing for now).
- Whether a "clear both" affordance is ever needed (deferred).

### Phasing (maps onto §10)
- **U1** — Landing selector + simplified Manual screen writing `colorManual*`. No image
  dependency; testable against the live backend immediately.
- **U2** — Image path writes the explicit `colorImage*` + restore fields; Save → Landing.
- (Then the §10 P1/P2 restore + retention work layers on.)

---

## 13. Status / what's remaining (living checklist)

**Done (on `fix/improved-color-determination`):**
- U1 Landing + Manual screen; U2 image Save writes `colorImage*` + samples/ROIs/
  card id; `diffFields` uses value equality for the object fields.
- Editor bucket-exclusion capture (`colorExcludedBuckets*`); upload-success markers
  (`colorImage{Jpeg,Raw}Uploaded`) via the uploader's `onUploaded` seam.
- Local image cache (`colorImageCache`, index-free, deterministic names) + keep-last-N
  retention; upload keeps files (`queue.markUploaded`), eviction on app start / after upload.
- Re-open from the Landing: restore photo + reference/soil regions (thumbnails rebuilt
  from a single source render); S3 re-download (`requestSoilImageDownloadUrl` wrapper +
  `loadColorImage`) for an evicted / cross-device image.
- UX: Share as a corner icon on the image; "Load new image" button below the image;
  Settings "Soil Images Queue" + "Soil Images Cache" (clear-uploaded-only).

**Must-do before merge:**
- **Commit + push the `terraso-client-shared` `requestSoilImageDownloadUrl` wrapper and
  bump the mobile pin.** Until then mobile CI fails (the wrapper only exists in the local
  shared checkout, synced into node_modules by `sync-to-mobile`).

**Known issues / not yet built:**
- Stale upload-queue entries for sites the backend doesn't have ("Site not found" on
  upload) — only cleared manually today. Needs `reconcile(existingSiteIds)` (§5b) on app
  start / site-set change, pruning queue + cache.
- Images saved before U2 added ROI persistence restore without ROIs (re-prompt crop) —
  expected; no migration planned.

**UX decisions needing review (Option B):**
- **Photo conditions leak past "cancel".** The image review's "back = cancel" discards the
  unsaved colour/image (Option B), but the Dry/Moist + Even/Uneven selectors use the shared
  autosave `PhotoConditions` component, which dispatches `updateDepthDependentSoilData` on
  every change — so those two values persist immediately, *not* on Save, and survive a
  cancel. Deferred pending UX review. To fully honour Option B, hold the two condition
  values in local state in the review and write them in `onSave` alongside the colour
  (diverging from the shared autosave component).
- **Delete has no confirm.** Image + Manual deletes are plain inline (no ConfirmModal),
  matching §12's simplified Manual; the app norm elsewhere is a confirm. Pick one and apply
  to both.

**Deferred optimizations / cleanup:**
- Strip debug logging (`[colorPerf]`, `[photoColorAnalysis]`, …).
- Remove dead pre-Landing code (`ManualWorkflow`/`CameraWorkflow`/`SwitchWorkflowButton`/
  in-screen `ColorDisplay`).
- Auto-upload (P4): wifi + opt-in prefs gating `runSequentialUpload`.

Done since this list was first written: per-region measurement + seed-from-stored-samples
on reopen (the old "skip re-measurement" item); Option B back=cancel; per-screen deletes.
