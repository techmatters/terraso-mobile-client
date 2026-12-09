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

import {useCallback, useMemo, useState} from 'react';
import {useTranslation} from 'react-i18next';
import {StyleSheet} from 'react-native';
import Animated, {LinearTransition} from 'react-native-reanimated';

import {trackSoilObservation} from 'terraso-mobile-client/analytics/soilObservationTracking';
import {DoneFab} from 'terraso-mobile-client/components/buttons/common/DoneFab';
import {ContainedButton} from 'terraso-mobile-client/components/buttons/ContainedButton';
import {Select} from 'terraso-mobile-client/components/inputs/Select';
import {
  Box,
  Column,
  Heading,
  Row,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {RestrictBySiteRole} from 'terraso-mobile-client/components/restrictions/RestrictByRole';
import {SiteRoleContextProvider} from 'terraso-mobile-client/context/SiteRoleContext';
import {
  fullMunsellColor,
  munsellToRGB,
  munsellToString,
  parseMunsellHue,
  renderMunsellHue,
} from 'terraso-mobile-client/model/color/colorConversions';
import {
  ColorProperties,
  ColorPropertyUpdate,
  updateColorSelections,
  validProperties,
} from 'terraso-mobile-client/model/color/soilColorValidation';
import {
  isProjectViewer,
  SITE_EDITOR_ROLES,
} from 'terraso-mobile-client/model/permissions/permissions';
import {
  ColorChroma,
  ColorHueSubstep,
  ColorValue,
  SoilColorHue,
  soilColorHues,
  updateDepthDependentSoilData,
} from 'terraso-mobile-client/model/soilData/soilDataSlice';
import {
  SoilPitInputScreenProps,
  SoilPitInputScreenScaffold,
} from 'terraso-mobile-client/screens/SoilScreen/components/SoilPitInputScreenScaffold';
import {useDispatch, useSelector} from 'terraso-mobile-client/store';
import {
  selectDepthDependentData,
  selectUserRoleSite,
} from 'terraso-mobile-client/store/selectors';

// Manual Munsell entry for the separated colour UX (§12). Writes the manual slot
// (`colorManual*`) directly — never the legacy `colorHue`/`colorPhotoUsed`, which
// the backend derives (manual-wins). Pared down vs the old ManualWorkflow: just
// the hue/value/chroma selects + Delete + Done, no "use photo" and no
// delete-confirm prompt.
export const ManualColorScreen = (props: SoilPitInputScreenProps) => {
  const {t} = useTranslation();
  const dispatch = useDispatch();
  const data = useSelector(selectDepthDependentData(props));

  const userRole = useSelector(state =>
    selectUserRoleSite(state, props.siteId),
  );
  const isViewer = useMemo(() => isProjectViewer(userRole), [userRole]);

  // Seed the selectors from the manual slot (not the legacy color_hue).
  const {hue: initialHue, substep: initialSubstep} = renderMunsellHue({
    colorHue: data.colorManualHue,
    colorChroma: data.colorManualChroma,
  });
  const [color, setColor] = useState<ColorProperties>({
    hue: initialHue as SoilColorHue | null,
    substep: initialSubstep,
    value: (data.colorManualValue ?? null) as ColorValue | null,
    chroma: (data.colorManualChroma ?? null) as ColorChroma | null,
  });

  const save = useCallback(
    (next: ColorProperties) => {
      const hue = parseMunsellHue(next);
      dispatch(
        updateDepthDependentSoilData({
          siteId: props.siteId,
          depthInterval: props.depthInterval.depthInterval,
          colorManualHue: hue,
          colorManualValue: next.value,
          colorManualChroma: next.chroma,
        }),
      );
      if (hue != null && next.value != null && next.chroma != null) {
        trackSoilObservation({
          input_type: 'soil_color',
          input_method: 'manual',
          site_id: props.siteId,
          depthInterval: props.depthInterval.depthInterval,
        });
      }
    },
    [dispatch, props.siteId, props.depthInterval.depthInterval],
  );

  const updateColor = useCallback(
    (update: ColorPropertyUpdate) => {
      const next = updateColorSelections(color, update);
      setColor(next);
      save(next);
    },
    [color, save],
  );

  const onDelete = useCallback(() => {
    const cleared: ColorProperties = {
      hue: null,
      substep: null,
      value: null,
      chroma: null,
    };
    setColor(cleared);
    dispatch(
      updateDepthDependentSoilData({
        siteId: props.siteId,
        depthInterval: props.depthInterval.depthInterval,
        colorManualHue: null,
        colorManualValue: null,
        colorManualChroma: null,
      }),
    );
  }, [dispatch, props.siteId, props.depthInterval.depthInterval]);

  const validOptions = useMemo(() => validProperties(color), [color]);

  // The persisted manual colour (for the result swatch), independent of the
  // transient selector state.
  const manualColor = useMemo(
    () =>
      fullMunsellColor({
        colorHue: data.colorManualHue,
        colorValue: data.colorManualValue,
        colorChroma: data.colorManualChroma,
      }),
    [data.colorManualHue, data.colorManualValue, data.colorManualChroma],
  );

  return (
    <SoilPitInputScreenScaffold {...props}>
      <SiteRoleContextProvider siteId={props.siteId}>
        <Column padding="md" space="md">
          <Heading variant="h6">{t('soil.color.title')}</Heading>

          <Row rowGap={24} flexWrap="wrap" alignItems="center">
            {color.hue !== 'N' && (
              <>
                <Select
                  disabled={isViewer}
                  nullable
                  options={validOptions.substeps}
                  value={color.substep}
                  label={t('soil.color.hue')}
                  onValueChange={(v: ColorHueSubstep | null) =>
                    updateColor({substep: v})
                  }
                  renderValue={value => value.toString()}
                  {...styles.propertySelect}
                />
                <Box flex={1} />
              </>
            )}
            <Animated.View layout={LinearTransition}>
              <Select
                disabled={isViewer}
                nullable
                options={soilColorHues}
                value={color.hue}
                label={t('soil.color.hue')}
                onValueChange={(v: SoilColorHue | null) =>
                  updateColor({hue: v})
                }
                renderValue={value => value}
                {...styles.propertySelect}
              />
            </Animated.View>
            {color.hue === 'N' && <Box flex={1} />}
            <Animated.View layout={LinearTransition}>
              <Select
                disabled={isViewer}
                nullable
                value={color.value}
                options={validOptions.values}
                onValueChange={(v: ColorValue | null) =>
                  updateColor({value: v})
                }
                renderValue={value => value.toString()}
                label={t('soil.color.value')}
                {...styles.propertySelect}
              />
            </Animated.View>
            <Animated.View layout={LinearTransition} style={styles.slash}>
              <Heading variant="h6" textAlign="center">
                /
              </Heading>
            </Animated.View>
            {color.chroma !== 0 && (
              <Select
                disabled={isViewer}
                nullable
                value={color.chroma}
                options={validOptions.chromas}
                onValueChange={(v: ColorChroma | null) =>
                  updateColor({chroma: v})
                }
                renderValue={chroma => chroma.toString()}
                label={t('soil.color.chroma')}
                {...styles.propertySelect}
              />
            )}
          </Row>

          {manualColor && (
            <Row alignItems="center" space="md">
              <Box
                width="48px"
                height="48px"
                borderWidth="1px"
                borderColor="grey.700"
                borderRadius="4px"
                bg={`rgb(${munsellToRGB(manualColor).join(', ')})`}
              />
              <Heading variant="h6">{munsellToString(manualColor)}</Heading>
            </Row>
          )}

          <RestrictBySiteRole role={SITE_EDITOR_ROLES}>
            {manualColor && (
              <ContainedButton
                label={t('general.delete')}
                leftIcon="delete"
                onPress={onDelete}
              />
            )}
          </RestrictBySiteRole>
        </Column>

        <RestrictBySiteRole role={SITE_EDITOR_ROLES}>
          <Box position="absolute" right="0" bottom="0">
            <DoneFab />
          </Box>
        </RestrictBySiteRole>
      </SiteRoleContextProvider>
    </SoilPitInputScreenScaffold>
  );
};

const styles = StyleSheet.create({
  slash: {
    flex: 1,
  },
  propertySelect: {
    width: 150,
  },
});
