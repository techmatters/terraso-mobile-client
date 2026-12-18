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
import {ActionCrop, manipulateAsync, SaveFormat} from 'expo-image-manipulator';

import {DngDecoderHybrid} from 'dng-decoder';

import {
  measuredLinearFromJpegCrop,
  predictColorFromLinear,
} from 'terraso-mobile-client/model/color/colorDetection';
import type {ColorBucket} from 'terraso-mobile-client/model/color/dominantHistogram';
import {ColorResult} from 'terraso-mobile-client/model/color/types';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';

export type DngMeasurementArgs = {
  dngUri: string;
  referenceRoi: FractionalRoi;
  soilRoi: FractionalRoi;
};

/** Fractional rect (0..1) of a crop within the display photo. */
export type FractionalRoi = {x: number; y: number; w: number; h: number};

// Max edge of the throwaway grayscale decode we use only to read the
// CIRAWFilter source dimensions. Tiny — we discard the pixels; we just need
// sourceWidth/sourceHeight.
const DIMS_PROBE_MAX_DIM = 64;

// Map a fractional ROI (0..1 in the upright/portrait display frame) to the
// pixel coords decodeDngRois expects — i.e. CIRAWFilter's oriented output
// space (sourceWidth × sourceHeight from readPreviewGrayscale/Rgb), which the
// native side forces to portrait. The short side is the display width, the
// long side the display height. NOTE: assumes a portrait-aspect capture (how
// the app's own captures and iPhone/Pixel DNGs come through); a landscape
// loaded DNG would need its orientation reflected here.
const roiToSensorPixels = (
  roi: FractionalRoi,
  width: number,
  height: number,
) => {
  const effW = Math.min(width, height);
  const effH = Math.max(width, height);
  return {
    x: Math.round(roi.x * effW),
    y: Math.round(roi.y * effH),
    w: Math.round(roi.w * effW),
    h: Math.round(roi.h * effH),
  };
};

// Source dimensions for scaling the fractional ROI into the pixel coordinate
// space `decodeDngRoisReduced` expects — and the two platforms want DIFFERENT
// spaces, so we read whichever probe that platform implements:
//   - iOS: `readPreviewGrayscale` → CIRAWFilter's oriented extent. The iOS
//     decoder crops that extent directly. (`readMetadata` throws there — its
//     hand-rolled C++ TIFF parser rejects the compressed/tiled iPhone DNG.)
//   - Android: `readPreviewGrayscale` is not implemented, so fall back to
//     `readMetadata` → raw sensor dims. The Android decoder's rotateRoiToSensor
//     wants the ROI in display orientation against those dims, which is exactly
//     what roiToSensorPixels (min=short, max=long) produces.
// The try/fallback therefore lands on the coordinate-correct dims per platform.
const readSourceDims = async (
  dngUri: string,
): Promise<{width: number; height: number}> => {
  try {
    const g = await DngDecoderHybrid.readPreviewGrayscale(
      dngUri,
      DIMS_PROBE_MAX_DIM,
    );
    return {width: g.sourceWidth, height: g.sourceHeight};
  } catch {
    const m = await DngDecoderHybrid.readMetadata(dngUri);
    return {width: m.width, height: m.height};
  }
};

/**
 * Measure the reference and soil crop rectangles straight from the raw sensor
 * data — black-level, demosaic, white-balance (AsShotNeutral) and the camera
 * colour matrix are applied natively, yielding linear-sRGB. This is the whole
 * point of keeping the DNG: the embedded preview JPEG is ISP-cooked and must NOT
 * be the analysis input.
 *
 * `dominant` (median-cut) matches the JPEG path's dominantColor semantics —
 * robust to off-tone flecks in the ROI. The native C++ median-cut runs over the
 * full-res ROI, so this is both faster and higher-fidelity than decoding a
 * preview in JS and running quantize on the JS thread.
 *
 * Shared by the home-screen result and the explainer so both read the same raw
 * measurement.
 */
export const measuredLinearFromDng = async ({
  dngUri,
  referenceRoi,
  soilRoi,
}: DngMeasurementArgs): Promise<{reference: LinearRgb; soil: LinearRgb}> => {
  try {
    const t0 = Date.now();
    const {width, height} = await readSourceDims(dngUri);
    const t1 = Date.now();
    const reduced = await DngDecoderHybrid.decodeDngRoisReduced(dngUri, [
      roiToSensorPixels(referenceRoi, width, height),
      roiToSensorPixels(soilRoi, width, height),
    ]);
    const t2 = Date.now();
    // TEMP debug timing. Remove once the full-res perf decision is made.
    console.log(
      `[colorPerf] measure RAW native: src=${width}x${height} ` +
        `dims=${t1 - t0}ms decode+medianCut=${t2 - t1}ms TOTAL=${t2 - t0}ms`,
    );
    return {reference: reduced[0].dominant, soil: reduced[1].dominant};
  } catch (err) {
    // The reduced-ROI decode can fail where renderPreview still succeeds (seen
    // on some device captures). Both run the RAW pipeline (demosaic / WB /
    // colour-matrix), so falling back to a preview-crop dominant keeps the
    // measurement raw-faithful — NOT the ISP companion JPEG — just lower-res.
    console.warn(
      '[dngColorAnalysis] reduced-ROI decode failed, using raw preview crop',
      err,
    );
    return measuredLinearFromDngPreview({dngUri, referenceRoi, soilRoi});
  }
};

