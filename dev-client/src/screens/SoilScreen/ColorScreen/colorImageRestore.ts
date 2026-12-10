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
  colorImageCache,
  loadColorImage,
} from 'terraso-mobile-client/model/rawColor/colorImageCache.default';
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

// Rebuild a region CropResult from a saved fractional ROI + its freshly-cropped
// thumbnail. Crop pixel coords derive from the ROI × the photo dims.
const buildCrop = (
  roi: {x: number; y: number; w: number; h: number},
  base64: string,
  photo: Photo,
): CropResult => ({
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

export type RestoredImageSession = {
  photo: Photo;
  dngUri?: string;
  initialState?: ColorAnalysisContextState;
  // Stored per-region samples, so the pipeline skips re-measuring on reopen.
  samples?: {reference?: LinearRgb; soil?: LinearRgb};
};

// Strip the GraphQL LinearRgb (which may carry a __typename) to a plain color.
const sampleOf = (v: {r: number; g: number; b: number} | null | undefined) =>
  v ? {r: v.r, g: v.g, b: v.b} : undefined;

/**
 * Rehydrate an image-colour session for a depth from the local cache + the
 * synced depth record (§4). The JPEG resolves to a local file, or — when it was
 * uploaded (marker set) but the local copy was evicted / is on another device —
 * a fresh download of the backend's presigned GET. Returns null when no image
 * exists at all. When the image is present but no ROIs were saved, returns just
 * the photo so the screen opens in the crop flow; otherwise returns the photo +
 * reconstructed reference/soil regions so it opens straight in review.
 */
export const restoreImageSession = async (
  siteId: string,
  depth: ColorImageDepth,
  data: DepthDependentSoilData,
): Promise<RestoredImageSession | null> => {
  const jpegUri = await loadColorImage(siteId, depth, 'jpeg');
  if (!jpegUri) {
    return null;
  }
  // Pull the companion DNG only when it was uploaded (avoids a pointless
  // round-trip when the capture was JPEG-only).
  const dngUri =
    colorImageCache.getLocalImage(siteId, depth, 'raw') ??
    (data.colorImageRawUploaded != null
      ? await loadColorImage(siteId, depth, 'raw')
      : null) ??
    undefined;
  const {width, height} = await imageSize(jpegUri);
  const photo: Photo = {uri: jpegUri, width, height};
  const samples = {
    reference: sampleOf(data.colorReferenceSample),
    soil: sampleOf(data.colorSoilSample),
  };

  const refRoi = data.colorReferenceRoi;
  const soilRoi = data.colorSoilRoi;
  if (!refRoi || !soilRoi) {
    return {photo, dngUri, samples};
  }

  // Rebuild both thumbnails from a SINGLE source render (one RAW decode for a
  // DNG, not one per region).
  const [refB64, soilB64] = await regionCropsBase64(
    {uri: jpegUri, width, height, dngUri},
    [refRoi, soilRoi],
    {maxDim: THUMB_MAX_DIM},
  );
  return {
    photo,
    dngUri,
    samples,
    initialState: {
      reference: buildCrop(refRoi, refB64, photo),
      soil: buildCrop(soilRoi, soilB64, photo),
    },
  };
};
