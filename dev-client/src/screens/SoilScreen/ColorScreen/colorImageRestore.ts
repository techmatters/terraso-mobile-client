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

import {Image} from 'react-native';

import {DepthDependentSoilData} from 'terraso-client-shared/soilId/soilIdTypes';

import {Photo} from 'terraso-mobile-client/components/inputs/image/ImagePicker';
import {regionCropsBase64} from 'terraso-mobile-client/model/color/regionMeasurement';
import {ColorImageDepth} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {
  colorImageStore,
  loadColorImage,
} from 'terraso-mobile-client/model/rawColor/colorImageStore.default';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';
import {CropResult} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/ColorCropScreen';
import {ColorAnalysisContextState} from 'terraso-mobile-client/screens/ColorAnalysisScreen/context/colorAnalysisContext';

/** Resolves a (file://) image's pixel dimensions. */
const imageSize = (uri: string): Promise<{width: number; height: number}> =>
  new Promise((resolve, reject) =>
    Image.getSize(uri, (width, height) => resolve({width, height}), reject),
  );

// Longest-edge of the restored region thumbnails. A display thumbnail (quality
// outline + editor mask preview), not analysis input, so a modest size keeps
// the base64 small and fast to decode.
const THUMB_MAX_DIM = 256;

type Roi = {x: number; y: number; w: number; h: number};

// Rebuild a region CropResult from a saved fractional ROI + its freshly-cropped
// thumbnail. Crop pixel coords derive from the ROI × the photo dims.
const buildCrop = (roi: Roi, base64: string, photo: Photo): CropResult => ({
  photo: {
    uri: photo.uri,
    base64,
    width: Math.round(roi.w * photo.width),
    height: Math.round(roi.h * photo.height),
  },
  crop: {
    left: Math.round(roi.x * photo.width),
    top: Math.round(roi.y * photo.height),
    size: Math.round(roi.w * photo.width),
  },
  displayRoi: {x: roi.x, y: roi.y, w: roi.w, h: roi.h},
});

// A region CropResult with NO pixels — used for the no-photo (samples-only)
// session, where the grid cell is blank and only the ROI matters (for a later
// save / re-crop once an image is present).
const blankCrop = (roi?: Roi): CropResult => ({
  photo: {uri: '', base64: '', width: 0, height: 0},
  crop: {left: 0, top: 0, size: 0},
  displayRoi: roi ? {x: roi.x, y: roi.y, w: roi.w, h: roi.h} : undefined,
});

export type RestoredImageSession = {
  // Absent in the samples-only (no-image) session; present once the image is
  // local (or has been downloaded via Load).
  photo?: Photo;
  dngUri?: string;
  // True for a NEW image this session (fresh gallery/file pick). Distinguishes a
  // freshly-picked image (whose bytes aren't on S3 yet → upload markers must be
  // reset on save) from a re-opened/downloaded one (which matches S3).
  fresh?: boolean;
  initialState?: ColorAnalysisContextState;
  // Stored per-region samples, so the pipeline skips re-measuring on reopen and
  // the result is shown even with no image.
  samples?: {reference?: LinearRgb; soil?: LinearRgb};
  // Stored per-region excluded-bucket means (histogram-editor edits), so the
  // mask preview on reopen reproduces the user's selection rather than the
  // automatic one.
  excluded?: {reference?: LinearRgb[]; soil?: LinearRgb[]};
  // True when there's no local image but one is on S3 (uploaded marker set) —
  // the review offers a Load button.
  loadable?: boolean;
};

// Strip the GraphQL LinearRgb (which may carry a __typename) to a plain color.
const sampleOf = (v: {r: number; g: number; b: number} | null | undefined) =>
  v ? {r: v.r, g: v.g, b: v.b} : undefined;

const samplesOf = (data: DepthDependentSoilData) => ({
  reference: sampleOf(data.colorReferenceSample),
  soil: sampleOf(data.colorSoilSample),
});

