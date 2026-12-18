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

// Two-tier soil-colour image store (see docs/soil-image-storage-design.md).
// Composes two single-directory caches:
//
//   - PROTECTED: the OS never auto-purges it (iOS Documents dir). Holds the sole
//     copy of an un-uploaded capture, and any image currently in use by an open
//     screen, so neither is ever lost to disk-pressure eviction.
//   - EVICTABLE: the OS may reclaim under pressure (iOS Caches dir). Holds
//     uploaded, idle images kept for convenient re-open; re-downloadable from S3
//     if purged. Bounded by keep-last-N.
//
// Files move between tiers by colour identity (siteId, depth, kind): promote
// (evictable → protected) when a screen opens the image, demote (protected →
// evictable) once it's uploaded AND no longer in use. The deterministic filename
// is identical in either tier — "which tier" is just "which directory".

import {
  ColorImageCache,
  ColorImageDepth,
  ColorImageKind,
} from 'terraso-mobile-client/model/rawColor/colorImageCache';

export type ImageTier = 'protected' | 'evictable';

/** One stored file with the tier it currently lives in. */
export type StoredImageFile = {
  name: string;
  mtime: number;
  size?: number;
  tier: ImageTier;
};

export const createColorImageStore = (
  protectedCache: ColorImageCache,
  evictableCache: ColorImageCache,
) => {
  const cacheFor = (tier: ImageTier): ColorImageCache =>
    tier === 'protected' ? protectedCache : evictableCache;

  /** Resolve a local file: PROTECTED wins (the authoritative in-use/un-uploaded
   *  copy), else EVICTABLE. Null when neither tier has it. */
  const getLocalImage = (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): string | null =>
    protectedCache.getLocalImage(siteId, depth, kind) ??
    evictableCache.getLocalImage(siteId, depth, kind);

  /** Bring a freshly-captured (or downloaded-for-editing) source file into the
   *  PROTECTED tier under the deterministic name. Returns the protected uri.
   *  Pass `consume: true` when the source is a disposable file the caller owns
   *  (a capture temp) so it is moved in rather than copied. */
  const putProtected = (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
    srcUri: string,
    opts?: {consume?: boolean},
  ): Promise<string> => protectedCache.put(siteId, depth, kind, srcUri, opts);

  // Relocate one kind between tiers. Both tier dirs live in the same app
  // container (same volume), so the consuming put renames the file across them —
  // atomic, no byte copy. The trailing removeOne is a no-op after a successful
  // rename (the source is already gone); it only does real work on the copy
  // fallback (fs seam without move, e.g. tests). No-op when the source isn't
  // present (returns the dest file if it already exists there, else null).
  const move = async (
    from: ImageTier,
    to: ImageTier,
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): Promise<string | null> => {
    const src = cacheFor(from).getLocalImage(siteId, depth, kind);
    if (!src) {
      return cacheFor(to).getLocalImage(siteId, depth, kind);
    }
    const dest = await cacheFor(to).put(siteId, depth, kind, src, {
      consume: true,
    });
    await cacheFor(from).removeOne(siteId, depth, kind);
    return dest;
  };

  /** Pull an image into PROTECTED for the duration of an open session. */
  const promote = (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): Promise<string | null> =>
    move('evictable', 'protected', siteId, depth, kind);

  /** Release an uploaded, no-longer-in-use image to the OS-evictable tier. */
  const demote = (
    siteId: string,
    depth: ColorImageDepth,
    kind: ColorImageKind,
  ): Promise<string | null> =>
    move('protected', 'evictable', siteId, depth, kind);

  /** Keep-last-N eviction over the EVICTABLE tier only (protected is never
   *  touched — it holds un-uploaded / in-use files). Returns names deleted. */
  const evictEvictable = (): Promise<string[]> =>
    evictableCache.evict(new Set());

  /** Delete every EVICTABLE file (already-uploaded / re-downloadable). Protected
   *  files are never cleared. Returns names deleted. */
  const clearEvictable = (): Promise<string[]> =>
    evictableCache.clear(new Set());

  /** Delete both kinds for an identity from BOTH tiers (image colour deleted). */
  const remove = async (
    siteId: string,
    depth: ColorImageDepth,
  ): Promise<void> => {
    await protectedCache.remove(siteId, depth);
    await evictableCache.remove(siteId, depth);
  };

  /** Full listing across both tiers, each file tagged with its tier. */
  const list = (): StoredImageFile[] => [
    ...protectedCache.list().map(f => ({...f, tier: 'protected' as const})),
    ...evictableCache.list().map(f => ({...f, tier: 'evictable' as const})),
  ];

  const count = (): number => protectedCache.count() + evictableCache.count();

  return {
    getLocalImage,
    putProtected,
    promote,
    demote,
    evictEvictable,
    clearEvictable,
    remove,
    list,
    count,
    /** Deterministic destination uri in the EVICTABLE tier (download target). */
    uriForEvictable: evictableCache.uriFor,
  };
};

export type ColorImageStore = ReturnType<typeof createColorImageStore>;
