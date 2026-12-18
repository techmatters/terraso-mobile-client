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

// Disk-space helpers for the colour capture flow. iOS never evicts our caches
// in time to rescue a live capture (it only purges a terminated app's caches —
// see docs/soil-image-storage-design.md §storage-pressure), so a capture onto a
// full device just fails. Two defences live here:
//   - isOutOfSpaceError: recognise a disk-full failure so the UI can show an
//     actionable message instead of a raw native error string (Phase 1).
//   - ensureCaptureSpace: a pre-capture guard — reclaim our own evictable bytes
//     and refuse early with a clear message when space is still too low, so the
//     user isn't told to compose a shot that can't be saved (Phase 2).

import {DngDecoderHybrid} from 'dng-decoder';

import {evictColorImages} from 'terraso-mobile-client/model/rawColor/colorImageStore.default';

/** User-facing copy for the out-of-space condition (shared by the live-failure
 *  alert and the pre-capture guard). Matches the screen's other hardcoded
 *  capture alerts (this experimental flow is not yet in the i18n catalog). */
export const OUT_OF_SPACE_TITLE = 'Not enough storage';
export const OUT_OF_SPACE_MESSAGE =
  'Your device is out of storage, so this photo could not be saved. ' +
  'Free up space — remove photos, unused apps, or offline data — then try again.';

/**
 * Best-effort recognition of a disk-full failure from a thrown capture/save
 * error. We only get the stringified native error, so match the usual markers
 * across iOS (POSIX ENOSPC, NSCocoa NSFileWriteOutOfSpaceError = 640) and
 * Android (IOException "No space left on device"). A false negative just means
 * the generic error is shown; a false positive is unlikely given the phrases.
 */
export const isOutOfSpaceError = (err: unknown): boolean => {
  const code =
    err instanceof Error && 'code' in err
      ? String((err as {code: unknown}).code)
      : '';
  const msg =
    `${err instanceof Error ? err.message : String(err)} ${code}`.toLowerCase();
  return (
    msg.includes('no space') ||
    msg.includes('not enough space') ||
    msg.includes('enospc') ||
    msg.includes('out of space') ||
    msg.includes('disk full') ||
    msg.includes('cocoa error 640')
  );
};

/**
 * Headroom (bytes) we want free before allowing a capture. A ProRAW cycle
 * transiently needs the DNG (~25MB) + companion JPEG (a few MB) + an ~18MB
 * render preview; the save into the protected tier is now a rename (free), so
 * ~50MB covers a cycle. We gate at 3× that for margin against bursts and other
 * apps' churn. Tunable — deliberately generous since the failure is costly.
 */
export const CAPTURE_SPACE_FLOOR_BYTES = 150 * 1024 * 1024;

/** iOS volumeAvailableCapacityForImportantUsage / Android usableSpace, in bytes
 *  — the amount the OS will actually grant an important write (includes space it
 *  can reclaim). null when the native module is unavailable (e.g. unit tests),
 *  in which case callers should skip the guard rather than block. */
export const availableImportantBytes = (): number | null => {
  try {
    const bytes = DngDecoderHybrid.availableImportantCapacity();
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
};

export type CaptureSpaceCheck = {
  /** True → enough space (or the check couldn't run, so don't block). */
  ok: boolean;
  /** Available important-usage bytes at the final check, or null if unknown. */
  availableBytes: number | null;
};

/**
 * Pure pre-capture space policy, with the capacity read and the reclaim step
 * injected (so it's testable without the native runtime). If important-usage
 * space is below the floor, reclaim and re-check; ok=false only when still short
 * after that. Never blocks when the capacity read is unavailable (null → ok).
 */
export const ensureCaptureSpaceWith = async (
  readAvailable: () => number | null,
  reclaim: () => Promise<void>,
): Promise<CaptureSpaceCheck> => {
  const before = readAvailable();
  if (before === null || before >= CAPTURE_SPACE_FLOOR_BYTES) {
    return {ok: true, availableBytes: before};
  }
  // Low — try to free our own reclaimable bytes, then look again.
  await reclaim();
  const after = readAvailable();
  return {
    ok: after === null || after >= CAPTURE_SPACE_FLOOR_BYTES,
    availableBytes: after,
  };
};

/**
 * Pre-capture space guard. If important-usage space is below the floor, reclaim
 * our own evictable (already-uploaded) images and re-check. Returns ok=false
 * only when space is still short after that — the caller then warns the user
 * before they bother composing. Never blocks when the native capacity read is
 * unavailable (returns ok=true), so the live out-of-space handling stays the
 * backstop.
 */
export const ensureCaptureSpace = (): Promise<CaptureSpaceCheck> =>
  ensureCaptureSpaceWith(availableImportantBytes, evictColorImages);
