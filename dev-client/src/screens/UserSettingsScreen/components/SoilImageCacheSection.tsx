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

import {ContainedButton} from 'terraso-mobile-client/components/buttons/ContainedButton';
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
import {ColorImageDepth} from 'terraso-mobile-client/model/rawColor/colorImageCache';
import {isImageInUse} from 'terraso-mobile-client/model/rawColor/colorImageInUse';
import {
  clearUploadedImages,
  ColorImageListEntry,
  colorImageStore,
  listColorImages,
} from 'terraso-mobile-client/model/rawColor/colorImageStore.default';
import {
  cancelUpload,
  runSequentialUpload,
  UploadItem,
  useIsUploaderRunning,
} from 'terraso-mobile-client/model/rawColor/soilImageUploader';
import {updateDepthDependentSoilData} from 'terraso-mobile-client/model/soilData/soilDataSlice';
import {
  formatDepth,
  formatFileSize,
  kindLabel,
  truncateSite,
} from 'terraso-mobile-client/screens/UserSettingsScreen/components/soilImageDisplay';
import {useDispatch, useSelector} from 'terraso-mobile-client/store';

// Settings → Soil Images Cache section. DEV-only (gated at the parent in
// UserSettingsScreen via RestrictByFlag FF_testing). Single list of every stored
// soil-colour image file across both tiers — protected (un-uploaded / in-use) and
// evictable (uploaded, OS-reclaimable) — with site · depth · type/size and an
// uploaded/pending indicator (from the depth record's upload markers). Upload
// sends the pending (marker-unset) files to S3; Clear removes only the evictable
// (uploaded) files. Strings are literal (dev-only, not translated).

const markerUploaded = (
  entry: ColorImageListEntry,
  jpegUploaded: boolean,
  rawUploaded: boolean,
): boolean => (entry.kind === 'raw' ? rawUploaded : jpegUploaded);

const CacheRow = ({
  entry,
  siteName,
  uploaded,
}: {
  entry: ColorImageListEntry;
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
  const dispatch = useDispatch();
  const sites = useSelector(state => state.site.sites);
  const soilData = useSelector(state => state.soilData.soilData);
  const uploading = useIsUploaderRunning();
  // Re-render (re-scan the store) after Upload / Clear completes.
  const [, forceRescan] = useState(0);
  const rescan = useCallback(() => forceRescan(n => n + 1), []);

  // Per-identity upload markers, from the depth record.
  const uploadedKinds = useCallback(
    (siteId: string, depth: ColorImageDepth) => {
      const dd = soilData[siteId]?.depthDependentData?.find(
        d =>
          d.depthInterval.start === depth.start &&
          d.depthInterval.end === depth.end,
      );
      return {
        jpeg: dd?.colorImageJpegUploaded != null,
        raw: dd?.colorImageRawUploaded != null,
      };
    },
    [soilData],
  );

  // Fresh scan each render (the component re-renders on soilData changes +
  // uploader flips + after Clear). Cheap for the handful of files here.
  const entries = listColorImages();

  const onClear = useCallback(() => {
    clearUploadedImages()
      .catch(() => 0)
      .finally(rescan);
  }, [rescan]);

  const onUploadOrCancel = useCallback(() => {
    if (uploading) {
      cancelUpload();
      return;
    }
    // Group the pending (marker-unset) files by identity into upload items.
    const byKey = new Map<string, UploadItem>();
    for (const e of listColorImages()) {
      const marks = uploadedKinds(e.siteId, e.depth);
      if (markerUploaded(e, marks.jpeg, marks.raw)) {
        continue; // already uploaded
      }
      const uri = colorImageStore.getLocalImage(e.siteId, e.depth, e.kind);
      if (!uri) {
        continue;
      }
      const key = `${e.siteId}#${e.depth.start}#${e.depth.end}`;
      const item =
        byKey.get(key) ??
        ({siteId: e.siteId, depth: e.depth, files: []} as UploadItem);
      item.files.push({
        kind: e.kind,
        uri,
        contentType: e.kind === 'raw' ? 'image/x-adobe-dng' : 'image/jpeg',
      });
      byKey.set(key, item);
    }
    const items = [...byKey.values()];
    runSequentialUpload(items, {
      onUploaded: item => {
        const uploadedAt = new Date().toISOString();
        dispatch(
          updateDepthDependentSoilData({
            siteId: item.siteId,
            depthInterval: {start: item.depth.start, end: item.depth.end},
            ...(item.files.some(f => f.kind === 'jpeg')
              ? {colorImageJpegUploaded: uploadedAt}
              : {}),
            ...(item.files.some(f => f.kind === 'raw')
              ? {colorImageRawUploaded: uploadedAt}
              : {}),
          }),
        );
        // Release the bytes to the evictable tier unless a screen holds them.
        if (!isImageInUse(item.siteId, item.depth)) {
          for (const f of item.files) {
            colorImageStore.demote(item.siteId, item.depth, f.kind);
          }
        }
      },
    })
      .catch(err => console.warn('[soilImageUploader] drain failed', err))
      .finally(rescan);
  }, [uploading, uploadedKinds, dispatch, rescan]);

  // "must keep" = the protected tier (un-uploaded / in-use — Clear can't remove
  // it); "total" = both tiers. Shown as mustKeep/total, e.g. "23MB/75MB".
  const mustKeepBytes = entries
    .filter(e => e.tier === 'protected')
    .reduce((sum, e) => sum + e.size, 0);
  const totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
  const heading = (
    <Box pt="md" pl="xs">
      <Heading variant="h6">
        {`Soil Images Cache (${formatFileSize(mustKeepBytes)}/${formatFileSize(
          totalBytes,
        )})`}
      </Heading>
    </Box>
  );
  const actions = (
    <Row space="sm" pl="md" pr="md" pt="sm">
      <OutlinedButton label="Clear cache (uploaded only)" onPress={onClear} />
      <ContainedButton
        label={uploading ? 'Cancel' : 'Upload'}
        onPress={onUploadOrCancel}
      />
    </Row>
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
      {actions}
      <MenuList>
        {entries.map(e => {
          const marks = uploadedKinds(e.siteId, e.depth);
          return (
            <CacheRow
              key={`${e.tier}:${e.name}`}
              entry={e}
              siteName={sites[e.siteId]?.name ?? e.siteId}
              uploaded={markerUploaded(e, marks.jpeg, marks.raw)}
            />
          );
        })}
      </MenuList>
    </Box>
  );
};
