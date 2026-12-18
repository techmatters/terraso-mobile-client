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

import {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {
  ActivityIndicator,
  Image,
  Pressable,
  Text as RNText,
  View as RNView,
  StyleSheet,
} from 'react-native';
import Share from 'react-native-share';

import {trackSoilObservation} from 'terraso-mobile-client/analytics/soilObservationTracking';
import {ContainedButton} from 'terraso-mobile-client/components/buttons/ContainedButton';
import {Fab} from 'terraso-mobile-client/components/buttons/Fab';
import {IconButton} from 'terraso-mobile-client/components/buttons/icons/IconButton';
import {
  decodeBase64Jpg,
  ImagePicker,
  Photo,
} from 'terraso-mobile-client/components/inputs/image/ImagePicker';
import {
  ReferenceColorPicker,
  useReferenceSelectProps,
} from 'terraso-mobile-client/components/inputs/ReferenceColorPicker';
import {SelectMenuList} from 'terraso-mobile-client/components/inputs/Select';
import {ModalHandle} from 'terraso-mobile-client/components/modals/Modal';
import {
  Box,
  Column,
  Heading,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {SafeScrollViewWithFab} from 'terraso-mobile-client/components/safeview/SafeScrollViewWithFab';
import {FormOverlaySheet} from 'terraso-mobile-client/components/sheets/FormOverlaySheet';
import {
  munsellToRGB,
  munsellToString,
} from 'terraso-mobile-client/model/color/colorConversions';
import {linearToSrgb255} from 'terraso-mobile-client/model/color/colorDetection';
import {histogramFromDng} from 'terraso-mobile-client/model/color/dngColorAnalysis';
import {
  DEFAULT_PALETTE_SIZE,
  histogramFromImage,
  histogramFromNativeBuckets,
  type RoiHistogram,
} from 'terraso-mobile-client/model/color/dominantHistogram';
import {
  keptForDisplay,
  maskedBase64,
} from 'terraso-mobile-client/model/color/maskPreview';
import {photoHistogramBuckets} from 'terraso-mobile-client/model/color/photoColorAnalysis';
import {
  colorVarianceRgba,
  isBadQuality,
  QUALITY_BAD_COLOR,
  QUALITY_GOOD_COLOR,
} from 'terraso-mobile-client/model/color/quality';
import {regionFullResCropBase64} from 'terraso-mobile-client/model/color/regionMeasurement';
import {MunsellColor} from 'terraso-mobile-client/model/color/types';
import {
  deleteColorImage,
  deleteFileSafe,
  putProtectedImage,
} from 'terraso-mobile-client/model/rawColor/colorImageStore.default';
import {useSelectedReference} from 'terraso-mobile-client/model/rawColor/referenceColorSelection';
import type {LinearRgb} from 'terraso-mobile-client/model/rawColor/types';
import {updateDepthDependentSoilData} from 'terraso-mobile-client/model/soilData/soilDataSlice';
import {AppBar} from 'terraso-mobile-client/navigation/components/AppBar';
import {useNavigation} from 'terraso-mobile-client/navigation/hooks/useNavigation';
import {
  ColorCropScreen,
  type CropResult,
} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/ColorCropScreen';
import {
  CELL_BORDER_COLOR,
  CELL_BORDER_RADIUS,
  ColorPipelineGrid,
  cssRgb,
  SWATCH_SIZE,
  type PipelineColumn,
  type Rgb255,
} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/ColorPipelineGrid';
import {DominantColorEditor} from 'terraso-mobile-client/screens/ColorAnalysisScreen/components/DominantColorEditor';
import {
  ColorAnalysisContext,
  type ColorAnalysisContextState,
} from 'terraso-mobile-client/screens/ColorAnalysisScreen/context/colorAnalysisContext';
import {useColorPipeline} from 'terraso-mobile-client/screens/ColorAnalysisScreen/useColorPipeline';
import {ScreenScaffold} from 'terraso-mobile-client/screens/ScreenScaffold';
import {ColorDisplay} from 'terraso-mobile-client/screens/SoilScreen/ColorScreen/components/ColorDisplay';
import {PhotoConditions} from 'terraso-mobile-client/screens/SoilScreen/ColorScreen/components/PhotoConditions';
import {SoilPitInputScreenProps} from 'terraso-mobile-client/screens/SoilScreen/components/SoilPitInputScreenScaffold';
import {useDispatch} from 'terraso-mobile-client/store';

const toRgb255 = (c: LinearRgb): Rgb255 => [
  linearToSrgb255(c.r),
  linearToSrgb255(c.g),
  linearToSrgb255(c.b),
];

// Memoised ROI histograms (buckets + mask-preview raster), keyed by source +
// ROI + palette. The full-res native DNG/photo median-cut is ~1s per region and
// is needed by BOTH the pipeline-grid mask effect and the dominant-colour editor;
// caching lets a re-mask (e.g. an excluded-bucket toggle) and opening the editor
// reuse the already-computed histogram instead of recomputing it. Bounded; a
// failed load is dropped so it can retry. Cleared on review unmount (see
// clearHistogramCache) — each image session starts fresh, so a save that
// overwrites a (site,depth)'s committed file can never serve a stale histogram.
const HISTOGRAM_CACHE_MAX = 8;
const histogramCache = new Map<string, Promise<RoiHistogram>>();
const clearHistogramCache = () => histogramCache.clear();
const cachedHistogram = (
  key: string,
  compute: () => Promise<RoiHistogram>,
): Promise<RoiHistogram> => {
  const hit = histogramCache.get(key);
  if (hit) {
    return hit;
  }
  const p = compute();
  p.catch(() => histogramCache.delete(key));
  histogramCache.set(key, p);
  while (histogramCache.size > HISTOGRAM_CACHE_MAX) {
    const oldest = histogramCache.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    histogramCache.delete(oldest);
  }
  return p;
};

// Build a region's histogram LOADER — the single source of palette truth shared
// by the dominant-colour editor (its checkboxes + big mask) AND the pipeline-grid
// thumbnail mask, so the two always agree (same buckets ⇒ same default selection,
// same reliable match of saved exclusions). It mirrors the headless measurement:
//   - DNG + ROI → native full-res median-cut; mask preview from the decoded
//     display thumbnail (a RAW render here would be wasteful for a preview).
//   - non-DNG + ROI → native photo median-cut, JS jpeg-crop fallback.
//   - no ROI (legacy) / no photo → JS median-cut on the stored thumbnail.
// The expensive native branches are memoised (see cachedHistogram); the cheap JS
// fallback isn't.
const buildRoiHistogramLoader = (
  region: CropResult,
  photo: Photo | undefined,
  dngUri: string | undefined,
): (() => Promise<RoiHistogram>) => {
  const roi = region.displayRoi;
  const thumbBase64 = region.photo.base64;
  const jpegHistogram = (base64: string): RoiHistogram => {
    const d = decodeBase64Jpg(base64);
    return histogramFromImage({data: d.data, width: d.width, height: d.height});
  };
  if (!photo || !roi) {
    return async () => jpegHistogram(thumbBase64);
  }
  // The mask-preview raster. A restored session with no stored thumbnail (empty
  // base64) crops one from the JPEG, lazily, only when a histogram is loaded.
  const maskImage = async () => {
    if (thumbBase64) {
      return decodeBase64Jpg(thumbBase64);
    }
    const cropped = await regionFullResCropBase64(
      {uri: photo.uri, width: photo.width, height: photo.height},
      roi,
    );
    return decodeBase64Jpg(cropped);
  };
  // Source + ROI + palette fully determine the native histogram; the capture's
  // uri is unique per shot (temp file) and a committed image's uri is stable
  // until it's overwritten (which ends the session + clears the cache).
  const roiKey = `${roi.x},${roi.y},${roi.w},${roi.h}|${DEFAULT_PALETTE_SIZE}`;
  if (dngUri) {
    const key = `dng|${dngUri}|${roiKey}`;
    return () =>
      cachedHistogram(key, async () =>
        histogramFromNativeBuckets(
          await histogramFromDng({
            dngUri,
            roi,
            paletteSize: DEFAULT_PALETTE_SIZE,
          }),
          await maskImage(),
        ),
      );
  }
  const key = `photo|${photo.uri}|${roiKey}`;
  return () =>
    cachedHistogram(key, async () => {
      const buckets = await photoHistogramBuckets({
        photoUri: photo.uri,
        roi,
        width: photo.width,
        height: photo.height,
        paletteSize: DEFAULT_PALETTE_SIZE,
      });
      if (buckets) {
        return histogramFromNativeBuckets(buckets, await maskImage());
      }
      return jpegHistogram(
        await regionFullResCropBase64(
          {uri: photo.uri, width: photo.width, height: photo.height},
          roi,
        ),
      );
    });
};

// Colour variance of a decoded JPEG crop — the shared colour-aware uniformity
// metric (var R + var G + var B). High variance (a shadow edge or two materials
// inside the ROI) reads as "bad". Same metric + threshold the live capture
// guide and the crop screen use (see model/color/quality).
const cropColorVariance = (base64: string): number | null => {
  // A restored session carries no crop thumbnail (empty base64) to keep re-open
  // fast — skip the outline rather than decode nothing.
  if (!base64) {
    return null;
  }
  const {data, width, height} = decodeBase64Jpg(base64);
  return colorVarianceRgba(data, width, height);
};

// The crop screen's initial rect for a region. Derived from the fractional
// displayRoi against the current photo — that's the authoritative ROI position
// (a guide-captured `crop` is only a nominal placeholder) — falling back to the
// stored pixel crop for older manual crops.
const cropForRegion = (
  region: CropResult | undefined,
  photo: Photo,
): {top: number; left: number; size: number} | undefined => {
  if (region?.displayRoi && photo.width && photo.height) {
    const roi = region.displayRoi;
    return {
      left: Math.round(roi.x * photo.width),
      top: Math.round(roi.y * photo.height),
      size: Math.round(roi.w * photo.width),
    };
  }
  return region?.crop;
};

// Shares the captured image(s) — the JPEG plus the companion DNG when present.
// Only offered for camera captures (picked files the user already has).
const ShareButton = ({photo, dngUri}: {photo: Photo; dngUri?: string}) => {
  const {t} = useTranslation();
  const onShare = useCallback(async () => {
    // DNG first, then JPEG — same order as the working Raw Capture test share.
    const urls = [dngUri, photo.uri].filter((u): u is string => !!u);
    if (urls.length === 0) {
      return;
    }
    try {
      // Omit `type` so the OS infers MIME from each extension (DNG vs JPEG).
      await Share.open({urls, failOnCancel: false});
    } catch (err) {
      console.warn('[combinedColor] share failed', err);
    }
  }, [photo.uri, dngUri]);
  return (
    <IconButton
      type="sm"
      variant="normal-filled"
      name="share"
      accessibilityLabel={t('colorCamera.combined.share')}
      onPress={onShare}
    />
  );
};

// Which region the user is actively cropping / editing. 'review' is the normal
// scrolling screen.
type Mode = 'review' | 'crop-ref' | 'crop-soil' | 'edit-ref' | 'edit-soil';
type Which = 'reference' | 'soil';
type Overrides = {reference?: LinearRgb; soil?: LinearRgb};
// The mean colours of the buckets the user excluded in the editor, per region.
// Captured alongside `overrides` so a save can persist them (§2c); kept in sync
// with `overrides` through every reset/swap.
type Excluded = {reference?: LinearRgb[]; soil?: LinearRgb[]};

export type CombinedColorProps = {
  pitProps: SoilPitInputScreenProps;
  // Optional pre-population (e.g. from the preview camera's auto-crop).
  photo?: Photo;
  dngUri?: string;
  initialState?: ColorAnalysisContextState;
  // Stored per-region measured samples (from the depth record) when reopening a
  // saved image. Seeded as `overrides` so the pipeline uses them directly and
  // skips re-measuring the pixels; re-cropping a region clears its seed to force
  // a fresh measurement.
  initialSamples?: {reference?: LinearRgb; soil?: LinearRgb};
  // Stored per-region excluded-bucket means (histogram-editor edits) when
  // reopening a saved image. Seeds `excluded` so a re-save PRESERVES the saved
  // exclusions instead of nulling them; a re-crop/re-edit replaces them. (The
  // mask preview itself uses the automatic selection, not these — see
  // maskedCropBase64 for why content-addressed reconstruction is unreliable.)
  initialExcluded?: {reference?: LinearRgb[]; soil?: LinearRgb[]};
  // True when the image is NEW this session (fresh camera capture / pick) rather
  // than re-opened — its bytes aren't on S3, so Save resets the upload markers.
  freshPhoto?: boolean;
  // An already-saved colour for this depth. When present (and no image has been
  // picked yet), the screen shows a results view instead of the entry buttons —
  // the full image / ROIs aren't persisted, so those stay unavailable.
  existingColor?: MunsellColor;
  // Switch the depth to the manual (Enter Values) workflow. Provided by the
  // hosting ColorScreen, which then renders its manual UI.
  onEnterValues?: () => void;
  // Called after a successful image Save instead of popping — the hosting
  // ColorScreen clears the photo session so the Landing re-appears (§12 U2).
  onSaved?: () => void;
  // Called when the user backs out of the review (or the initial crop) without
  // saving — Option B "back = cancel": discard the unsaved session and return
  // to the Landing. Same host-clearing as onSaved; only the trigger differs.
  onCancel?: () => void;
  // Samples-only session: there's no local image but one is on S3 — the review
  // shows a Load button instead of the photo.
  loadable?: boolean;
  // Downloads the image for a samples-only session; resolves once the host has
  // swapped in the full photo session, rejects on failure.
  onLoad?: () => Promise<void>;
};

/**
 * Prototype "combined" single-screen colour UX. One scrolling screen, entered
 * top-to-bottom: Select Image is pinned at the top; once an image is selected
 * (and its reference/soil regions cropped) the review appears — photo with ROI
 * overlays, soil conditions, reference card, and the pipeline grid (with swap +
 * tap-to-edit). Cropping and the dominant-colour editor take over full-screen.
 * Reuses the existing crop screen, pipeline grid, pickers, and measurement so
 * it shares almost everything with the classic flow; it coexists behind a flag.
 */
export const CombinedColorScreen = ({
  pitProps,
  photo: initialPhoto,
  dngUri: initialDng,
  initialState,
  initialSamples,
  initialExcluded,
  freshPhoto,
  existingColor,
  onEnterValues,
  onSaved,
  onCancel,
  loadable,
  onLoad,
}: CombinedColorProps) => {
  const {t} = useTranslation();
  const [photo, setPhoto] = useState<Photo | undefined>(initialPhoto);
  const [dngUri, setDngUri] = useState<string | undefined>(initialDng);
  // Whether the current photo came from the camera (vs gallery/file). Only
  // camera captures offer Share — picked files the user already has.
  const [fromCamera, setFromCamera] = useState(!!initialPhoto);
  const [reference, setReference] = useState<CropResult | undefined>(
    initialState?.reference,
  );
  const [soil, setSoil] = useState<CropResult | undefined>(initialState?.soil);
  // Seed from stored samples (restore) so the pipeline doesn't re-measure.
  const [overrides, setOverrides] = useState<Overrides>(
    () => initialSamples ?? {},
  );
  const [excluded, setExcluded] = useState<Excluded>(
    () => initialExcluded ?? {},
  );
  // The crop base64 fed to the dominant-colour editor. For a DNG it's the
  // raw-decoded ROI (not the ISP crop); for other formats it's the stored crop.
  const [editLoad, setEditLoad] = useState<
    (() => Promise<RoiHistogram>) | null
  >(null);
  // True while a crop was launched FROM the histogram editor (via its edit
  // badge) — on crop completion we return to the editor rather than the review.
  const [recropFromEditor, setRecropFromEditor] = useState(false);
  // If we arrive with a photo but no regions (e.g. the guide camera with the
  // guide off), jump straight into the crop flow.
  const [mode, setMode] = useState<Mode>(() =>
    initialPhoto && !initialState?.reference ? 'crop-ref' : 'review',
  );
  const navigation = useNavigation();

  // Drop memoised ROI histograms when the image session ends — the next session
  // (a new capture/pick, or re-opening after a save that overwrote this slot)
  // recomputes fresh, so a reused deterministic filename can't serve a stale one.
  useEffect(() => clearHistogramCache, []);

  const onUseCamera = useCallback(
    () =>
      // No forceRaw — honour the user's "use RAW when available" setting. When
      // it's off, the capture is JPEG-only (no dngUri), so the whole flow
      // (measurement + editor) takes the non-RAW photo path.
      navigation.navigate('PREVIEW_CAPTURE', {
        pitProps,
        mode: 'auto',
        destination: 'SOIL_INPUT_soilColor',
        guideControls: true,
      }),
    [navigation, pitProps],
  );

  // A fresh pick resets the regions and starts the crop flow (reference first,
  // then soil) — same order as the classic UX.
  const onPick = useCallback((picked: Photo, pickedDng?: string) => {
    setPhoto(picked);
    setDngUri(pickedDng);
    setFromCamera(false);
    setReference(undefined);
    setSoil(undefined);
    setOverrides({});
    setExcluded({});
    setMode('crop-ref');
  }, []);

  // Open the dominant-colour editor for an explicit region. Builds its histogram
  // LOADER (invoked by the editor, with a spinner) via the shared builder — the
  // SAME palette the grid thumbnail mask uses, so the two never diverge. Takes the
  // region explicitly so a just-finished re-crop can re-open with its fresh ROI
  // (state hasn't settled yet).
  const openEditorFor = useCallback(
    (which: Which, region: CropResult) => {
      if (!photo) {
        return;
      }
      const loader = buildRoiHistogramLoader(region, photo, dngUri);
      // Store the loader itself (useState treats a bare function as an updater,
      // so wrap it).
      setEditLoad(() => loader);
      setMode(which === 'reference' ? 'edit-ref' : 'edit-soil');
    },
    [dngUri, photo],
  );

  const openEditor = useCallback(
    (which: Which) => {
      const region = which === 'reference' ? reference : soil;
      if (region) {
        openEditorFor(which, region);
      }
    },
    [reference, soil, openEditorFor],
  );

  // Re-crop launched from the review screen (not the editor).
  const onReCrop = useCallback(
    (which: Which) => {
      // Re-cropping needs the pixels; a no-op in a samples-only session.
      if (!photo) {
        return;
      }
      setRecropFromEditor(false);
      setMode(which === 'reference' ? 'crop-ref' : 'crop-soil');
    },
    [photo],
  );

  const onCropRef = useCallback(
    (crop: CropResult) => {
      setReference(crop);
      // New region → drop the old sample so the pipeline re-measures it. The
      // excluded-bucket list is intentionally kept (a re-crop doesn't reset it).
      setOverrides(o => ({...o, reference: undefined}));
      if (recropFromEditor) {
        setRecropFromEditor(false);
        openEditorFor('reference', crop);
      } else {
        setMode(soil ? 'review' : 'crop-soil');
      }
    },
    [soil, recropFromEditor, openEditorFor],
  );
  const onCropSoil = useCallback(
    (crop: CropResult) => {
      setSoil(crop);
      setOverrides(o => ({...o, soil: undefined}));
      if (recropFromEditor) {
        setRecropFromEditor(false);
        openEditorFor('soil', crop);
      } else {
        setMode(reference ? 'review' : 'crop-ref');
      }
    },
    [reference, recropFromEditor, openEditorFor],
  );

  const onEditDone = useCallback(
    (which: Which, color: LinearRgb, excludedMeans: LinearRgb[]) => {
      setOverrides(o => ({...o, [which]: color}));
      setExcluded(e => ({...e, [which]: excludedMeans}));
      setMode('review');
    },
    [],
  );

  // Intercept back/gesture/hardware-back (Option B "back = cancel"):
  //  - mid-edit or mid-re-crop → return to the review, keeping the image.
  //  - otherwise (review, or backing out of the initial crop) → discard the
  //    unsaved session and return to the Landing via onCancel. Falls back to a
  //    normal pop when there's no host handler.
  useEffect(() => {
    const unsub = navigation.addListener('beforeRemove', e => {
      const editing = mode === 'edit-ref' || mode === 'edit-soil';
      const cropping = mode === 'crop-ref' || mode === 'crop-soil';
      if (editing || (cropping && reference && soil)) {
        e.preventDefault();
        setMode('review');
      } else if (onCancel) {
        e.preventDefault();
        // Discard: a fresh image (camera capture or pick) lives only in an
        // app-cache copy we own, uncommitted until Save — delete it and leave the
        // previously-saved image + metadata at this (site,depth) untouched. (A
        // re-opened image is freshPhoto=false; its source IS the committed store
        // file, so we never delete it.)
        if (freshPhoto && photo) {
          deleteFileSafe(photo.uri);
          deleteFileSafe(dngUri);
        }
        onCancel();
      }
    });
    return unsub;
  }, [navigation, mode, reference, soil, onCancel, photo, dngUri, freshPhoto]);

  const onSwap = useCallback(() => {
    setReference(soil);
    setSoil(reference);
    setOverrides(o => ({reference: o.soil, soil: o.reference}));
    setExcluded(e => ({reference: e.soil, soil: e.reference}));
  }, [reference, soil]);

  // A functional setState for the context provider so any shared child that
  // writes reference/soil (none today, but keeps the contract) stays in sync.
  const setContextState = useCallback(
    (
      updater:
        | ColorAnalysisContextState
        | ((prev: ColorAnalysisContextState) => ColorAnalysisContextState),
    ) => {
      const next =
        typeof updater === 'function' ? updater({reference, soil}) : updater;
      setReference(next.reference);
      setSoil(next.soil);
    },
    [reference, soil],
  );

  // Full-screen takeovers. Distinct keys force a fresh mount per region so the
  // crop/editor state re-initialises (e.g. an un-cropped soil region starts at
  // the full image, not the reference's crop).
  if (photo && mode === 'crop-ref') {
    return (
      <ColorCropScreen
        key="crop-ref"
        photo={photo}
        initialCrop={cropForRegion(reference, photo)}
        onCrop={onCropRef}
        title={t('soil.color.reference')}
        description={t('soil.color.crop_reference')}
        fabLabel={soil ? t('general.save') : t('general.next')}
      />
    );
  }
  if (photo && mode === 'crop-soil') {
    return (
      <ColorCropScreen
        key="crop-soil"
        photo={photo}
        initialCrop={cropForRegion(soil, photo)}
        onCrop={onCropSoil}
        title={t('soil.color.soil')}
        description={t('soil.color.crop_soil')}
        fabLabel={reference ? t('general.save') : t('general.next')}
      />
    );
  }
  if (photo && mode === 'edit-ref' && reference && editLoad) {
    return (
      <DominantColorEditor
        key="edit-ref"
        title={t('soil.color.reference')}
        loadHistogram={editLoad}
        initialExcludedMeans={excluded.reference}
        onEditRoi={() => {
          setRecropFromEditor(true);
          setMode('crop-ref');
        }}
        onDone={(c, ex) => onEditDone('reference', c, ex)}
      />
    );
  }
  if (photo && mode === 'edit-soil' && soil && editLoad) {
    return (
      <DominantColorEditor
        key="edit-soil"
        title={t('soil.color.soil')}
        loadHistogram={editLoad}
        initialExcludedMeans={excluded.soil}
        onEditRoi={() => {
          setRecropFromEditor(true);
          setMode('crop-soil');
        }}
        onDone={(c, ex) => onEditDone('soil', c, ex)}
      />
    );
  }

  const selectButton = (
    <ImagePicker
      onPick={onPick}
      featureName={t('soil.color.title')}
      onUseCameraOverride={onUseCamera}>
      {onOpen => (
        <ContainedButton
          label={t('colorCamera.combined.select_image')}
          size="lg"
          stretchToFit={true}
          leftIcon="add-a-photo"
          onPress={onOpen}
        />
      )}
    </ImagePicker>
  );

  const enterManuallyButton = onEnterValues ? (
    <ContainedButton
      label={t('colorCamera.combined.enter_manually')}
      size="lg"
      stretchToFit={true}
      leftIcon="edit"
      onPress={onEnterValues}
    />
  ) : null;

  // No regions yet (and not mid-crop): the flat entry menu / result view. Note
  // we DON'T require a photo here — a samples-only session (reference+soil
  // rebuilt from the record, no image) still opens the review below so the user
  // can re-pick the card or Load the image.
  if (!reference || !soil) {
    return (
      <ScreenScaffold
        AppBar={<AppBar title={t('colorCamera.combined.title')} />}>
        <SafeScrollViewWithFab>
          <Column padding="md" space="md">
            {!photo && !existingColor && (
              <>
                <Heading variant="h6">
                  {t('colorCamera.combined.manual_entry')}
                </Heading>
                {onEnterValues && (
                  <ContainedButton
                    label={t('colorCamera.combined.enter_values')}
                    size="lg"
                    stretchToFit={true}
                    onPress={onEnterValues}
                  />
                )}
                <Heading variant="h6">
                  {t('colorCamera.combined.automatic_entry')}
                </Heading>
                <ImagePicker
                  inline
                  onPick={onPick}
                  featureName={t('soil.color.title')}
                  onUseCameraOverride={onUseCamera}
                />
              </>
            )}
            {!photo && existingColor && (
              <>
                {enterManuallyButton}
                {selectButton}
                <PhotoConditions {...pitProps} />
                <ReferenceColorPicker />
                <Column alignItems="center" space="sm">
                  <Text variant="body1-strong">
                    {t('colorCamera.combined.result')}
                  </Text>
                  <ColorDisplay variant="lg" color={existingColor} />
                </Column>
              </>
            )}
            {photo && (
              <Text variant="body2">{t('colorCamera.combined.cropping')}</Text>
            )}
          </Column>
        </SafeScrollViewWithFab>
        {existingColor && (
          <Fab
            label={t('general.done')}
            leftIcon="check"
            onPress={() => navigation.pop()}
          />
        )}
      </ScreenScaffold>
    );
  }

  return (
    <ColorAnalysisContext.Provider
      value={{
        // A samples-only session has no photo; the context type requires one,
        // but the pipeline never reads it then (both samples are seeded, so no
        // measurement runs). Pass a placeholder to satisfy the type.
        photo: photo ?? EMPTY_PHOTO,
        pitProps,
        dngUri,
        state: {reference, soil},
        setState: setContextState,
      }}>
      <CombinedReview
        photo={photo}
        dngUri={dngUri}
        reference={reference}
        soil={soil}
        overrides={overrides}
        excluded={excluded}
        freshPhoto={freshPhoto}
        pitProps={pitProps}
        title={t('colorCamera.combined.title')}
        selectButton={selectButton}
        enterManuallyButton={enterManuallyButton}
        shareButton={
          photo && fromCamera ? (
            <ShareButton photo={photo} dngUri={dngUri} />
          ) : null
        }
        onEdit={openEditor}
        onReCrop={onReCrop}
        onSwap={onSwap}
        onSaved={onSaved}
        existingColor={existingColor}
        loadable={loadable}
        onLoad={onLoad}
      />
    </ColorAnalysisContext.Provider>
  );
};

// Placeholder for the context's required `photo` in a samples-only session
// (never dereferenced — measurement is skipped when both samples are seeded).
const EMPTY_PHOTO: Photo = {uri: '', width: 0, height: 0};

type ReviewProps = {
  // Absent for a samples-only session (no local image): the image area shows a
  // Load button / no-image placeholder instead of the photo.
  photo?: Photo;
  dngUri?: string;
  reference: CropResult;
  soil: CropResult;
  overrides: Overrides;
  excluded: Excluded;
  freshPhoto?: boolean;
  pitProps: SoilPitInputScreenProps;
  title: string;
  selectButton: React.ReactNode;
  enterManuallyButton: React.ReactNode;
  shareButton: React.ReactNode;
  onEdit: (which: Which) => void;
  onReCrop: (which: Which) => void;
  onSwap: () => void;
  onSaved?: () => void;
  // The depth's saved image colour, if any — gates the in-screen Delete.
  existingColor?: MunsellColor;
  loadable?: boolean;
  onLoad?: () => Promise<void>;
};

const CombinedReview = ({
  photo,
  dngUri,
  reference,
  soil,
  overrides,
  excluded,
  freshPhoto,
  pitProps,
  title,
  selectButton,
  enterManuallyButton,
  shareButton,
  onEdit,
  onReCrop,
  onSwap,
  onSaved,
  existingColor,
  loadable,
  onLoad,
}: ReviewProps) => {
  const {t} = useTranslation();
  const dispatch = useDispatch();
  const navigation = useNavigation();
  const {reference: selectedRef} = useSelectedReference();
  const {measured, colorResult, loading, error} = useColorPipeline(overrides);
  const refSheetRef = useRef<ModalHandle>(null);

  // Explicit Load of a samples-only session's image (from S3). Local state for
  // the in-progress spinner + error; on success the host swaps in the full
  // photo session, which remounts this screen and resets these.
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState(false);
  const doLoad = useCallback(() => {
    if (!onLoad) {
      return;
    }
    setDownloading(true);
    setDownloadError(false);
    onLoad()
      .catch(err => {
        console.warn('[combinedColor] image load failed', err);
        setDownloadError(true);
      })
      .finally(() => setDownloading(false));
  }, [onLoad]);

  // Masked crop thumbnails: each region's image with its non-selected (unkept)
  // buckets whited out — the same view as the dominant-colour editor's big
  // preview. Built from the SAME histogram loader the editor uses (full-res
  // native palette) and the SAME kept set (saved exclusions when present, else
  // the automatic default), so the grid thumbnail, the editor, and the measured
  // colour all agree. Computed off the render thread; falls back to the plain crop
  // until ready / when there's no image.
  const [maskedCrops, setMaskedCrops] = useState<{
    reference?: string;
    soil?: string;
  }>({});
  const refBase64 = reference.photo.base64;
  const soilBase64 = soil.photo.base64;
  const excludedRef = excluded.reference;
  const excludedSoil = excluded.soil;
  useEffect(() => {
    if (!photo) {
      setMaskedCrops({});
      return;
    }
    let cancelled = false;
    const build = async (
      region: CropResult,
      excludedMeans?: LinearRgb[],
    ): Promise<string | undefined> => {
      try {
        const hist = await buildRoiHistogramLoader(region, photo, dngUri)();
        return maskedBase64(hist, keptForDisplay(hist, excludedMeans));
      } catch (err) {
        console.warn('[combinedColor] mask preview failed', err);
        return undefined;
      }
    };
    (async () => {
      const [ref, soilMask] = await Promise.all([
        build(reference, excludedRef),
        build(soil, excludedSoil),
      ]);
      if (!cancelled) {
        setMaskedCrops({reference: ref, soil: soilMask});
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [photo, dngUri, reference, soil, excludedRef, excludedSoil]);

  const displayColor: MunsellColor | undefined = colorResult
    ? 'result' in colorResult
      ? colorResult.result
      : colorResult.invalidResult
    : undefined;
  const displayRgb = displayColor ? munsellToRGB(displayColor) : undefined;
  const displayColorCss = displayRgb
    ? cssRgb([displayRgb[0], displayRgb[1], displayRgb[2]] as Rgb255)
    : undefined;

  const refExpectedCss = selectedRef
    ? cssRgb(toRgb255(selectedRef.expected))
    : undefined;

  const soilCorrectedCss = useMemo<string | undefined>(() => {
    if (!measured?.predicted) {
      return undefined;
    }
    const chip = munsellToRGB({
      colorHue: measured.predicted[0],
      colorValue: measured.predicted[1],
      colorChroma: measured.predicted[2],
    });
    return chip ? cssRgb([chip[0], chip[1], chip[2]] as Rgb255) : undefined;
  }, [measured?.predicted]);

  const referenceColumn: PipelineColumn = {
    heading: t('soil.color.reference'),
    cropBase64: maskedCrops.reference ?? refBase64,
    measuredRgb: measured?.referenceRgb,
    finalCss: refExpectedCss,
    finalLabel: t('colorCamera.info.refCard'),
  };
  const soilColumn: PipelineColumn = {
    heading: t('soil.color.soil'),
    cropBase64: maskedCrops.soil ?? soilBase64,
    measuredRgb: measured?.soilRgb,
    finalCss: soilCorrectedCss,
    finalLabel: t('colorCamera.info.resultChip'),
  };

  const onSave = useMemo(() => {
    // Only saveable with a result AND both ROIs actually set — the ROIs are
    // part of what we persist, so saving without them would write a colour the
    // screen can't later restore (it would re-prompt cropping on return). This
    // also means we never cache/enqueue the image unless the save is valid.
    if (!colorResult || !reference.displayRoi || !soil.displayRoi) {
      return undefined;
    }
    const color: MunsellColor =
      'result' in colorResult ? colorResult.result : colorResult.invalidResult;
    return () => {
      // Write the explicit image slot (colorImage*) plus the session-restore
      // fields — the measured linear samples, the display ROIs, and the chosen
      // reference card (§2c/§2d). The backend derives the legacy colorHue /
      // colorPhotoUsed (manual-wins), so we never write those here.
      dispatch(
        updateDepthDependentSoilData({
          siteId: pitProps.siteId,
          depthInterval: pitProps.depthInterval.depthInterval,
          colorImageHue: color.colorHue,
          colorImageValue: color.colorValue,
          colorImageChroma: color.colorChroma,
          colorReferenceSample: measured?.referenceLinear ?? null,
          colorSoilSample: measured?.soilLinear ?? null,
          colorReferenceRoi: reference.displayRoi ?? null,
          colorSoilRoi: soil.displayRoi ?? null,
          colorExcludedBucketsRef: excluded.reference ?? null,
          colorExcludedBucketsSoil: excluded.soil ?? null,
          colorReferenceCardId: selectedRef?.id ?? null,
          // A freshly captured/picked image is new bytes not yet on S3 — reset
          // the upload markers so the single-source model sees it as pending (and
          // the uploader re-sends it), overwriting any stale "uploaded" markers
          // left by a prior image at this (site, depth). A re-opened image keeps
          // its markers (it already matches S3).
          ...(photo && freshPhoto
            ? {colorImageJpegUploaded: null, colorImageRawUploaded: null}
            : {}),
        }),
      );
      trackSoilObservation({
        input_type: 'soil_color',
        input_method: 'photo',
        site_id: pitProps.siteId,
        depthInterval: pitProps.depthInterval.depthInterval,
      });
      // Commit the full-res capture into the deterministic local cache (§2f).
      // Only when there's an actual image — a samples-only save (e.g. changing
      // the reference card with no image) writes the colour fields above but has
      // nothing to store. Both kinds land in the protected tier under the
      // deterministic name. A fresh image's source is a disposable temp we own
      // (a capture's tmp file, or a pick's picker/soilColorLoaded copy) so we
      // `consume` it — moved/renamed in, not copied (atomic, no transient
      // doubling, so this can't fail for lack of space). A re-opened image's
      // source already IS the committed store file (freshPhoto=false) → no-op.
      // The upload marker stays unset until the uploader sends it (single-source).
      const depth = pitProps.depthInterval.depthInterval;
      if (photo) {
        const capture = photo;
        const captureDng = dngUri;
        (async () => {
          await putProtectedImage(pitProps.siteId, depth, 'jpeg', capture.uri, {
            consume: !!freshPhoto,
          });
          if (captureDng) {
            await putProtectedImage(pitProps.siteId, depth, 'raw', captureDng, {
              consume: !!freshPhoto,
            });
          }
          // Backstop: `consume` already moved the source out on the normal path;
          // this only does real work if the move fell back to a copy (so the
          // original temp is still around) — a no-op otherwise.
          if (freshPhoto) {
            deleteFileSafe(capture.uri);
            deleteFileSafe(captureDng);
          }
        })().catch(err =>
          console.warn('[colorImageStore] protect-on-save failed', err),
        );
      }
      // After an image save the host ColorScreen clears the photo session so
      // the Landing selector re-appears (§12 U2). Without a host handler this
      // screen IS the route's content, so a single pop returns to soil data.
      if (onSaved) {
        onSaved();
      } else {
        navigation.pop();
      }
    };
  }, [
    colorResult,
    dispatch,
    navigation,
    pitProps,
    photo,
    dngUri,
    measured,
    reference,
    soil,
    excluded,
    selectedRef,
    freshPhoto,
    onSaved,
  ]);

  // Delete the depth's saved image colour (shown only when one exists): clear
  // the image slot + restore fields, drop the local file + pending upload, and
  // return to the Landing. Mirrors ManualColorScreen's in-screen Delete.
  const onDelete = useMemo(() => {
    if (!existingColor) {
      return undefined;
    }
    return () => {
      const depth = pitProps.depthInterval.depthInterval;
      dispatch(
        updateDepthDependentSoilData({
          siteId: pitProps.siteId,
          depthInterval: depth,
          colorImageHue: null,
          colorImageValue: null,
          colorImageChroma: null,
          colorReferenceSample: null,
          colorSoilSample: null,
          colorReferenceRoi: null,
          colorSoilRoi: null,
          colorExcludedBucketsRef: null,
          colorExcludedBucketsSoil: null,
          colorReferenceCardId: null,
          colorImageJpegUploaded: null,
          colorImageRawUploaded: null,
        }),
      );
      deleteColorImage(pitProps.siteId, depth);
      if (onSaved) {
        onSaved();
      } else {
        navigation.pop();
      }
    };
  }, [existingColor, dispatch, pitProps, onSaved, navigation]);

  return (
    <ScreenScaffold AppBar={<AppBar title={title} />}>
      <SafeScrollViewWithFab>
        <Column padding="md" space="md">
          {enterManuallyButton}

          {photo ? (
            <PhotoWithRois
              photo={photo}
              reference={reference}
              soil={soil}
              onReCrop={onReCrop}
              shareButton={shareButton}
            />
          ) : (
            <NoPhotoArea
              loadable={!!loadable}
              loading={downloading}
              error={downloadError}
              onLoad={doLoad}
            />
          )}

          {selectButton}

          <ReferenceColorPicker />

          <ColorPipelineGrid
            reference={referenceColumn}
            soil={soilColumn}
            // The ROI (re-crop), histogram (editor) and swap edits need pixels —
            // hide them in a samples-only session. The reference-card picker
            // stays, so the user can still re-pick the card with no image.
            onSelectColor={photo ? onEdit : undefined}
            onSelectPhoto={photo ? onReCrop : undefined}
            onSelectReferenceCard={() => refSheetRef.current?.onOpen()}
            onSwap={photo ? onSwap : undefined}
          />
          <ReferenceCardSheet sheetRef={refSheetRef} />

          {loading && (
            <Text variant="body2" italic textAlign="center">
              {t('colorCamera.combined.measuring')}
            </Text>
          )}
          {error && (
            <Text variant="body2" color="error.main" textAlign="center">
              {t('colorCamera.combined.measure_failed')}
            </Text>
          )}
          {displayColor && (
            <Column alignItems="center" space="sm">
              <Text variant="body1-strong">
                {`${t('colorCamera.combined.result')}: ${munsellToString(displayColor)}`}
              </Text>
              <Box
                width={`${SWATCH_SIZE}px`}
                height={`${SWATCH_SIZE}px`}
                borderWidth="1px"
                borderColor={CELL_BORDER_COLOR}
                borderRadius={`${CELL_BORDER_RADIUS}px`}
                bg={displayColorCss}
              />
            </Column>
          )}

          <PhotoConditions {...pitProps} />

          {onDelete && (
            <ContainedButton
              label={t('general.delete')}
              leftIcon="delete"
              stretchToFit={true}
              onPress={onDelete}
            />
          )}
        </Column>
      </SafeScrollViewWithFab>
      <Fab
        label={t('general.save')}
        leftIcon="check"
        disabled={!onSave}
        onPress={onSave}
      />
    </ScreenScaffold>
  );
};

// Tap-to-pick alternative to the ReferenceColorPicker dropdown, opened by
// tapping the "ref card" swatch in the pipeline grid. Uses the SAME standard
// bottom sheet + menu (FormOverlaySheet + SelectMenuList with swatches) and the
// SAME sticky-selection config as the dropdown, so the two look identical and
// stay in sync.
const ReferenceCardSheet = ({
  sheetRef,
}: {
  sheetRef: React.RefObject<ModalHandle | null>;
}) => {
  const selectProps = useReferenceSelectProps();
  return (
    <FormOverlaySheet ref={sheetRef}>
      <SelectMenuList<string, false> {...selectProps} modalRef={sheetRef} />
    </FormOverlaySheet>
  );
};

// Image area for a samples-only session (no local image). Shows a Load button
// when the image is on S3 (loadable), a spinner while downloading, and an
// inline error on failure; otherwise a plain "no image" placeholder. The result
// + card picker below still work, so the user can re-pick the reference card.
const NoPhotoArea = ({
  loadable,
  loading,
  error,
  onLoad,
}: {
  loadable: boolean;
  loading: boolean;
  error: boolean;
  onLoad: () => void;
}) => {
  const {t} = useTranslation();
  return (
    <Box
      width="100%"
      style={styles.noPhotoBox}
      alignSelf="center"
      backgroundColor="#D9D9D9"
      alignItems="center"
      justifyContent="center">
      {loading ? (
        <ActivityIndicator size="large" />
      ) : loadable ? (
        <Column alignItems="center" space="sm" padding="md">
          {error && (
            <Text variant="body2" color="error.main" textAlign="center">
              {t('colorCamera.combined.load_failed')}
            </Text>
          )}
          <ContainedButton
            label={t('colorCamera.combined.load_image')}
            leftIcon="file-download"
            onPress={onLoad}
          />
        </Column>
      ) : (
        <Text variant="body2" color="text.secondary">
          {t('colorCamera.combined.no_image')}
        </Text>
      )}
    </Box>
  );
};

// Photo preview with the reference/soil crop rectangles overlaid. Percentage
// positioned inside an aspect-correct box (prototype-grade; the classic home
// screen does pixel-exact letterbox math).
const PhotoWithRois = ({
  photo,
  reference,
  soil,
  onReCrop,
  shareButton,
}: {
  photo: Photo;
  reference: CropResult;
  soil: CropResult;
  onReCrop: (which: Which) => void;
  shareButton?: React.ReactNode;
}) => {
  const {t} = useTranslation();
  const aspect =
    photo.width && photo.height ? photo.width / photo.height : 3 / 4;
  const boxStyle = [styles.photoBox, {aspectRatio: aspect}];

  // Per-region quality outline (same metric/threshold as the capture guide):
  // green/solid when the cropped region is uniform enough, red/dashed when it
  // has too much contrast (shadow edge, two materials). Computed AFTER paint
  // (jpeg-js decode of each thumbnail is ~100ms — doing it synchronously in
  // render blocked the review screen); the outline defaults to "good" and
  // updates a moment later.
  const [quality, setQuality] = useState<{ref: boolean; soil: boolean} | null>(
    null,
  );
  const refB64 = reference.photo.base64;
  const soilB64 = soil.photo.base64;
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      const ref = isBadQuality(cropColorVariance(refB64));
      const soilBad2 = isBadQuality(cropColorVariance(soilB64));
      if (!cancelled) {
        setQuality({ref, soil: soilBad2});
      }
    }, 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [refB64, soilB64]);
  const refBad = quality?.ref ?? false;
  const soilBad = quality?.soil ?? false;

  return (
    <Box
      width="100%"
      style={boxStyle}
      alignSelf="center"
      backgroundColor="#D9D9D9">
      <Image
        // cache:'reload' — the store reuses one deterministic filename per
        // (site,depth), so iOS's URL-keyed image cache would otherwise serve a
        // stale/failed decode from an earlier capture at the same path.
        source={{uri: photo.uri, cache: 'reload'}}
        resizeMode="contain"
        style={styles.photo}
      />
      {reference.displayRoi && (
        <RoiRect
          roi={reference.displayRoi}
          color={refBad ? QUALITY_BAD_COLOR : QUALITY_GOOD_COLOR}
          dashed={refBad}
          label={t('soil.color.reference')}
          onPress={() => onReCrop('reference')}
        />
      )}
      {soil.displayRoi && (
        <RoiRect
          roi={soil.displayRoi}
          color={soilBad ? QUALITY_BAD_COLOR : QUALITY_GOOD_COLOR}
          dashed={soilBad}
          label={t('soil.color.soil')}
          onPress={() => onReCrop('soil')}
        />
      )}
      {shareButton && (
        <Box position="absolute" top="8px" right="8px">
          {shareButton}
        </Box>
      )}
    </Box>
  );
};

const RoiRect = ({
  roi,
  color,
  label,
  onPress,
  dashed = false,
}: {
  roi: {x: number; y: number; w: number; h: number};
  color: string;
  label: string;
  onPress: () => void;
  dashed?: boolean;
}) => {
  const rectStyle = [
    styles.roiRect,
    {
      left: `${roi.x * 100}%` as const,
      top: `${roi.y * 100}%` as const,
      width: `${roi.w * 100}%` as const,
      height: `${roi.h * 100}%` as const,
      borderColor: color,
      borderStyle: (dashed ? 'dashed' : 'solid') as 'dashed' | 'solid',
    },
  ];
  const labelStyle = [
    styles.roiLabel,
    {
      left: `${roi.x * 100}%` as const,
      top: `${Math.max(0, roi.y * 100 - 6)}%` as const,
      backgroundColor: color,
    },
  ];
  return (
    <>
      <Pressable onPress={onPress} style={rectStyle} />
      <RNView pointerEvents="none" style={labelStyle}>
        <RNText style={styles.roiLabelText}>{label}</RNText>
      </RNView>
    </>
  );
};

const styles = StyleSheet.create({
  photo: {width: '100%', height: '100%'},
  photoBox: {maxHeight: 320},
  noPhotoBox: {aspectRatio: 4 / 3, maxHeight: 320, borderRadius: 4},
  roiRect: {position: 'absolute', borderWidth: 2},
  roiLabel: {position: 'absolute', paddingHorizontal: 4, paddingVertical: 1},
  roiLabelText: {color: '#fff', fontSize: 11, fontWeight: '600'},
});