/**
 * Native full-resolution median-cut palettes of one or more DNG ROIs. Reads the
 * source dims ONCE (per-platform readSourceDims), then the native
 * decodeDngRoiHistogram per ROI — so each ROI's whole palette (bucket means +
 * counts, sorted most-common first) is computed in C++ at full res, not via a
 * preview render + JS quantize. Used by both the measurement (reference + soil)
 * and the editor (one region).
 */
export const histogramsFromDng = async ({
  dngUri,
  rois,
  paletteSize,
}: {
  dngUri: string;
  rois: FractionalRoi[];
  paletteSize: number;
}): Promise<ColorBucket[][]> => {
  const t0 = Date.now();
  const {width, height} = await readSourceDims(dngUri);
  const t1 = Date.now();
  const out: ColorBucket[][] = [];
  for (const roi of rois) {
    const native = await DngDecoderHybrid.decodeDngRoiHistogram(
      dngUri,
      roiToSensorPixels(roi, width, height),
      paletteSize,
    );
    out.push(
      native.map(b => ({
        mean: {r: b.mean.r, g: b.mean.g, b: b.mean.b},
        count: b.count,
      })),
    );
  }
  // TEMP debug timing. Remove once the full-res perf decision is made.
  console.log(
    `[colorPerf] histogram RAW native: src=${width}x${height} ` +
      `rois=${rois.length} dims=${t1 - t0}ms ` +
      `decode+palette=${Date.now() - t1}ms`,
  );
  return out;
};

// Single-ROI convenience (the editor edits one region at a time).
export const histogramFromDng = async (args: {
  dngUri: string;
  roi: FractionalRoi;
  paletteSize: number;
}): Promise<ColorBucket[]> => {
  const [buckets] = await histogramsFromDng({
    dngUri: args.dngUri,
    rois: [args.roi],
    paletteSize: args.paletteSize,
  });
  return buckets;
};

// Max edge of the raw-decoded preview used for the fallback measurement. Large
// enough that a cropped ROI still has plenty of pixels for a stable dominant.
const PREVIEW_FALLBACK_MAX_DIM = 1024;

// Best-effort delete of a temp file. renderPreview writes an ~18MB PNG to tmp
// per call and never cleans it; iOS only purges tmp while the app isn't running,
// so these must be deleted after use or they pile up in-session.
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

// Dominant linear-sRGB of each ROI measured from the raw-decoded preview (the
// same renderPreview path the dominant-colour editor uses). renderPreview runs
// the camera's RAW pipeline to sRGB, so this is still raw-faithful; we then
// treat the crop like any sRGB JPEG crop (sRGB→linear via dominant).
const measuredLinearFromDngPreview = async ({
  dngUri,
  referenceRoi,
  soilRoi,
}: DngMeasurementArgs): Promise<{reference: LinearRgb; soil: LinearRgb}> => {
  const preview = await DngDecoderHybrid.renderPreview(
    dngUri,
    PREVIEW_FALLBACK_MAX_DIM,
  );
  try {
    return await measureFromPreview(preview, referenceRoi, soilRoi);
  } finally {
    deleteTemp(preview.uri);
  }
};

// Crop both ROIs out of an already-rendered preview and measure each dominant.
const measureFromPreview = async (
  preview: {uri: string; width: number; height: number},
  referenceRoi: FractionalRoi,
  soilRoi: FractionalRoi,
): Promise<{reference: LinearRgb; soil: LinearRgb}> => {
  const cropBase64 = async (roi: FractionalRoi): Promise<string> => {
    const crop: ActionCrop = {
      crop: {
        originX: Math.round(roi.x * preview.width),
        originY: Math.round(roi.y * preview.height),
        width: Math.round(roi.w * preview.width),
        height: Math.round(roi.h * preview.height),
      },
    };
    const out = await manipulateAsync(preview.uri, [crop], {
      base64: true,
      compress: 1.0,
      format: SaveFormat.JPEG,
    });
    if (!out.base64) {
      throw new Error('measuredLinearFromDngPreview: no base64 from crop');
    }
    return out.base64;
  };
  const [refBase64, soilBase64] = await Promise.all([
    cropBase64(referenceRoi),
    cropBase64(soilRoi),
  ]);
  return {
    reference: measuredLinearFromJpegCrop({
      base64: refBase64,
      uri: '',
      width: 0,
      height: 0,
    }),
    soil: measuredLinearFromJpegCrop({
      base64: soilBase64,
      uri: '',
      width: 0,
      height: 0,
    }),
  };
};

/** DNG path of the unified analysis. */
export const getColorFromDng = async ({
  expected,
  ...args
}: DngMeasurementArgs & {expected: LinearRgb}): Promise<ColorResult> => {
  const {reference, soil} = await measuredLinearFromDng(args);
  return predictColorFromLinear(reference, soil, expected);
};
