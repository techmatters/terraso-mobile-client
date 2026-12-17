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

import {useSyncExternalStore} from 'react';

import {File} from 'expo-file-system';

import * as soilImageService from 'terraso-client-shared/soilId/soilImageService';

// Uploads soil-colour captures to S3 through the backend's presigned-URL flow
// (see terraso-backend docs/soil_image_upload_api.md):
//   (1) GraphQL `requestSoilImageUploadUrl` returns {uploadUrl, objectKey};
//   (2) HTTP PUT the file bytes with a matching Content-Type header, NO
//       Authorization header (the presigned URL carries its own).
//
// Single-source model (docs/soil-image-storage-design.md): there is no persisted
// upload queue. The caller passes the items to upload (computed from the local
// store + the depth records' upload markers) and, via `onUploaded`, records the
// "image on S3" markers + demotes the files to the evictable tier. Failures are
// in-memory only — a file whose marker is still unset simply shows as pending and
// is retried on the next Upload.

/** Media-type the S3 presigned URL expects — must match the upload PUT. */
export type SoilImageContentType = 'image/x-adobe-dng' | 'image/jpeg';

export type SoilImageFileKind = 'raw' | 'jpeg';

/** One identity to upload: its (siteId, depth) + the local files to PUT. */
export type UploadItem = {
  siteId: string;
  depth: {start: number; end: number};
  files: {
    kind: SoilImageFileKind;
    uri: string;
    contentType: SoilImageContentType;
  }[];
};

// Backend `name` convention: a RAW+JPEG capture maps to main-raw / main-jpeg.
const uploadName = (kind: SoilImageFileKind): string =>
  kind === 'raw' ? 'main-raw' : 'main-jpeg';

// Pull a human-readable string out of the opaque `errors` GenericScalar.
// Handles the common shapes terraso graphene uses — [{message: "..."}, ...]
// — plus the bare-string and null cases.
const formatErrors = (errors: unknown): string | null => {
  if (!errors) {
    return null;
  }
  if (typeof errors === 'string') {
    return errors;
  }
  if (Array.isArray(errors)) {
    if (errors.length === 0) {
      return null;
    }
    const messages = errors
      .map(e => {
        if (!e) return null;
        if (typeof e === 'string') return e;
        if (typeof e === 'object' && 'message' in e) {
          return String((e as {message: unknown}).message);
        }
        return JSON.stringify(e);
      })
      .filter((m): m is string => m != null);
    return messages.length ? messages.join('; ') : null;
  }
  return JSON.stringify(errors);
};

const requestUploadUrl = async (args: {
  siteId: string;
  depthStart: number;
  depthEnd: number;
  contentType: SoilImageContentType;
  name: string;
}): Promise<{uploadUrl: string; objectKey: string}> => {
  const payload = await soilImageService.requestSoilImageUploadUrl({
    siteId: args.siteId,
    depthInterval: {start: args.depthStart, end: args.depthEnd},
    contentType: args.contentType,
    name: args.name,
  });
  if (!payload) {
    throw new Error('requestSoilImageUploadUrl returned no payload');
  }
  const errorMessage = formatErrors(payload.errors);
  if (errorMessage) {
    throw new Error(errorMessage);
  }
  if (!payload.uploadUrl || !payload.objectKey) {
    throw new Error('presigned URL request returned empty fields');
  }
  return {uploadUrl: payload.uploadUrl, objectKey: payload.objectKey};
};

const putFile = async (
  uploadUrl: string,
  fileUri: string,
  contentType: SoilImageContentType,
): Promise<void> => {
  // File#bytes returns the whole file in memory. For a 25MB iPhone DNG this is
  // fine; switch to expo-file-system uploadAsync if we ever need streaming.
  const bytes = await new File(fileUri).bytes();
  const response = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {'Content-Type': contentType},
    body: bytes,
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `S3 PUT failed: ${response.status} ${response.statusText}${
        body ? ` — ${body.slice(0, 200)}` : ''
      }`,
    );
  }
};

/** Uploads every file in an item under distinct `name` values. Throws on first
 *  failure so the caller can skip its onUploaded. */
const uploadItem = async (item: UploadItem): Promise<void> => {
  for (const file of item.files) {
    const {uploadUrl} = await requestUploadUrl({
      siteId: item.siteId,
      depthStart: item.depth.start,
      depthEnd: item.depth.end,
      contentType: file.contentType,
      name: uploadName(file.kind),
    });
    await putFile(uploadUrl, file.uri, file.contentType);
  }
};

// Module-local scheduler state. There is exactly one app-wide uploader; starting
// a second while one runs is a no-op. Cancel is cooperative (the in-flight item
// completes).
let running = false;
let cancelRequested = false;
const runningListeners = new Set<() => void>();
const notifyRunning = () => {
  runningListeners.forEach(fn => fn());
};

export const subscribeToUploader = (fn: () => void): (() => void) => {
  runningListeners.add(fn);
  return () => {
    runningListeners.delete(fn);
  };
};

export const isUploaderRunning = (): boolean => running;

/**
 * Upload the given items sequentially. After each item's files all upload, calls
 * `onUploaded(item)` (which records the S3 markers + demotes to evictable).
 * A failed item is logged and skipped — it stays pending (marker unset) for the
 * next Upload. Safe to call repeatedly; no-ops if already running.
 */
export const runSequentialUpload = async (
  items: UploadItem[],
  opts: {onUploaded: (item: UploadItem) => void | Promise<void>},
): Promise<void> => {
  if (running) {
    return;
  }
  running = true;
  cancelRequested = false;
  notifyRunning();
  try {
    for (const item of items) {
      if (cancelRequested) {
        break;
      }
      try {
        await uploadItem(item);
        await opts.onUploaded(item);
      } catch (err) {
        console.warn(
          `[soilImageUploader] upload failed site=${item.siteId} depth=${item.depth.start}-${item.depth.end}:`,
          err,
        );
      }
    }
  } finally {
    running = false;
    cancelRequested = false;
    notifyRunning();
  }
};

/** Requests the in-flight uploader to stop after the current item. */
export const cancelUpload = (): void => {
  if (running) {
    cancelRequested = true;
  }
};

/** React hook — subscribes to uploader running / idle flips. */
export const useIsUploaderRunning = (): boolean =>
  useSyncExternalStore(subscribeToUploader, isUploaderRunning);
