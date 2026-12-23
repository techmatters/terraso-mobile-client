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

import {Platform, PressableProps, StyleSheet} from 'react-native';
import {Surface} from 'react-native-paper';
import {useSafeAreaInsets} from 'react-native-safe-area-context';

import {ContainedButton} from 'terraso-mobile-client/components/buttons/ContainedButton';
import {IconName} from 'terraso-mobile-client/components/icons/Icon';
import {convertColorProp} from 'terraso-mobile-client/components/util/nativeBaseAdapters';

type Positioning = 'BottomRight' | 'BottomCenter';

export type FabProps = {
  label: string;
  leftIcon?: IconName;
  disabled?: boolean;
  onPress?: PressableProps['onPress'];
  positioning?: Positioning;
  testID?: string;
};

export const Fab = ({
  label,
  leftIcon,
  disabled,
  onPress,
  positioning = 'BottomRight',
  testID,
}: FabProps) => {
  const {bottom} = useSafeAreaInsets();
  const surfacePositionStyle =
    positioning === 'BottomCenter'
      ? styles.surfaceBottomCenter
      : styles.surfaceBottomRight;

  // On Android, add safe area inset to position above soft navigation buttons
  // On iOS, use 0 to preserve current behavior (16px margin already provides spacing)
  const bottomPosition = Platform.OS === 'android' ? bottom : 0;

  return (
    <Surface
      style={[styles.surface, surfacePositionStyle, {bottom: bottomPosition}]}
      elevation={2}>
      <ContainedButton
        testID={testID}
        label={label}
        leftIcon={leftIcon}
        disabled={disabled}
        size="lg"
        onPress={onPress}
      />
    </Surface>
  );
};

const styles = StyleSheet.create({
  surface: {
    position: 'absolute',
    margin: 16,
    // Match the inner ContainedButton's default fill: lets Fabric compute the
    // elevation=2 shadow from a solid background instead of rasterising
    // child alpha (RN advice warning). Shape + radius match the button
    // exactly, so pressed/disabled state is still rendered by the button
    // on top with no slivers showing through.
    backgroundColor: convertColorProp('primary.main'),
    borderRadius: 4,
  },
  surfaceBottomRight: {
    right: 0,
  },
  surfaceBottomCenter: {
    alignSelf: 'center',
  },
});
