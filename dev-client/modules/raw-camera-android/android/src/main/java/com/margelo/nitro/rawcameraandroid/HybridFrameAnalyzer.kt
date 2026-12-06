package com.margelo.nitro.rawcameraandroid

import androidx.annotation.Keep
import com.facebook.common.internal.DoNotStrip
import java.nio.ByteBuffer

// Injectable live-frame analyzer (Option B). Configured from JS with the ROIs
// to watch + an onStats sink; CameraSessionManager pumps each analysis frame
// into onFrameNative (on the analysis executor thread — native, no JS hop per
// frame). It maps each fractional ROI to the sensor planes with the rear-cam
// 90° axis-swap, computes the shared colour-variance metric (var R + var G +
// var B) via the native analyzer, and emits onStats (throttled) to JS. This is
// a framing-quality signal only — the real colour comes from the post-capture
// RAW decode.
@DoNotStrip
@Keep
class HybridFrameAnalyzer : HybridFrameAnalyzerSpec() {
    @Volatile private var rois: Array<AnalyzerRoi> = emptyArray()
    @Volatile private var onStats: ((Array<RoiLumaStats>) -> Unit)? = null

    // Reused across the per-ROI loop; only touched on the single analysis
    // executor thread, so no synchronization needed. [variance, count].
    private val out = DoubleArray(2)
    private var frameCounter = 0

    override fun configure(
        rois: Array<AnalyzerRoi>,
        onStats: (stats: Array<RoiLumaStats>) -> Unit,
    ) {
        this.rois = rois
        this.onStats = onStats
    }

    // Native-only (not in the Nitro spec): called by CameraSessionManager from
    // the analysis executor. Maps fractional display ROIs to sensor pixels with
    // the rear-cam 90° axis-swap (sensor = (fracY*w, fracX*h, fracH*w, fracW*h))
    // and reads Y + U/V for the colour-variance metric. The emitted RoiLumaStats
    // carries that colour variance in `variance` (mean is unused here, 0).
    fun onFrameNative(
        yPlane: ByteBuffer,
        yRowStride: Int,
        uPlane: ByteBuffer,
        vPlane: ByteBuffer,
        uvRowStride: Int,
        uvPixelStride: Int,
        planeWidth: Int,
        planeHeight: Int,
    ) {
        val cb = onStats ?: return
        val rs = rois
        if (rs.isEmpty()) return
        // ~15 Hz at 30 fps — plenty for a live quality bar, easy on the bridge.
        frameCounter++
        if (frameCounter % 2 != 0) return
        val stats =
            Array(rs.size) { i ->
                val r = rs[i]
                FrameAnalyzer.nativeAnalyzeColor(
                    yPlane,
                    yRowStride,
                    uPlane,
                    vPlane,
                    uvRowStride,
                    uvPixelStride,
                    planeWidth,
                    planeHeight,
                    (r.y * planeWidth).toInt(),
                    (r.x * planeHeight).toInt(),
                    (r.h * planeWidth).toInt(),
                    (r.w * planeHeight).toInt(),
                    out,
                )
                RoiLumaStats(
                    roi = i.toDouble(),
                    mean = 0.0,
                    variance = out[FrameAnalyzer.OUT_COLOR_VARIANCE],
                )
            }
        cb(stats)
    }
}
