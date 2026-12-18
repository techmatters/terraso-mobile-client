package com.margelo.nitro.dngdecoder

import android.graphics.Bitmap
import android.graphics.ImageDecoder
import android.os.Build
import android.os.SystemClock
import android.util.Log
import androidx.annotation.Keep
import com.facebook.common.internal.DoNotStrip
import com.margelo.nitro.NitroModules
import java.io.File
import java.io.FileOutputStream
import kotlin.math.max

@DoNotStrip
@Keep
class HybridDngDecoder : HybridDngDecoderSpec() {

    override fun readMetadata(dngPath: String): DngMetadata {
        val out = DoubleArray(3)
        val cfa = IntArray(4)
        val dims = IntArray(3)
        val err = arrayOfNulls<String>(1)
        val ok = nativeReadMetadata(dngPath, dims, cfa, out, err)
        if (!ok) throw RuntimeException(err[0] ?: "DNG parse failed")
        val cfaStr = cfa.joinToString("") { channelChar(it) }
        return DngMetadata(
            width = dims[0].toDouble(),
            height = dims[1].toDouble(),
            bitsPerSample = dims[2].toDouble(),
            cfaPattern = cfaStr,
            blackLevel = out[0],
            whiteLevel = out[1],
            isMonochrome = false,
        )
    }

    override fun renderPreview(dngPath: String, maxDim: Double): PreviewImage {
        // Phase 5.4: sub-sampled demosaic in our C++ engine, materialized
        // as an ARGB8888 IntArray and packed into a Bitmap → PNG file.
        // Applies the same color pipeline as decodeRoi (WB via
        // AsShotNeutral, ColorMatrix1 inversion → sRGB, gamma-encoded).
        // Preview matches the RAW analysis's color space — no HDR+ tone
        // baked in (contrast with the earlier thumbnail-extraction
        // approach which used DngCreator's Google-flavored preview).
        val tTotal = SystemClock.elapsedRealtime()
        val dims = IntArray(2)
        val err = arrayOfNulls<String>(1)
        val tNative = SystemClock.elapsedRealtime()
        val argb =
            nativeRenderPreview(dngPath, maxDim.toInt(), dims, err)
                ?: throw RuntimeException(err[0] ?: "renderPreview failed")
        val nativeMs = SystemClock.elapsedRealtime() - tNative
        val width = dims[0]
        val height = dims[1]

        val tBitmap = SystemClock.elapsedRealtime()
        val bitmap = Bitmap.createBitmap(argb, width, height, Bitmap.Config.ARGB_8888)
        val bitmapMs = SystemClock.elapsedRealtime() - tBitmap
        val cacheDir =
            NitroModules.applicationContext?.cacheDir
                ?: throw RuntimeException("No ReactApplicationContext for cache dir")
        val outFile = File.createTempFile("dng-preview-", ".png", cacheDir)
        val tPng = SystemClock.elapsedRealtime()
        FileOutputStream(outFile).use { fos ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 90, fos)
        }
        val pngMs = SystemClock.elapsedRealtime() - tPng
        bitmap.recycle()

        Log.i(
            TAG,
            "renderPreview($maxDim) → ${width}x${height}: " +
                "native=${nativeMs}ms bitmap=${bitmapMs}ms " +
                "png=${pngMs}ms total=${SystemClock.elapsedRealtime() - tTotal}ms",
        )

