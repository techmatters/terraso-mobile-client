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
import {useTranslation} from 'react-i18next';
import {ActivityIndicator, StyleSheet, View} from 'react-native';

import {ContainedButton} from 'terraso-mobile-client/components/buttons/ContainedButton';
import {OutlinedButton} from 'terraso-mobile-client/components/buttons/OutlinedButton';
import {Icon} from 'terraso-mobile-client/components/icons/Icon';
import {MenuItem} from 'terraso-mobile-client/components/menus/MenuItem';
import {MenuList} from 'terraso-mobile-client/components/menus/MenuList';
import {
  Box,
  Row,
  Text,
} from 'terraso-mobile-client/components/NativeBaseAdapters';
import {
  evictColorImageCache,
  fileSizeBytes,
} from 'terraso-mobile-client/model/rawColor/colorImageCache.default';
import {SoilImageQueueEntry} from 'terraso-mobile-client/model/rawColor/soilImageQueue';
import {
  soilImageQueue,
  useSoilImageQueue,
} from 'terraso-mobile-client/model/rawColor/soilImageQueue.default';
import {
  cancelUpload,
  runSequentialUpload,
  useIsUploaderRunning,
} from 'terraso-mobile-client/model/rawColor/soilImageUploader';
import {updateDepthDependentSoilData} from 'terraso-mobile-client/model/soilData/soilDataSlice';
import {
  formatDepth,
  formatFileSize,
  kindLabel,
  truncateSite,
} from 'terraso-mobile-client/screens/UserSettingsScreen/components/soilImageDisplay';
import {useDispatch} from 'terraso-mobile-client/store';

// Settings → Soil Images section. DEV-only (gated at the parent in
// UserSettingsScreen via RestrictByFlag FF_testing).
//
// Visible when there are entries OR when at least one of the actions is
// usable. Shows per-entry status (queued / uploading / failed) with site
// label + depth. Clear is immediate (no confirm, per color-final-plan.md).
// Upload is intentionally stubbed off until the client-shared schema
// re-generates with requestSoilImageUploadUrl — flagging the state in the
// button copy so the dev tester knows why it's inert.

const statusIcon = (entry: SoilImageQueueEntry) => {
  switch (entry.status) {
    case 'uploading':
      return <ActivityIndicator accessibilityLabel="uploading" />;
    case 'failed':
      return <Icon name="error-outline" color="error.main" />;
    case 'queued':
      return null;
  }
};

// Keep the failure reason to one visible line — long server errors (regex
// dumps, stack excerpts) would otherwise shove the whole list downward.
// Users hit Upload to retry; details are in the Metro console.
const MAX_REASON_CHARS = 80;
const truncateReason = (reason: string): string =>
  reason.length > MAX_REASON_CHARS
    ? `${reason.slice(0, MAX_REASON_CHARS - 1)}…`
    : reason;

const QueueRow = ({entry}: {entry: SoilImageQueueEntry}) => {
  const label = `${truncateSite(entry.siteName)} · ${formatDepth(entry.depth)}`;
  // type/size per file, e.g. "DNG 22MB · JPEG 230K".
  const files = entry.files
    .map(f => `${kindLabel(f.kind)} ${formatFileSize(fileSizeBytes(f.uri))}`)
    .join(' · ');
  const subLabel =
    entry.status === 'failed' && entry.failureReason
      ? `${files} — Failed: ${truncateReason(entry.failureReason)}`
      : files;
  return (
    <MenuItem
      variant="default"
      label={label}
      subLabel={subLabel}
      icon={<View style={styles.statusCell}>{statusIcon(entry)}</View>}
    />
  );
};

export const SoilImagesSection = () => {
  const {t} = useTranslation();
  const dispatch = useDispatch();
  const entries = useSoilImageQueue();
  const uploading = useIsUploaderRunning();

  // On a successful upload, stamp the depth record's "image on S3" markers for
  // the kinds that were uploaded (§2a). These sync like any other soil-data
  // field; the S3 object key itself is deterministic so none is stored.
  const onUploaded = useCallback(
    (entry: SoilImageQueueEntry) => {
      const uploadedAt = new Date().toISOString();
      dispatch(
        updateDepthDependentSoilData({
          siteId: entry.siteId,
          depthInterval: {start: entry.depth.start, end: entry.depth.end},
          ...(entry.files.some(f => f.kind === 'jpeg')
            ? {colorImageJpegUploaded: uploadedAt}
            : {}),
          ...(entry.files.some(f => f.kind === 'raw')
            ? {colorImageRawUploaded: uploadedAt}
            : {}),
        }),
      );
      // The uploaded file is now retained by the cache (not deleted) — run
      // keep-last-N so old uploaded bytes don't accumulate (§2b/§2f).
      evictColorImageCache();
    },
    [dispatch],
  );

  const onClear = useCallback(() => {
    // No confirmation modal — per color-final-plan.md "clear: no confirm".
    // Does not abort the uploader; if a file is mid-PUT, the clear deletes
    // the pending-queue entries and the uploader's next loop will just see
    // an empty queue and exit. The file being PUT is already handed off to
    // fetch and will complete (or not) on its own.
    soilImageQueue.clear();
  }, []);

  const onUploadOrCancel = useCallback(() => {
    if (uploading) {
      cancelUpload();
    } else {
      // Fire and forget — the uploader loop subscribes consumers via
      // useIsUploaderRunning, and each queue mutation re-renders the list.
      runSequentialUpload(soilImageQueue, {onUploaded}).catch(err =>
        console.warn('[soilImageUploader] drain failed', err),
      );
    }
  }, [uploading, onUploaded]);

  if (entries.length === 0) {
    return (
      <Box pt="sm" pl="md" pr="md">
        <Text color="text.secondary" italic>
          {t('colorCamera.soilImages.empty')}
        </Text>
      </Box>
    );
  }

  const uploadLabel = uploading
    ? t('colorCamera.soilImages.cancel')
    : t('colorCamera.soilImages.upload');

  return (
    <Box>
      <MenuList>
        {entries.map(e => (
          <QueueRow key={e.id} entry={e} />
        ))}
      </MenuList>
      <Row space="sm" pl="md" pr="md" pt="sm">
        <OutlinedButton
          label={t('colorCamera.soilImages.clear')}
          onPress={onClear}
        />
        <ContainedButton label={uploadLabel} onPress={onUploadOrCancel} />
      </Row>
    </Box>
  );
};

const styles = StyleSheet.create({
  statusCell: {
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
