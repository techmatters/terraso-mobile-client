# Soil-colour image storage — design (as built)

Status: **implemented** on `feat/photo-optional-color-review` (iOS validated on
device; Android cross-platform via expo `Paths`, pending an on-device smoke test).

Covers where soil-colour capture files (DNG + companion JPEG) live on device, how
they move between "keep until uploaded" and "OS may reclaim", how upload state is
tracked, how the settings UI presents it, and how the directory is kept out of
iCloud backup. Replaced the old split of an MMKV upload queue + an index-free
`color-images` cache.

## Problem it solved

- Real disk use grew to ~1.48 GB on a dev device. The bulk was in cache subdirs
  nothing bounded — chiefly `Library/Caches/soilColorCaptures`, where every
  shutter press staged a full-res DNG (~20 MB) + JPEG (~1.5 MB) and nothing ever
  deleted them; plus a duplicate copy made in `color-images` on Save.
- Two overlapping concepts (upload **queue** + **cache**) with two redundant
  settings lists.
- No control over what the OS may purge vs. what must survive: the sole copy of
  an un-uploaded capture, or the image an open screen is using.
- Un-uploaded captures sat in a backed-up directory → a field user offline for a
  while could silently push hundreds of MB to iCloud.

## Research — what drives file location

- **No public API** lets a third-party app list arbitrary files as deletable
  items in Settings → iPhone Storage; that's **HLS/AVFoundation only**
  (`AVAssetDownloadStorageManager`, WWDC17 S504) and doesn't apply to DNG/JPEG. So
  we don't target the Settings list — it imposes no constraint on where we store
  files. (Management lives in our own dev settings screen instead.)
- expo-file-system exposes exactly two roots: `Paths.document` (**safe from OS
  deletion** — iOS `Documents`, Android `filesDir`) and `Paths.cache` (**OS may
  reclaim** — iOS `Caches`, Android `cacheDir`). There is no `Application Support`
  accessor and no backup-exclusion API.
- The only location that is **both not-OS-purged and not-backed-up** is a
  `Documents` subdir with Apple's `NSURLIsExcludedFromBackupKey` flag set (see
  Backup exclusion). `Documents` is otherwise iCloud-backed; it's **not** shown in
  the Files app because the app sets no file-sharing Info.plist keys.

→ Location = **purgeability** (Documents vs Caches) + an explicit **backup flag**.

## Goals

1. Never lose the **sole copy** of an un-uploaded capture (incl. offline).
2. Never evict the image an **open** color screen (or one below it in the native
   stack) is using — even after a background upload.
3. Let the OS reclaim space from **uploaded, idle** images (re-downloadable).
4. One source of truth; one settings list.
5. No unbounded staging dir, no duplicate copies.
6. Keep un-uploaded captures out of iCloud/Android backup.

## Model: two tiers by purgeability

| Tier | iOS / Android dir | OS auto-purges? | Backup | Holds |
|---|---|---|---|---|
| **Protected** | `Paths.document/color-images` (iOS `Documents`, Android `filesDir`) | No | **Excluded** (native flag / config plugin) | sole copy of any **un-uploaded** capture; any image **in use** by a mounted screen, even if already uploaded |
| **Evictable** | `Paths.cache/color-images` (iOS `Caches`, Android `cacheDir`) | Yes | Not backed up | **uploaded**, idle images kept for convenient re-open; re-downloadable; keep-last-N bounded |

Deterministic filename scheme unchanged: `<siteId>.<start>-<end>.<name>.<ext>`
(`colorImageFileName` / `parseColorImageFileName`). The same filename is used in
whichever tier the file lives; "which tier" = "which directory".

Core: `colorImageStore.ts` (`createColorImageStore`, composes two single-dir
`createColorImageCache` instances) + `colorImageStore.default.ts` (wiring +
helpers: `putProtectedImage`, `getLocalImage` [protected-wins], `promote`,
`demote`, `evictColorImages`, `clearUploadedImages`, `deleteColorImage`,
`loadColorImage`, `listColorImages`, `fileSizeBytes`, `deleteFileSafe`).

## Source of truth — single-source model

The MMKV upload queue is gone. Upload state derives from **file presence** +
the depth-record markers `colorImageJpegUploaded` / `colorImageRawUploaded`:

