/*
 * Copyright © 2024 Technology Matters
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

import {useCallback, useRef, useState} from 'react';

import {useDefaultSiteDepthRequirements} from 'terraso-mobile-client/components/dataRequirements/commonRequirements';
import {ScreenDataRequirements} from 'terraso-mobile-client/components/dataRequirements/ScreenDataRequirements';
import {Photo} from 'terraso-mobile-client/components/inputs/image/ImagePicker';
import {SiteRoleContextProvider} from 'terraso-mobile-client/context/SiteRoleContext';
import {fullMunsellColor} from 'terraso-mobile-client/model/color/colorConversions';
import {useProtectedImage} from 'terraso-mobile-client/model/rawColor/colorImageInUse';
import {useNavigation} from 'terraso-mobile-client/navigation/hooks/useNavigation';
import {CombinedColorScreen} from 'terraso-mobile-client/screens/ColorAnalysisScreen/CombinedColorScreen';
import {ColorAnalysisContextState} from 'terraso-mobile-client/screens/ColorAnalysisScreen/context/colorAnalysisContext';
import {
  downloadImageSession,
  RestoredImageSession,
} from 'terraso-mobile-client/screens/SoilScreen/ColorScreen/colorImageRestore';
import {ColorLanding} from 'terraso-mobile-client/screens/SoilScreen/ColorScreen/ColorLanding';
import {
  SoilPitInputScreenProps,
  SoilPitInputScreenScaffold,
} from 'terraso-mobile-client/screens/SoilScreen/components/SoilPitInputScreenScaffold';
import {useSelector} from 'terraso-mobile-client/store';
import {selectDepthDependentData} from 'terraso-mobile-client/store/selectors';

export type ColorWorkflow = 'MANUAL' | 'CAMERA';

// The route carries an optional captured photo (from the preview camera's
// round-trip) which the image pipeline consumes.
type ColorScreenProps = SoilPitInputScreenProps & {
  photo?: Photo;
  dngUri?: string;
  initialState?: ColorAnalysisContextState;
};

/**
 * Soil-colour entry (§12). With an active image session — a camera round-trip
 * (route `photo`) or a gallery/file pick (`picked`) — it renders the image
 * pipeline; otherwise the Landing selector (Manual vs Image). Manual entry is its
 * own screen (`SOIL_INPUT_soilColorManual`). Everywhere outside the Landing shows
 * the backend-derived manual-wins colour.
 */
