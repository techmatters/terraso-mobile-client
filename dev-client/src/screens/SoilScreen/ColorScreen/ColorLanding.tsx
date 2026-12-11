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

import {useCallback, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {ActivityIndicator, Pressable, StyleSheet} from 'react-native';

import {DoneFab} from 'terraso-mobile-client/components/buttons/common/DoneFab';
import {Icon} from 'terraso-mobile-client/components/icons/Icon';
import {
  ImagePicker,
  Photo,
} from 'terraso-mobile-client/components/inputs/image/ImagePicker';
import {
  Box,
  Column,
  Heading,
  Paragraph,
  Row,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {SiteRoleContextProvider} from 'terraso-mobile-client/context/SiteRoleContext';
import {
  fullMunsellColor,
  munsellToRGB,
  munsellToString,
} from 'terraso-mobile-client/model/color/colorConversions';
import {MunsellColor} from 'terraso-mobile-client/model/color/types';
import {colorImageCache} from 'terraso-mobile-client/model/rawColor/colorImageCache.default';
import {useNavigation} from 'terraso-mobile-client/navigation/hooks/useNavigation';
import {
  RestoredImageSession,
  restoreImageMetaOnly,
  restoreImageSession,
} from 'terraso-mobile-client/screens/SoilScreen/ColorScreen/colorImageRestore';
import {SoilPitInputScreenProps} from 'terraso-mobile-client/screens/SoilScreen/components/SoilPitInputScreenScaffold';
import {useSelector} from 'terraso-mobile-client/store';
import {selectDepthDependentData} from 'terraso-mobile-client/store/selectors';

// One of the two method cards. Shows the method's current colour (swatch +
// Munsell string) when present, otherwise the "enter/add" prompt.
const MethodCard = ({
  title,
  prompt,
  color,
  loading,
  onPress,
}: {
  title: string;
  prompt: string;
  color: MunsellColor | undefined;
  loading?: boolean;
  onPress: () => void;
}) => (
  <Pressable onPress={onPress} accessibilityRole="button" disabled={loading}>
    <Row style={styles.card} alignItems="center" space="md">
      <Column flex={1}>
        <Text variant="body1-strong">{title}</Text>
        {color ? (
          <Text variant="body1">{munsellToString(color)}</Text>
        ) : (
          <Text variant="body1" color="text.secondary">
            {prompt}
          </Text>
        )}
      </Column>
      {color && (
        <Box
          width="40px"
          height="40px"
          borderWidth="1px"
          borderColor="grey.700"
          borderRadius="4px"
          bg={`rgb(${munsellToRGB(color).join(', ')})`}
        />
      )}
      {loading ? (
        <ActivityIndicator />
      ) : (
        <Icon name="chevron-right" color="action.active" />
      )}
    </Row>
  </Pressable>
);

// The separated colour-entry landing (§12): pick Manual or Image. Manual pushes
// the manual screen; Image opens the source sheet (camera/gallery/file) →
// ColorScreen renders the image pipeline. Only this screen shows the two colours
// separately — everywhere else uses the backend-derived manual-wins colour.
export const ColorLanding = ({
  onPickImage,
  onOpenImage,
  ...props
}: SoilPitInputScreenProps & {
  onPickImage: (photo: Photo, dngUri?: string) => void;
  onOpenImage: (session: RestoredImageSession) => void;
}) => {
  const {t} = useTranslation();
  const navigation = useNavigation();
  const data = useSelector(selectDepthDependentData(props));
  const [restoring, setRestoring] = useState(false);

  const depth = props.depthInterval.depthInterval;
  // Open the image screen (instead of the source picker) when there's anything
  // to show: a locally-cached image, OR stored samples (so the user can re-pick
  // the reference card / Load the image even with no local file).
  const hasLocal = !!colorImageCache.getLocalImage(props.siteId, depth, 'jpeg');
  const hasSamples =
    data.colorReferenceSample != null && data.colorSoilSample != null;
  const canOpenImage = hasLocal || hasSamples;

  // Full local restore when the file is present; otherwise the samples-only
  // session (no decode/network) which offers a Load button when downloadable.
  const onOpenExisting = useCallback(() => {
    setRestoring(true);
    restoreImageSession(props.siteId, depth, data)
      .then(session => {
        const resolved =
          session ?? restoreImageMetaOnly(props.siteId, depth, data);
        if (resolved) {
          onOpenImage(resolved);
        }
      })
      .catch(err => console.warn('[colorLanding] restore failed', err))
      .finally(() => setRestoring(false));
  }, [props.siteId, depth, data, onOpenImage]);

  const manualColor = fullMunsellColor({
    colorHue: data.colorManualHue,
    colorValue: data.colorManualValue,
    colorChroma: data.colorManualChroma,
  });
  const imageColor = fullMunsellColor({
    colorHue: data.colorImageHue,
    colorValue: data.colorImageValue,
    colorChroma: data.colorImageChroma,
  });

  const onManual = useCallback(
    () => navigation.navigate('SOIL_INPUT_soilColorManual', props),
    [navigation, props],
  );

  const onUseCamera = useCallback(
    () =>
      navigation.navigate('PREVIEW_CAPTURE', {
        pitProps: props,
        mode: 'auto',
        destination: 'SOIL_INPUT_soilColor',
        guideControls: true,
      }),
    [navigation, props],
  );

  return (
    <SiteRoleContextProvider siteId={props.siteId}>
      <Column padding="md" space="lg">
        <Heading variant="h6">{t('soil.color.title')}</Heading>

        <MethodCard
          title={t('soil.color.method.manual')}
          prompt={t('colorCamera.combined.enter_manually')}
          color={manualColor}
          onPress={onManual}
        />

        <ImagePicker
          onPick={onPickImage}
          featureName={t('soil.color.title')}
          onUseCameraOverride={onUseCamera}>
          {onOpen => (
            <MethodCard
              title={t('soil.color.method.image')}
              prompt={t('colorCamera.combined.automatic_entry')}
              color={imageColor}
              loading={restoring}
              onPress={canOpenImage ? onOpenExisting : onOpen}
            />
          )}
        </ImagePicker>

        <Paragraph variant="body2" color="text.secondary">
          {t('soil.color.method.note')}
        </Paragraph>
      </Column>

      <Box position="absolute" right="0" bottom="0">
        <DoneFab />
      </Box>
    </SiteRoleContextProvider>
  );
};

const styles = StyleSheet.create({
  card: {
    borderWidth: 1,
    borderColor: '#999999',
    borderRadius: 6,
    padding: 16,
  },
});