- **pending** = a local file exists and its marker is unset.
- **uploaded** = marker set (file may be in Evictable, purged, or still Protected
  if in use).

## In-use protection — mount-based (not nav-derived)

Implemented in `colorImageInUse.ts` as a **mount-based registration**, which is
simpler and more robust than the originally-planned nav-state walk (a native
stack keeps lower screens mounted, so "color screen or below is open" == "the
hosting component is mounted" — no coupling to route names/param shapes):

- `useProtectedImage(siteId, depth, uploaded, active)` — `ColorScreen` calls it
  with `active = hasSession` and `uploaded = {jpeg,raw markers}`. On
  acquire it promotes both kinds Evictable → Protected; on release (unmount /
  `active` false) it demotes the **uploaded** kinds back and runs eviction.
- Module-level in-use key set + `isImageInUse` / `getInUseKeys` /
  `subscribeInUse`; the uploader uses it to **defer demotion** of an uploaded
  image that a screen still holds.

## Lifecycle / transitions (as built)

The capture is **not committed to the store until Save** — this was changed from
the original "write once into Protected on capture" because the deterministic
filename meant a re-capture would overwrite a previously-saved image at the same
(site,depth) *before* the user decided to keep it (new image + stale metadata).

1. **Capture** (`PreviewCaptureScreen`): the shot stays in its **temp files** for
   the session (we don't `putProtected` and don't `dispose`). `photo.uri` = temp.
2. **Session** (`ColorScreen` mounted, `hasSession`): `useProtectedImage` holds
   the (site,depth) in Protected (promotes a re-opened uploaded image up).
3. **Save** (`CombinedColorScreen.onSave`): `putProtectedImage(photo.uri →
   Protected)` for each kind (commits temp/pick/committed source into the store);
   writes colour fields + ROIs + excluded means; **resets the upload markers**
   when the image is fresh (`freshPhoto`) so a re-capture over an uploaded slot
   isn't treated as already-uploaded; then deletes the fresh source copy.
4. **Discard / back** (Option B): deletes the fresh temp/pick copy
   (`freshPhoto`), leaving any previously-saved image + metadata untouched.
5. **Upload success**: set the marker; demote Protected → Evictable **unless**
   the (site,depth) is still in use (then defer).
6. **Re-open**: `getLocalImage` (Protected → Evictable) hit → use; miss → the Load
   path downloads from S3 into Evictable.
7. **Delete colour** (`deleteColorImage`): remove both kinds from both tiers;
   clear markers + fields via the sync update.

## Deterministic-filename gotchas (learned during implementation)

Because one filename is reused per (site,depth), several uri-identity assumptions
broke and were fixed:

- **Review remount**: `ColorScreen` keys `CombinedColorScreen` on a per-capture /
  per-pick **sequence** (derived from the route `photo` object identity + a pick
  counter), not the photo uri — otherwise a re-capture kept the prior image, ROI
  overlays, and thumbnails. Stale picked-session data is gated off when a fresh
  route photo is present.
- **Big image decode**: the review `<Image>` uses `cache:'reload'`, or iOS would
  serve a stale decode for the reused uri.
- **Thumbnail histogram cache** keyed on uri+ROI is cleared on review unmount so a
  save that overwrote a slot can't serve a stale histogram (a fresh capture's uri
  is a unique temp path, so live shots key apart anyway).

## Upload (replaces queue-drain)

`soilImageUploader.ts` is queue-free and **items-based**:
`runSequentialUpload(items, {onUploaded})`. The settings Upload action builds the
`UploadItem[]` from marker-unset files, and `onUploaded` sets the depth-record
markers and demotes the files if not in use. Transport unchanged
(`requestSoilImageUploadUrl` + PUT). Failures are transient/in-memory (no
persisted per-entry reason — acceptable for the single-source model). A future
background-upload trigger reuses the same path; the demotion-deferral keeps it
safe for an open image.

## Eviction + transient-cache hygiene

- keep-last-N (**N = 50**) over the **Evictable tier only**, newest-first by
  mtime, never touching Protected. Run on app start, after upload/demotion, after
  settings "Clear".
- `ImageManipulator` scratch dir (expo crop/thumbnail temps, never pruned by
  expo) is cleared on each launch (`App.tsx`).
