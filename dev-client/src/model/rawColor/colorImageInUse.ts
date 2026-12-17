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

// In-use protection for the two-tier soil-colour image store (see
// docs/soil-image-storage-design.md). A screen that is showing an image (the
// color screen, or one still mounted below it in the native stack) registers its
// colour identity as "in use". While in use, the image is pulled into the
// PROTECTED tier so the OS can't purge the bytes mid-session; once it's both
// uploaded AND no longer in use, it's demoted back to the EVICTABLE tier.
//
// Mount-based rather than nav-state-derived: a native stack keeps lower screens
// mounted, so "color screen or below is open" == "the hosting component is still
// mounted" — no coupling to route names / param shapes. promote/demote are cheap
// on iOS (APFS copy-on-write clones).

import {useEffect, useRef} from 'react';

import {ColorImageDepth} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {
  colorImageStore,
  evictColorImages,
} from 'terraso-mobile-client/model/rawColor/colorImageStore.default';

/** Per-kind upload markers for an identity (which kinds are on S3). */
export type UploadedKinds = {jpeg: boolean; raw: boolean};

const keyFor = (siteId: string, depth: ColorImageDepth): string =>
  `${siteId}#${depth.start}#${depth.end}`;

const inUse = new Set<string>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());

/** Whether an identity is currently held open by some mounted screen. */
export const isImageInUse = (siteId: string, depth: ColorImageDepth): boolean =>
  inUse.has(keyFor(siteId, depth));

/** Snapshot of the in-use keys (`siteId#start#end`). */
export const getInUseKeys = (): ReadonlySet<string> => inUse;

/** Subscribe to in-use set changes (e.g. to re-render a storage listing). */
export const subscribeInUse = (fn: () => void): (() => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

/** Mark an identity in use and pull both kinds into the protected tier. */
export const acquireImage = (siteId: string, depth: ColorImageDepth): void => {
  inUse.add(keyFor(siteId, depth));
  notify();
  // Fire-and-forget: a freshly-captured file is already protected (promote is a
  // no-op); a re-opened uploaded file is pulled up from the evictable tier.
  colorImageStore.promote(siteId, depth, 'jpeg').catch(() => {});
  colorImageStore.promote(siteId, depth, 'raw').catch(() => {});
};

/** Release an identity. Uploaded kinds (re-downloadable) demote back to the
 *  evictable tier so the OS can reclaim them; un-uploaded kinds stay protected. */
export const releaseImage = (
  siteId: string,
  depth: ColorImageDepth,
  uploaded: UploadedKinds,
): void => {
  inUse.delete(keyFor(siteId, depth));
  notify();
  (async () => {
    if (uploaded.jpeg) {
      await colorImageStore.demote(siteId, depth, 'jpeg').catch(() => {});
    }
    if (uploaded.raw) {
      await colorImageStore.demote(siteId, depth, 'raw').catch(() => {});
    }
  })().finally(() => evictColorImages());
};

/**
 * Hook: register (siteId, depth) as in use for as long as the component is
 * mounted and `active`. `uploaded` is read on release (latest markers) to decide
 * which kinds may demote.
 */
export const useProtectedImage = (
  siteId: string,
  depth: ColorImageDepth,
  uploaded: UploadedKinds,
  active: boolean,
): void => {
  const uploadedRef = useRef(uploaded);
  uploadedRef.current = uploaded;
  const {start, end} = depth;
  useEffect(() => {
    if (!active) {
      return;
    }
    const d = {start, end};
    acquireImage(siteId, d);
    return () => releaseImage(siteId, d, uploadedRef.current);
  }, [active, siteId, start, end]);
};
