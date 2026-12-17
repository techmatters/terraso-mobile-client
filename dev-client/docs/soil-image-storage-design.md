# Soil-colour image storage — design

Status: **design, not yet implemented.** iOS first; Android port to follow.

Covers where soil-colour capture files (DNG + companion JPEG) live on device, how
they move between "keep forever until uploaded" and "OS may reclaim", how upload
state is tracked, and how the settings UI presents it. Supersedes the current
split of an MMKV upload queue + an index-free `color-images` cache.

## Problem

- The settings "cache" only reflects `Library/Caches/color-images` (keep-last-N),
  but real disk use (~1.48 GB observed on a dev device) is in *other* cache
  subdirs that nothing bounds:
  - **`Library/Caches/soilColorCaptures`** — every shutter press stages a full-res
    DNG (~22 MB) + JPEG (~16 MB) here via `cap.save({dir})`; **never cleaned**
    (relies on lazy OS purge). The primary hog.
  - On Save the file is **copied again** into `color-images` → a duplicate.
  - dev `rawCaptureTestShare`, legacy `raw-captures/` (rawCaptureStore).
- Two overlapping concepts (upload **queue** + **cache**) and two redundant
  settings lists.
- No explicit control over what the OS may purge vs. what must survive: the sole
  copy of an un-uploaded capture, or the image an open screen is using.

## Research — what drives file location

- **No general-purpose public API** lets a third-party app list arbitrary files as
  deletable items in Settings → iPhone Storage. That feature is **HLS/AVFoundation
  only** (`AVAssetDownloadStorageManager`, WWDC17 S504) and does not apply to our
  DNG/JPEG. → We do **not** target the Settings list; it imposes no constraint on
  where we store files.
- The Files app shows **only** the `Documents` directory (coupled via Info.plist).
  We keep images **out** of `Documents` to avoid iCloud backup + cluttering the
  user's file browser.
- Apple guidance: `Library/Caches` for re-creatable content the OS may purge under
  disk pressure; `Library/Application Support` for app data the OS does **not**
  auto-purge.

→ Location is chosen purely by **purgeability + backup**.

## Goals

1. Never lose the **sole copy** of an un-uploaded capture (including offline).
2. Never evict the image an **open** color screen (or a screen below it in the
   stack) is using — **even after a background upload**.
3. Let the OS reclaim space from **uploaded, idle** images (re-downloadable from
   S3).
4. One source of truth; one settings list.
5. Delete transient files as soon as they're no longer needed — no unbounded
   staging dir, no duplicate copies.

### Non-goals

- Per-item delete inside iOS Settings (not possible for our file type).
- Files-app exposure.

## Model: two tiers by purgeability

| Tier | iOS location | OS auto-purges? | Backup | Holds |
|---|---|---|---|---|
| **Protected** | `Library/Application Support/color-images/` | No (we delete) | Excluded (`isExcludedFromBackup`) | sole copy of any **un-uploaded** capture; any image **in use** (its (site,depth) is in the protected set), even if already uploaded |
| **Evictable** | `Library/Caches/color-images/` | Yes (under pressure) | Not backed up | **uploaded**, idle images kept for convenient re-open; re-downloadable from S3 if purged; subject to keep-last-N |

Deterministic filename scheme is unchanged
(`<siteId>.<start>-<end>.<name>.<ext>`; `parseColorImageFileName` /
`colorImageFileName` already exist). The same filename is used in whichever tier
the file currently lives; "which tier" is simply "which directory it's in".

## Source of truth — single-source model

Remove the MMKV upload queue entirely. Upload state derives from:

- **file presence** in the Protected tier, plus
- the depth-record markers `colorImageJpegUploaded` / `colorImageRawUploaded`.

Definitions (per site, depth, kind):

- **pending** = a Protected file exists **and** its marker is unset.
- **uploaded** = marker set (the file may be in Evictable, purged, or still in
  Protected if currently in use).

## In-use protection — nav-state-derived protected set

A single React Navigation listener computes:

> `protectedSet` = every `(siteId, start, end)` found in the `pitProps` params of
> any color route currently in the stack: `PREVIEW_CAPTURE`,
> `SOIL_INPUT_soilColor`, `COLOR_ANALYSIS` (all carry `pitProps`).

Republished on every nav-state change. It drives both:

- (a) a file whose (site,depth) ∈ `protectedSet` is **never** purge-eligible /
  evicted, and
- (b) **demotion timing**: when a (site,depth) leaves the set, any now-uploaded
  files for it are demoted Protected → Evictable.

Notes / caveats:

- Couples the store to route **names** + the `pitProps` **param shape** — add a
  typed accessor + a dev-time assertion so a route rename fails loudly.
- `kind` (jpeg/dng) isn't in params; protect **both** kinds for an active
  (site,depth).
- **Fallback** if we prefer decoupling from nav internals: an explicit ref-count
  (each color screen `acquire`s on focus / `release`s on blur), with care at the
  capture→color handoff so there's no gap. Chosen approach is nav-derived (the id
  already lives in params → less code).

