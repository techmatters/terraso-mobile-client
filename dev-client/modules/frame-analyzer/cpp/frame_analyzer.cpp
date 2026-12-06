// Shared, platform-neutral Y-plane ROI analyzer — the single copy, compiled by
// both the iOS FrameAnalyzer pod and the Android raw-camera-android CMake
// build. See frame_analyzer.h for the sharing note.

#include "frame_analyzer.h"

#include <algorithm>

#if defined(__ARM_NEON)
#include <arm_neon.h>
#endif

namespace {

#if defined(__ARM_NEON)
// NEON hot path: accumulate one row's sum and sum-of-squares into u64
// running totals. Uses 16-wide vector loads; scalar tail for widths not
// divisible by 16.
inline void accumRowNeon(
    const uint8_t* row, uint32_t width, uint64_t& sum, uint64_t& sumSq) {
  uint32x4_t sumAcc = vdupq_n_u32(0);
  uint64x2_t sqAcc = vdupq_n_u64(0);

  uint32_t i = 0;
  for (; i + 16 <= width; i += 16) {
    uint8x16_t v = vld1q_u8(row + i);

    // Sum: pairwise-widen u8→u16, then accumulate widened into u32x4.
    // Two vpaddl steps keep each lane well below overflow (u32 lane
    // holds 4B; we're adding at most 255*16 = 4080 per iter, so this
    // survives ~1M iterations per row — orders of magnitude past
    // realistic frame widths).
    sumAcc = vpadalq_u16(sumAcc, vpaddlq_u8(v));

    // Sum-of-squares: u8×u8→u16 for each half, then widen to u32,
    // accumulate into u64x2. Max per-lane addend per iter is 255*255*4
    // = 260k, well within u64.
    uint8x8_t lo = vget_low_u8(v);
    uint8x8_t hi = vget_high_u8(v);
    uint16x8_t sqLo = vmull_u8(lo, lo);
    uint16x8_t sqHi = vmull_u8(hi, hi);
    sqAcc = vpadalq_u32(sqAcc, vpaddlq_u16(sqLo));
    sqAcc = vpadalq_u32(sqAcc, vpaddlq_u16(sqHi));
  }

  // Horizontal reduce SIMD accumulators into the running u64 totals.
  uint32_t sumLanes[4];
  vst1q_u32(sumLanes, sumAcc);
  sum += static_cast<uint64_t>(sumLanes[0]) + sumLanes[1] + sumLanes[2] +
      sumLanes[3];
  uint64_t sqLanes[2];
  vst1q_u64(sqLanes, sqAcc);
  sumSq += sqLanes[0] + sqLanes[1];

  // Scalar tail for the last (width % 16) pixels.
  for (; i < width; ++i) {
    uint32_t p = row[i];
    sum += p;
    sumSq += p * p;
  }
}
#else
inline void accumRowScalar(
    const uint8_t* row, uint32_t width, uint64_t& sum, uint64_t& sumSq) {
  for (uint32_t i = 0; i < width; ++i) {
    uint32_t p = row[i];
    sum += p;
    sumSq += p * p;
  }
}
#endif

}  // namespace

void analyzeRoiLuma(
    const uint8_t* yPlane,
    size_t rowStride,
    uint32_t planeWidth,
    uint32_t planeHeight,
    int32_t roiX,
    int32_t roiY,
    int32_t roiW,
    int32_t roiH,
    RoiLumaStats* out) {
  out->mean = 0.0;
  out->variance = 0.0;
  out->count = 0;

  if (!yPlane || rowStride == 0 || planeWidth == 0 || planeHeight == 0) {
    return;
  }

  // Clamp ROI to the plane. Handle negative x/y by trimming from the
  // left/top rather than clamping to 0 (which would silently shift the
  // region).
  int32_t x0 = std::max<int32_t>(0, roiX);
  int32_t y0 = std::max<int32_t>(0, roiY);
  int32_t x1 = std::min<int32_t>(
      static_cast<int32_t>(planeWidth), roiX + roiW);
  int32_t y1 = std::min<int32_t>(
      static_cast<int32_t>(planeHeight), roiY + roiH);
  if (x1 <= x0 || y1 <= y0) {
    return;
  }

  uint32_t w = static_cast<uint32_t>(x1 - x0);
  uint32_t h = static_cast<uint32_t>(y1 - y0);

  uint64_t sum = 0;
  uint64_t sumSq = 0;
  const uint8_t* row = yPlane + static_cast<size_t>(y0) * rowStride + x0;
  for (uint32_t r = 0; r < h; ++r) {
#if defined(__ARM_NEON)
    accumRowNeon(row, w, sum, sumSq);
#else
    accumRowScalar(row, w, sum, sumSq);
#endif
    row += rowStride;
  }

  uint32_t count = w * h;
  double mean = static_cast<double>(sum) / static_cast<double>(count);
  // Var = E[X^2] - E[X]^2. Compute in double from integer totals to
  // avoid catastrophic cancellation on near-uniform ROIs (sum²/n² is
  // very close to sumSq/n there, so the naive form would drop bits).
  double meanSq = static_cast<double>(sumSq) / static_cast<double>(count);
  double variance = meanSq - mean * mean;
  // Clamp tiny negatives from floating-point roundoff on uniform ROIs.
  if (variance < 0.0) variance = 0.0;

  out->mean = mean;
  out->variance = variance;
  out->count = count;
}

