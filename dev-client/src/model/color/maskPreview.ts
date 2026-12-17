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

import {Buffer} from '@craftzdog/react-native-buffer';
import {encode} from 'jpeg-js';

import {
  defaultKept,
  keptFromExcludedMeans,
  maskRgba,
  type RoiHistogram,
} from 'terraso-mobile-client/model/color/dominantHistogram';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';

// jpeg-js's ENCODER references a global `Buffer` (Node), which React Native
// doesn't provide. Point it at the RN buffer polyfill the app already uses so the
// mask can be encoded from any screen (not just after the editor has mounted).
const g = globalThis as {Buffer?: unknown};
if (typeof g.Buffer === 'undefined') {
  g.Buffer = Buffer;
}

/**
 * The kept set for a histogram's default display mask: the user's saved
 * exclusions when present (matched back onto the recomputed palette), else the
 * automatic dominant-family selection. Shared by the dominant-colour editor (its
 * initial checkboxes) and the pipeline-grid thumbnail, so BOTH show the same
 * selection — provided they are given the SAME histogram (same bucket palette).
 */
export const keptForDisplay = (
  hist: RoiHistogram,
  excludedMeans?: readonly LinearRgb[],
): Set<number> =>
  excludedMeans && excludedMeans.length > 0
    ? keptFromExcludedMeans(hist.buckets, excludedMeans)
    : defaultKept(hist.buckets);

/**
 * Encode a histogram's mask preview as a base64 JPEG: every pixel whose bucket is
 * NOT in `kept` is painted white, the rest keep their display colour. This is the
 * exact image the dominant-colour editor shows in its big preview; the grid uses
 * it (unprefixed base64) for the region thumbnail, the editor wraps it in a
 * `data:` URI.
 */
export const maskedBase64 = (
  hist: RoiHistogram,
  kept: ReadonlySet<number>,
): string => {
  const {width, height} = hist.preview;
  const rgba = maskRgba(hist.preview, kept);
  const {data} = encode({data: rgba, width, height}, 85);
  return Buffer.from(data).toString('base64');
};