## Lifecycle / transitions

1. **Capture** (PreviewCaptureScreen): write **once** into Protected under the
   deterministic name (site/depth known from `pitProps`). No staging dir; no
   Save-time copy. The capture tmp file is disposed as today.
2. **Session open**: the file stays Protected (its (site,depth) ∈ `protectedSet`).
   Opening an already-uploaded image **promotes** it Evictable → Protected for the
   session.
3. **Upload success** (foreground or background): set the marker; **if**
   (site,depth) ∉ `protectedSet` → move Protected → Evictable (both kinds); **else
   defer** — leave it in Protected and demote later (rule 4).
4. **Leave the set** (last color route for that (site,depth) pops): demote any
   uploaded files still in Protected → Evictable.
5. **Discard / cancel** (saved = false): delete the Protected file(s) immediately.
6. **Re-open**: Protected hit → use; Evictable hit → use (promote for the
   session); miss → the Load path re-downloads from S3 into Evictable (then
   promote for the session).
7. **Delete colour** (`deleteColorImage`): delete both kinds from **both** tiers;
   clear the markers via the sync update (as today).

## Upload (replaces queue-drain)

- The uploader **scans the Protected tier** for files whose markers are unset and
  uploads them one at a time (unchanged transport: `requestSoilImageUploadUrl` +
  PUT). On success it sets the marker and demotes per rule 3.
- **Background-upload enhancement (future):** same logic, triggered without the
  settings screen open; the demotion-deferral rule (3/4) guarantees it never
  disturbs an image an open screen is using.
- **Failure handling:** transient / in-memory (no persisted queue). "pending" just
  means "marker unset"; surface the current attempt's error in the settings list /
  logs. (We lose per-entry persisted failure reasons — acceptable for the
  single-source model.)

## Eviction

- keep-last-N (**N = 50**) over the **Evictable tier only**, newest-first by mtime,
  never touching Protected.
- Run opportunistically: app start, after an upload/demotion, after settings
  "Clear".

## Settings UI

- **Single list** (the existing Cache section). Heading shows the live total:
  `Soil Images Cache (NMB)` (already done).
- Each row: `site · depth · TYPE size · uploaded|pending`.
- **Move Upload / Clear** here; **remove** the separate Queue section + its
  `DevSectionHeading`.
- "Clear" removes **Evictable (uploaded)** files only; Protected (pending / in-use)
  files are never cleared.

## Android (after iOS)

- Protected → `context.filesDir/color-images` (internal; not auto-cleared).
- Evictable → `context.cacheDir/color-images` (OS reclaims under pressure).
- Same lifecycle / markers / nav-derived protection.
- Bonus: Android natively exposes per-app **Clear cache** (cacheDir) separately
  from **Clear storage** (filesDir), so the OS-level cache clear can't touch
  un-uploaded data — symmetry iOS can't offer.

## Code-change map

**Add**

- Two-tier store (protected + evictable dirs; `promote`/`demote`; keep-last-N on
  evictable; `isExcludedFromBackup` on protected). Likely evolve
  `colorImageCache.ts` / `.default.ts` into this, or wrap it.
- Nav-derived protected-set provider (listener + published set) + a hook.
- Uploader "rescan by marker" (replaces queue-drain) in `soilImageUploader.ts`.

**Change**

- `PreviewCaptureScreen`: capture → Protected tier (drop the `soilColorCaptures`
  staging dir).
- `CombinedColorScreen` / `ColorScreen`: Save ensures the file is in Protected (no
  enqueue); measured-marker writes unchanged; pending/uploaded derived from
  markers.
- `colorImageRestore`: resolve Protected → Evictable → S3.
- `deleteColorImage`: both tiers.
- Settings: Cache section becomes the single list + Upload/Clear.

**Remove**

- `soilImageQueue.ts` / `.default.ts` (+ `useSoilImageQueue`), queue-based
  `pendingCacheNames`.
- `SoilImagesSection.tsx` + its dev heading.
- The `soilColorCaptures` staging dir.
- Legacy `rawCaptureStore` / `raw-captures/` if confirmed unused.

## Decisions

- **Backup:** exclude the Protected tier from iCloud backup. ✓
- **keep-last-N = 50** (Evictable tier). ✓
- **In-use detection:** nav-state-derived protected set (ref-count fallback). ✓
- **Failure-reason persistence** dropped with the queue. ✓ (acceptable)

## Risks

- Nav-derived protection couples to route param shapes → typed accessor + dev
  assertion.
- `Application Support` also counts toward "Documents & Data" and isn't purgeable —
  but it only holds un-uploaded + in-use files (naturally small); the uploaded bulk
  lives in purgeable `Caches`.
- Tier moves mid-session must be safe: a screen holding the old path must not read a
  file that was just demoted. Promote-on-open + deferring demotion while in the
  protected set avoids this.
