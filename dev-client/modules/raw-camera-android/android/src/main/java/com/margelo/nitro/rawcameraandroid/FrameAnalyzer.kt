package com.margelo.nitro.rawcameraandroid

import java.nio.ByteBuffer

// Thin Kotlin wrapper over the native per-ROI Y-plane analyzer. Loaded
// via the same libRawCameraAndroid.so that Nitro autolinks — no
// separate System.loadLibrary needed at the call site (the Nitro JNI
// OnLoad has already pulled the lib in).
//
// The analyzer is allocation-free per call: pass in a reusable
// DoubleArray(3) as `out`. On return it contains [mean, variance,
// count]. Safe to call from the CameraX ImageAnalysis thread.
object FrameAnalyzer {
    // Populated by nativeAnalyzeYPlane. Indices in order:
    const val OUT_MEAN = 0
    const val OUT_VARIANCE = 1
    const val OUT_COUNT = 2

    // The Y plane must be a direct ByteBuffer (CameraX
    // Image.Plane.buffer always is). rowStride bytes between successive
    // rows; may exceed planeWidth for padding.
    //
    // ROI is clamped to the plane; passing a fully-out-of-range ROI
    // returns count=0 and leaves mean/variance at 0.
    @JvmStatic
    external fun nativeAnalyzeYPlane(
        yPlane: ByteBuffer,
        rowStride: Int,
        planeWidth: Int,
        planeHeight: Int,
        roiX: Int,
        roiY: Int,
        roiW: Int,
        roiH: Int,
        out: DoubleArray,
    )

    // Populated by nativeAnalyzeColor. The colour analyzer returns only the
    // colour variance + sampled count (no mean), so a DoubleArray(2) suffices.
    const val OUT_COLOR_VARIANCE = 0
    const val OUT_COLOR_COUNT = 1

    // Colour-aware variant: reads the Y plane plus the U and V chroma planes
    // (YUV_420_888 — each with its own rowStride + pixelStride) and returns the
    // shared colour-variance metric (var R + var G + var B). ROI is in Y-plane
    // pixels; chroma is resolved at half resolution natively. All three buffers
    // must be direct (CameraX Image.Plane.buffer always is). `out` is a reusable
    // DoubleArray(2): [variance, count].
    @JvmStatic
    external fun nativeAnalyzeColor(
        yPlane: ByteBuffer,
        yRowStride: Int,
        uPlane: ByteBuffer,
        vPlane: ByteBuffer,
        uvRowStride: Int,
        uvPixelStride: Int,
        planeWidth: Int,
        planeHeight: Int,
        roiX: Int,
        roiY: Int,
        roiW: Int,
        roiH: Int,
        out: DoubleArray,
    )
}
