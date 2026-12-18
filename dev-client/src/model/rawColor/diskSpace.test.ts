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
  CAPTURE_SPACE_FLOOR_BYTES,
  ensureCaptureSpaceWith,
  isOutOfSpaceError,
} from 'terraso-mobile-client/model/rawColor/diskSpace';

const HIGH = CAPTURE_SPACE_FLOOR_BYTES * 2;
const LOW = CAPTURE_SPACE_FLOOR_BYTES - 1;

describe('isOutOfSpaceError', () => {
  it('matches the usual disk-full markers (case-insensitive)', () => {
    for (const m of [
      'No space left on device',
      'ENOSPC: no space left',
      'The operation couldn’t be completed. (Cocoa error 640.)',
      'write failed: not enough space',
      'Disk full',
    ]) {
      expect(isOutOfSpaceError(new Error(m))).toBe(true);
      expect(isOutOfSpaceError(m)).toBe(true);
    }
  });

  it('does not match unrelated errors', () => {
    expect(isOutOfSpaceError(new Error('camera disconnected'))).toBe(false);
    expect(isOutOfSpaceError('640x480 frame dropped')).toBe(false);
    expect(isOutOfSpaceError(undefined)).toBe(false);
  });
});

describe('ensureCaptureSpaceWith', () => {
  it('passes without reclaiming when space is ample', async () => {
    const reclaim = jest.fn(() => Promise.resolve());
    const res = await ensureCaptureSpaceWith(() => HIGH, reclaim);
    expect(res.ok).toBe(true);
    expect(reclaim).not.toHaveBeenCalled();
  });

  it('does not block when capacity is unreadable (null)', async () => {
    const reclaim = jest.fn(() => Promise.resolve());
    const res = await ensureCaptureSpaceWith(() => null, reclaim);
    expect(res).toEqual({ok: true, availableBytes: null});
    expect(reclaim).not.toHaveBeenCalled();
  });

  it('reclaims then passes when the recheck clears the floor', async () => {
    const reclaim = jest.fn(() => Promise.resolve());
    const read = jest
      .fn<number | null, []>()
      .mockReturnValueOnce(LOW) // before
      .mockReturnValueOnce(HIGH); // after reclaim
    const res = await ensureCaptureSpaceWith(read, reclaim);
    expect(reclaim).toHaveBeenCalledTimes(1);
    expect(res.ok).toBe(true);
  });

  it('fails when still short after reclaiming', async () => {
    const reclaim = jest.fn(() => Promise.resolve());
    const res = await ensureCaptureSpaceWith(() => LOW, reclaim);
    expect(reclaim).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ok: false, availableBytes: LOW});
  });
});
