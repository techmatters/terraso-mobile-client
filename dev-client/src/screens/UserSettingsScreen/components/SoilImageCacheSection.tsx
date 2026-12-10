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

import {OutlinedButton} from 'terraso-mobile-client/components/buttons/OutlinedButton';
import {
  Box,
  Row,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {
  clearColorImageCache,
  colorImageCacheCount,
} from 'terraso-mobile-client/model/rawColor/colorImageCache.default';

// Settings → Soil Images Cache section. DEV-only (gated at the parent in
// UserSettingsScreen via RestrictByFlag FF_testing). The cache holds the
// soil-colour image files kept locally for re-opening a depth's image without
// a re-download. "Clear cache" removes only already-uploaded files — files
// still pending in the upload queue are protected so the sole copy of an
// un-uploaded capture is never lost. Strings are literal (dev-only, not
// translated), matching the sibling dev sections.
export const SoilImageCacheSection = () => {
  const [count, setCount] = useState<number>(() => colorImageCacheCount());

  const onClear = useCallback(() => {
    clearColorImageCache()
      .catch(() => 0)
      .finally(() => setCount(colorImageCacheCount()));
  }, []);

  return (
    <Box pl="md" pr="md" pt="sm">
      <Text color="text.secondary" pb="sm">
        {count === 1 ? '1 cached file' : `${count} cached files`}
      </Text>
      <Row>
        <OutlinedButton label="Clear cache (uploaded only)" onPress={onClear} />
      </Row>
    </Box>
  );
};
