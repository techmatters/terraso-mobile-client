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

// Index-free, device-local cache of soil-colour images (§2f). The files ARE
// the state — there is no MMKV index. Everything derives from the deterministic
// filename `<siteId>.<start>-<end>.<name>.<ext>` and a directory scan:
//
//   - getLocalImage(siteId, depth, kind) → uri | null   (construct + exist check)
//   - put(siteId, depth, kind, srcUri)   → copy a source file in under the
//                                           deterministic name, return its uri
//   - evict(pending)                      → keep the N newest files by mtime,
//                                           excluding those still referenced by
//                                           the pending upload queue
//
// The image is reachable from S3 only AFTER a successful upload (§2f), so a
// captured-but-not-yet-uploaded file is protected from eviction by being
// `pending`. The S3 re-download path (`loadImage`) is intentionally absent
// until the backend adds `requestSoilImageDownloadUrl`.

export type ColorImageKind = 'jpeg' | 'raw';

export type ColorImageDepth = {
  /** Depth interval start, cm (integer — assumed by the filename scheme). */
  start: number;
  /** Depth interval end, cm. */
  end: number;
};

// The S3 `name` component and the file extension per kind. `main-jpeg`/`main-raw`
// match the upload names the queue uses (soilImageUploader.uploadName), so the
// cache filename and the upload identity line up.
const KIND_NAME: Record<ColorImageKind, string> = {
  jpeg: 'main-jpeg',
  raw: 'main-raw',
};
const KIND_EXT: Record<ColorImageKind, string> = {
  jpeg: 'jpg',
  raw: 'dng',
};

/**
 * Deterministic cache filename for an image identity. Dot-separated: `.` is
 * URI-unreserved and shell-safe, and the fields (siteId / depth range / name)
 * use only hyphens + integers, so it splits cleanly. Assumes integer depths
 * (which this app uses).
 */
export const colorImageFileName = (
  siteId: string,
  depth: ColorImageDepth,
  kind: ColorImageKind,
): string =>
  `${siteId}.${depth.start}-${depth.end}.${KIND_NAME[kind]}.${KIND_EXT[kind]}`;

/** Last path segment of a file:// URI (the filename), or null if none. */
export const fileNameFromUri = (uri: string): string | null =>
  uri.split('/').pop() || null;

/**
 * Reverse of colorImageFileName: parse a cache filename back to its image
 * identity. Returns null for anything that doesn't match the scheme (siteId uses
 * only hyphens + hex, never dots, so the four dot-separated fields split
 * cleanly). Used by the dev cache listing to label each file.
 */
export const parseColorImageFileName = (
  name: string,
): {siteId: string; depth: ColorImageDepth; kind: ColorImageKind} | null => {
  const parts = name.split('.');
  if (parts.length !== 4) {
    return null;
  }
  const [siteId, range, kindName, ext] = parts;
  const dash = range.indexOf('-');
  if (!siteId || dash < 0) {
    return null;
  }
  const start = Number(range.slice(0, dash));
  const end = Number(range.slice(dash + 1));
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    return null;
  }
  const kind = (['jpeg', 'raw'] as const).find(
    k => KIND_NAME[k] === kindName && KIND_EXT[k] === ext,
  );
  return kind ? {siteId, depth: {start, end}, kind} : null;
};

/**
 * The cache filenames still referenced by pending upload-queue entries — these
 * are protected from eviction (the file may be the only copy until it uploads).
 */
export const pendingCacheNames = (
  entries: {files: {uri: string}[]}[],
): Set<string> => {
  const names = new Set<string>();
  for (const entry of entries) {
    for (const file of entry.files) {
      const name = fileNameFromUri(file.uri);
      if (name) {
        names.add(name);
      }
    }
  }
  return names;
};

/** One file in the cache directory, as the scan sees it. `size` (bytes) is
 *  optional — eviction only needs name + mtime; the dev listing uses size. */
export type CacheFileInfo = {name: string; mtime: number; size?: number};

/**
 * Keep-last-N selector: the names to delete. Pending files are excluded
 * entirely (never evicted); the rest are kept newest-first by mtime and
 * everything beyond N is returned for deletion.
 */
export const evictionTargets = (
  files: CacheFileInfo[],
  pending: ReadonlySet<string>,
  keepN: number,
): string[] =>
  files
    .filter(f => !pending.has(f.name))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(keepN)
    .map(f => f.name);

/** Injected filesystem seam — the real impl wraps expo-file-system; tests pass
 *  an in-memory stub so the cache logic runs without native deps. */
