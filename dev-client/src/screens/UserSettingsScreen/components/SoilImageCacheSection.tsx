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

import {OutlinedButton} from 'terraso-mobile-client/components/buttons/OutlinedButton';
import {Icon} from 'terraso-mobile-client/components/icons/Icon';
import {MenuItem} from 'terraso-mobile-client/components/menus/MenuItem';
import {MenuList} from 'terraso-mobile-client/components/menus/MenuList';
import {
  Box,
  Heading,
  Row,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {pendingCacheNames} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {
  clearColorImageCache,
  ColorImageCacheEntry,
  listColorImageCache,
} from 'terraso-mobile-client/model/rawColor/colorImageCache.default';
import {useSoilImageQueue} from 'terraso-mobile-client/model/rawColor/soilImageQueue.default';
import {
  formatDepth,
  formatFileSize,
  kindLabel,
  truncateSite,
} from 'terraso-mobile-client/screens/UserSettingsScreen/components/soilImageDisplay';
import {useSelector} from 'terraso-mobile-client/store';

// Settings → Soil Images Cache section. DEV-only (gated at the parent in
// UserSettingsScreen via RestrictByFlag FF_testing). The cache holds the
// soil-colour image files kept locally: every file still pending upload PLUS the
// recently-used uploaded files retained by keep-last-N. This lists all of them
// (site · depth · type/size) with an uploaded/pending indicator. "Clear cache"
// removes only already-uploaded files — files still pending in the upload queue
// are protected so the sole copy of an un-uploaded capture is never lost. Strings
// are literal (dev-only, not translated).

const CacheRow = ({
  entry,
  siteName,
  uploaded,
}: {
  entry: ColorImageCacheEntry;
  siteName: string;
  uploaded: boolean;
}) => (
  <MenuItem
    variant="default"
    label={`${truncateSite(siteName)} · ${formatDepth(entry.depth)}`}
    subLabel={`${kindLabel(entry.kind)} ${formatFileSize(entry.size)} · ${
      uploaded ? 'uploaded' : 'pending'
    }`}
    icon={
      <Icon
        name={uploaded ? 'cloud-done' : 'cloud-upload'}
        color={uploaded ? 'primary.main' : 'text.secondary'}
      />
    }
  />
);

export const SoilImageCacheSection = () => {
  // Pending (not-yet-uploaded) files are those the upload queue still owns;
  // subscribing re-renders the list when a capture is queued or an upload lands.
  const queue = useSoilImageQueue();
  const sites = useSelector(state => state.site.sites);
  // Force a re-render (re-scan) after "Clear" — the cache is index-free, so a
  // local file deletion has nothing else to react to.
  const [, forceRescan] = useState(0);

  // Fresh directory scan each render. The component re-renders on queue changes
  // (capture/upload) and after Clear, so the listing stays current; the scan is
  // cheap for the handful of files this dev-only cache holds.
  const entries = listColorImageCache();
  const pending = useMemo(() => pendingCacheNames(queue), [queue]);

  const onClear = useCallback(() => {
    clearColorImageCache()
      .catch(() => 0)
      .finally(() => forceRescan(n => n + 1));
  }, []);

  // Own the section heading so it can carry the live total size, e.g.
  // "Soil Images Cache (42MB)" (the parent renders the other dev headings).
  const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  const heading = (
    <Box pt="md" pl="xs">
      <Heading variant="h6">
        {`Soil Images Cache (${formatFileSize(totalBytes)})`}
      </Heading>
    </Box>
  );

  if (entries.length === 0) {
    return (
      <Box>
        {heading}
        <Box pt="sm" pl="md" pr="md">
          <Text color="text.secondary" italic>
            No cached soil images.
          </Text>
        </Box>
      </Box>
    );
  }

  return (
    <Box>
      {heading}
      <MenuList>
        {entries.map(e => (
          <CacheRow
            key={e.name}
            entry={e}
            siteName={sites[e.siteId]?.name ?? e.siteId}
            uploaded={!pending.has(e.name)}
          />
        ))}
      </MenuList>
      <Row pl="md" pr="md" pt="sm">
        <OutlinedButton label="Clear cache (uploaded only)" onPress={onClear} />
      </Row>
    </Box>
  );
};