        return PreviewImage(
            uri = "file://${outFile.absolutePath}",
            width = width.toDouble(),
            height = height.toDouble(),
        )
    }

    override fun readPreviewGrayscale(dngPath: String, maxDim: Double): PreviewGrayscale {
        // Not yet implemented on Android — the Munsell chart validator that
        // consumes this is iOS-only for now. Add a Kotlin implementation
        // when the tool is ported to Android.
        throw NotImplementedError(
            "DngDecoder.readPreviewGrayscale is not yet implemented on Android"
        )
    }

    override fun readPreviewRgb(dngPath: String, maxDim: Double): PreviewRgb {
        // 1) Full-sensor dims. nativeReadMetadata returns SENSOR-native
        //    dims (landscape on most phones) — but the preview from
        //    nativeRenderPreview is already display-oriented (rotated
        //    per the DNG's orientation tag). Callers expect the
        //    sourceWidth/sourceHeight to be in the SAME orientation as
        //    the preview so a scale factor preview→source is correct;
        //    otherwise ROIs computed on the preview map to out-of-
        //    bounds positions on the full-res image when aspects
        //    disagree.
        val metaDims = IntArray(3)
        val metaOut = DoubleArray(3)
        val metaCfa = IntArray(4)
        val metaErr = arrayOfNulls<String>(1)
        val okMeta = nativeReadMetadata(dngPath, metaDims, metaCfa, metaOut, metaErr)
        if (!okMeta) throw RuntimeException(metaErr[0] ?: "DNG parse failed")
        val sensorWidth = metaDims[0]
        val sensorHeight = metaDims[1]

        // 2) Downscaled RGB preview via the same C++ decoder path
        //    renderPreview uses (nativeRenderPreview → ARGB8888 IntArray),
        //    then pack ARGB → interleaved RGB bytes for the JS side.
        //    Same layout iOS's readPreviewRgb writes.
        val previewDims = IntArray(2)
        val err = arrayOfNulls<String>(1)
        val argb = nativeRenderPreview(dngPath, maxDim.toInt(), previewDims, err)
            ?: throw RuntimeException(err[0] ?: "renderPreview failed")
        val w = previewDims[0]
        val h = previewDims[1]
        val nPix = w * h

        // 3) Align source dims to the preview's orientation. If preview
        //    is portrait but sensor is landscape (or vice versa), the
        //    orientation tag rotated 90° — swap sensor dims so the
        //    reported "source" matches. Detection: preview and sensor
        //    have opposite landscape-ness.
        val previewIsPortrait = h > w
        val sensorIsPortrait = sensorHeight > sensorWidth
        val swap = previewIsPortrait != sensorIsPortrait
        val sourceWidth = if (swap) sensorHeight else sensorWidth
        val sourceHeight = if (swap) sensorWidth else sensorHeight

        // ARGB IntArray (0xFFRRGGBB per pixel) → 3-bytes-per-pixel
        // interleaved RGB. Same conversion as tools/dng-cli-cpp/main.cpp
        // read-preview-rgb.
        val rgb = ByteArray(nPix * 3)
        for (i in 0 until nPix) {
            val px = argb[i]
            rgb[i * 3] = ((px shr 16) and 0xFF).toByte()
            rgb[i * 3 + 1] = ((px shr 8) and 0xFF).toByte()
            rgb[i * 3 + 2] = (px and 0xFF).toByte()
        }

        return PreviewRgb(
            width = w.toDouble(),
            height = h.toDouble(),
            pixels = com.margelo.nitro.core.ArrayBuffer.copy(rgb),
            sourceWidth = sourceWidth.toDouble(),
            sourceHeight = sourceHeight.toDouble(),
        )
    }

    override fun readPreviewRgbPhoto(imagePath: String, maxDim: Double): PreviewRgb {
        // Not yet implemented on Android — the Munsell chart validator's
        // photo path is iOS-only for now.
        throw NotImplementedError(
            "DngDecoder.readPreviewRgbPhoto is not yet implemented on Android"
        )
    }

    override fun decodePhotoRois(imagePath: String, rois: Array<Roi>): Array<LinearRgb> {
        throw NotImplementedError(
            "DngDecoder.decodePhotoRois is not yet implemented on Android"
        )
    }

    // Photo twin of decodeDngRoiHistogram. Decode the file (ImageDecoder applies
    // EXIF orientation, so the bitmap matches the oriented display photo the ROI
    // fractions came from), read the ROI's ARGB pixels — optionally downscaled so
    // the long side is <= 4096, matching the iOS cap — and run the shared C++
    // median-cut over the linear-sRGB pixels. API 28+ only; the caller falls back
    // to the JS jpeg path below that (ImageDecoder is API 28).
    override fun decodePhotoRoiHistogram(
        imagePath: String,
        roi: Roi,
        paletteSize: Double,
    ): Array<HistogramBucket> {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            throw NotImplementedError(
                "DngDecoder.decodePhotoRoiHistogram requires Android P (API 28)"
            )
        }
        val path = imagePath.removePrefix("file://")
        val source = ImageDecoder.createSource(File(path))
        // getPixels() rejects hardware bitmaps, so force a software allocation.
        val bitmap =
            ImageDecoder.decodeBitmap(source) { decoder, _, _ ->
                decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
                decoder.isMutableRequired = false
            }
        try {
            val x0 = roi.x.toInt().coerceIn(0, bitmap.width)
            val y0 = roi.y.toInt().coerceIn(0, bitmap.height)
            val x1 = (roi.x + roi.w).toInt().coerceIn(x0, bitmap.width)
            val y1 = (roi.y + roi.h).toInt().coerceIn(y0, bitmap.height)
            val w = x1 - x0
            val h = y1 - y0
            if (w <= 0 || h <= 0) {
                throw RuntimeException("decodePhotoRoiHistogram: empty ROI")
            }

            val maxSide = 4096
            val longSide = max(w, h)
            val pixels: IntArray
            val cw: Int
            val ch: Int
            if (longSide <= maxSide) {
                cw = w
                ch = h
                pixels = IntArray(w * h)
                bitmap.getPixels(pixels, 0, w, x0, y0, w, h)
            } else {
                val cropped = Bitmap.createBitmap(bitmap, x0, y0, w, h)
                val s = maxSide.toFloat() / longSide
                cw = max(1, (w * s).toInt())
                ch = max(1, (h * s).toInt())
                val scaled = Bitmap.createScaledBitmap(cropped, cw, ch, true)
                if (scaled !== cropped) cropped.recycle()
                pixels = IntArray(cw * ch)
                scaled.getPixels(pixels, 0, cw, 0, 0, cw, ch)
                scaled.recycle()
            }

            val k = paletteSize.toInt().coerceAtLeast(1)
            val meanR = DoubleArray(k)
            val meanG = DoubleArray(k)
            val meanB = DoubleArray(k)
            val count = DoubleArray(k)
            val outN = IntArray(1)
            val err = arrayOfNulls<String>(1)
            val ok = nativeDecodePhotoRoiHistogram(
                pixels, cw * ch, k, meanR, meanG, meanB, count, outN, err,
            )
            if (!ok) {
                throw RuntimeException(err[0] ?: "photo histogram decode failed")
            }
            return Array(outN[0]) { i ->
                HistogramBucket(
                    mean = LinearRgb(r = meanR[i], g = meanG[i], b = meanB[i]),
                    count = count[i],
                )
            }
        } finally {
            bitmap.recycle()
        }
    }

    override fun extractDngPreviewJpeg(dngPath: String): String {
        // Android DNGs from DngCreator do not embed a full-resolution
        // JPEG preview the way iOS AVCapturePhoto DNGs do. When Android
        // RAW is fully supported we'd render the preview from the raw
        // bytes via the existing C++ decoder; today it isn't wired.
        throw NotImplementedError(
            "DngDecoder.extractDngPreviewJpeg is iOS-only"
        )
    }

    // No-op on Android. iCloud's NSURLIsExcludedFromBackupKey has no Android
    // equivalent; excluding a dir from Auto Backup is declarative (backup-rules
    // XML wired at build time via the withColorBackupExclusion config plugin),
    // not a runtime per-file call. Returns true so the shared JS call is a safe
    // no-op here.
    override fun setExcludedFromBackup(path: String): Boolean = true

    // Free space the OS will grant for a capture, in bytes. No Android analog of
    // iOS's volumeAvailableCapacityForImportantUsage; filesDir.usableSpace is the
    // closest honest number (bytes available to this app on its data volume).
    // Returns -1 if the context/dir is unavailable so JS skips the guard.
    override fun availableImportantCapacity(): Double {
        val dir = NitroModules.applicationContext?.filesDir ?: return -1.0
        return try {
            dir.usableSpace.toDouble()
        } catch (e: Exception) {
            Log.w("DngDecoder", "availableImportantCapacity failed", e)
            -1.0
        }
    }

    override fun decodeDngRois(dngPath: String, rois: Array<Roi>): Array<LinearRgb> {
        val flat = IntArray(rois.size * 4)
        for (i in rois.indices) {
            flat[i * 4] = rois[i].x.toInt()
            flat[i * 4 + 1] = rois[i].y.toInt()
            flat[i * 4 + 2] = rois[i].w.toInt()
            flat[i * 4 + 3] = rois[i].h.toInt()
        }
        val outR = DoubleArray(rois.size)
        val outG = DoubleArray(rois.size)
        val outB = DoubleArray(rois.size)
        val err = arrayOfNulls<String>(1)
        val ok = nativeDecodeRois(dngPath, flat, outR, outG, outB, err)
        if (!ok) throw RuntimeException(err[0] ?: "DNG decode failed")
        return Array(rois.size) { i -> LinearRgb(r = outR[i], g = outG[i], b = outB[i]) }
    }

    override fun decodeDngRoisReduced(
        dngPath: String,
        rois: Array<Roi>,
    ): Array<LinearRgbReduced> {
        val flat = IntArray(rois.size * 4)
        for (i in rois.indices) {
            flat[i * 4] = rois[i].x.toInt()
            flat[i * 4 + 1] = rois[i].y.toInt()
            flat[i * 4 + 2] = rois[i].w.toInt()
            flat[i * 4 + 3] = rois[i].h.toInt()
        }
        val meanR = DoubleArray(rois.size)
        val meanG = DoubleArray(rois.size)
        val meanB = DoubleArray(rois.size)
        val domR = DoubleArray(rois.size)
        val domG = DoubleArray(rois.size)
        val domB = DoubleArray(rois.size)
        val err = arrayOfNulls<String>(1)
        val ok = nativeDecodeRoisReduced(
            dngPath, flat, meanR, meanG, meanB, domR, domG, domB, err,
        )
        if (!ok) throw RuntimeException(err[0] ?: "DNG decode failed")
        return Array(rois.size) { i ->
            LinearRgbReduced(
                mean = LinearRgb(r = meanR[i], g = meanG[i], b = meanB[i]),
                dominant = LinearRgb(r = domR[i], g = domG[i], b = domB[i]),
            )
        }
    }

    override fun decodeDngRoiHistogram(
        dngPath: String,
        roi: Roi,
        paletteSize: Double,
    ): Array<HistogramBucket> {
        val k = paletteSize.toInt().coerceAtLeast(1)
        val flat = intArrayOf(
            roi.x.toInt(), roi.y.toInt(), roi.w.toInt(), roi.h.toInt(),
        )
        val meanR = DoubleArray(k)
        val meanG = DoubleArray(k)
        val meanB = DoubleArray(k)
        val count = DoubleArray(k)
        val outN = IntArray(1)
        val err = arrayOfNulls<String>(1)
        val ok = nativeDecodeDngRoiHistogram(
            dngPath, flat, k, meanR, meanG, meanB, count, outN, err,
        )
        if (!ok) throw RuntimeException(err[0] ?: "DNG histogram decode failed")
        return Array(outN[0]) { i ->
            HistogramBucket(
                mean = LinearRgb(r = meanR[i], g = meanG[i], b = meanB[i]),
                count = count[i],
            )
        }
    }

    private fun channelChar(c: Int): String = when (c) {
        0 -> "R"
        1 -> "G"
        2 -> "B"
        else -> "?"
    }

    private external fun nativeReadMetadata(
        path: String,
        dims: IntArray,      // [width, height, bitsPerSample]
        cfa: IntArray,       // [cfa0, cfa1, cfa2, cfa3]
        out: DoubleArray,    // [blackLevel, whiteLevel, unused]
        errorOut: Array<String?>,
    ): Boolean

    private external fun nativeDecodeRois(
        path: String,
        rois: IntArray,      // flattened [x,y,w,h] per ROI
        outR: DoubleArray,
        outG: DoubleArray,
        outB: DoubleArray,
        errorOut: Array<String?>,
    ): Boolean

    private external fun nativeDecodeRoisReduced(
        path: String,
        rois: IntArray,      // flattened [x,y,w,h] per ROI
        outMeanR: DoubleArray,
        outMeanG: DoubleArray,
        outMeanB: DoubleArray,
        outDomR: DoubleArray,
        outDomG: DoubleArray,
        outDomB: DoubleArray,
        errorOut: Array<String?>,
    ): Boolean

    private external fun nativeDecodeDngRoiHistogram(
        path: String,
        roi: IntArray,       // [x, y, w, h]
        maxColors: Int,
        outMeanR: DoubleArray,   // all sized maxColors
        outMeanG: DoubleArray,
        outMeanB: DoubleArray,
        outCount: DoubleArray,
        outN: IntArray,          // out: [bucketCount]
        errorOut: Array<String?>,
    ): Boolean

    private external fun nativeDecodePhotoRoiHistogram(
        pixels: IntArray,    // ARGB_8888, cw*ch entries (already cropped/scaled)
        count: Int,          // cw*ch
        maxColors: Int,
        outMeanR: DoubleArray,   // all sized maxColors
        outMeanG: DoubleArray,
        outMeanB: DoubleArray,
        outCount: DoubleArray,
        outN: IntArray,          // out: [bucketCount]
        errorOut: Array<String?>,
    ): Boolean

    private external fun nativeRenderPreview(
        path: String,
        maxDim: Int,
        dims: IntArray,      // out: [width, height]
        errorOut: Array<String?>,
    ): IntArray?

    companion object {
        private const val TAG = "DngDecoder"

        init {
            System.loadLibrary("DngDecoder")
        }
    }
}
