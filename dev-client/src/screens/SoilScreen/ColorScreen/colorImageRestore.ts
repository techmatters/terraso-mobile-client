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
import {regionFullResCropBase64} from 'terraso-mobile-client/model/color/regionMeasurement';
import {ColorImageDepth} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {colorImageCache} from 'terraso-mobile-client/model/rawColor/colorImageCache.default';
import {CropResult} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/ColorCropScreen';
import {ColorAnalysisContextState} from 'terraso-mobile-client/screens/ColorAnalysisScreen/context/colorAnalysisContext';

/** Resolves a (file://) image's pixel dimensions. */
const imageSize = (uri: string): Promise<{width: number; height: number}> =>
  new Promise((resolve, reject) =>
    Image.getSize(uri, (width, height) => resolve({width, height}), reject),
  );

// Rebuild a region CropResult from a saved fractional ROI: the crop thumbnail
// is a fresh full-res crop of that ROI (feeds the quality outline and the
// dominant-colour editor's mask), and crop pixel coords derive from the ROI ×
// the photo dims. Measurement itself re-runs from the ROI + full-res photo.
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
};

/**
 * Rehydrate an image-colour session for a depth from the local cache + the
 * synced depth record (§4). Returns null when no local image file exists (the
 * S3 re-download path is backend-gated and not wired yet). When the file exists
 * but no ROIs were saved, returns just the photo so the screen opens in the
 * crop flow; otherwise returns the photo + reconstructed reference/soil regions
 * so it opens straight in review.
 */
export const restoreImageSession = async (
  siteId: string,
  depth: ColorImageDepth,
  data: DepthDependentSoilData,
): Promise<RestoredImageSession | null> => {
  const jpegUri = colorImageCache.getLocalImage(siteId, depth, 'jpeg');
  if (!jpegUri) {
    return null;
  }
  const dngUri =
    colorImageCache.getLocalImage(siteId, depth, 'raw') ?? undefined;
  const {width, height} = await imageSize(jpegUri);
  const photo: Photo = {uri: jpegUri, width, height};

  const refRoi = data.colorReferenceRoi;
  const soilRoi = data.colorSoilRoi;
  if (!refRoi || !soilRoi) {
    return {photo, dngUri};
  }

  const src = {uri: jpegUri, width, height, dngUri};
  const [refB64, soilB64] = await Promise.all([
    regionFullResCropBase64(src, refRoi),
    regionFullResCropBase64(src, soilRoi),
  ]);
  return {
    photo,
    dngUri,
    initialState: {
      reference: buildCrop(refRoi, refB64, photo),
      soil: buildCrop(soilRoi, soilB64, photo),
    },
  };
};
