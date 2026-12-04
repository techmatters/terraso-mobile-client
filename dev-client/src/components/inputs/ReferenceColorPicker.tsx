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

import {useCallback, useMemo} from 'react';
import {useTranslation} from 'react-i18next';
import {StyleSheet, View} from 'react-native';

import {Select} from 'terraso-mobile-client/components/inputs/Select';
import {linearToSrgb255} from 'terraso-mobile-client/model/color/colorDetection';
import {
  listAvailableReferences,
  ReferenceColor,
} from 'terraso-mobile-client/model/rawColor/referenceColors';
import {useSelectedReference} from 'terraso-mobile-client/model/rawColor/referenceColorSelection';

// Sticky reference-color dropdown, used on the Picture-Taking screens to let
// the user pick which physical card their capture's reference ROI is
// showing. Consumes listAvailableReferences() so a future custom-refs feature
// slots in without touching this component. Selection persists via
// useSelectedReference (MMKV) — the dropdown remembers the last choice
// across captures and app restarts.

const referenceCss = (reference: ReferenceColor): string =>
  `rgb(${linearToSrgb255(reference.expected.r)}, ${linearToSrgb255(
    reference.expected.g,
  )}, ${linearToSrgb255(reference.expected.b)})`;

// The little colour square shown beside each reference option (its expected
// linear colour, display-encoded). Exported so the tap-to-pick sheet renders
// the identical swatch as the dropdown.
export const ReferenceSwatch = ({reference}: {reference?: ReferenceColor}) => {
  const swatchStyle = [
    styles.swatch,
    {backgroundColor: reference ? referenceCss(reference) : '#ccc'},
  ];
  return <View style={swatchStyle} />;
};

/**
 * Shared Select/SelectMenuList config for the reference picker — options,
 * current value, swatch adornment, and label formatting. Both the dropdown
 * (this component's Select) and the tap-a-swatch sheet consume this so they
 * present an identical menu and write the same sticky selection.
 */
export const useReferenceSelectProps = () => {
  const {t} = useTranslation();
  const references = useMemo(() => [...listAvailableReferences()], []);
  const {reference, setReferenceId} = useSelectedReference();
  const byId = useMemo(
    () => new Map(references.map(r => [r.id, r] as const)),
    [references],
  );
  const options = useMemo(() => references.map(r => r.id), [references]);

  const renderValue = useCallback(
    (id: string) => {
      const ref = byId.get(id);
      if (!ref) {
        return id;
      }
      const suffix = ref.notRecommended
        ? ` (${t('colorCamera.referencePicker.notRecommended')})`
        : '';
      return `${ref.label}${suffix}`;
    },
    [byId, t],
  );

  const renderStartAdornment = useCallback(
    (id: string) => <ReferenceSwatch reference={byId.get(id)} />,
    [byId],
  );

  return {
    nullable: false as const,
    options,
    value: reference?.id ?? options[0] ?? '',
    onValueChange: setReferenceId,
    renderValue,
    renderStartAdornment,
    // The swatch + trailing check already mark the selection, so skip the grey
    // selected-row wash; tighten the rows a bit too.
    dense: true,
    selectedBackground: false,
  };
};

export type ReferenceColorPickerProps = {
  /** Shown above the dropdown. Defaults to the i18n label. */
  label?: string;
  /** Called after the selection changes. The selected reference is also
   *  reflected in `useSelectedReference()` for any other subscriber. */
  onChange?: (reference: ReferenceColor) => void;
  disabled?: boolean;
};

export const ReferenceColorPicker = ({
  label,
  onChange,
  disabled,
}: ReferenceColorPickerProps) => {
  const {t} = useTranslation();
  const selectProps = useReferenceSelectProps();

  const onValueChange = useCallback(
    (id: string) => {
      selectProps.onValueChange(id);
      if (onChange) {
        const next = listAvailableReferences().find(r => r.id === id);
        if (next) {
          onChange(next);
        }
      }
    },
    [selectProps, onChange],
  );

  return (
    <Select<string, false>
      {...selectProps}
      onValueChange={onValueChange}
      label={label ?? t('colorCamera.referencePicker.label')}
      disabled={disabled}
    />
  );
};

const styles = StyleSheet.create({
  swatch: {
    width: 24,
    height: 24,
    borderRadius: 4,
    borderWidth: 1,
    borderColor: '#999',
  },
});