namespace {

// BT.601 full-range YUV->RGB, clamped to 0..255. Exact coefficients don't
// matter for a variance metric (any fixed linear map preserves "is this region
// uniform?"), so a single standard conversion is fine for all cameras.
inline void yuvToRgb(
    int32_t y, int32_t u, int32_t v, int32_t& r, int32_t& g, int32_t& b) {
  const int32_t c = y;
  const int32_t d = u - 128;
  const int32_t e = v - 128;
  // Fixed-point (×256) to stay in integer math.
  r = (256 * c + 359 * e) >> 8;
  g = (256 * c - 88 * d - 183 * e) >> 8;
  b = (256 * c + 454 * d) >> 8;
  r = std::clamp(r, 0, 255);
  g = std::clamp(g, 0, 255);
  b = std::clamp(b, 0, 255);
}

}  // namespace

void analyzeRoiColor(
    const uint8_t* yPlane,
    size_t yRowStride,
    const uint8_t* uPlane,
    const uint8_t* vPlane,
    size_t uvRowStride,
    size_t uvPixelStride,
    uint32_t planeWidth,
    uint32_t planeHeight,
    int32_t roiX,
    int32_t roiY,
    int32_t roiW,
    int32_t roiH,
    RoiColorStats* out) {
  out->variance = 0.0;
  out->count = 0;

  if (!yPlane || yRowStride == 0 || planeWidth == 0 || planeHeight == 0) {
    return;
  }
  const bool haveChroma = uPlane && vPlane && uvRowStride > 0;

  // Clamp ROI to the plane (same handling as analyzeRoiLuma).
  int32_t x0 = std::max<int32_t>(0, roiX);
  int32_t y0 = std::max<int32_t>(0, roiY);
  int32_t x1 =
      std::min<int32_t>(static_cast<int32_t>(planeWidth), roiX + roiW);
  int32_t y1 =
      std::min<int32_t>(static_cast<int32_t>(planeHeight), roiY + roiH);
  if (x1 <= x0 || y1 <= y0) {
    return;
  }

  // 64-bit accumulators: each term is <= 255 (sum) or 65025 (sumSq); even a
  // full 4K ROI (~8M px) stays well within u64.
  uint64_t sumR = 0, sumG = 0, sumB = 0;
  uint64_t sqR = 0, sqG = 0, sqB = 0;
  uint64_t count = 0;

  for (int32_t y = y0; y < y1; ++y) {
    const uint8_t* yRow = yPlane + static_cast<size_t>(y) * yRowStride;
    const size_t uvRowBase =
        haveChroma ? static_cast<size_t>(y >> 1) * uvRowStride : 0;
    for (int32_t x = x0; x < x1; ++x) {
      int32_t u = 128;
      int32_t v = 128;
      if (haveChroma) {
        const size_t uvOff =
            uvRowBase + static_cast<size_t>(x >> 1) * uvPixelStride;
        u = uPlane[uvOff];
        v = vPlane[uvOff];
      }
      int32_t r, g, b;
      yuvToRgb(yRow[x], u, v, r, g, b);
      sumR += static_cast<uint32_t>(r);
      sumG += static_cast<uint32_t>(g);
      sumB += static_cast<uint32_t>(b);
      sqR += static_cast<uint32_t>(r * r);
      sqG += static_cast<uint32_t>(g * g);
      sqB += static_cast<uint32_t>(b * b);
      ++count;
    }
  }

  if (count == 0) {
    return;
  }
  const double n = static_cast<double>(count);
  const double mR = static_cast<double>(sumR) / n;
  const double mG = static_cast<double>(sumG) / n;
  const double mB = static_cast<double>(sumB) / n;
  double vR = static_cast<double>(sqR) / n - mR * mR;
  double vG = static_cast<double>(sqG) / n - mG * mG;
  double vB = static_cast<double>(sqB) / n - mB * mB;
  if (vR < 0.0) vR = 0.0;
  if (vG < 0.0) vG = 0.0;
  if (vB < 0.0) vB = 0.0;

  out->variance = vR + vG + vB;
  out->count = static_cast<uint32_t>(count);
}
