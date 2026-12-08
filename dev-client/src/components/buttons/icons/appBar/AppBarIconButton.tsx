/*
 * Copyright © 2023 Technology Matters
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

import {PressableProps} from 'react-native';

import {IconButton} from 'terraso-mobile-client/components/buttons/icons/IconButton';
import {IconName} from 'terraso-mobile-client/components/icons/Icon';

export type AppBarIconButtonProps = {
  name: IconName;
  accessibilityLabel: string;
  testID?: string;
  onPress?: PressableProps['onPress'];
  testID?: string;
};

export const AppBarIconButton = ({
  name,
  accessibilityLabel,
  testID,
  onPress,
}: AppBarIconButtonProps) => (
  <IconButton
    type="md"
    variant="light"
    name={name}
    accessibilityLabel={accessibilityLabel}
    testID={testID}
    onPress={onPress}
  />
);
