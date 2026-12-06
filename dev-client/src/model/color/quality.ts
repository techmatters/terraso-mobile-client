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

// Single source of truth for the ROI "quality" signal used by every capture
// surface: the live camera guide boxes, the crop/ROI-selection screen, and the
// post-capture review outline. All three ask the same question — "is this box
// sitting on one uniform patch?" — so they MUST use the same metric + threshold
// + colours, which all live here.
//
// METRIC: the sum of the per-channel variances of the ROI's pixels in 8-bit
// sRGB — var(R) + var(G) + var(B). This is the colour-aware generalisation of
// the old luma-only variance: because it keeps all three channels it still
// flags brightness problems (a shadow or glare edge raises every channel) AND
// now flags same-brightness/different-colour splits that luma washed out — e.g.
// a grey reference card and brown soil read as nearly equal luma, so luma
// variance stayed low (green) even though the box straddled two materials; per
// channel, R/G/B differ, so the colour variance rises and the box goes red.
//
// Each channel's variance is 0..65025, so the sum is 0..195075.

/** Outline colours: good is green/solid, bad is red/dashed (the dash doubles
 * the signal for colour-blind users). Shared by every quality outline. */
export const QUALITY_GOOD_COLOR = '#22ee22';
export const QUALITY_BAD_COLOR = '#ee2222';

// Threshold on the colour-variance sum above which an ROI reads as "bad"
// (red/dashed). This is the ONE knob to tune on-device: a clean capture of a
// single uniform material sits well below it (sensor noise is tens per channel,
// so a sum in the low hundreds), while a shadow edge or two materials in the
// box pushes it into the thousands. The grey-card/brown-soil split this was
// introduced to catch lands around ~800–1100 in testing, so the threshold sits
// below that; raise it if clean captures read red, lower it if mixed boxes read
// green.
export const QUALITY_VARIANCE_THRESHOLD = 600;

/** A box is "bad" (red/dashed) when its colour variance meets the threshold.
 * A null variance (no pixels sampled) is treated as not-bad. */
export const isBadQuality = (variance: number | null): boolean =>
  variance != null && variance >= QUALITY_VARIANCE_THRESHOLD;

/** Half-open pixel rect [x0, x1) × [y0, y1) within an RGBA buffer. */
export type PixelRect = {x0: number; y0: number; x1: number; y1: number};

/**
 * Sum of the per-channel (R, G, B) variances of an RGBA buffer, optionally
 * restricted to `rect` (clamped to the buffer). Alpha is ignored. Returns null
 * when no pixels are sampled (empty/out-of-bounds rect) so callers can show a
 * neutral outline rather than a misleading "good".
 *
 * This is the JS twin of the native analyzeRoiColor — both reduce an ROI to the
 * same var(R)+var(G)+var(B) in 8-bit sRGB, so the live and post-capture
 * indicators agree.
 */
export const colorVarianceRgba = (
  data: ArrayLike<number>,
  width: number,
  height: number,
  rect?: PixelRect,
): number | null => {
  const x0 = rect ? Math.max(0, Math.floor(rect.x0)) : 0;
  const y0 = rect ? Math.max(0, Math.floor(rect.y0)) : 0;
  const x1 = rect ? Math.min(width, Math.ceil(rect.x1)) : width;
  const y1 = rect ? Math.min(height, Math.ceil(rect.y1)) : height;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sqR = 0;
  let sqG = 0;
  let sqB = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    let o = (y * width + x0) * 4;
    for (let x = x0; x < x1; x++) {
      const r = data[o];
      const g = data[o + 1];
      const b = data[o + 2];
      sumR += r;
      sumG += g;
      sumB += b;
      sqR += r * r;
      sqG += g * g;
      sqB += b * b;
      n += 1;
      o += 4;
    }
  }
  if (n === 0) {
    return null;
  }
  const mR = sumR / n;
  const mG = sumG / n;
  const mB = sumB / n;
  // Clamp tiny negatives from float roundoff on near-uniform regions.
  const vR = Math.max(0, sqR / n - mR * mR);
  const vG = Math.max(0, sqG / n - mG * mG);
  const vB = Math.max(0, sqB / n - mB * mB);
  return vR + vG + vB;
};