- A **fresh pick's** `soilColorLoaded`/picker copy is deleted on save/discard
  (the removed upload queue used to do this), so picks don't accumulate.

## Backup exclusion (iCloud / Android)

Protected tier must stay out of backups (un-uploaded field captures can be large).

- **iOS**: `setExcludedFromBackup(path)` was added to the existing **`dng-decoder`
  Nitro module** (reuses its Swift/Kotlin hybrid instead of a new module). Swift
  sets `NSURLIsExcludedFromBackupKey` on the dir (excludes the whole subtree,
  including files added later). `colorImageStore.default` flags the Protected dir
  on every `ensureDir` (idempotent — covers create, recreate, and migrating
  existing installs) and once at startup. Evictable (Caches) is already excluded
  by the OS.
- **Android**: no runtime per-file backup API, so the Kotlin impl is a no-op and
  exclusion is declared at build time by the **`withColorBackupExclusion` config
  plugin** (`app.config.ts`): it writes `color_backup_rules.xml` +
  `color_data_extraction_rules.xml` (`<exclude domain="file" path="color-images"/>`)
  and points `<application>` at them.
- **Verify (iOS)**: the dir carries the
  `com.apple.metadata:com_apple_backup_excludeItem` xattr (check via `xattr -l` on
  a downloaded container). Requires `npm run prebuild` + a native build.

## Settings UI (dev-only, FF_testing)

- **Single list** (`SoilImageCacheSection`) across both tiers; the separate Queue
  section is removed.
- Heading shows **must-keep / total**: `Soil Images Cache (23MB/75MB)` — protected
  (un-uploadable-to-clear) over everything. **Upload** / **Clear** sit under the
  heading.
- Each row: `site · depth · TYPE size · uploaded|pending` (from markers).
- "Clear" removes **Evictable (uploaded)** files only.

## Android

The store is **already cross-platform** — it uses expo `Paths` (no `Platform.OS`
gates, no hardcoded iOS paths), so Protected → `filesDir`, Evictable →
`cacheDir` automatically; the `ImageManipulator` cleanup even matches expo's
Android subdir name. Only Android-specific code is the backup config plugin
above. Needs an on-device smoke test (capture via the Android RAW engine → save →
reopen → re-capture).

## Key files

- **Added**: `colorImageStore.ts`, `colorImageStore.default.ts`,
  `colorImageInUse.ts`; `setExcludedFromBackup` in `dng-decoder` (spec + Swift +
  Kotlin + regenerated glue); `withColorBackupExclusion` in `app.config.ts`.
- **Changed**: `colorImageCache.ts` (now the single-dir primitive used by the
  store; `removeOne`, `parseColorImageFileName`, size in the scan),
  `PreviewCaptureScreen` (capture → temp, commit on save), `CombinedColorScreen`
  (save/discard/delete via store, marker reset, mask memoisation, cache:'reload'),
  `ColorScreen` (mount-based protection, per-capture remount key),
  `colorImageRestore`, `ColorLanding`, `DominantColorEditor`,
  `SoilImageCacheSection`, `UserSettingsScreen`, `App.tsx`,
  `soilImageUploader.ts`.
- **Removed**: `soilImageQueue.ts` / `.default.ts` / `.test.ts`,
  `colorImageCache.default.ts`, `SoilImagesSection.tsx`, and the legacy
  `soilColorCaptures` staging path.

## Decisions / notes

- **Protected tier = `Documents`** (expo exposes no Application Support), backed by
  the native exclusion flag — equivalent to the Application-Support-plus-exclude
  the original design imagined.
- **Capture commits on Save**, not on capture (prevents clobbering a saved image).
- **In-use detection = mount-based** (the ref-count option), not nav-derived.
- **keep-last-N = 50** (Evictable).
- Failure-reason persistence dropped with the queue (acceptable).

## Risks / open items

- `Documents/color-images` counts toward "Documents & Data" but is backup-excluded
  and holds only un-uploaded + in-use files (naturally small); the uploaded bulk
  lives in purgeable `Caches`.
- Android backup exclusion + the whole flow need an on-device verification pass.
- Backup-exclusion effectiveness is verified via the xattr, not a full
  backup/restore cycle.
- The dev `[rawdbg]`/storage-report scaffolding has been removed; the permanent
  `ImageManipulator` launch-clear remains.
