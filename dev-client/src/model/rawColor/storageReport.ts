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

// ⚠️ TEMPORARY DEV DEBUG — PLEASE REMOVE. Logs the size of each top-level
// dir/file under the app container (Documents, Library, Caches, tmp) so we can
// see what fills iOS "Documents & Data": the soil tiers (Documents/color-images +
// Caches/color-images), system dirs (SplashBoard), picker/URL caches, and any
// orphaned capture temps in tmp. Called at startup (App.tsx) and on demand from
// the dev settings "Storage report" button.

import {Directory, File, Paths} from 'expo-file-system';

const sizeOf = (dir: Directory): number => {
  let total = 0;
  try {
    for (const e of dir.list()) {
      total += e instanceof File ? (e.size ?? 0) : sizeOf(e);
    }
  } catch {
    // unreadable — skip
  }
  return total;
};

const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)}MB`;

const report = (label: string, dir: Directory): void => {
  if (!dir.exists) {
    console.warn(`[storage-report] ${label}: (missing)`);
    return;
  }
  const entries = dir
    .list()
    .map(e => ({
      name: e.name,
      kind: e instanceof File ? 'F' : 'D',
      size: e instanceof File ? (e.size ?? 0) : sizeOf(e),
    }))
    .sort((a, b) => b.size - a.size);
  console.warn(`[storage-report] ${label} = ${mb(sizeOf(dir))} (${dir.uri})`);
  for (const e of entries) {
    console.warn(`[storage-report]   ${e.kind} ${mb(e.size)}  ${e.name}`);
  }
};

/** Log the app-container storage breakdown (dev only). */
export const logStorageReport = (): void => {
  console.warn(
    '⚠️⚠️⚠️ [storage-report] PLEASE REMOVE THIS CODE (storageReport.ts)',
  );
  // Container root = parent of Documents (and of Library, tmp).
  const docUri = Paths.document.uri.replace(/\/$/, '');
  const containerUri = docUri.slice(0, docUri.lastIndexOf('/') + 1);
  // Library = parent of Library/Caches.
  const cacheUri = Paths.cache.uri.replace(/\/$/, '');
  const libraryUri = cacheUri.slice(0, cacheUri.lastIndexOf('/') + 1);
  report('Documents', Paths.document);
  report('Library', new Directory(libraryUri));
  report('Caches', Paths.cache);
  report('tmp', new Directory(`${containerUri}tmp/`));
};
