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
  CacheFileInfo,
  ColorImageCacheFs,
  colorImageFileName,
  createColorImageCache,
  evictionTargets,
  fileNameFromUri,
  pendingCacheNames,
} from 'terraso-mobile-client/model/rawColor/colorImageCache';

describe('colorImageFileName', () => {
  it('builds a deterministic dot-separated name per kind', () => {
    const depth = {start: 0, end: 5};
    expect(colorImageFileName('site-abc', depth, 'jpeg')).toBe(
      'site-abc.0-5.main-jpeg.jpg',
    );
    expect(colorImageFileName('site-abc', depth, 'raw')).toBe(
      'site-abc.0-5.main-raw.dng',
    );
  });
});

describe('fileNameFromUri', () => {
  it('returns the last segment', () => {
    expect(fileNameFromUri('file:///a/b/c.jpg')).toBe('c.jpg');
    expect(fileNameFromUri('')).toBeNull();
  });
});

describe('pendingCacheNames', () => {
  it('collects every referenced filename across entries', () => {
    const names = pendingCacheNames([
      {files: [{uri: 'file:///d/a.jpg'}, {uri: 'file:///d/a.dng'}]},
      {files: [{uri: 'file:///d/b.jpg'}]},
    ]);
    expect(names).toEqual(new Set(['a.jpg', 'a.dng', 'b.jpg']));
  });
});

describe('evictionTargets', () => {
  const files: CacheFileInfo[] = [
    {name: 'a.jpg', mtime: 1},
    {name: 'b.jpg', mtime: 2},
    {name: 'c.jpg', mtime: 3},
  ];

  it('keeps the N newest, deletes older', () => {
    expect(evictionTargets(files, new Set(), 2)).toEqual(['a.jpg']);
  });

  it('never evicts pending files, and they do not count toward N', () => {
    // a.jpg (oldest) is pending → excluded from the scan entirely; keepN=1
    // keeps c.jpg (newest) of the rest, so only b.jpg is deleted.
    expect(evictionTargets(files, new Set(['a.jpg']), 1)).toEqual(['b.jpg']);
  });

  it('deletes nothing when under the limit', () => {
    expect(evictionTargets(files, new Set(), 10)).toEqual([]);
  });
});

// In-memory ColorImageCacheFs stub: a map of filename → mtime, plus a monotonic
// clock so copies get increasing mtimes.
const makeFs = () => {
  const dirUri = 'file:///cache/color-images/';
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
      // Model a rename: if the source lives in this dir, it's gone afterward.
      // Cross-dir sources (e.g. a tmp capture) aren't tracked here.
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

describe('createColorImageCache', () => {
  const depth = {start: 0, end: 10};

  it('uriFor builds the directory-qualified deterministic path', () => {
    const {fs} = makeFs();
    const cache = createColorImageCache(fs, 10);
    expect(cache.uriFor('s1', depth, 'jpeg')).toBe(
      'file:///cache/color-images/s1.0-10.main-jpeg.jpg',
    );
  });

  it('getLocalImage returns null until put, then the uri', async () => {
    const {fs} = makeFs();
    const cache = createColorImageCache(fs, 10);
    expect(cache.getLocalImage('s1', depth, 'jpeg')).toBeNull();

    const uri = await cache.put('s1', depth, 'jpeg', 'file:///tmp/capture.jpg');
    expect(uri).toBe('file:///cache/color-images/s1.0-10.main-jpeg.jpg');
    expect(cache.getLocalImage('s1', depth, 'jpeg')).toBe(uri);
  });

  it('put overwrites the prior file for the same identity', async () => {
    const {fs, files} = makeFs();
    const cache = createColorImageCache(fs, 10);
    await cache.put('s1', depth, 'jpeg', 'file:///tmp/a.jpg');
    await cache.put('s1', depth, 'jpeg', 'file:///tmp/b.jpg');
    expect(files.size).toBe(1);
  });

  it('consuming put uses move over copy when the fs seam provides it', async () => {
    const {fs} = makeFs();
    const copy = jest.spyOn(fs, 'copy');
    const move = jest.spyOn(fs, 'move');
    const cache = createColorImageCache(fs, 10);

    const dest = await cache.put('s1', depth, 'jpeg', 'file:///tmp/cap.jpg', {
      consume: true,
    });
    expect(move).toHaveBeenCalledWith('file:///tmp/cap.jpg', dest);
    expect(copy).not.toHaveBeenCalled();
    expect(cache.getLocalImage('s1', depth, 'jpeg')).toBe(dest);
  });

  it('consuming put falls back to copy when the fs seam has no move', async () => {
    const {fs} = makeFs();
    delete (fs as {move?: unknown}).move;
    const copy = jest.spyOn(fs, 'copy');
    const cache = createColorImageCache(fs, 10);

    await cache.put('s1', depth, 'jpeg', 'file:///tmp/cap.jpg', {
      consume: true,
    });
    expect(copy).toHaveBeenCalledWith(
      'file:///tmp/cap.jpg',
      expect.any(String),
    );
  });

  it('evict keeps the N newest non-pending files', async () => {
    const {fs, files} = makeFs();
    const cache = createColorImageCache(fs, 2);
    await cache.put('s1', {start: 0, end: 1}, 'jpeg', 'file:///tmp/1.jpg');
    await cache.put('s2', {start: 0, end: 1}, 'jpeg', 'file:///tmp/2.jpg');
    await cache.put('s3', {start: 0, end: 1}, 'jpeg', 'file:///tmp/3.jpg');

    const deleted = await cache.evict(new Set());
    // s1 is the oldest of three with keepN=2.
    expect(deleted).toEqual(['s1.0-1.main-jpeg.jpg']);
    expect(files.has('s1.0-1.main-jpeg.jpg')).toBe(false);
    expect(files.size).toBe(2);
  });

  it('evict never deletes a pending file', async () => {
    const {fs, files} = makeFs();
    const cache = createColorImageCache(fs, 1);
    await cache.put('s1', {start: 0, end: 1}, 'jpeg', 'file:///tmp/1.jpg');
    await cache.put('s2', {start: 0, end: 1}, 'jpeg', 'file:///tmp/2.jpg');

    // s1 (oldest) is pending → protected; keepN=1 keeps s2 (newest) of the
    // rest, so nothing is deleted.
    const deleted = await cache.evict(new Set(['s1.0-1.main-jpeg.jpg']));
    expect(deleted).toEqual([]);
    expect(files.size).toBe(2);
  });

  it('clear deletes every non-pending file, keeping pending ones', async () => {
    const {fs, files} = makeFs();
    const cache = createColorImageCache(fs, 10);
    await cache.put('s1', {start: 0, end: 1}, 'jpeg', 'file:///tmp/1.jpg');
    await cache.put('s2', {start: 0, end: 1}, 'jpeg', 'file:///tmp/2.jpg');
    await cache.put('s3', {start: 0, end: 1}, 'jpeg', 'file:///tmp/3.jpg');

    const deleted = await cache.clear(new Set(['s2.0-1.main-jpeg.jpg']));
    expect(deleted.sort()).toEqual([
      's1.0-1.main-jpeg.jpg',
      's3.0-1.main-jpeg.jpg',
    ]);
    expect([...files.keys()]).toEqual(['s2.0-1.main-jpeg.jpg']);
    expect(cache.count()).toBe(1);
  });
});
