/*
 * Copyright © 2026 Technology Matters
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as published
 * by the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU Affero General Public License for more details.
 *
 * You should have received a copy of the GNU Affero General Public License
 * along with this program. If not, see https://www.gnu.org/licenses/.
 */

import {Directory, File, Paths} from 'expo-file-system';
import {downloadAsync} from 'expo-file-system/legacy';

import {DngDecoderHybrid} from 'dng-decoder';

import {requestSoilImageDownloadUrl} from 'terraso-client-shared/soilId/soilImageService';

import {
  ColorImageCacheFs,
  ColorImageDepth,
  ColorImageKind,
  createColorImageCache,
  parseColorImageFileName,
} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {
  createColorImageStore,
  ImageTier,
} from 'terraso-mobile-client/model/rawColor/colorImageStore';

// Default-wired two-tier soil-colour image store for the running app (see
// docs/soil-image-storage-design.md). Pairs the pure createColorImageStore core
// with expo-file-system directories:
//
//   - PROTECTED → Paths.document (the OS never auto-purges it; not visible in the
//     Files app since the app sets no file-sharing Info.plist keys).
//   - EVICTABLE → Paths.cache (the OS may reclaim under disk pressure),
//     keep-last-N bounded.
//
// The PROTECTED tier is kept out of iCloud/Finder backups via the native
// NSURLIsExcludedFromBackupKey flag (DngDecoderHybrid.setExcludedFromBackup) —
// otherwise a field user with many un-uploaded captures would silently back the
// whole dir up to iCloud. The EVICTABLE tier is in Caches, already excluded by
// the OS. (Android: no runtime equivalent; handled by Auto Backup rules in the
// withColorBackupExclusion config plugin — the native call is a no-op there.)

/** Subdir name used under BOTH tier roots. */
const SUBDIR = 'color-images';

/** keep-last-N for the evictable tier (uploaded, re-downloadable images). */
const EVICTABLE_KEEP_LAST_N = 50;

/** Best-effort iCloud/Finder backup exclusion for a directory (no-op off iOS /
 *  when the native module is unavailable, e.g. unit tests). Idempotent. */
const excludeFromBackup = (uri: string): void => {
  try {
    DngDecoderHybrid.setExcludedFromBackup(uri);
  } catch {
    // native module not present (tests) — best effort
  }
};

const makeCacheFs = (
  dir: Directory,
  opts?: {excludeFromBackup?: boolean},
): ColorImageCacheFs => ({
  dirUri: dir.uri.endsWith('/') ? dir.uri : `${dir.uri}/`,
  ensureDir: () => {
    if (!dir.exists) {
      dir.create({intermediates: true, idempotent: true});
    }
    // Re-apply each time (idempotent): flags a freshly-created dir, and migrates
    // an existing dir created by an older build without the flag.
    if (opts?.excludeFromBackup) {
      excludeFromBackup(dir.uri);
    }
  },
  exists: uri => new File(uri).exists,
  list: () =>
    dir.exists
      ? dir
          .list()
          .filter((e): e is File => e instanceof File)
          .map(f => ({
            name: f.name,
            mtime: f.modificationTime ?? 0,
            size: f.size ?? 0,
          }))
      : [],
  copy: async (fromUri, toUri) => {
    await new File(fromUri).copy(new File(toUri));
  },
  move: async (fromUri, toUri) => {
    try {
      // Atomic rename — source and dest share the app-container volume, so this
      // costs no bytes and never transiently doubles storage.
      await new File(fromUri).move(new File(toUri));
    } catch {
      // Cross-volume or unsupported — fall back to copy + best-effort delete so
      // the operation still completes (just without the rename win).
      await new File(fromUri).copy(new File(toUri));
      try {
        new File(fromUri).delete();
      } catch {
        // source already gone / best effort
      }
    }
  },
  remove: async uri => {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  },
});

const protectedDir = new Directory(Paths.document, SUBDIR);
const evictableDir = new Directory(Paths.cache, SUBDIR);
const evictableFs = makeCacheFs(evictableDir);

export const colorImageStore = createColorImageStore(
  // Protected tier is never keep-last-N evicted (the store never calls its
  // evict); a large N is a safety floor if it ever were. Excluded from backup.
  createColorImageCache(
    makeCacheFs(protectedDir, {excludeFromBackup: true}),
    Number.MAX_SAFE_INTEGER,
  ),
  createColorImageCache(evictableFs, EVICTABLE_KEEP_LAST_N),
);

