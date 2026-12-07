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

import {DngDecoderHybrid} from 'dng-decoder';

import type {FractionalRoi} from 'terraso-mobile-client/model/color/dngColorAnalysis';
import type {ColorBucket} from 'terraso-mobile-client/model/color/dominantHistogram';

// Photo (JPEG / HEIC / PNG) twin of dngColorAnalysis.histogramFromDng: the
// native full-resolution median-cut palette of one ROI, so the non-RAW
// measurement + editor reduce a region exactly like the RAW path (full palette
// → shadow-aware kept-average) instead of decoding + quantising in JS.
//
// Returns null — rather than throwing — when the native photo decoder is
// unavailable (Android < API 28, where ImageDecoder doesn't exist) or the
// decode fails (e.g. a content:// uri the native side can't open as a file), so
// callers transparently fall back to the pure-JS jpeg-js path.
//
// `roi` is fractional (0..1) in the ORIENTED display photo; width/height are
// that photo's pixel dims. The native side applies EXIF orientation, so the
// pixel ROI (fraction × dims) lands on the same region the UI drew.
export const photoHistogramBuckets = async ({
  photoUri,
  roi,
  width,
  height,
  paletteSize,
}: {
  photoUri: string;
  roi: FractionalRoi;
  width: number;
  height: number;
  paletteSize: number;
}): Promise<ColorBucket[] | null> => {
  const roiPx = {
    x: Math.round(roi.x * width),
    y: Math.round(roi.y * height),
    w: Math.max(1, Math.round(roi.w * width)),
    h: Math.max(1, Math.round(roi.h * height)),
  };
  const t0 = Date.now();
  try {
    const native = await DngDecoderHybrid.decodePhotoRoiHistogram(
      photoUri,
      roiPx,
      paletteSize,
    );
    // TEMP debug timing. Remove once the non-RAW native perf is settled.
    console.log(
      `[colorPerf] photo histogram native: src=${width}x${height} ` +
        `roi=${roiPx.w}x${roiPx.h} buckets=${native.length} ` +
        `decode+palette=${Date.now() - t0}ms`,
    );
    return native.map(b => ({
      mean: {r: b.mean.r, g: b.mean.g, b: b.mean.b},
      count: b.count,
    }));
  } catch (err) {
    console.warn(
      '[photoColorAnalysis] native photo histogram unavailable, ' +
        'falling back to JS jpeg path',
      err,
    );
    return null;
  }
};
