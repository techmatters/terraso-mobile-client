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

import {File} from 'expo-file-system';
import {
  Action,
  ActionCrop,
  manipulateAsync,
  SaveFormat,
} from 'expo-image-manipulator';

import {DngDecoderHybrid} from 'dng-decoder';

import {decodeBase64Jpg} from 'terraso-mobile-client/components/inputs/image/ImagePicker';
import {histogramsFromDng} from 'terraso-mobile-client/model/color/dngColorAnalysis';
import {
  DEFAULT_PALETTE_SIZE,
  histogramFromImage,
  keptAverageFromBuckets,
} from 'terraso-mobile-client/model/color/dominantHistogram';
import {photoHistogramBuckets} from 'terraso-mobile-client/model/color/photoColorAnalysis';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';

// Full-resolution region measurement. The dominant-colour reducer (and the
// editor's histogram) are only meaningful on ALL the region's pixels: any
// downsample averages neighbouring pixels, blending off-colour flecks/shadows
// into their neighbours before they can form their own bucket. So here we crop
// the region at full resolution — no analysis-time resize — for both the RAW
// and non-RAW paths. This is the pure-JS implementation; it is intentionally
// heavy (full-res jpeg decode + median-cut on the JS thread) so we can measure
// whether a native full-res path is warranted.

export type AnalysisRoi = {x: number; y: number; w: number; h: number};

export type RegionSource = {
  // The display photo (oriented). Analysis source for non-RAW captures.
  uri: string;
  width: number;
  height: number;
  // When present the region is measured from the RAW pipeline instead.
  dngUri?: string;
};

// Max edge for the RAW preview render. 4096 ≥ the app's 12 MP bayer captures,
// so in practice CIRAWFilter renders at full resolution (no downscale) and we
// analyse every raw pixel. A 48 MP ProRAW would still cap here — raise this (or
// move to a native full-res decode) if those become a target.
const RAW_FULLRES_MAX_DIM = 4096;

const cropToBase64 = async (
  uri: string,
  width: number,
  height: number,
  roi: AnalysisRoi,
  // When set, downscale the crop so its longest edge is at most this many
  // pixels — for a display thumbnail (not analysis, which wants full res).
  maxDim?: number,
): Promise<string> => {
  const cropW = Math.max(1, Math.round(roi.w * width));
  const cropH = Math.max(1, Math.round(roi.h * height));
  const crop: ActionCrop = {
    crop: {
      originX: Math.round(roi.x * width),
      originY: Math.round(roi.y * height),
      width: cropW,
      height: cropH,
    },
  };
  const actions: Action[] = [crop];
  if (maxDim && Math.max(cropW, cropH) > maxDim) {
    actions.push(
      cropW >= cropH ? {resize: {width: maxDim}} : {resize: {height: maxDim}},
    );
  }
  const out = await manipulateAsync(uri, actions, {
    base64: true,
    compress: 1.0,
    format: SaveFormat.JPEG,
  });
  if (!out.base64) {
    throw new Error('regionMeasurement: manipulateAsync returned no base64');
  }
  return out.base64;
};

// Best-effort delete of a temp file (e.g. a DNG preview PNG). renderPreview
// writes an ~18MB PNG to tmp per call and never cleans it; iOS only purges tmp
// while the app isn't running, so these must be deleted after use or they pile up
// (100+ MB in-session).
const deleteTemp = (uri: string): void => {
  try {
    const f = new File(uri);
    if (f.exists) {
      f.delete();
    }
  } catch {
    // best effort
  }
};

// Resolve a region's full-resolution analysis raster. For a DNG that's the raw
// pipeline preview (CIRAWFilter demosaic / white-balance / colour-matrix →
// sRGB) at effectively full res; otherwise the source photo itself. Returns a
// `cleanup` the caller MUST run once done cropping — it deletes the rendered DNG
// preview (a no-op for the non-DNG source photo, which the caller still needs).
const fullResSource = async (
  src: RegionSource,
): Promise<{
  uri: string;
  width: number;
  height: number;
  cleanup: () => void;
}> => {
  if (src.dngUri) {
    const preview = await DngDecoderHybrid.renderPreview(
      src.dngUri,
      RAW_FULLRES_MAX_DIM,
    );
    return {
      uri: preview.uri,
      width: preview.width,
      height: preview.height,
      cleanup: () => deleteTemp(preview.uri),
    };
  }
  return {
    uri: src.uri,
    width: src.width,
    height: src.height,
    cleanup: () => {},
  };
};

// TEMP debug timing. Remove once the full-res perf decision is made.
const roiPx = (roi: AnalysisRoi, w: number, h: number): string =>
  `${Math.round(roi.w * w)}x${Math.round(roi.h * h)}`;

// Full-resolution JPEG base64 crop of one ROI — all pixels, no analysis
// downsample. Raw pipeline for a DNG. Feeds the dominant-colour editor.
export const regionFullResCropBase64 = async (
  src: RegionSource,
  roi: AnalysisRoi,
): Promise<string> => {
  const t0 = Date.now();
  const full = await fullResSource(src);
  try {
    const t1 = Date.now();
    const b64 = await cropToBase64(full.uri, full.width, full.height, roi);
    const t2 = Date.now();
    console.log(
      `[colorPerf] editor crop: src=${full.width}x${full.height} ` +
        `(${src.dngUri ? 'RAW' : 'photo'}) render=${t1 - t0}ms ` +
        `crop(${roiPx(roi, full.width, full.height)})=${t2 - t1}ms total=${t2 - t0}ms`,
    );
    return b64;
  } finally {
    full.cleanup();
  }
};