// Flag an already-existing protected dir at startup, so installs upgrading from a
// build without the exclusion get migrated before the first capture (ensureDir
// otherwise only runs on the next put).
if (protectedDir.exists) {
  excludeFromBackup(protectedDir.uri);
}

/** Bring a freshly-captured (or picked/downloaded) source file into the
 *  protected tier under the deterministic name. Returns the protected uri. Pass
 *  `consume: true` when the source is a disposable file the caller owns (a
 *  capture temp) so it is moved/renamed in rather than copied. */
export const putProtectedImage = (
  siteId: string,
  depth: ColorImageDepth,
  kind: ColorImageKind,
  srcUri: string,
  opts?: {consume?: boolean},
): Promise<string> =>
  colorImageStore.putProtected(siteId, depth, kind, srcUri, opts);

/**
 * Keep-last-N eviction of the evictable tier, protecting nothing extra (all
 * evictable files are uploaded + re-downloadable; in-use / un-uploaded files
 * live in the protected tier). Call opportunistically. Swallows errors.
 */
export const evictColorImages = async (): Promise<void> => {
  try {
    await colorImageStore.evictEvictable();
  } catch (err) {
    console.warn('[colorImageStore] eviction failed', err);
  }
};

/** Delete every evictable (uploaded) file; protected files are kept. Returns the
 *  count deleted. */
export const clearUploadedImages = async (): Promise<number> => {
  try {
    return (await colorImageStore.clearEvictable()).length;
  } catch (err) {
    console.warn('[colorImageStore] clear failed', err);
    return 0;
  }
};

/** Delete a depth's local image entirely — both kinds from both tiers. The
 *  depth record's fields/markers are cleared separately via the sync update. */
export const deleteColorImage = async (
  siteId: string,
  depth: ColorImageDepth,
): Promise<void> => {
  try {
    await colorImageStore.remove(siteId, depth);
  } catch (err) {
    console.warn('[colorImageStore] delete failed', err);
  }
};

/**
 * Resolve a soil image to a local file URI: the local copy (protected or
 * evictable) if present, else — when it was uploaded — a fresh download of the
 * backend's presigned GET into the evictable tier (an open session then promotes
 * it). Returns null when no image exists at that (site, depth, kind) on S3.
 * Throws on a transport/permission error.
 */
export const loadColorImage = async (
  siteId: string,
  depth: ColorImageDepth,
  kind: ColorImageKind,
): Promise<string | null> => {
  const local = colorImageStore.getLocalImage(siteId, depth, kind);
  if (local) {
    return local;
  }
  const payload = await requestSoilImageDownloadUrl({
    siteId,
    depthInterval: {start: depth.start, end: depth.end},
    name: kind === 'raw' ? 'main-raw' : 'main-jpeg',
  });
  if (payload.errors) {
    throw new Error(
      `requestSoilImageDownloadUrl: ${JSON.stringify(payload.errors)}`,
    );
  }
  if (!payload.downloadUrl) {
    return null;
  }
  evictableFs.ensureDir();
  const dest = colorImageStore.uriForEvictable(siteId, depth, kind);
  await downloadAsync(payload.downloadUrl, dest);
  return dest;
};

/** One cached file, parsed to its image identity + size + tier — for the dev
 *  settings listing. */
export type ColorImageListEntry = {
  name: string;
  siteId: string;
  depth: ColorImageDepth;
  kind: ColorImageKind;
  size: number;
  mtime: number;
  tier: ImageTier;
};

/** Full listing across both tiers, parsed + newest-first. Files whose names
 *  don't match the deterministic scheme are skipped. */
export const listColorImages = (): ColorImageListEntry[] =>
  colorImageStore
    .list()
    .map(f => {
      const parsed = parseColorImageFileName(f.name);
      return parsed
        ? {
            name: f.name,
            siteId: parsed.siteId,
            depth: parsed.depth,
            kind: parsed.kind,
            size: f.size ?? 0,
            mtime: f.mtime,
            tier: f.tier,
          }
        : null;
    })
    .filter((e): e is ColorImageListEntry => e !== null)
    .sort((a, b) => b.mtime - a.mtime);

/** Size in bytes of a file URI (0 if missing/unreadable). */
export const fileSizeBytes = (uri: string): number => {
  try {
    const file = new File(uri);
    return file.exists ? (file.size ?? 0) : 0;
  } catch {
    return 0;
  }
};

/** Best-effort delete of a file URI (e.g. an uncommitted capture's temp file). */
export const deleteFileSafe = (uri: string | undefined): void => {
  if (!uri) {
    return;
  }
  try {
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  } catch {
    // already gone / best effort
  }
};