export const ColorScreen = (allProps: ColorScreenProps) => {
  const {photo, dngUri, initialState, ...props} = allProps;
  const navigation = useNavigation();
  const data = useSelector(selectDepthDependentData(props));

  // An image session opened on this screen (vs carried in the route from the
  // camera round-trip): either a fresh pick/capture, or an existing image
  // rehydrated from the local cache (which also carries its restored regions +
  // stored samples).
  const [picked, setPicked] = useState<RestoredImageSession | undefined>();
  // A route-carried camera photo is a FRESH capture and takes precedence over
  // any prior local pick/restore — otherwise that session's samples/ROIs would
  // leak into the new capture. So when `photo` is present, `picked` is ignored.
  const activePhoto = photo ?? picked?.photo;
  const activeDng = photo ? dngUri : picked?.dngUri;
  const activeInitialState = photo ? initialState : picked?.initialState;
  // Stored samples / exclusions / loadable come only from a restored (picked)
  // session — never a fresh camera capture.
  const activeSamples = photo ? undefined : picked?.samples;
  const activeExcluded = photo ? undefined : picked?.excluded;
  const activeLoadable = photo ? undefined : picked?.loadable;
  // Any opened session — a route-carried camera photo, or a pick/restore
  // (which may be samples-only, with no photo). Drives whether we show the
  // image screen vs the Landing.
  const hasSession = !!photo || !!picked;

  // Remount key for the review (CombinedColorScreen). The image store reuses ONE
  // deterministic filename per (site,depth), so the photo URI repeats across
  // captures and can no longer force a remount — a re-capture at the same depth
  // would otherwise keep the previous image, ROIs, and crops. Derive a
  // per-capture sequence from the route `photo` object identity (every popTo
  // delivers a new object) plus a per-pick sequence, so each new image session
  // mounts fresh.
  const captureSeq = useRef(0);
  const seenPhoto = useRef<Photo | undefined>(photo);
  if (photo !== seenPhoto.current) {
    seenPhoto.current = photo;
    if (photo) {
      captureSeq.current += 1;
    }
  }
  const [pickSeq, setPickSeq] = useState(0);
  const sessionKey = photo
    ? `cap-${captureSeq.current}`
    : picked
      ? `pick-${pickSeq}`
      : 'no-photo';

  // Hold this (site, depth) image in the protected tier for as long as the
  // colour feature is open, so the OS can't purge the bytes mid-session; on
  // leaving, uploaded kinds demote back to the evictable tier.
  useProtectedImage(
    props.siteId,
    props.depthInterval.depthInterval,
    {
      jpeg: data.colorImageJpegUploaded != null,
      raw: data.colorImageRawUploaded != null,
    },
    hasSession,
  );

  const onPickImage = useCallback((p: Photo, d?: string) => {
    setPicked({photo: p, dngUri: d, fresh: true});
    setPickSeq(n => n + 1);
  }, []);

  // A NEW image this session — a camera round-trip (route photo) or a fresh
  // pick. NOT a re-opened/downloaded image (those match S3). Drives whether Save
  // resets the upload markers (fresh bytes aren't on S3 yet).
  const freshPhoto = !!photo || !!picked?.fresh;

  // Re-open an existing session (full local image, or samples-only) straight in
  // the review, without the source picker.
  const onOpenImage = useCallback((session: RestoredImageSession) => {
    setPicked(session);
    setPickSeq(n => n + 1);
  }, []);

  // Explicit Load (samples-only session): download the image from S3 and swap
  // in the full photo-present session. Throws on failure so the review shows an
  // error and keeps the Load button.
  const onLoad = useCallback(async () => {
    const full = await downloadImageSession(
      props.siteId,
      props.depthInterval.depthInterval,
      data,
    );
    if (!full) {
      throw new Error('No image available to load');
    }
    setPicked(full);
    setPickSeq(n => n + 1);
  }, [props.siteId, props.depthInterval, data]);

  // End the active photo session so the Landing selector re-appears: drop the
  // locally-picked photo and clear the route-carried camera photo (the preview
  // round-trip leaves it in the route params). Used both after a successful
  // save and when the user backs out without saving (Option B "back = cancel").
  const endImageSession = useCallback(() => {
    setPicked(undefined);
    navigation.setParams({
      photo: undefined,
      dngUri: undefined,
      initialState: undefined,
    });
  }, [navigation]);

  // The image pipeline's "existing colour" is the image slot (not the derived
  // manual-wins one).
  const imageColor = fullMunsellColor({
    colorHue: data.colorImageHue,
    colorValue: data.colorImageValue,
    colorChroma: data.colorImageChroma,
  });

  const requirements = useDefaultSiteDepthRequirements(
    props.siteId,
    props.depthInterval.depthInterval,
  );

  return (
    <ScreenDataRequirements requirements={requirements}>
      {() =>
        hasSession ? (
          <SiteRoleContextProvider siteId={props.siteId}>
            <CombinedColorScreen
              key={sessionKey}
              pitProps={props}
              photo={activePhoto}
              dngUri={activeDng}
              initialState={activeInitialState}
              initialSamples={activeSamples}
              initialExcluded={activeExcluded}
              freshPhoto={freshPhoto}
              cameraCapture={!!photo}
              existingColor={imageColor}
              loadable={activeLoadable}
              onLoad={onLoad}
              onSaved={endImageSession}
              onCancel={endImageSession}
            />
          </SiteRoleContextProvider>
        ) : (
          <SoilPitInputScreenScaffold {...props}>
            <ColorLanding
              {...props}
              onPickImage={onPickImage}
              onOpenImage={onOpenImage}
            />
          </SoilPitInputScreenScaffold>
        )
      }
    </ScreenDataRequirements>
  );
};