// Base64 crops for several ROIs from ONE full-res render of the source. The
// expensive step for a DNG is the RAW preview render (fullResSource); doing it
// once and cropping each ROI from that single raster avoids re-rendering per
// region (the ROIs are fractional, so they map onto whatever dims the render
// produced — no scaling bookkeeping). `maxDim` downscales each crop to a
// display-thumbnail size. Used to restore the reference/soil thumbnails when
// re-opening a saved image.
export const regionCropsBase64 = async (
  src: RegionSource,
  rois: AnalysisRoi[],
  opts?: {maxDim?: number},
): Promise<string[]> => {
  const full = await fullResSource(src);
  try {
    return await Promise.all(
      rois.map(roi =>
        cropToBase64(full.uri, full.width, full.height, roi, opts?.maxDim),
      ),
    );
  } finally {
    full.cleanup();
  }
};

// Reduce a decoded JPEG crop to its default measured colour: median-cut palette
// → shadow-aware kept-average (the same reduction the editor applies on open).
const keptAverageFromJpeg = (base64: string): LinearRgb => {
  const d = decodeBase64Jpg(base64);
  return keptAverageFromBuckets(
    histogramFromImage({data: d.data, width: d.width, height: d.height})
      .buckets,
  );
};

// Measure reference + soil as linear sRGB from full-resolution pixels. The
// measured colour of each region is the shadow-aware kept-average of its
// median-cut palette (keptAverageFromBuckets) — matching the editor, so the
// auto result equals the editor's initial state.
//
// RAW: the NATIVE decoder (decodeDngRoiHistogram) renders each full-res ROI and
// runs the C++ median-cut — vastly faster than decoding a preview in JS and
// running quantize on the JS thread.
//
// Non-RAW: the NATIVE photo decoder (decodePhotoRoiHistogram) runs the same
// full-res C++ median-cut as the RAW path. Falls back to the pure-JS jpeg path
// (source crop → jpeg decode → median-cut) when native is unavailable (Android
// < API 28) or can't open the uri (e.g. a content:// pick).
// Single-region variant of measuredLinearFullRes. Measures ONE region so the
// pipeline can re-measure a re-cropped region without re-decoding the other.
// Same reduction (shadow-aware kept-average) and same native-first / JS-fallback
// paths as the two-region version.
export const measuredLinearRegion = async (
  src: RegionSource,
  roi: AnalysisRoi,
): Promise<LinearRgb> => {
  if (src.dngUri) {
    const [buckets] = await histogramsFromDng({
      dngUri: src.dngUri,
      rois: [roi],
      paletteSize: DEFAULT_PALETTE_SIZE,
    });
    return keptAverageFromBuckets(buckets);
  }
  const buckets = await photoHistogramBuckets({
    photoUri: src.uri,
    roi,
    width: src.width,
    height: src.height,
    paletteSize: DEFAULT_PALETTE_SIZE,
  });
  if (buckets) {
    return keptAverageFromBuckets(buckets);
  }
  const full = await fullResSource(src);
  try {
    return keptAverageFromJpeg(
      await cropToBase64(full.uri, full.width, full.height, roi),
    );
  } finally {
    full.cleanup();
  }
};

export const measuredLinearFullRes = async (
  src: RegionSource,
  referenceRoi: AnalysisRoi,
  soilRoi: AnalysisRoi,
): Promise<{reference: LinearRgb; soil: LinearRgb}> => {
  if (src.dngUri) {
    const [refBuckets, soilBuckets] = await histogramsFromDng({
      dngUri: src.dngUri,
      rois: [referenceRoi, soilRoi],
      paletteSize: DEFAULT_PALETTE_SIZE,
    });
    return {
      reference: keptAverageFromBuckets(refBuckets),
      soil: keptAverageFromBuckets(soilBuckets),
    };
  }

  // Non-RAW: try the NATIVE photo histogram (same C++ median-cut as the RAW
  // path) first, so the measurement is full-res + fast and byte-compatible with
  // the editor. Falls back to the pure-JS jpeg path when the native photo
  // decoder is unavailable (Android < API 28) or can't open the uri.
  const [refBuckets, soilBuckets] = await Promise.all([
    photoHistogramBuckets({
      photoUri: src.uri,
      roi: referenceRoi,
      width: src.width,
      height: src.height,
      paletteSize: DEFAULT_PALETTE_SIZE,
    }),
    photoHistogramBuckets({
      photoUri: src.uri,
      roi: soilRoi,
      width: src.width,
      height: src.height,
      paletteSize: DEFAULT_PALETTE_SIZE,
    }),
  ]);
  if (refBuckets && soilBuckets) {
    return {
      reference: keptAverageFromBuckets(refBuckets),
      soil: keptAverageFromBuckets(soilBuckets),
    };
  }

  const t0 = Date.now();
  const full = await fullResSource(src);
  try {
    const t1 = Date.now();
    const [refB64, soilB64] = await Promise.all([
      cropToBase64(full.uri, full.width, full.height, referenceRoi),
      cropToBase64(full.uri, full.width, full.height, soilRoi),
    ]);
    const t2 = Date.now();
    const reference = keptAverageFromJpeg(refB64);
    const soil = keptAverageFromJpeg(soilB64);
    const t3 = Date.now();
    // TEMP debug timing. Remove once the full-res perf decision is made.
    console.log(
      `[colorPerf] measure non-RAW: src=${full.width}x${full.height} ` +
        `crops ref=${roiPx(referenceRoi, full.width, full.height)} ` +
        `soil=${roiPx(soilRoi, full.width, full.height)} =${t2 - t1}ms | ` +
        `palette+avg=${t3 - t2}ms | TOTAL=${t3 - t0}ms`,
    );
    return {reference, soil};
  } finally {
    full.cleanup();
  }
};
