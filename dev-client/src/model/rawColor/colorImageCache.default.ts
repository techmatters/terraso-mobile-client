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

import {requestSoilImageDownloadUrl} from 'terraso-client-shared/soilId/soilImageService';

import {
  ColorImageCache,
  ColorImageCacheFs,
  ColorImageDepth,
  ColorImageKind,
  createColorImageCache,
  parseColorImageFileName,
  pendingCacheNames,
} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {soilImageQueue} from 'terraso-mobile-client/model/rawColor/soilImageQueue.default';

// Default-wired soil-image cache for the running app. Pairs the pure
// createColorImageCache core with expo-file-system (v58 File/Directory API).
// Tests use the core directly with in-memory stubs.

const KEEP_LAST_N = 10;

/** Subdirectory under the OS cache dir holding soil-colour image files. */
const SUBDIR = 'color-images';

const cacheDir = new Directory(Paths.cache, SUBDIR);

const fs: ColorImageCacheFs = {
  dirUri: cacheDir.uri.endsWith('/') ? cacheDir.uri : `${cacheDir.uri}/`,
  ensureDir: () => {
    if (!cacheDir.exists) {
      cacheDir.create({intermediates: true, idempotent: true});
    }
  },
  exists: uri => new File(uri).exists,
  list: () =>
    cacheDir.exists
      ? cacheDir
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
  remove: async uri => {
    // File#delete is synchronous in expo-file-system v58+; wrap for the async
    // seam. Missing files are best-effort (guard existence first).
    const file = new File(uri);
    if (file.exists) {
      file.delete();
    }
  },
};

export const colorImageCache: ColorImageCache = createColorImageCache(
  fs,
  KEEP_LAST_N,
);

/**
 * Run keep-last-N eviction, protecting files the upload queue still references.
 * Call opportunistically (app start, after an upload). Swallows errors — a
 * later scan retries.
 */
export const evictColorImageCache = async (): Promise<void> => {
  try {
    await colorImageCache.evict(pendingCacheNames(soilImageQueue.list()));
  } catch (err) {
    console.warn('[colorImageCache] eviction failed', err);
  }
};

/**
 * Clear the cache of already-uploaded images: deletes every cache file that the
 * upload queue no longer references (pending / not-yet-uploaded files are kept,
 * so the sole copy of an un-uploaded capture is never lost). Returns the count
 * deleted.
 */
export const clearColorImageCache = async (): Promise<number> => {
  try {
    const deleted = await colorImageCache.clear(
      pendingCacheNames(soilImageQueue.list()),
    );
    return deleted.length;
  } catch (err) {
    console.warn('[colorImageCache] clear failed', err);
    return 0;
  }
};

/** Number of files currently in the local image cache (dev diagnostics). */
export const colorImageCacheCount = (): number => colorImageCache.count();

/** One cached file, parsed to its image identity + size — for the dev listing. */
export type ColorImageCacheEntry = {
  /** Deterministic cache filename (also the eviction/pending key). */
  name: string;
  siteId: string;
  depth: ColorImageDepth;
  kind: ColorImageKind;
  /** Bytes on disk. */
  size: number;
  /** Modification time (epoch ms) — newest first in the listing. */
  mtime: number;
};

/**
 * Full listing of the local image cache (dev diagnostics): every file on disk,
 * parsed to {site, depth, kind, size}, newest first. Files whose names don't
 * match the deterministic scheme are skipped.
 */
export const listColorImageCache = (): ColorImageCacheEntry[] =>
  colorImageCache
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
          }
        : null;
    })
    .filter((e): e is ColorImageCacheEntry => e !== null)
    .sort((a, b) => b.mtime - a.mtime);

/** Size in bytes of a file URI (0 if missing/unreadable) — dev diagnostics. */
export const fileSizeBytes = (uri: string): number => {
  try {
    const file = new File(uri);
    return file.exists ? (file.size ?? 0) : 0;
  } catch {
    return 0;
  }
};

/**
 * Delete a depth's local image entirely — any pending upload-queue entry (which
 * also deletes the file it owns) plus the cached jpeg/raw. Used when the user
 * deletes the image colour for a depth. Device-local only; the depth record's
 * fields are cleared separately via the sync update.
 */
export const deleteColorImage = async (
  siteId: string,
  depth: ColorImageDepth,
): Promise<void> => {
  try {
    const pending = soilImageQueue
      .list()
      .find(
        e =>
          e.siteId === siteId &&
          e.depth.start === depth.start &&
          e.depth.end === depth.end,
      );
    if (pending) {
      await soilImageQueue.remove(pending.id);
    }
    await colorImageCache.remove(siteId, depth);
  } catch (err) {
    console.warn('[colorImageCache] delete failed', err);
  }
};

const UPLOAD_NAME: Record<ColorImageKind, string> = {
  jpeg: 'main-jpeg',
  raw: 'main-raw',
};

/**
 * Resolve a soil image to a local file URI: the cached file if present, else —
 * when it was uploaded — a fresh download of the backend's presigned GET into
 * the deterministic cache path (§2f/§4). Returns null when no image exists at
 * that (site, depth, kind) slot on S3. Throws on a transport/permission error.
 */
export const loadColorImage = async (
  siteId: string,
  depth: ColorImageDepth,
  kind: ColorImageKind,
): Promise<string | null> => {
  const local = colorImageCache.getLocalImage(siteId, depth, kind);
  if (local) {
    return local;
  }
  const payload = await requestSoilImageDownloadUrl({
    siteId,
    depthInterval: {start: depth.start, end: depth.end},
    name: UPLOAD_NAME[kind],
  });
  if (payload.errors) {
    throw new Error(
      `requestSoilImageDownloadUrl: ${JSON.stringify(payload.errors)}`,
    );
  }
  if (!payload.downloadUrl) {
    return null;
  }
  fs.ensureDir();
  const dest = colorImageCache.uriFor(siteId, depth, kind);
  await downloadAsync(payload.downloadUrl, dest);
  return dest;
};
