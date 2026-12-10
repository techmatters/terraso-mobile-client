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

import {
  ColorImageCache,
  ColorImageCacheFs,
  createColorImageCache,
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
          .map(f => ({name: f.name, mtime: f.modificationTime ?? 0}))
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