export interface ColorImageCacheFs {
  /** Absolute directory URI, trailing slash. */
  readonly dirUri: string;
  /** Create the directory if absent (idempotent). */
  ensureDir(): void;
  /** Whether a file exists at the given URI. Synchronous. */
  exists(uri: string): boolean;
  /** List the cache directory's files (name + mtime). */
  list(): CacheFileInfo[];
  /** Copy a source URI to a destination URI inside the cache. */
  copy(fromUri: string, toUri: string): Promise<void>;
  /** Move/rename a source URI to a destination inside the cache. Optional: when
   *  present, consuming puts use it instead of copy — an atomic rename when the
   *  source shares a volume with the cache dir (no byte copy, no transient
   *  doubling). When absent (e.g. test stubs) the cache falls back to copy. */
  move?(fromUri: string, toUri: string): Promise<void>;
  /** Delete a file (best-effort / idempotent). */
  remove(uri: string): Promise<void>;
}

export const createColorImageCache = (fs: ColorImageCacheFs, keepN: number) => {
  const uriForName = (name: string): string => `${fs.dirUri}${name}`;
  const uriFor = (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): string => uriForName(colorImageFileName(siteId, depth, kind));

  /** The deterministic cache URI if the file is present on disk, else null. */
  const getLocalImage = (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): string | null => {
    const uri = uriFor(siteId, depth, kind);
    return fs.exists(uri) ? uri : null;
  };

  /** Bring `srcUri` into the cache under the deterministic name (overwriting any
   *  existing file for that identity) and return the cache URI. A no-op when the
   *  source already IS the cache file. With `consume: true` the caller is handing
   *  over a disposable source it owns (a capture temp, a tier file being
   *  relocated), so we move/rename it in — atomic and free when it shares a
   *  volume — instead of copying; otherwise (and whenever the fs seam has no
   *  `move`) we copy and leave the source for the caller to clean up. */
  const put = async (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
    srcUri: string,
    opts?: {consume?: boolean},
  ): Promise<string> => {
    fs.ensureDir();
    const dest = uriFor(siteId, depth, kind);
    if (srcUri === dest) {
      return dest;
    }
    if (fs.exists(dest)) {
      await fs.remove(dest);
    }
    if (opts?.consume && fs.move) {
      await fs.move(srcUri, dest);
    } else {
      await fs.copy(srcUri, dest);
    }
    return dest;
  };

  /** Keep-last-N eviction. `pending` are filenames the upload queue still owns
   *  (never deleted). Returns the names deleted. */
  const evict = async (pending: ReadonlySet<string>): Promise<string[]> => {
    const targets = evictionTargets(fs.list(), pending, keepN);
    for (const name of targets) {
      try {
        await fs.remove(uriForName(name));
      } catch {
        // Best-effort: another scan will retry.
      }
    }
    return targets;
  };

  /** Delete every cache file EXCEPT those the upload queue still references
   *  (i.e. only already-uploaded / no-longer-pending bytes). Returns the names
   *  deleted. */
  const clear = async (pending: ReadonlySet<string>): Promise<string[]> => {
    const targets = fs
      .list()
      .map(f => f.name)
      .filter(name => !pending.has(name));
    for (const name of targets) {
      try {
        await fs.remove(uriForName(name));
      } catch {
        // Best-effort.
      }
    }
    return targets;
  };

  /** Delete both cached files (jpeg + raw) for one image identity — used when
   *  the image colour for a depth is deleted. */
  const remove = async (
    siteId: string,
    depth: ColorImageDepth,
  ): Promise<void> => {
    for (const kind of ['jpeg', 'raw'] as const) {
      const uri = uriFor(siteId, depth, kind);
      if (fs.exists(uri)) {
        try {
          await fs.remove(uri);
        } catch {
          // Best-effort.
        }
      }
    }
  };

  /** Delete a single kind's file for one image identity (used to move a file
   *  between the protected/evictable tiers). Best-effort. */
  const removeOne = async (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): Promise<void> => {
    const uri = uriFor(siteId, depth, kind);
    if (fs.exists(uri)) {
      try {
        await fs.remove(uri);
      } catch {
        // Best-effort.
      }
    }
  };

  /** Number of files currently in the cache directory. */
  const count = (): number => fs.list().length;

  /** Raw directory scan (name + mtime + size) — dev diagnostics / listing. */
  const list = (): CacheFileInfo[] => fs.list();

  return {
    uriFor,
    getLocalImage,
    put,
    evict,
    clear,
    remove,
    removeOne,
    count,
    list,
  };
};

export type ColorImageCache = ReturnType<typeof createColorImageCache>;
