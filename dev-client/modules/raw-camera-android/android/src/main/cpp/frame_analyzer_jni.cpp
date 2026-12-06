// JNI bridge for the frame analyzer. Called from a background CameraX
// ImageAnalysis thread; the Kotlin wrapper hands us the Y plane as a
// direct ByteBuffer wrapping the hardware image buffer, so no copy.
//
// Signature returns the stats via a caller-owned double[3] to keep the
// analyzer allocation-free per frame.
#include <jni.h>

#include <cstdint>

#include "frame_analyzer.h"

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_rawcameraandroid_FrameAnalyzer_nativeAnalyzeYPlane(
    JNIEnv* env,
    jclass /*clazz*/,
    jobject yPlaneBuffer,
    jint rowStride,
    jint planeWidth,
    jint planeHeight,
    jint roiX,
    jint roiY,
    jint roiW,
    jint roiH,
    jdoubleArray out) {
  if (!yPlaneBuffer || !out) return;

  // Direct ByteBuffer only — CameraX Image.Plane.buffer is always
  // direct. If somebody hands us an indirect buffer, address is null
  // and we no-op.
  const auto* base =
      static_cast<const uint8_t*>(env->GetDirectBufferAddress(yPlaneBuffer));
  if (!base) return;

  RoiLumaStats stats{};
  analyzeRoiLuma(
      base,
      static_cast<size_t>(rowStride),
      static_cast<uint32_t>(planeWidth),
      static_cast<uint32_t>(planeHeight),
      roiX,
      roiY,
      roiW,
      roiH,
      &stats);

  // Write mean/variance/count into caller's array without allocating.
  jdouble values[3] = {
      stats.mean, stats.variance, static_cast<jdouble>(stats.count)};
  env->SetDoubleArrayRegion(out, 0, 3, values);
}

extern "C" JNIEXPORT void JNICALL
Java_com_margelo_nitro_rawcameraandroid_FrameAnalyzer_nativeAnalyzeColor(
    JNIEnv* env,
    jclass /*clazz*/,
    jobject yPlaneBuffer,
    jint yRowStride,
    jobject uPlaneBuffer,
    jobject vPlaneBuffer,
    jint uvRowStride,
    jint uvPixelStride,
    jint planeWidth,
    jint planeHeight,
    jint roiX,
    jint roiY,
    jint roiW,
    jint roiH,
    jdoubleArray out) {
  if (!yPlaneBuffer || !out) return;

  const auto* yBase =
      static_cast<const uint8_t*>(env->GetDirectBufferAddress(yPlaneBuffer));
  if (!yBase) return;
  // Chroma may be absent on a degenerate frame — analyzeRoiColor treats null
  // U/V as neutral grey, degrading to a luma-based variance rather than failing.
  const auto* uBase =
      uPlaneBuffer
          ? static_cast<const uint8_t*>(
                env->GetDirectBufferAddress(uPlaneBuffer))
          : nullptr;
  const auto* vBase =
      vPlaneBuffer
          ? static_cast<const uint8_t*>(
                env->GetDirectBufferAddress(vPlaneBuffer))
          : nullptr;

  RoiColorStats stats{};
  analyzeRoiColor(
      yBase,
      static_cast<size_t>(yRowStride),
      uBase,
      vBase,
      static_cast<size_t>(uvRowStride),
      static_cast<size_t>(uvPixelStride),
      static_cast<uint32_t>(planeWidth),
      static_cast<uint32_t>(planeHeight),
      roiX,
      roiY,
      roiW,
      roiH,
      &stats);

  jdouble values[2] = {stats.variance, static_cast<jdouble>(stats.count)};
  env->SetDoubleArrayRegion(out, 0, 2, values);
}
