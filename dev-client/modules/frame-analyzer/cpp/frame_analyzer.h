#pragma once

#include <cstddef>
#include <cstdint>

// Per-ROI luminance statistics computed from an 8-bit Y plane.
// `count` is the number of pixels sampled (equals roiW * roiH after
// clamping to plane bounds; may be 0 for empty ROIs).
struct RoiLumaStats {
  double mean;      // 0..255
  double variance;  // 0..65025 (in squared-luma units)
  uint32_t count;
};

// Compute mean + variance of an 8-bit Y-plane ROI.
//
// yPlane / rowStride follow the standard planar-YUV layout: bytes are
// contiguous within a row, `rowStride` bytes between rows (may be >
// planeWidth for padding). Same interpretation as CameraX
// YUV_420_888 on Android and CVPixelBuffer Y-plane on iOS.
//
// The ROI is clamped to [0, planeWidth) x [0, planeHeight) — passing an
// out-of-range ROI returns stats for the intersection, with count=0 and
// mean=variance=0 if the intersection is empty.
//
// Integer arithmetic in the hot loop (u32/u64 accumulators). On ARM64
// with __ARM_NEON, uses 16-wide vector loads + u8×u8→u16 mull for
// sum-of-squares. Scalar fallback on non-ARM (iOS simulator / x86 emulator).
//
// SHARED SOURCE: this file (modules/frame-analyzer/cpp) is the single copy,
// compiled by BOTH the iOS FrameAnalyzer pod (via FrameAnalyzer.podspec) and
// the Android raw-camera-android CMake build (which references it by relative
// path). Keep it platform-neutral — the only platform-specific pieces are the
// thin wrappers (frame_analyzer_c.* for Swift, frame_analyzer_jni.cpp for JNI).
void analyzeRoiLuma(
    const uint8_t* yPlane,
    size_t rowStride,
    uint32_t planeWidth,
    uint32_t planeHeight,
    int32_t roiX,
    int32_t roiY,
    int32_t roiW,
    int32_t roiH,
    RoiLumaStats* out);

// Per-ROI COLOUR statistics from a YUV 4:2:0 frame. `variance` is the sum of
// the per-channel RGB variances (var R + var G + var B) in 8-bit sRGB, 0..195075
// — the colour-aware uniformity metric shared with the JS colorVarianceRgba
// (see src/model/color/quality.ts). It flags both brightness problems (shadow /
// glare raise every channel) and same-brightness/different-colour splits (a grey
// card and brown soil) that a luma-only variance misses.
struct RoiColorStats {
  double variance;  // sum of per-channel RGB variance, 0..195075
  uint32_t count;   // Y pixels sampled (after clamp; 0 if ROI empty)
};

// yPlane / yRowStride is the luma plane (full resolution). Chroma is assumed
// 4:2:0 (half width + half height). The U and V samples for luma pixel (x, y)
// are read at:
//     uPlane[(y >> 1) * uvRowStride + (x >> 1) * uvPixelStride]
//     vPlane[(y >> 1) * uvRowStride + (x >> 1) * uvPixelStride]
// so both layouts are covered by (uvRowStride, uvPixelStride):
//   - Android YUV_420_888: uPlane = planes[1], vPlane = planes[2], with that
//     plane's rowStride + pixelStride (pixelStride is 1 for planar or 2 for the
//     semi-planar NV21/NV12 case where U and V interleave).
//   - iOS biplanar (kCVPixelFormatType_420YpCbCr8*): a single interleaved CbCr
//     plane — pass uPlane = chromaBase, vPlane = chromaBase + 1, uvPixelStride
//     = 2, uvRowStride = that plane's bytesPerRow.
// If uPlane or vPlane is null the chroma is treated as neutral (128), so the
// metric degrades to 3×(luma variance) rather than failing.
//
// SHARED SOURCE: see analyzeRoiLuma's note — this file is compiled by both the
// iOS pod and the Android CMake build. Keep it platform-neutral.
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
    RoiColorStats* out);
