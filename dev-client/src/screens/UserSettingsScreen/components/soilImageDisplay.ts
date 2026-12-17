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

// Shared row formatting for the DEV-only Soil Images Queue + Cache sections.
// Dev-only strings, not translated.

const TRUNCATE_CHARS = 24;

export const truncateSite = (name: string): string =>
  name.length > TRUNCATE_CHARS ? `${name.slice(0, TRUNCATE_CHARS - 1)}…` : name;

export const formatDepth = (depth: {start: number; end: number}): string =>
  `${depth.start}–${depth.end} cm`;

/** Short file-type label for a RAW/JPEG image. */
export const kindLabel = (kind: 'raw' | 'jpeg'): string =>
  kind === 'raw' ? 'DNG' : 'JPEG';

/**
 * Brief human file size (decimal units): "22MB" at/above 1 MB, else "230K".
 * Deliberately coarse (whole numbers) — this is a dev diagnostics line.
 */
export const formatFileSize = (bytes: number): string =>
  bytes >= 1_000_000
    ? `${Math.round(bytes / 1_000_000)}MB`
    : `${Math.round(bytes / 1_000)}K`;
