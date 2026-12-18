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

import {
  ColorImageCacheFs,
  createColorImageCache,
} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {createColorImageStore} from 'terraso-mobile-client/model/rawColor/colorImageStore';

// In-memory ColorImageCacheFs stub for one directory (filename → mtime).
const makeFs = (dirUri: string) => {
  const files = new Map<string, number>();
  let clock = 0;
  const nameOf = (uri: string) => uri.slice(dirUri.length);
  const fs: ColorImageCacheFs = {
    dirUri,
    ensureDir: () => {},
    exists: uri => files.has(nameOf(uri)),
    list: () => [...files.entries()].map(([name, mtime]) => ({name, mtime})),
    copy: async (_from, toUri) => {
      files.set(nameOf(toUri), ++clock);
    },
    move: async (fromUri, toUri) => {
      files.set(nameOf(toUri), ++clock);
      // Real moves are a single cross-dir rename; the stub fs is per-directory,
      // so it can only drop the source when it lives in this same dir. The
      // store's trailing removeOne cleans up the other tier's copy.
      if (fromUri.startsWith(dirUri)) {
        files.delete(nameOf(fromUri));
      }
    },
    remove: async uri => {
      files.delete(nameOf(uri));
    },
  };
  return {fs, files};
};

const depth = {start: 0, end: 10};

const build = (evictableKeepN = 50) => {
  const prot = makeFs('file:///protected/');
  const evic = makeFs('file:///cache/');
  const store = createColorImageStore(
    createColorImageCache(prot.fs, 50),
    createColorImageCache(evic.fs, evictableKeepN),
  );
  return {store, prot, evic};
};

describe('createColorImageStore', () => {
  it('putProtected lands in the protected tier', async () => {
    const {store, prot, evic} = build();
    const uri = await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/a');
    expect(uri).toBe('file:///protected/s1.0-10.main-jpeg.jpg');
    expect(prot.files.size).toBe(1);
    expect(evic.files.size).toBe(0);
    expect(store.getLocalImage('s1', depth, 'jpeg')).toBe(uri);
  });

  it('demote moves protected → evictable; promote moves it back', async () => {
    const {store, prot, evic} = build();
    await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/a');

    const demoted = await store.demote('s1', depth, 'jpeg');
    expect(demoted).toBe('file:///cache/s1.0-10.main-jpeg.jpg');
    expect(prot.files.size).toBe(0);
    expect(evic.files.size).toBe(1);
    expect(store.getLocalImage('s1', depth, 'jpeg')).toBe(demoted);

    const promoted = await store.promote('s1', depth, 'jpeg');
    expect(promoted).toBe('file:///protected/s1.0-10.main-jpeg.jpg');
    expect(prot.files.size).toBe(1);
    expect(evic.files.size).toBe(0);
  });

  it('getLocalImage prefers the protected copy', async () => {
    const {store} = build();
    await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/a');
    await store.demote('s1', depth, 'jpeg'); // now in evictable
    await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/b'); // now in both
    expect(store.getLocalImage('s1', depth, 'jpeg')).toBe(
      'file:///protected/s1.0-10.main-jpeg.jpg',
    );
  });

  it('evictEvictable applies keep-last-N to the evictable tier only', async () => {
    const {store, prot, evic} = build(2);
    for (const d of [
      {start: 0, end: 10},
      {start: 10, end: 20},
      {start: 20, end: 30},
    ]) {
      await store.putProtected('s1', d, 'jpeg', 'file:///tmp/x');
      await store.demote('s1', d, 'jpeg');
    }
    await store.putProtected('s2', depth, 'jpeg', 'file:///tmp/y'); // stays protected

    const deleted = await store.evictEvictable();
    expect(deleted).toHaveLength(1);
    expect(evic.files.size).toBe(2); // keep-last-N = 2
    expect(prot.files.size).toBe(1); // protected untouched
  });

  it('clearEvictable deletes evictable files but keeps protected', async () => {
    const {store, prot, evic} = build();
    await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/a');
    await store.demote('s1', depth, 'jpeg'); // evictable
    await store.putProtected('s2', depth, 'jpeg', 'file:///tmp/b'); // protected

    await store.clearEvictable();
    expect(evic.files.size).toBe(0);
    expect(prot.files.size).toBe(1);
  });

  it('remove deletes both tiers for an identity', async () => {
    const {store, prot, evic} = build();
    await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/a');
    await store.demote('s1', depth, 'jpeg'); // jpeg in evictable
    await store.putProtected('s1', depth, 'raw', 'file:///tmp/a.dng'); // raw protected

    await store.remove('s1', depth);
    expect(prot.files.size).toBe(0);
    expect(evic.files.size).toBe(0);
  });

  it('list tags each file with its tier', async () => {
    const {store} = build();
    await store.putProtected('s1', depth, 'jpeg', 'file:///tmp/a');
    await store.demote('s1', depth, 'jpeg'); // evictable
    await store.putProtected('s2', depth, 'raw', 'file:///tmp/b'); // protected

    const byTier = Object.fromEntries(store.list().map(f => [f.name, f.tier]));
    expect(byTier['s1.0-10.main-jpeg.jpg']).toBe('evictable');
    expect(byTier['s2.0-10.main-raw.dng']).toBe('protected');
  });
});
