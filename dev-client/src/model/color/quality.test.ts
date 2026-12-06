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

import {
  colorVarianceRgba,
  isBadQuality,
  QUALITY_VARIANCE_THRESHOLD,
} from 'terraso-mobile-client/model/color/quality';

// Build a width×height RGBA buffer from a per-pixel colour function.
const makeRgba = (
  width: number,
  height: number,
  color: (x: number, y: number) => [number, number, number],
): Uint8Array => {
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const [r, g, b] = color(x, y);
      data[o] = r;
      data[o + 1] = g;
      data[o + 2] = b;
      data[o + 3] = 255;
    }
  }
  return data;
};

describe('colorVarianceRgba', () => {
  it('is zero for a perfectly uniform region', () => {
    const data = makeRgba(8, 8, () => [120, 120, 120]);
    expect(colorVarianceRgba(data, 8, 8)).toBe(0);
  });

  it('returns null when no pixels are sampled', () => {
    const data = makeRgba(4, 4, () => [0, 0, 0]);
    expect(
      colorVarianceRgba(data, 4, 4, {x0: 10, y0: 10, x1: 20, y1: 20}),
    ).toBeNull();
  });

  it('catches a same-brightness / different-colour split that luma misses', () => {
    // Left half a neutral grey, right half a brown of nearly identical luma.
    // Luma(96,96,96) = 96; Luma(150,110,70) via Rec.601 = .299*150+.587*110+
    // .114*70 ≈ 117 — close-ish, but the real tell is the R/B spread.
    const grey: [number, number, number] = [96, 96, 96];
    const brown: [number, number, number] = [150, 110, 70];
    const data = makeRgba(16, 16, x => (x < 8 ? grey : brown));
    const v = colorVarianceRgba(data, 16, 16)!;
    expect(v).toBeGreaterThan(QUALITY_VARIANCE_THRESHOLD);
    expect(isBadQuality(v)).toBe(true);
  });

  it('stays below threshold for mild within-material noise', () => {
    // A single material with small deterministic dithering (±3 per channel).
    const data = makeRgba(16, 16, (x, y) => {
      const j = ((x * 7 + y * 13) % 7) - 3; // -3..3
      return [128 + j, 118 + j, 96 + j];
    });
    const v = colorVarianceRgba(data, 16, 16)!;
    expect(v).toBeLessThan(QUALITY_VARIANCE_THRESHOLD);
    expect(isBadQuality(v)).toBe(false);
  });

  it('honours the rect argument (uniform sub-region reads zero)', () => {
    // Left half grey, right half brown; sample only the left (uniform) half.
    const data = makeRgba(16, 8, x => (x < 8 ? [96, 96, 96] : [150, 110, 70]));
    expect(colorVarianceRgba(data, 16, 8, {x0: 0, y0: 0, x1: 8, y1: 8})).toBe(
      0,
    );
  });

  it('sums all three channel variances (pure-blue split)', () => {
    // Only the blue channel varies: var(R)=var(G)=0, var(B) for a 50/50
    // {0,255} split = (127.5)^2 = 16256.25.
    const data = makeRgba(16, 16, x => (x < 8 ? [10, 10, 0] : [10, 10, 255]));
    const v = colorVarianceRgba(data, 16, 16)!;
    expect(v).toBeCloseTo((255 / 2) ** 2, 5);
  });
});

describe('isBadQuality', () => {
  it('treats null (no pixels) as not bad', () => {
    expect(isBadQuality(null)).toBe(false);
  });
  it('is bad at or above the threshold', () => {
    expect(isBadQuality(QUALITY_VARIANCE_THRESHOLD)).toBe(true);
    expect(isBadQuality(QUALITY_VARIANCE_THRESHOLD - 1)).toBe(false);
  });
});