// Saved per-region excluded-bucket means (the user's histogram-editor edits),
// stripped of any GraphQL __typename. Undefined per region when none were saved,
// so the mask preview falls back to the automatic selection.
const excludedList = (
  v: ({r: number; g: number; b: number} | null)[] | null | undefined,
): LinearRgb[] | undefined =>
  v && v.length > 0
    ? v
        .filter((c): c is {r: number; g: number; b: number} => !!c)
        .map(c => ({r: c.r, g: c.g, b: c.b}))
    : undefined;

const excludedOf = (data: DepthDependentSoilData) => {
  console.log(
    `[rawdbg] restore excluded: ref=${
      data.colorExcludedBucketsRef?.length ?? 0
    } soil=${data.colorExcludedBucketsSoil?.length ?? 0}`,
  );
  return {
    reference: excludedList(data.colorExcludedBucketsRef),
    soil: excludedList(data.colorExcludedBucketsSoil),
  };
};

// Build the full (photo-present) session from a resolved local JPEG: companion
// DNG (local only — never auto-downloaded), dimensions, samples, and the
// reference/soil thumbnails from a SINGLE source render.
const buildFullSession = async (
  siteId: string,
  depth: ColorImageDepth,
  data: DepthDependentSoilData,
  jpegUri: string,
): Promise<RestoredImageSession> => {
  const dngUri =
    colorImageStore.getLocalImage(siteId, depth, 'raw') ?? undefined;
  const {width, height} = await imageSize(jpegUri);
  const photo: Photo = {uri: jpegUri, width, height};
  const samples = samplesOf(data);
  const excluded = excludedOf(data);

  const refRoi = data.colorReferenceRoi;
  const soilRoi = data.colorSoilRoi;
  if (!refRoi || !soilRoi) {
    return {photo, dngUri, samples, excluded};
  }
  const [refB64, soilB64] = await regionCropsBase64(
    {uri: jpegUri, width, height, dngUri},
    [refRoi, soilRoi],
    {maxDim: THUMB_MAX_DIM},
  );
  return {
    photo,
    dngUri,
    samples,
    excluded,
    initialState: {
      reference: buildCrop(refRoi, refB64, photo),
      soil: buildCrop(soilRoi, soilB64, photo),
    },
  };
};

/**
 * Open a saved image session from the LOCAL cache only (no network). Returns
 * null when there's no local JPEG — the caller then falls back to the
 * samples-only session (restoreImageMetaOnly) or the source picker.
 */
export const restoreImageSession = async (
  siteId: string,
  depth: ColorImageDepth,
  data: DepthDependentSoilData,
): Promise<RestoredImageSession | null> => {
  const jpegUri = colorImageStore.getLocalImage(siteId, depth, 'jpeg');
  if (!jpegUri) {
    return null;
  }
  return buildFullSession(siteId, depth, data, jpegUri);
};

/**
 * A samples-only session: no image, no decode, no network. Lets the review open
 * on the stored result + reference-card picker so the user can re-pick the card
 * (and save) with no image — the common offline / didn't-keep-the-image case.
 * `loadable` is true when the image is on S3 but not local, so the review can
 * offer a Load button. Returns null when there are no samples to show.
 */
export const restoreImageMetaOnly = (
  siteId: string,
  depth: ColorImageDepth,
  data: DepthDependentSoilData,
): RestoredImageSession | null => {
  const samples = samplesOf(data);
  if (!samples.reference || !samples.soil) {
    return null;
  }
  const loadable =
    data.colorImageJpegUploaded != null &&
    !colorImageStore.getLocalImage(siteId, depth, 'jpeg');
  return {
    samples,
    loadable,
    initialState: {
      reference: blankCrop(data.colorReferenceRoi ?? undefined),
      soil: blankCrop(data.colorSoilRoi ?? undefined),
    },
  };
};

/**
 * Download the image from S3 (explicit Load action) and return the full
 * photo-present session. Returns null if the backend reports no image.
 */
export const downloadImageSession = async (
  siteId: string,
  depth: ColorImageDepth,
  data: DepthDependentSoilData,
): Promise<RestoredImageSession | null> => {
  const jpegUri = await loadColorImage(siteId, depth, 'jpeg');
  if (!jpegUri) {
    return null;
  }
  return buildFullSession(siteId, depth, data, jpegUri);
};
