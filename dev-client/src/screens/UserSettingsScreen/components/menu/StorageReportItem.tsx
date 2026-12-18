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

import {useCallback} from 'react';

import {MenuItem} from 'terraso-mobile-client/components/menus/MenuItem';
import {logStorageReport} from 'terraso-mobile-client/model/rawColor/storageReport';

// ⚠️ TEMPORARY DEV DEBUG — PLEASE REMOVE (with storageReport.ts). Logs the
// app-container storage breakdown to the Metro console on demand. Dev-only
// section (gated by FF_testing at the parent), literal string.
export const StorageReportItem = () => {
  const onPress = useCallback(() => logStorageReport(), []);
  return (
    <MenuItem
      variant="default"
      icon="bug-report"
      label="Storage report (log)"
      onPress={onPress}
    />
  );
};
