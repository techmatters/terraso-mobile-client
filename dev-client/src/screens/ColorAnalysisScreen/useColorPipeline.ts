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

import {useCallback, useEffect, useMemo, useState} from 'react';

import {Photo} from 'terraso-mobile-client/components/inputs/image/ImagePicker';
import {
  linearToSrgb255,
  measuredLinearFromJpegCrop,
  predictColorFromLinear,
  predictMhvcFromLinear,
} from 'terraso-mobile-client/model/color/colorDetection';
import {measuredLinearRegion} from 'terraso-mobile-client/model/color/regionMeasurement';
import {ColorResult, MunsellHVC} from 'terraso-mobile-client/model/color/types';
import {useSelectedReference} from 'terraso-mobile-client/model/rawColor/referenceColorSelection';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';
import {CropResult} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/ColorCropScreen';
import type {Rgb255} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/ColorPipelineGrid';
import {useColorAnalysisContext} from 'terraso-mobile-client/screens/ColorAnalysisScreen/context/colorAnalysisContext';

const toRgb255 = (c: LinearRgb): Rgb255 => [
  linearToSrgb255(c.r),
  linearToSrgb255(c.g),
  linearToSrgb255(c.b),
];

// Measure a SINGLE region's sample, independent of the other region, so a
// re-crop of one never re-decodes the other. Skipped (returns null) when the
// region is absent or already has a provided sample (editor result / restored
// stored sample). Measurement is CPU-bound (full-res decode + median-cut), so
// it yields a frame first and is cancellable.
const useRegionSample = (
  region: CropResult | undefined,
  skip: boolean,
  photo: Photo,
  dngUri: string | undefined,
  onError: () => void,
): LinearRgb | null => {
  const [sample, setSample] = useState<LinearRgb | null>(null);
  useEffect(() => {
    if (!region || skip) {
      setSample(null);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      (async () => {
        try {
          // Full-res pixels when we have the fractional ROI (raw pipeline for a
          // DNG, source photo otherwise); fall back to the stored 200px crop for
          // a legacy region with no displayRoi.
          const m = region.displayRoi
            ? await measuredLinearRegion(
                {
                  uri: photo.uri,
                  width: photo.width,
                  height: photo.height,
                  dngUri,
                },
                region.displayRoi,
              )
            : measuredLinearFromJpegCrop(region.photo);
          if (!cancelled) {
            setSample(m);
          }
        } catch (err) {
          if (!cancelled) {
            console.warn('[colorPipeline] region measure failed', err);
            setSample(null);
            onError();
          }
        }
      })();
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [region, skip, photo, dngUri, onError]);
  return sample;
};

export type PipelineMeasured = {
  referenceLinear: LinearRgb;
  soilLinear: LinearRgb;
  referenceRgb: Rgb255;
  soilRgb: Rgb255;
  // Corrected soil as a pre-snap Munsell chip (needs a selected reference).
  predicted?: MunsellHVC;
};

export type UseColorPipeline = {
  loading: boolean;
  measured: PipelineMeasured | null;
  // Saveable result (nearest catalogued soil colour). Null until both regions
  // are measured AND a reference card is selected.
  colorResult: ColorResult | null;
  // Measurement threw (e.g. a DNG that neither the reduced-ROI decode nor the
  // raw preview could read) — lets the UI show an error instead of a silently
  // disabled Save that never resolves.
  error: boolean;
};

/**
 * Shared measurement + linear correction for the color-analysis flow. Reads the
 * reference/soil crops (and DNG, if any) from the analysis context, measures
 * each region as linear sRGB — raw sensor dominant for a DNG, 8-bit dominant for
 * JPEG/HEIC/PNG — then applies the picked reference card's white-balance in
 * linear and maps to Munsell. Used by both the info/explainer screen and the
 * combined prototype screen so they show identical numbers.
 *
 * `overrides` lets a caller substitute a curated measured colour for either
 * region (the dominant-colour editor's result) without re-running the decode.
 */
export const useColorPipeline = (overrides?: {
  reference?: LinearRgb;
  soil?: LinearRgb;
}): UseColorPipeline => {
  const {
    photo,
    dngUri,
    state: {reference, soil},
  } = useColorAnalysisContext();
  const {reference: selectedRef} = useSelectedReference();

  const [error, setError] = useState(false);
  const onError = useCallback(() => setError(true), []);

  // A provided sample (`overrides`) is either the editor's curated colour or a
  // stored sample seeded on restore. A region that has one is NOT measured; when
  // both are provided (reopening a saved image) nothing is measured at all.
  const overrideRef = overrides?.reference;
  const overrideSoil = overrides?.soil;

  // Clear the (rare) measurement error whenever the inputs change; each region
  // re-asserts it on its own failure.
  useEffect(() => {
    setError(false);
  }, [reference, soil, photo, dngUri]);

  // Measure the two regions INDEPENDENTLY — re-cropping one never re-decodes the
  // other, and a region with a provided sample is skipped.
  const rawRef = useRegionSample(
    reference,
    !!overrideRef,
    photo,
    dngUri,
    onError,
  );
  const rawSoil = useRegionSample(soil, !!overrideSoil, photo, dngUri, onError);

  // Effective per-region samples: a provided sample wins, else the measured one.
  const referenceLinear = overrideRef ?? rawRef ?? undefined;
  const soilLinear = overrideSoil ?? rawSoil ?? undefined;
  const hasInputs = !!reference && !!soil;
  const haveSamples = !!referenceLinear && !!soilLinear;

  // The cheap tail — correction + Munsell — recomputes ONLY when a sample or the
  // selected reference card changes (not on every render, and never from a
  // re-render triggered elsewhere).
  const predicted = useMemo(
    () =>
      referenceLinear && soilLinear && selectedRef
        ? predictMhvcFromLinear(
            referenceLinear,
            soilLinear,
            selectedRef.expected,
          )
        : undefined,
    [referenceLinear, soilLinear, selectedRef],
  );
  const colorResult = useMemo(
    () =>
      referenceLinear && soilLinear && selectedRef
        ? predictColorFromLinear(
            referenceLinear,
            soilLinear,
            selectedRef.expected,
          )
        : null,
    [referenceLinear, soilLinear, selectedRef],
  );
  const measured = useMemo(
    () =>
      referenceLinear && soilLinear
        ? {
            referenceLinear,
            soilLinear,
            referenceRgb: toRgb255(referenceLinear),
            soilRgb: toRgb255(soilLinear),
            predicted,
          }
        : null,
    [referenceLinear, soilLinear, predicted],
  );

  if (!haveSamples) {
    return {
      loading: hasInputs && !error,
      measured: null,
      colorResult: null,
      error,
    };
  }
  return {loading: false, error: false, measured, colorResult};
};
