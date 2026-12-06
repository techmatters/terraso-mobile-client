package com.margelo.nitro.rawcameraandroid

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraMetadata
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.DngCreator
import android.hardware.camera2.TotalCaptureResult
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.SystemClock
import android.provider.MediaStore
import android.util.Log
import android.util.Rational
import android.view.Surface
import androidx.annotation.OptIn as AndroidXOptIn
import androidx.camera.camera2.interop.Camera2CameraControl
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.camera2.interop.CaptureRequestOptions
import androidx.camera.camera2.interop.ExperimentalCamera2Interop
import androidx.camera.core.AspectRatio
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ExperimentalGetImage
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.UseCaseGroup
import androidx.camera.core.ViewPort
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import androidx.lifecycle.ProcessLifecycleOwner
import com.google.common.util.concurrent.ListenableFuture
import com.margelo.nitro.NitroModules
import java.io.File
import java.io.FileOutputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout

// Process-wide CameraX session for the RAW capture pipeline. Two
// callers touch this:
//   - HybridRawCameraAndroid.capturePhoto() (imperative, from JS)
//   - RawCameraAndroidView (native Fabric view, contributes its
//     PreviewView's SurfaceProvider on attach + removes on detach)
//
// Kept as a Kotlin object (singleton) so both callers see the same
// bind state — the alternative (per-instance) would require a
// registry lookup from the view to the hybrid, which is fragile.
//
// Bind lifecycle:
//   - First attachSurfaceProvider() OR first capturePhoto() with no
//     view (blind mode) binds ImageCapture + a keep-alive stream
//     (ImageAnalysis if no surface, Preview if a surface is attached).
//   - detachSurfaceProvider() drops the Preview back to ImageAnalysis
//     keep-alive so the camera stays open across quick nav events.
//   - releaseIfIdle() called after capture completes in blind mode
//     (no view attached), leaves the session bound otherwise.
@AndroidXOptIn(ExperimentalCamera2Interop::class, ExperimentalGetImage::class)
object CameraSessionManager {
    private const val TAG = "RawCameraAndroid.Session"
    private const val CAPTURE_RESULT_TIMEOUT_MS = 5_000L
    // takePicture can hang forever on some hosts (RN Modal inside a
    // Dialog window seems to be one — Camera2's still-capture request
    // never fires the OnImageCapturedCallback). Bail out and surface
    // the failure so the mutex releases and the JS side sees an error.
    private const val TAKE_PICTURE_TIMEOUT_MS = 8_000L
    // Camera-state overrides (exposure comp, manual sensor settings,
    // AE/AWB locks) return a ListenableFuture that COMPLETES when the
    // options land in the current CameraCaptureSession. When the HAL
    // silently rejects an option (typical: SENSOR_EXPOSURE_TIME >
    // SENSOR_FRAME_DURATION so the request breaks preview), the future
    // never fires and we'd deadlock the capture path. Time out and
    // proceed with whatever state the camera actually converged to.
    private const val APPLY_OPTIONS_TIMEOUT_MS = 3_000L
    // A capture (takePicture) can intermittently time out when the session
    // isn't STREAMING yet — most often right after a 3b analysis->jpeg switch
    // rebind (the new session is bound but not yet delivering frames), so the
    // RAW request never completes. Retry by fully rebinding a FRESH session
    // (the conservative, device-uniform open+bind path) and settling briefly so
    // it reaches STREAMING before re-capturing. A retry can't wedge the way a
    // hot stream-swap can, and a stuck session is recovered by the rebind.
    private const val CAPTURE_MAX_RETRIES = 2 // 3 attempts total
    // Max time to wait for a freshly (re)bound session to reach STREAMING
    // (onActive) before capturing. Normally active in tens of ms; on timeout we
    // proceed anyway and let the retry catch it.
    private const val SESSION_ACTIVE_TIMEOUT_MS = 2_000L

    private val context: Context
        get() =
            NitroModules.applicationContext
                ?: throw IllegalStateException(
                    "CameraSessionManager: no ReactApplicationContext available"
                )

    private val provider: ProcessCameraProvider by lazy {
        Log.i(TAG, "provider: acquiring ProcessCameraProvider…")
        val p = ProcessCameraProvider.getInstance(context).get()
        Log.i(TAG, "provider: got ProcessCameraProvider")
        p
    }

    // Dedicated background executor for the ImageAnalysis keep-alive
    // analyzer. Using the main-thread executor stalls the repeating
    // request when the JS thread / RN UI is busy (which is enough to
    // hang takePicture — Camera2 needs the repeating stream to be
    // running before still capture completes). Single thread is fine:
    // the analyzer just closes each frame.
    private val analysisExecutor = Executors.newSingleThreadExecutor()

    private val mutex = Mutex()

    private var boundImageCapture: ImageCapture? = null
    // Companion JPEG capture bound alongside the RAW ImageCapture. Fires
    // on the same shutter press so the RAW and JPEG represent the SAME
    // instant (identical sensor state, framing, timing). The JPEG stream
    // deliberately does NOT get applyWysiwygRequestOptions — it uses the
    // HAL's default photo processing pipeline (HDR+ / distortion
    // correction / tone map / sharpening / etc.) so the JPEG matches
    // what the stock camera app would produce for the same scene.
    // Useful for A/B-ing our RAW colour pipeline against the HAL's
    // normal photo output.
    //
    // TODO: consider switching to ImageCapture.OUTPUT_FORMAT_RAW_JPEG
    // (single use case, one shutter, both files) when we require
    // CameraX >= 1.4 unconditionally. That would remove the two-stream
    // stream-combination pressure and drop the parallel-await complexity
    // in capture().
    private var boundJpegCapture: ImageCapture? = null
    // True when the last ensureBoundLocked() call actually included
    // the JPEG ImageCapture in the bound UseCaseGroup. Some devices
    // (Pixel 7 in preview + RAW + JPEG + Analysis mode) return "No
    // supported surface combination" for the 4-stream config — we
    // drop JPEG on fallback and callers must skip it in that mode.
    @Volatile private var jpegBound: Boolean = false

    // True while the bound CameraCaptureSession is actively streaming (the
    // repeating preview request is running). Set by the session StateCallback
    // (onActive/onClosed) in ensureBoundLocked; reset on unbind. A capture
    // waits for this after a (re)bind — see awaitSessionActiveLocked.
    @Volatile private var sessionActive: Boolean = false

    // When true, ensureBoundLocked() tries the "keep JPEG, drop
    // Analysis" 3-stream fallback BEFORE the "drop JPEG, keep
    // Analysis" one. Chart flow + soil-color 'raw+jpeg' mode set
    // this true (they want the JPEG companion for downstream A/B).
    // Calibrate + 'raw+evenness' mode leave it false (they want the
    // live variance analyser's red/green outlines). Set via the
    // view manager prop preferJpeg on RawCameraAndroidView.
    @Volatile private var preferJpegOverAnalysis: Boolean = false

    fun setPreferJpegOverAnalysis(prefer: Boolean) {
        preferJpegOverAnalysis = prefer
    }

    // When true, the session binds WITHOUT the RAW ImageCapture —
    // preview + JPEG (+ analysis), and capture() produces a JPEG only
    // (no DNG). Simulates a device that can't do RAW so the non-RAW
    // app path can be exercised on RAW-capable hardware. Set via the
    // view manager prop `rawless` on RawCameraAndroidView (applied
    // before onAttachedToWindow's bind, so ensureBoundLocked sees it).
    @Volatile private var rawlessMode: Boolean = false
    // True when the currently-bound session is a rawless (no-RAW) one,
    // so ensureRawlessBoundLocked can short-circuit on cache hits.
    private var boundRawlessActive: Boolean = false

    fun setRawlessMode(rawless: Boolean) {
        if (rawlessMode != rawless) {
            Log.i(TAG, "setRawlessMode: $rawless")
        }
        rawlessMode = rawless
    }
    private var boundPreview: Preview? = null
    private var boundAnalysis: ImageAnalysis? = null
    private var boundCharacteristics: CameraCharacteristics? = null
    private var boundCamera: Camera? = null

    // Currently-attached surface provider, if any. Set by the view on
    // window attach; null in blind mode. When non-null, ensureBound()
    // uses Preview (rendered) as the keep-alive; when null, it uses a
    // discard-only ImageAnalysis.
    @Volatile private var currentSurfaceProvider: Preview.SurfaceProvider? = null

    // Injected live-frame analyzer (via HybridRawCameraAndroid.setAnalyzer).
    // The analysis callback (analyzeFrame) pumps each frame into it off the JS
    // thread. Cast to the impl for the native-only onFrameNative feed.
    @Volatile var injectedAnalyzer: HybridFrameAnalyzerSpec? = null

    // Phase-8 real-time overlay callback. Called on the
    // analysisExecutor thread (background). The view is responsible
    // for hopping to main + invalidate. Null when no view is
    // subscribed. Colour codes match RoiOverlayView's constants:
    // 0=red (bad), 1=green (good), -1=unknown.
    @Volatile private var frameColorListener: ((refCode: Int, sampleCode: Int) -> Unit)? =
        null

    // Reusable per-frame output buffer for the analyzer. Only touched
    // from the single-threaded analysisExecutor, so no synchronization
    // needed. Allocation-free steady state.
    private val statsBuf = DoubleArray(3)

    // Variance threshold below which a ROI is considered "consistent"
    // (green). Tuned to well-lit reference cards on Pixel 6a; a real
    // implementation may want per-illumination tuning, but this gives
    // a usable red/green flip for phase-8.2 validation.
    private const val VARIANCE_GREEN_THRESHOLD = 200.0

    fun setFrameColorListener(cb: ((refCode: Int, sampleCode: Int) -> Unit)?) {
        frameColorListener = cb
    }

    // JS-driven ROI positions for the per-frame variance analyser.
    // Stored as display-space fractions (x, y, w, h). Rotated to
    // sensor-space at analysis time via displayToSensorRoi below.
    // Defaults match the RoiOverlayView defaults (medium preset) so
    // pre-props-wired callers still work.
    @Volatile private var analyzerRefRoi: FloatArray =
        floatArrayOf(0.15f, 0.10f, 0.70f, 0.30f)
    @Volatile private var analyzerSampleRoi: FloatArray =
        floatArrayOf(0.15f, 0.55f, 0.70f, 0.30f)

    fun setAnalyzerRefRoi(x: Float, y: Float, w: Float, h: Float) {
        analyzerRefRoi = floatArrayOf(x, y, w, h)
    }

    fun setAnalyzerSampleRoi(x: Float, y: Float, w: Float, h: Float) {
        analyzerSampleRoi = floatArrayOf(x, y, w, h)
    }

    // Slot for the next TotalCaptureResult. See per-capture protocol
    // below; each capture assigns its own deferred before triggering
    // takePicture.
    @Volatile private var pendingResult: CompletableDeferred<TotalCaptureResult>? = null

    // Called from RawCameraAndroidView.onAttachedToWindow. Rebinds the
    // session with Preview instead of ImageAnalysis if we were already
    // bound.
    suspend fun attachSurfaceProvider(sp: Preview.SurfaceProvider) {
        mutex.withLock {
            currentSurfaceProvider = sp
            Log.i(TAG, "attachSurfaceProvider: rebinding with Preview")
            unbindAllLocked()
            ensureBoundLocked()
        }
    }

    // Called from RawCameraAndroidView.onDetachedFromWindow.
    suspend fun detachSurfaceProvider() {
        mutex.withLock {
            currentSurfaceProvider = null
            Log.i(TAG, "detachSurfaceProvider: rebinding without preview")
            unbindAllLocked()
            // Don't rebind eagerly — no view + no capture request means
            // no reason to keep the camera open. Next capturePhoto will
            // rebind lazily.
        }
    }

    // Imperative capture. Reuses the currently-bound session if one is
    // already up (view-attached case), or binds a headless session with
    // an ImageAnalysis keep-alive (blind mode).
    //
    // `options` may set AE compensation index and/or a manual (ISO,
    // shutter) override. Both are applied to the camera-control state
    // before the capture is triggered. State is reset after each capture
    // so the next call starts from a known baseline — see resetCameraStateLocked.
    suspend fun capture(options: CaptureOptions): CapturedPhoto =
        mutex.withLock {
            // No-RAW path: either the caller forced it (rawlessMode, a dev
            // simulation) OR the device can't do RAW (auto-fallback). Either
            // way the session is bound preview+jpeg(+analysis) with no RAW
            // stream, so produce a JPEG only (no DNG / DngCreator / result wait).
            if (rawlessMode || !backCameraSupportsRaw()) {
                return@withLock captureJpegOnlyLocked(options)
            }
            // raw+jpeg shutter switch (slice 3b): if the caller wants the JPEG
            // but we're bound for live analysis (preview+raw+analysis, no jpeg
            // stream), reconfigure to preview+raw+jpeg for the shot, then
            // restore analysis. Preview reuses its surface provider across the
            // rebinds, so it only briefly pauses. Only triggers when analysis
            // is actually bound AND a jpeg is wanted.
            val switchForJpeg = options.skipJpeg != true && boundAnalysis != null
            if (switchForJpeg) {
                Log.i(TAG, "capture: analysis->jpeg switch for the shot")
                preferJpegOverAnalysis = true
                unbindAllLocked()
                ensureBoundLocked()
                // Primary fix: don't shoot until the rebound session is actually
                // streaming (the retry below is the backstop for HAL hiccups).
                awaitSessionActiveLocked(SESSION_ACTIVE_TIMEOUT_MS)
            }
            try {
                // Bounded retry (approach A): on a capture failure (typically a
                // takePicture timeout against a not-yet-streaming session), fully
                // rebind a fresh session + settle, then re-capture. Each attempt
                // uses only the conservative open+bind path, so it can't wedge.
                var lastError: Throwable? = null
                for (attempt in 0..CAPTURE_MAX_RETRIES) {
                    if (attempt > 0) {
                        Log.w(
                            TAG,
                            "capture: retry $attempt/$CAPTURE_MAX_RETRIES after failure; fresh rebind",
                        )
                        unbindAllLocked()
                        ensureBoundLocked()
                        awaitSessionActiveLocked(SESSION_ACTIVE_TIMEOUT_MS)
                    }
                    try {
                        return@withLock captureLocked(
                            options,
                            burstStamp = null,
                            burstIdx = 0,
                            burstTotal = 0,
                            sessionSubdir = null,
                            sessionSeq = 0,
                            sessionTotal = 0,
                            deviceSlug = deviceSlug(),
                            contextTokens = emptyList(),
                        ).photo.copy(retries = attempt.toDouble())
                    } catch (e: kotlinx.coroutines.CancellationException) {
                        throw e // never swallow structured-concurrency cancellation
                    } catch (e: Exception) {
                        lastError = e
                        Log.w(TAG, "capture: attempt ${attempt + 1} failed", e)
                    }
                }
                throw lastError ?: RuntimeException("capture failed after retries")
            } finally {
                if (switchForJpeg) {
                    Log.i(TAG, "capture: restoring analysis bind")
                    preferJpegOverAnalysis = false
                    unbindAllLocked()
                    ensureBoundLocked()
                }
            }
        }

    // Capture N frames in rapid succession with AE + AWB locked so all
    // frames share identical sensor state. If `options` sets manual
    // (ISO, shutter), locking is redundant (AE is off already) but the
    // manual override is applied once before the burst rather than per
    // frame. All frames share a burst timestamp and get frame-index
    // suffixes in their filenames.
    suspend fun captureBurst(
        count: Int,
        options: CaptureOptions,
    ): Array<CapturedPhoto> =
        mutex.withLock {
            require(count in 1..20) { "captureBurst: count must be 1..20, got $count" }
            val burstStamp = timestampNowCompact()
            val results = ArrayList<CapturedPhoto>(count)
            val device = deviceSlug()
            try {
                for (i in 1..count) {
                    Log.i(TAG, "captureBurst: frame $i/$count")
                    results.add(
                        captureLocked(
                            options,
                            burstStamp = burstStamp,
                            burstIdx = i,
                            burstTotal = count,
                            sessionSubdir = null,
                            sessionSeq = 0,
                            sessionTotal = 0,
                            deviceSlug = device,
                            contextTokens = emptyList(),
                        ).photo
                    )
                }
            } finally {
                // captureLocked resets between frames anyway, but be
                // explicit in case the loop threw partway.
                resetCameraStateLocked()
            }
            results.toTypedArray()
        }

    // Research data-collection shutter: fires the burst then the
    // manual sweep in one shot-of-the-user's-time. All files land in
    // MediaStore.Downloads/soilcap/session_<ts>/ so `adb pull` grabs
    // the whole session in one go. See docs/munsell-multishot.md.
    //
    // Filename format (enriched):
    //   <seq>_<device>[_<ctx tokens>]_<kind>[_burst<i>of<N>]_iso<n>_shut<X>[_ev<v>][_awblock].<ext>
    // e.g.:
    //   01_pixel6a_10YR_dark_multi_sun_auto_iso61_shut25ms_burst1of5_awblock.dng
    //   06_pixel6a_10YR_dark_multi_sun_manual_iso100_shut33ms.jpg
    // Context tokens (page, bg, refcard, illuminant) come from
    // request.context (may be omitted). Actual sensor iso/shutter come
    // from TotalCaptureResult (not the requested values) so filenames
    // reflect what the sensor actually saw.
    //
    // Additionally writes session.json in the session dir with
    // structured metadata for each shot (requested + actual sensor
    // params, filename, kind). If context.note is non-empty, also
    // writes note.txt with the plain-text note.
    suspend fun captureSession(
        request: CaptureSessionRequest,
    ): Array<CapturedPhoto> =
        mutex.withLock {
            val burstCount = request.burstCount.toInt()
            val manualShots = request.manualShots
            val bracketMultipliers = request.bracketMultipliers ?: DoubleArray(0)
            val bracketFrames = (request.bracketFramesPerLevel ?: 0.0).toInt()
            require(burstCount in 0..20) { "captureSession: burstCount must be 0..20, got $burstCount" }
            require(manualShots.size <= 20) { "captureSession: too many manual shots (max 20)" }
            require(bracketMultipliers.size <= 12) { "captureSession: too many bracket multipliers (max 12)" }
            require(bracketFrames in 0..10) { "captureSession: bracketFramesPerLevel must be 0..10, got $bracketFrames" }
            require(burstCount > 0 || manualShots.isNotEmpty()) {
                "captureSession: nothing to shoot"
            }
            // The bracket derives from the burst's locked exposure, so it
            // needs a burst to measure. If a bracket was requested with no
            // burst, we simply skip it (logged) rather than fail the whole
            // session.
            val bracketEnabled =
                burstCount > 0 && bracketFrames > 0 && bracketMultipliers.isNotEmpty()
            if (!bracketEnabled && bracketFrames > 0 && bracketMultipliers.isNotEmpty() && burstCount == 0) {
                Log.w(TAG, "captureSession: bracket requested but burstCount==0 — skipping bracket")
            }
            val bracketShotCount =
                if (bracketEnabled) bracketMultipliers.size * bracketFrames else 0
            val sessionStamp = timestampNowCompact()
            val sessionSubdir = "session_$sessionStamp"
            val context = request.context
            val device = deviceSlug()
            val contextTokens = buildSessionContextTokens(context)
            val totalShots = burstCount + manualShots.size + bracketShotCount
            Log.i(
                TAG,
                "captureSession: starting subdir=$sessionSubdir burst=$burstCount manual=${manualShots.size} " +
                    "bracket=${if (bracketEnabled) "${bracketMultipliers.size}×$bracketFrames" else "none"} " +
                    "total=$totalShots device=$device ctx=$contextTokens",
            )
            val results = ArrayList<CapturedPhoto>(totalShots)
            // Per-shot structured metadata accumulator for session.json.
            val shotJsonEntries = StringBuilder()
            fun appendShotJson(json: String) {
                if (shotJsonEntries.isNotEmpty()) shotJsonEntries.append(",\n")
                shotJsonEntries.append(json)
            }
            // Running sequence number across burst → manual → bracket so
            // filenames sort in capture order regardless of shot kind.
            var seq = 0
            // The exposure the AE locked onto for the burst. Captured from
            // the FIRST burst frame's TotalCaptureResult and used as the
            // ×1 anchor for the derived bracket below.
            var lockedIso: Int? = null
            var lockedShutterNs: Long? = null
            // Best-effort JS progress callback, fired after each shot lands
            // so the UI can show "seq / total" during the long session.
            val onProgress = request.onProgress
            fun reportProgress() {
                try {
                    onProgress?.invoke(seq.toDouble(), totalShots.toDouble())
                } catch (e: Throwable) {
                    Log.w(TAG, "captureSession: onProgress callback threw", e)
                }
            }
            try {
                // Auto-AE burst first.
                for (i in 1..burstCount) {
                    Log.i(TAG, "captureSession: burst frame $i/$burstCount")
                    seq++
                    val outcome = captureLocked(
                        options = CaptureOptions(null, null, null, null),
                        burstStamp = sessionStamp,
                        burstIdx = i,
                        burstTotal = burstCount,
                        sessionSubdir = sessionSubdir,
                        sessionSeq = seq,
                        sessionTotal = totalShots,
                        deviceSlug = device,
                        contextTokens = contextTokens,
                    )
                    results.add(outcome.photo)
                    appendShotJson(outcome.shotJson)
                    reportProgress()
                    if (i == 1) {
                        lockedIso = outcome.actual.iso
                        lockedShutterNs = outcome.actual.shutterNs
                        Log.i(
                            TAG,
                            "captureSession: burst locked exposure iso=$lockedIso shutterNs=$lockedShutterNs",
                        )
                    }
                }
                // Manual sweep (explicit caller-supplied shots).
                for ((mIdx, shot) in manualShots.withIndex()) {
                    Log.i(
                        TAG,
                        "captureSession: manual ${mIdx + 1}/${manualShots.size} " +
                            "iso=${shot.sensorSensitivity?.toInt()} " +
                            "shutterNs=${shot.sensorExposureTimeNs?.toLong()}",
                    )
                    val opts = CaptureOptions(
                        // Auto-AE shots can carry an EV bias (darker/brighter);
                        // applyCaptureOptions leaves AE auto when there's no
                        // manual (iso, shutterNs) and applies the EV index.
                        aeCompensation = shot.aeCompensation,
                        sensorExposureTimeNs = shot.sensorExposureTimeNs,
                        sensorSensitivity = shot.sensorSensitivity,
                        skipJpeg = null,
                    )
                    seq++
                    val outcome = captureLocked(
                        options = opts,
                        burstStamp = sessionStamp,
                        burstIdx = 0, // 0 = not a burst frame; distinguishes manual shots
                        burstTotal = 0,
                        sessionSubdir = sessionSubdir,
                        sessionSeq = seq,
                        sessionTotal = totalShots,
                        deviceSlug = device,
                        contextTokens = contextTokens,
                    )
                    results.add(outcome.photo)
                    appendShotJson(outcome.shotJson)
                    reportProgress()
                }
                // Derived exposure bracket. Each multiplier scales the
                // burst's locked shutter (iso held) — a manual shot, so AE
                // is off and the exposure is exactly what we ask for (up to
                // the sensor's max-exposure clamp for the brightest levels).
                if (bracketEnabled && lockedShutterNs != null && lockedIso != null) {
                    val baseShutter = lockedShutterNs!!
                    val baseIso = lockedIso!!
                    val expRange = boundCharacteristics?.get(
                        CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE
                    )
                    for (mult in bracketMultipliers) {
                        if (mult <= 0.0) {
                            Log.w(TAG, "captureSession: skipping non-positive bracket multiplier $mult")
                            continue
                        }
                        val stops = Math.log(mult) / Math.log(2.0)
                        val target = Math.round(baseShutter * mult)
                        val clamped =
                            if (expRange != null) target.coerceIn(expRange.lower, expRange.upper)
                            else target
                        if (clamped != target) {
                            Log.w(
                                TAG,
                                "captureSession: bracket ×$mult shutter ${target}ns clamped to " +
                                    "${clamped}ns (sensor limit) — level loses some of its stop",
                            )
                        }
                        for (rep in 1..bracketFrames) {
                            Log.i(
                                TAG,
                                "captureSession: bracket ×$mult (${"%.2f".format(Locale.US, stops)} stops) " +
                                    "rep $rep/$bracketFrames shutterNs=$clamped iso=$baseIso",
                            )
                            val opts = CaptureOptions(
                                aeCompensation = null,
                                sensorExposureTimeNs = clamped.toDouble(),
                                sensorSensitivity = baseIso.toDouble(),
                                skipJpeg = null,
                            )
                            seq++
                            val outcome = captureLocked(
                                options = opts,
                                burstStamp = sessionStamp,
                                burstIdx = 0,
                                burstTotal = 0,
                                sessionSubdir = sessionSubdir,
                                sessionSeq = seq,
                                sessionTotal = totalShots,
                                deviceSlug = device,
                                contextTokens = contextTokens,
                                bracketInfo = BracketInfo(stops, rep, bracketFrames),
                            )
                            results.add(outcome.photo)
                            appendShotJson(outcome.shotJson)
                            reportProgress()
                        }
                    }
                }
            } finally {
                resetCameraStateLocked()
            }
            // Write session.json + note.txt (if provided) alongside
            // the shot files. Best-effort — session.json failing
            // doesn't invalidate the captures.
            try {
                writeSessionSidecars(
                    sessionSubdir = sessionSubdir,
                    sessionStamp = sessionStamp,
                    device = device,
                    context = context,
                    shotsJsonArray = shotJsonEntries.toString(),
                )
            } catch (e: Throwable) {
                Log.w(TAG, "captureSession: session sidecar write failed", e)
            }
            Log.i(TAG, "captureSession: complete, ${results.size} shots in $sessionSubdir")
            results.toTypedArray()
        }

    // Fetch the currently-bound back camera's exposure-control ranges.
    // Binds the session if needed (so a UI that just mounted can query
    // this before the user has ever pressed shutter).
    suspend fun getCapabilities(): CaptureCapabilities =
        mutex.withLock {
            requireCameraPermission()
            val (_, _, characteristics) = ensureBoundLocked()
            val evRange = characteristics.get(
                CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE
            ) ?: android.util.Range(0, 0)
            val evStep = characteristics.get(
                CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP
            ) ?: Rational(0, 1)
            val expRange = characteristics.get(
                CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE
            ) ?: android.util.Range(0L, 0L)
            val isoRange = characteristics.get(
                CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE
            ) ?: android.util.Range(0, 0)
            CaptureCapabilities(
                aeCompensationMin = evRange.lower.toDouble(),
                aeCompensationMax = evRange.upper.toDouble(),
                aeCompensationStepNum = evStep.numerator.toDouble(),
                aeCompensationStepDen = evStep.denominator.toDouble(),
                sensorExposureTimeMinNs = expRange.lower.toDouble(),
                sensorExposureTimeMaxNs = expRange.upper.toDouble(),
                sensorSensitivityMin = isoRange.lower.toDouble(),
                sensorSensitivityMax = isoRange.upper.toDouble(),
                rawAvailable = backCameraSupportsRaw(),
            )
        }

    // Shared capture body used by capture() and captureBurst(). Assumes
    // the mutex is held. When burstStamp is null the shot is a single
    // (non-burst) capture; when non-null, all frames in a burst share
    // the same timestamp string and burstIdx/burstTotal drive the
    // filename suffix.
    private suspend fun captureLocked(
        options: CaptureOptions,
        burstStamp: String?,
        burstIdx: Int,
        burstTotal: Int,
        sessionSubdir: String?,
        // Session-flow inputs. Ignored when sessionSubdir==null (non-
        // session captures still use the legacy stem builder).
        sessionSeq: Int,
        sessionTotal: Int,
        deviceSlug: String,
        contextTokens: List<String>,
        // Non-null only for derived exposure-bracket shots (session
        // mode): carries the true stop offset + replicate index so the
        // filename / session.json self-label the bracket level.
        bracketInfo: BracketInfo? = null,
    ): CaptureOutcome {
        Log.i(
            TAG,
            "captureLocked: entered opts=$options burst=$burstIdx/$burstTotal session=$sessionSubdir",
        )
        requireCameraPermission()
        val bound = ensureBoundLocked()
        // captureLocked is the RAW path; capture() routes rawless sessions to
        // captureJpegOnlyLocked before reaching here, so rawCapture is present.
        val imageCapture = bound.rawCapture
            ?: throw IllegalStateException(
                "captureLocked reached with no RAW capture bound (rawless session?)"
            )
        val jpegCapture = bound.jpegCapture
        val characteristics = bound.characteristics

        val evStep = characteristics.get(
            CameraCharacteristics.CONTROL_AE_COMPENSATION_STEP
        ) ?: Rational(1, 1)
        val effectiveOptions = clampOptions(options, characteristics)
        val stamp = burstStamp ?: timestampNowCompact()

        // In session mode we DEFER the stem calculation until after the
        // TotalCaptureResult arrives (so actual sensor iso/shutter/AE
        // state land in the filename, not the requested values). Non-
        // session shots still use the legacy fixed-at-request-time stem.
        val useMediaStore = sessionSubdir != null
        val nonSessionStem =
            if (!useMediaStore) {
                buildFileStem(
                    stamp = stamp,
                    options = effectiveOptions,
                    evStepNum = evStep.numerator,
                    evStepDen = evStep.denominator,
                    burstIdx = burstIdx,
                    burstTotal = burstTotal,
                )
            } else null

        applyCaptureOptionsLocked(effectiveOptions, lockAeAwbForBurst = burstTotal > 1)

        val resultDeferred = CompletableDeferred<TotalCaptureResult>()
        pendingResult = resultDeferred
        // MULTI/burst/chart flows keep the JPEG (research A/B or Munsell
        // JPEG-pipeline analysis). Calibrate + fixture flows opt into
        // skipJpeg to drop the second takePicture entirely — noticeably
        // faster on devices where HDR+ is slower than the RAW write.
        // MediaStore-mode sessions ignore skipJpeg (research data
        // collection wants both).
        // Skip the JPEG capture when either (a) the caller opted in via
        // options.skipJpeg (calibrate / fixture flows) or (b) the JPEG
        // ImageCapture wasn't bound at all (constrained-device
        // fallback — see ensureBoundLocked's attempts ladder). Ignored
        // when useMediaStore (research MULTI sessions always want JPEG;
        // if it's unbound the shot will fail loudly which is what we
        // want for a research capture that promised both files).
        val skipJpeg =
            !useMediaStore &&
                (effectiveOptions.skipJpeg == true || !jpegBound)
        Log.i(
            TAG,
            "captureLocked: triggering takePicture (raw${if (skipJpeg) "" else " + jpeg"})…",
        )

        // Two output paths:
        //   sessionSubdir=null → cacheDir (single-shot / plain burst path,
        //     for the built-in analyzer + share-sheet flow). JPEG is
        //     captured directly to its final cacheDir location.
        //   sessionSubdir!=null → MediaStore.Downloads/soilcap/$sessionSubdir/
        //     (research data-collection path). JPEG is captured to a
        //     TEMP cacheDir file first, then copied into MediaStore with
        //     its final name after TotalCaptureResult tells us the
        //     actual sensor params. This defer-and-rename dance is the
        //     only way to embed actual (post-AE) iso/shutter in the
        //     filename for auto-AE bursts.
        val jpegOptions: ImageCapture.OutputFileOptions?
        val jpegSourceTempFile: File?
        val jpegDisplayPathForNonSession: String
        if (skipJpeg) {
            jpegOptions = null
            jpegSourceTempFile = null
            jpegDisplayPathForNonSession = ""
        } else if (useMediaStore) {
            jpegSourceTempFile = File.createTempFile(
                "soilcap_jpeg_", ".jpg", context.cacheDir,
            )
            jpegOptions = ImageCapture.OutputFileOptions.Builder(jpegSourceTempFile).build()
            jpegDisplayPathForNonSession = ""
        } else {
            val stem = nonSessionStem!!
            val jpegFile = File(context.cacheDir, "$stem.jpg")
            jpegSourceTempFile = null
            jpegOptions = ImageCapture.OutputFileOptions.Builder(jpegFile).build()
            jpegDisplayPathForNonSession = "file://${jpegFile.absolutePath}"
        }
        val executor = ContextCompat.getMainExecutor(context)

        fun cleanupJpeg() {
            jpegSourceTempFile?.delete()
        }

        try {
            return coroutineScope {
                val rawStartMs = SystemClock.elapsedRealtime()
                val rawJob = async(Dispatchers.Main) {
                    takePictureSuspending(imageCapture)
                }
                val jpegJob = if (skipJpeg) null else async(Dispatchers.Main) {
                    takePictureWithOptionsSuspending(jpegCapture, jpegOptions!!, executor)
                }

                val image: ImageProxy =
                    try {
                        withTimeout(TAKE_PICTURE_TIMEOUT_MS) { rawJob.await() }
                    } catch (e: Throwable) {
                        pendingResult = null
                        jpegJob?.cancel()
                        cleanupJpeg()
                        Log.e(TAG, "captureLocked: RAW takePicture failed", e)
                        throw RuntimeException(
                            "takePicture failed (or timed out after ${TAKE_PICTURE_TIMEOUT_MS}ms)",
                            e,
                        )
                    }
                val rawElapsedMs = SystemClock.elapsedRealtime() - rawStartMs
                Log.i(
                    TAG,
                    "captureLocked: takePicture returned image ${image.width}x${image.height}"
                )

                val totalResult: TotalCaptureResult =
                    try {
                        withTimeout(CAPTURE_RESULT_TIMEOUT_MS) { resultDeferred.await() }
                    } catch (e: Throwable) {
                        image.close()
                        jpegJob?.cancel()
                        cleanupJpeg()
                        throw RuntimeException(
                            "Timed out waiting for TotalCaptureResult (${CAPTURE_RESULT_TIMEOUT_MS}ms)",
                            e,
                        )
                    } finally {
                        pendingResult = null
                    }
                val totalResultElapsedMs = SystemClock.elapsedRealtime() - rawStartMs

                // Wait for the JPEG save to complete (or fail). Skipped
                // entirely when the caller opted into RAW-only via
                // options.skipJpeg (calibrate / fixture flows).
                val jpegSaveStartMs = SystemClock.elapsedRealtime()
                val jpegSaveOk: Boolean =
                    if (jpegJob == null) false else try {
                        withTimeout(TAKE_PICTURE_TIMEOUT_MS) { jpegJob.await() }
                        true
                    } catch (e: Throwable) {
                        Log.w(
                            TAG,
                            "captureLocked: JPEG capture failed (continuing with RAW only)",
                            e,
                        )
                        cleanupJpeg()
                        false
                    }
                val jpegElapsedMs = SystemClock.elapsedRealtime() - jpegSaveStartMs
                Log.i(
                    TAG,
                    "captureLocked: timing raw=${rawElapsedMs}ms " +
                        "totalResult=${totalResultElapsedMs}ms " +
                        "jpeg=${if (jpegJob == null) "skipped" else "${jpegElapsedMs}ms"}",
                )

                if (useMediaStore) {
                    // Session mode: compose the final stem now (actual
                    // sensor params in hand), then write DNG + move JPEG
                    // into MediaStore with matching filenames.
                    val actual = extractActualSensorParams(totalResult)
                    val finalStem = buildSessionShotStem(
                        seq = sessionSeq,
                        sessionTotal = sessionTotal,
                        deviceSlug = deviceSlug,
                        contextTokens = contextTokens,
                        options = effectiveOptions,
                        actual = actual,
                        burstIdx = burstIdx,
                        burstTotal = burstTotal,
                        bracketInfo = bracketInfo,
                    )
                    val jpegPath: String? =
                        if (jpegSaveOk) {
                            try {
                                copyToMediaStoreJpeg(
                                    sessionSubdir!!, finalStem, jpegSourceTempFile!!
                                )
                            } catch (e: Throwable) {
                                Log.w(TAG, "captureLocked: JPEG → MediaStore copy failed", e)
                                null
                            } finally {
                                cleanupJpeg()
                            }
                        } else null
                    val photo = writeDngMediaStore(
                        image, characteristics, totalResult,
                        sessionSubdir!!, finalStem, jpegPath,
                    )
                    image.close()
                    val shotJson = buildShotJson(
                        stem = finalStem,
                        burstIdx = burstIdx,
                        burstTotal = burstTotal,
                        options = effectiveOptions,
                        actual = actual,
                        bracketInfo = bracketInfo,
                    )
                    CaptureOutcome(photo, shotJson, actual)
                } else {
                    // Non-session (single-shot / plain burst / cacheDir).
                    val stem = nonSessionStem!!
                    val jpegPath: String? =
                        if (jpegSaveOk) {
                            Log.i(TAG, "captureLocked: JPEG written to $jpegDisplayPathForNonSession")
                            jpegDisplayPathForNonSession
                        } else null
                    val dngFile = File(context.cacheDir, "$stem.dng")
                    val photo = writeDngFile(image, characteristics, totalResult, dngFile, jpegPath)
                    image.close()
                    CaptureOutcome(photo, "", extractActualSensorParams(totalResult))
                }
            }
        } finally {
            // For a single capture, reset overrides so the next call
            // starts clean. For a burst, only reset at the end of the
            // sequence (last frame OR captureBurst catch-all).
            if (burstTotal <= 1 || burstIdx == burstTotal) {
                resetCameraStateLocked()
                // In blind mode (no attached view) release the session so
                // libgcam doesn't spam metering-error logs on every frame.
                if (currentSurfaceProvider == null) {
                    Log.i(TAG, "captureLocked: no attached view, releasing session")
                    unbindAllLocked()
                }
            }
        }
    }

    // Applies AE compensation + optional manual (ISO, shutter) via
    // CameraX CameraControl + Camera2Interop. Waits (with a bounded
    // timeout) for the futures so the next takePicture actually
    // reflects the new state. On timeout we log and proceed rather
    // than hang — a hung applyCaptureOptions is worse than a shot
    // taken with slightly stale AE.
    private suspend fun applyCaptureOptionsLocked(
        options: CaptureOptions,
        lockAeAwbForBurst: Boolean,
    ) {
        val camera = boundCamera ?: return
        val cc = camera.cameraControl
        val c2cc = Camera2CameraControl.from(cc)

        val evIndex = options.aeCompensation?.toInt() ?: 0
        Log.i(TAG, "applyCaptureOptions: setting AE comp index=$evIndex")
        awaitFutureWithTimeout("setExposureCompensationIndex($evIndex)") {
            cc.setExposureCompensationIndex(evIndex)
        }

        val builder = CaptureRequestOptions.Builder()
        val manualShutter = options.sensorExposureTimeNs
        val manualIso = options.sensorSensitivity
        val hasManual = manualShutter != null && manualIso != null
        if (hasManual) {
            // SENSOR_FRAME_DURATION MUST be >= SENSOR_EXPOSURE_TIME
            // per the Camera2 HAL contract; otherwise the HAL silently
            // rejects the whole options bundle and setCaptureRequestOptions'
            // future never completes. Match them exactly so preview
            // slows down as needed to fit the exposure — the fps ceiling
            // is a soft target, not a hard one.
            val shutterNs = manualShutter!!.toLong()
            val frameDurationNs = shutterNs
            Log.i(
                TAG,
                "applyCaptureOptions: manual iso=${manualIso!!.toInt()} " +
                    "shutterNs=$shutterNs frameDurationNs=$frameDurationNs",
            )
            builder
                .setCaptureRequestOption(
                    CaptureRequest.CONTROL_AE_MODE,
                    CameraMetadata.CONTROL_AE_MODE_OFF,
                )
                .setCaptureRequestOption(
                    CaptureRequest.SENSOR_EXPOSURE_TIME,
                    shutterNs,
                )
                .setCaptureRequestOption(
                    CaptureRequest.SENSOR_SENSITIVITY,
                    manualIso.toInt(),
                )
                .setCaptureRequestOption(
                    CaptureRequest.SENSOR_FRAME_DURATION,
                    frameDurationNs,
                )
        } else if (lockAeAwbForBurst) {
            // Auto-exposure burst: lock so each frame in the sequence
            // sees identical sensor settings. Meaningless if manual is
            // on (AE off already).
            Log.i(TAG, "applyCaptureOptions: locking AE + AWB for burst")
            builder
                .setCaptureRequestOption(CaptureRequest.CONTROL_AE_LOCK, true)
                .setCaptureRequestOption(CaptureRequest.CONTROL_AWB_LOCK, true)
        }
        awaitFutureWithTimeout("setCaptureRequestOptions") {
            c2cc.setCaptureRequestOptions(builder.build())
        }
    }

    // Undo everything applyCaptureOptionsLocked did — restore AE mode,
    // zero EV, drop AE/AWB locks. Runs after every terminal capture so
    // the next call starts clean and doesn't inherit stale manual
    // settings that could crush or blow out an unrelated shot.
    private suspend fun resetCameraStateLocked() {
        val camera = boundCamera ?: return
        val cc = camera.cameraControl
        val c2cc = Camera2CameraControl.from(cc)
        awaitFutureWithTimeout("reset:setExposureCompensationIndex(0)") {
            cc.setExposureCompensationIndex(0)
        }
        awaitFutureWithTimeout("reset:clearCaptureRequestOptions") {
            c2cc.clearCaptureRequestOptions()
        }
    }

    // Wraps awaitFuture with a bounded timeout + catch, so any single
    // camera-state adjustment that hangs (HAL rejects request → future
    // never fires) or throws doesn't deadlock the capture path. We
    // always proceed — a shot taken with slightly stale state is
    // better than a totally frozen UI.
    private suspend fun <T> awaitFutureWithTimeout(
        label: String,
        producer: () -> ListenableFuture<T>,
    ) {
        try {
            withTimeout(APPLY_OPTIONS_TIMEOUT_MS) { awaitFuture(producer()) }
        } catch (e: kotlinx.coroutines.TimeoutCancellationException) {
            Log.w(TAG, "applyCaptureOptions: $label timed out — proceeding")
        } catch (e: Throwable) {
            Log.w(TAG, "applyCaptureOptions: $label failed — proceeding", e)
        }
    }

    // Clamp options against the current camera characteristics so we
    // never hand the HAL a value outside its advertised range. Returns
    // a new CaptureOptions with clamped values (or nulls preserved).
    private fun clampOptions(
        options: CaptureOptions,
        characteristics: CameraCharacteristics,
    ): CaptureOptions {
        val evRange = characteristics.get(
            CameraCharacteristics.CONTROL_AE_COMPENSATION_RANGE
        )
        val evClamped = options.aeCompensation?.let { raw ->
            if (evRange != null) {
                raw.toInt().coerceIn(evRange.lower, evRange.upper).toDouble()
            } else raw
        }
        val expRange = characteristics.get(
            CameraCharacteristics.SENSOR_INFO_EXPOSURE_TIME_RANGE
        )
        val shutterClamped = options.sensorExposureTimeNs?.let { raw ->
            if (expRange != null) {
                raw.toLong().coerceIn(expRange.lower, expRange.upper).toDouble()
            } else raw
        }
        val isoRange = characteristics.get(
            CameraCharacteristics.SENSOR_INFO_SENSITIVITY_RANGE
        )
        val isoClamped = options.sensorSensitivity?.let { raw ->
            if (isoRange != null) {
                raw.toInt().coerceIn(isoRange.lower, isoRange.upper).toDouble()
            } else raw
        }
        return CaptureOptions(
            aeCompensation = evClamped,
            sensorExposureTimeNs = shutterClamped,
            sensorSensitivity = isoClamped,
            skipJpeg = options.skipJpeg,
        )
    }

    private suspend fun <T> awaitFuture(future: ListenableFuture<T>): T =
        suspendCancellableCoroutine { cont ->
            val exec = ContextCompat.getMainExecutor(context)
            future.addListener(
                {
                    try {
                        cont.resume(future.get())
                    } catch (e: Throwable) {
                        cont.resumeWithException(e)
                    }
                },
                exec,
            )
        }

    // Applies the WYSIWYG-guaranteeing capture request options to any
    // use case's Camera2Interop.Extender. Called on Preview, ImageCapture,
    // and ImageAnalysis so all three streams share the same
    // uncorrected FoV.
    //
    //   DISTORTION_CORRECTION_MODE = OFF: some Camera2 HALs (notably
    //     Pixel devices) apply digital lens distortion correction to
    //     YUV/Preview/JPEG streams but not to RAW_SENSOR. The corrected
    //     streams end up showing a narrower FoV than RAW (corners shaved
    //     off), so what the user frames on-screen doesn't match the DNG.
    //     Turning this off makes Preview show the raw sensor FoV. If a
    //     device doesn't support OFF the HAL silently ignores it.
    //
    //   CONTROL_VIDEO_STABILIZATION_MODE = OFF: preview stabilization
    //     usually applies an inward crop to have room to stabilize.
    //     Same FoV-shaving effect as distortion correction. Off by
    //     default on most devices but not all — set explicitly for
    //     safety.
    private fun applyWysiwygRequestOptions(ext: Camera2Interop.Extender<*>) {
        ext.setCaptureRequestOption(
            CaptureRequest.DISTORTION_CORRECTION_MODE,
            CameraMetadata.DISTORTION_CORRECTION_MODE_OFF,
        )
        ext.setCaptureRequestOption(
            CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE,
            CameraMetadata.CONTROL_VIDEO_STABILIZATION_MODE_OFF,
        )
    }

    private fun requireCameraPermission() {
        if (
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) !=
                PackageManager.PERMISSION_GRANTED
        ) {
            throw SecurityException(
                "Camera permission not granted — request it via the JS side first"
            )
        }
    }

    // Whether a back camera advertises RAW_SENSOR capability. Queried once from
    // CameraCharacteristics (no session bind, no permission needed) + cached.
    // Drives the automatic jpeg-only fallback on devices that can't do RAW, and
    // is reported via getCapabilities().rawAvailable. Defensively false if the
    // query fails.
    @Volatile private var cachedRawSupport: Boolean? = null

    private fun backCameraSupportsRaw(): Boolean {
        cachedRawSupport?.let { return it }
        val supported = try {
            val cm = context.getSystemService(Context.CAMERA_SERVICE)
                as android.hardware.camera2.CameraManager
            cm.cameraIdList.any { id ->
                val chars = cm.getCameraCharacteristics(id)
                chars.get(CameraCharacteristics.LENS_FACING) ==
                    CameraMetadata.LENS_FACING_BACK &&
                    (chars.get(
                        CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES
                    ) ?: IntArray(0)).contains(
                        CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_RAW
                    )
            }
        } catch (e: Exception) {
            Log.w(TAG, "backCameraSupportsRaw: query failed; assuming no RAW", e)
            false
        }
        cachedRawSupport = supported
        Log.i(TAG, "backCameraSupportsRaw = $supported")
        return supported
    }

    private data class BoundSession(
        // Null in rawless (no-RAW simulation) sessions — see rawlessMode.
        val rawCapture: ImageCapture?,
        val jpegCapture: ImageCapture,
        val characteristics: CameraCharacteristics,
    )

    private suspend fun ensureBoundLocked(): BoundSession {
        // Forced rawless (dev) OR the device has no RAW → bind the jpeg-only
        // session (no RAW stream). Auto-fallback keeps no-RAW devices working
        // instead of throwing in the RAW bind path below.
        if (rawlessMode || !backCameraSupportsRaw()) {
            return ensureRawlessBoundLocked()
        }
        boundImageCapture?.let { ic ->
            boundJpegCapture?.let { jc ->
                boundCharacteristics?.let { chars ->
                    return BoundSession(ic, jc, chars)
                }
            }
        }
        // Switching rawless → RAW: the rawless use cases are still attached
        // to the lifecycle. Adding RAW on top fails with "No supported
        // surface combination". Unbind first so we start fresh.
        if (boundRawlessActive) {
            Log.i(TAG, "ensureBound: unbinding previous rawless session before RAW rebind")
            unbindAllLocked()
        }
        Log.i(TAG, "ensureBound: initializing session…")

        val builder = ImageCapture.Builder()
            .setBufferFormat(ImageFormat.RAW_SENSOR)
            // Sensor's native aspect on the Pixel 6a (and virtually every
            // Android phone) is 4:3 landscape → 3:4 portrait after
            // rotation. Force it here so the RAW capture matches the
            // Preview use case's FoV — without an explicit ratio,
            // CameraX may independently negotiate different aspects for
            // Preview vs Capture, which desyncs on-screen framing from
            // what actually lands in the DNG (chart validator relies on
            // WYSIWYG).
            .setTargetAspectRatio(AspectRatio.RATIO_4_3)
        val imageCaptureExt = Camera2Interop.Extender(builder)
        applyWysiwygRequestOptions(imageCaptureExt)
        imageCaptureExt.setSessionCaptureCallback(
                object : CameraCaptureSession.CaptureCallback() {
                    override fun onCaptureCompleted(
                        session: CameraCaptureSession,
                        request: CaptureRequest,
                        result: TotalCaptureResult,
                    ) {
                        pendingResult?.complete(result)
                    }

                    override fun onCaptureFailed(
                        session: CameraCaptureSession,
                        request: CaptureRequest,
                        failure: android.hardware.camera2.CaptureFailure,
                    ) {
                        pendingResult?.completeExceptionally(
                            RuntimeException(
                                "Camera2 capture failed: reason=${failure.reason}"
                            )
                        )
                    }
                }
            )
        // Session readiness: onActive fires when the session starts processing
        // the repeating (preview) request — i.e. it's actually STREAMING. We
        // wait for this after a (re)bind before firing a still capture, so the
        // takePicture doesn't race a bound-but-not-yet-streaming session (the
        // root cause of the intermittent 3b-switch takePicture timeout). See
        // awaitSessionActiveLocked.
        imageCaptureExt.setSessionStateCallback(
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {}

                    override fun onConfigureFailed(session: CameraCaptureSession) {
                        sessionActive = false
                    }

                    override fun onActive(session: CameraCaptureSession) {
                        sessionActive = true
                    }

                    override fun onClosed(session: CameraCaptureSession) {
                        sessionActive = false
                    }
                }
            )
        val imageCapture = builder.build()

        // Companion JPEG ImageCapture. Uses HAL default processing
        // (CAPTURE_MODE_MINIMIZE_LATENCY yields the same pipeline the
        // stock camera app uses for a normal photo: HDR+ / distortion
        // correction / tone map / sharpening / white balance).
        // Deliberately does NOT get applyWysiwygRequestOptions so the
        // JPEG reflects "what a normal photo looks like" — the whole
        // point of capturing it alongside the RAW.
        val jpegBuilder = ImageCapture.Builder()
            .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
            .setTargetAspectRatio(AspectRatio.RATIO_4_3)
        val jpegCapture = jpegBuilder.build()

        // Keep-alive stream + phase-8 analyzer.
        //   - Blind mode (no surface): ImageAnalysis with a discard-only
        //     analyzer. Preview isn't rendered anywhere so we skip it.
        //   - View attached: Preview (rendered) + ImageAnalysis (feeds
        //     the phase-8 overlay analyzer). Camera2 needs one repeating
        //     request for still capture to fire; Preview provides that.
        //
        // A previous attempt to bind Preview + ImageAnalysis + ImageCapture
        // together on Pixel 6a hung takePicture indefinitely, but that
        // was inside a RN Modal (Dialog window) where the preview surface
        // never actually rendered. Now that we use a full-screen
        // navigation route, the triple bind seems to work — worth
        // watching if takePicture ever regresses.
        val surface = currentSurfaceProvider
        val preview: Preview? =
            if (surface != null) {
                val previewBuilder = Preview.Builder()
                    // Match ImageCapture's aspect (see above) so the on-
                    // screen preview shows the same FoV as the captured
                    // DNG. Without this Preview defaults to something
                    // near the display aspect (9:16-ish on tall phones),
                    // which is a narrow vertical strip of the 4:3
                    // sensor — the user frames tight but the DNG has
                    // ~2× the horizontal FoV.
                    .setTargetAspectRatio(AspectRatio.RATIO_4_3)
                applyWysiwygRequestOptions(Camera2Interop.Extender(previewBuilder))
                previewBuilder.build().also { p ->
                    withContext(Dispatchers.Main) { p.setSurfaceProvider(surface) }
                }
            } else {
                null
            }
        val analysisBuilder = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setTargetAspectRatio(AspectRatio.RATIO_4_3)
        applyWysiwygRequestOptions(Camera2Interop.Extender(analysisBuilder))
        val analysis: ImageAnalysis =
            analysisBuilder.build().also { a ->
                a.setAnalyzer(analysisExecutor) { proxy ->
                    try {
                        analyzeFrame(proxy)
                    } finally {
                        proxy.close()
                    }
                }
            }

        // Wrap the use cases in a UseCaseGroup with a ViewPort so
        // CameraX crops Preview + ImageCapture + ImageAnalysis to the
        // SAME rectangle on the sensor. Without this the crops can
        // diverge even when target aspects match — WYSIWYG for the
        // chart validator depends on the on-screen preview and the
        // captured DNG covering the exact same field of view.
        // Rational(3, 4) = width:height in DISPLAY orientation (i.e.
        // portrait 3:4 to match SENSOR_ASPECT_PORTRAIT on the JS side).
        // ROTATION_0 = display-portrait; if we ever add landscape UI
        // this needs to become the current display rotation.
        val viewPort = ViewPort.Builder(Rational(3, 4), Surface.ROTATION_0)
            .setScaleType(ViewPort.FILL_CENTER)
            .build()
        // Try binding Preview + RAW + JPEG + Analysis (4 streams) first
        // — LEVEL_3 Camera2 devices are supposed to support this combo,
        // but in practice not all do (Pixel 6a + Pixel 7 both error with
        // "No supported surface combination"). Fallback ladder in
        // preview mode, in order:
        //   1. P + R + JPEG + Analysis  (best — all features)
        //   2. P + R + Analysis         (drop JPEG — keeps live evenness
        //      feedback for calibrate/soil-color; chart flow loses its
        //      JPEG companion, which the report handles as "raw-only")
        //   3. P + R + JPEG             (drop Analysis — chart-friendly
        //      fallback if the RAW+Analysis combo also failed for some
        //      other reason)
        //   4. P + R                    (bare minimum — always works)
        // In blind mode (no Preview) Analysis IS the keep-alive so we
        // must not drop it; only try config #1 and #3 there.
        val buildGroup = { includeJpeg: Boolean, includeAnalysis: Boolean ->
            val b = UseCaseGroup.Builder().setViewPort(viewPort)
            b.addUseCase(imageCapture)
            if (includeJpeg) b.addUseCase(jpegCapture)
            if (includeAnalysis) b.addUseCase(analysis)
            if (preview != null) b.addUseCase(preview)
            b.build()
        }
        // Ordered attempts: (includeJpeg, includeAnalysis, label).
        // Middle two entries swap based on preferJpegOverAnalysis so
        // the constrained 3-stream fallback keeps whichever of JPEG /
        // Analysis the current flow actually depends on. Ties broken
        // in favour of Analysis by default (calibrate / raw+evenness).
        val attempts =
            if (preview != null) {
                val jpegBeforeAnalysis =
                    Triple(true,  false, "3-stream (preview + raw + jpeg, drop Analysis)")
                val analysisBeforeJpeg =
                    Triple(false, true,  "3-stream (preview + raw + analysis, drop JPEG)")
                val (mid1, mid2) =
                    if (preferJpegOverAnalysis)
                        Pair(jpegBeforeAnalysis, analysisBeforeJpeg)
                    else
                        Pair(analysisBeforeJpeg, jpegBeforeAnalysis)
                listOf(
                    Triple(true,  true,  "4-stream (preview + raw + jpeg + analysis)"),
                    mid1,
                    mid2,
                    Triple(false, false, "2-stream (preview + raw only)"),
                )
            } else {
                // Blind mode: no preview, analysis is the required keep-alive.
                listOf(
                    Triple(true,  true,  "3-stream headless (raw + jpeg + analysis)"),
                    Triple(false, true,  "2-stream headless (raw + analysis)"),
                )
            }
        Log.i(
            TAG,
            "ensureBound: preferJpegOverAnalysis=$preferJpegOverAnalysis",
        )
        var boundCombo: Triple<Boolean, Boolean, String>? = null
        val camera =
            withContext(Dispatchers.Main) {
                var lastError: IllegalArgumentException? = null
                Log.i(
                    TAG,
                    "ensureBound: trying bind combos (preview=${preview != null})"
                )
                for (a in attempts) {
                    try {
                        val c = provider.bindToLifecycle(
                            ProcessLifecycleOwner.get(),
                            CameraSelector.DEFAULT_BACK_CAMERA,
                            buildGroup(a.first, a.second),
                        )
                        Log.i(TAG, "ensureBound: bound ${a.third}")
                        boundCombo = a
                        return@withContext c
                    } catch (e: IllegalArgumentException) {
                        Log.w(TAG, "ensureBound: ${a.third} failed", e)
                        lastError = e
                    }
                }
                throw lastError ?: IllegalStateException("no viable camera bind")
            }
        val analysisWasBound = boundCombo?.second == true
        jpegBound = boundCombo?.first == true
        val cameraInfo = Camera2CameraInfo.from(camera.cameraInfo)
        val characteristics = fetchCharacteristics(cameraInfo)

        val capabilities =
            characteristics.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES)
                ?: IntArray(0)
        if (
            !capabilities.contains(
                CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_RAW
            )
        ) {
            withContext(Dispatchers.Main) { provider.unbindAll() }
            throw UnsupportedOperationException(
                "Back camera does not advertise REQUEST_AVAILABLE_CAPABILITIES_RAW"
            )
        }

        Log.i(TAG, "ensureBound: camera=${cameraInfo.cameraId} RAW capable")

        // Diagnostic dump: sensor's physical vs "active" (post-crop)
        // dims, plus the actual resolution each use case negotiated.
        // Chart-validator WYSIWYG requires Preview's angular FoV to
        // match ImageCapture's — if Preview shows a NARROWER FoV than
        // RAW captures, the user frames tight but the DNG contains
        // more area than what was on-screen.
        val pixelArraySize =
            characteristics.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE)
        val activeArraySize =
            characteristics.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE)
        val preCorrectionActiveArraySize =
            characteristics.get(
                CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE
            )
        val rawSize =
            characteristics
                .get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)
                ?.getOutputSizes(ImageFormat.RAW_SENSOR)
                ?.maxByOrNull { it.width * it.height }
        val distortionModes =
            characteristics.get(CameraCharacteristics.DISTORTION_CORRECTION_AVAILABLE_MODES)
                ?.toList()
        val stabilizationModes =
            characteristics.get(
                CameraCharacteristics.CONTROL_AVAILABLE_VIDEO_STABILIZATION_MODES
            )?.toList()
        Log.i(
            TAG,
            "SENSOR: pixelArray=${pixelArraySize} activeArray=${activeArraySize} " +
                "preCorrectionActiveArray=${preCorrectionActiveArraySize} maxRawSize=${rawSize} " +
                "distortionModes=${distortionModes} stabilizationModes=${stabilizationModes}"
        )
        Log.i(TAG, "PREVIEW resolutionInfo=${preview?.resolutionInfo}")
        Log.i(TAG, "CAPTURE resolutionInfo=${imageCapture.resolutionInfo}")
        Log.i(TAG, "ANALYSIS resolutionInfo=${analysis.resolutionInfo}")

        boundCamera = camera
        boundImageCapture = imageCapture
        boundJpegCapture = jpegCapture
        boundPreview = preview
        boundAnalysis = if (analysisWasBound) analysis else null
        boundCharacteristics = characteristics
        boundRawlessActive = false
        return BoundSession(imageCapture, jpegCapture, characteristics)
    }

    // No-RAW (rawless) session: binds preview + JPEG (+ analysis) with NO
    // RAW_SENSOR stream — the companion to ensureBoundLocked that simulates a
    // device without RAW capability. capture() routes here via
    // captureJpegOnlyLocked when rawlessMode is set. Mirrors the preview /
    // analysis construction of the RAW path (same WYSIWYG + ViewPort) minus
    // the RAW ImageCapture and the RAW-capability requirement.
    private suspend fun ensureRawlessBoundLocked(): BoundSession {
        if (boundRawlessActive) {
            boundJpegCapture?.let { jc ->
                boundCharacteristics?.let { chars ->
                    return BoundSession(null, jc, chars)
                }
            }
        }
        // Switching RAW → rawless: the RAW use cases are still attached to
        // the lifecycle. Trying to add JPEG-only use cases on top fails with
        // "No supported surface combination" (CameraX won't juggle RAW
        // MAXIMUM + new ImageCapture/StreamSharing). Unbind first.
        if (!boundRawlessActive && (boundImageCapture != null || boundJpegCapture != null)) {
            Log.i(TAG, "ensureBound(rawless): unbinding previous RAW session before rawless rebind")
            unbindAllLocked()
        }
        Log.i(TAG, "ensureBound(rawless): initializing JPEG-only session…")

        val jpegBuilder = ImageCapture.Builder()
            .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
            .setTargetAspectRatio(AspectRatio.RATIO_4_3)
        val jpegCapture = jpegBuilder.build()

        val surface = currentSurfaceProvider
        val preview: Preview? =
            if (surface != null) {
                val previewBuilder = Preview.Builder()
                    .setTargetAspectRatio(AspectRatio.RATIO_4_3)
                applyWysiwygRequestOptions(Camera2Interop.Extender(previewBuilder))
                previewBuilder.build().also { p ->
                    withContext(Dispatchers.Main) { p.setSurfaceProvider(surface) }
                }
            } else {
                null
            }
        val analysisBuilder = ImageAnalysis.Builder()
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setTargetAspectRatio(AspectRatio.RATIO_4_3)
        applyWysiwygRequestOptions(Camera2Interop.Extender(analysisBuilder))
        val analysis: ImageAnalysis =
            analysisBuilder.build().also { a ->
                a.setAnalyzer(analysisExecutor) { proxy ->
                    try {
                        analyzeFrame(proxy)
                    } finally {
                        proxy.close()
                    }
                }
            }

        val viewPort = ViewPort.Builder(Rational(3, 4), Surface.ROTATION_0)
            .setScaleType(ViewPort.FILL_CENTER)
            .build()
        val buildGroup = { includeAnalysis: Boolean ->
            val b = UseCaseGroup.Builder().setViewPort(viewPort)
            b.addUseCase(jpegCapture)
            if (includeAnalysis) b.addUseCase(analysis)
            if (preview != null) b.addUseCase(preview)
            b.build()
        }
        // preview + jpeg (+ analysis). No RAW, so no 3-stream constraint —
        // analysis can ride alongside. Drop analysis if even that fails.
        val attempts =
            if (preview != null) {
                listOf(
                    Pair(true, "rawless 3-stream (preview + jpeg + analysis)"),
                    Pair(false, "rawless 2-stream (preview + jpeg)"),
                )
            } else {
                listOf(Pair(true, "rawless headless (jpeg + analysis)"))
            }
        var boundCombo: Pair<Boolean, String>? = null
        val camera =
            withContext(Dispatchers.Main) {
                var lastError: IllegalArgumentException? = null
                for (a in attempts) {
                    try {
                        val c = provider.bindToLifecycle(
                            ProcessLifecycleOwner.get(),
                            CameraSelector.DEFAULT_BACK_CAMERA,
                            buildGroup(a.first),
                        )
                        Log.i(TAG, "ensureBound(rawless): bound ${a.second}")
                        boundCombo = a
                        return@withContext c
                    } catch (e: IllegalArgumentException) {
                        Log.w(TAG, "ensureBound(rawless): ${a.second} failed", e)
                        lastError = e
                    }
                }
                throw lastError ?: IllegalStateException("no viable rawless bind")
            }
        val cameraInfo = Camera2CameraInfo.from(camera.cameraInfo)
        val characteristics = fetchCharacteristics(cameraInfo)

        boundCamera = camera
        boundImageCapture = null
        boundJpegCapture = jpegCapture
        boundPreview = preview
        boundAnalysis = if (boundCombo?.first == true) analysis else null
        boundCharacteristics = characteristics
        jpegBound = true
        boundRawlessActive = true
        return BoundSession(null, jpegCapture, characteristics)
    }

    // JPEG-only capture for rawless sessions: a single JPEG takePicture to the
    // app cache, no RAW/DNG. Returns a CapturedPhoto with an empty dngPath so
    // the JS side resolves hasRaw=false (the non-RAW app path).
    private suspend fun captureJpegOnlyLocked(options: CaptureOptions): CapturedPhoto {
        requireCameraPermission()
        val bound = ensureBoundLocked() // rawlessMode → ensureRawlessBoundLocked
        val jpegCapture = bound.jpegCapture
        val characteristics = bound.characteristics
        applyCaptureOptionsLocked(
            clampOptions(options, characteristics),
            lockAeAwbForBurst = false,
        )
        val stem = timestampNowCompact()
        val jpegFile = File(context.cacheDir, "RawCameraAndroid_${stem}_jpegonly.jpg")
        val jpegOptions = ImageCapture.OutputFileOptions.Builder(jpegFile).build()
        val executor = ContextCompat.getMainExecutor(context)
        try {
            val startMs = SystemClock.elapsedRealtime()
            withTimeout(TAKE_PICTURE_TIMEOUT_MS) {
                withContext(Dispatchers.Main) {
                    takePictureWithOptionsSuspending(jpegCapture, jpegOptions, executor)
                }
            }
            val opts = android.graphics.BitmapFactory.Options().apply {
                inJustDecodeBounds = true
            }
            android.graphics.BitmapFactory.decodeFile(jpegFile.absolutePath, opts)
            Log.i(
                TAG,
                "captureJpegOnly: wrote ${jpegFile.name} " +
                    "size=${jpegFile.length()} ${opts.outWidth}x${opts.outHeight} " +
                    "jpeg=${SystemClock.elapsedRealtime() - startMs}ms",
            )
            return CapturedPhoto(
                dngPath = "",
                jpegPath = "file://${jpegFile.absolutePath}",
                width = opts.outWidth.toDouble(),
                height = opts.outHeight.toDouble(),
                retries = 0.0,
            )
        } finally {
            resetCameraStateLocked()
            if (currentSurfaceProvider == null) {
                Log.i(TAG, "captureJpegOnly: no attached view, releasing session")
                unbindAllLocked()
            }
        }
    }

    // Must be called with mutex held.
    private suspend fun unbindAllLocked() {
        if (boundImageCapture == null && boundJpegCapture == null &&
            boundPreview == null && boundAnalysis == null) {
            return
        }
        withContext(Dispatchers.Main) {
            Log.i(TAG, "unbindAll")
            provider.unbindAll()
        }
        boundCamera = null
        boundImageCapture = null
        boundJpegCapture = null
        boundPreview = null
        boundAnalysis = null
        boundCharacteristics = null
        jpegBound = false
        boundRawlessActive = false
        sessionActive = false
    }

    // Wait (with mutex held) for the freshly (re)bound session to reach
    // STREAMING (onActive). Normally tens of ms; on timeout we proceed anyway
    // and let the capture retry recover. This is the primary fix for the
    // intermittent 3b-switch takePicture timeout — don't capture before ready.
    private suspend fun awaitSessionActiveLocked(timeoutMs: Long) {
        if (sessionActive) return
        val start = SystemClock.elapsedRealtime()
        while (!sessionActive && SystemClock.elapsedRealtime() - start < timeoutMs) {
            delay(15)
        }
        val waited = SystemClock.elapsedRealtime() - start
        if (sessionActive) {
            Log.i(TAG, "awaitSessionActive: streaming after ${waited}ms")
        } else {
            Log.w(
                TAG,
                "awaitSessionActive: not active after ${timeoutMs}ms; proceeding (retry will catch)",
            )
        }
    }

    private fun fetchCharacteristics(camera2Info: Camera2CameraInfo): CameraCharacteristics {
        val cameraManager =
            context.getSystemService(Context.CAMERA_SERVICE)
                as android.hardware.camera2.CameraManager
        return cameraManager.getCameraCharacteristics(camera2Info.cameraId)
    }

    private suspend fun takePictureSuspending(imageCapture: ImageCapture): ImageProxy {
        val executor = ContextCompat.getMainExecutor(context)
        return suspendCancellableCoroutine { cont ->
            imageCapture.takePicture(
                executor,
                object : ImageCapture.OnImageCapturedCallback() {
                    override fun onCaptureSuccess(image: ImageProxy) {
                        cont.resume(image)
                    }

                    override fun onError(exception: ImageCaptureException) {
                        cont.resumeWithException(exception)
                    }
                },
            )
        }
    }

    // JPEG variant: hands takePicture an OutputFileOptions target so
    // CameraX writes the encoded JPEG to disk (or to a MediaStore Uri
    // opened via ContentResolver) itself, no ImageProxy decode +
    // re-encode round-trip. Resumes once the file / stream is closed.
    private suspend fun takePictureWithOptionsSuspending(
        imageCapture: ImageCapture,
        outputFileOptions: ImageCapture.OutputFileOptions,
        executor: java.util.concurrent.Executor,
    ): Unit =
        suspendCancellableCoroutine { cont ->
            imageCapture.takePicture(
                outputFileOptions,
                executor,
                object : ImageCapture.OnImageSavedCallback {
                    override fun onImageSaved(output: ImageCapture.OutputFileResults) {
                        cont.resume(Unit)
                    }

                    override fun onError(exception: ImageCaptureException) {
                        cont.resumeWithException(exception)
                    }
                },
            )
        }

    private fun writeDngFile(
        image: ImageProxy,
        characteristics: CameraCharacteristics,
        result: TotalCaptureResult,
        outFile: File,
        jpegPath: String?,
    ): CapturedPhoto {
        val underlyingImage =
            image.image
                ?: throw RuntimeException(
                    "ImageProxy has no underlying android.media.Image"
                )
        // Diagnostic: the actual sensor crop the HAL used for this still
        // capture. If this rect is SMALLER than SENSOR_INFO_ACTIVE_ARRAY_SIZE,
        // the RAW covers a narrower FoV than the full sensor. If it MATCHES
        // active array but Preview showed a smaller FoV on-screen, the
        // HAL is applying an implicit crop to preview that isn't reflected
        // in the still-capture result.
        val cropRegion = result.get(CaptureResult.SCALER_CROP_REGION)
        val distortionMode = result.get(CaptureResult.DISTORTION_CORRECTION_MODE)
        val stabilizationMode =
            result.get(CaptureResult.CONTROL_VIDEO_STABILIZATION_MODE)
        Log.i(
            TAG,
            "CAPTURE result: sensorCropRegion=${cropRegion} " +
                "distortionMode=${distortionMode} stabilizationMode=${stabilizationMode}"
        )
        val dngWriteStartMs = SystemClock.elapsedRealtime()
        DngCreator(characteristics, result).use { creator ->
            val sensorOrientation =
                characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
            creator.setOrientation(exifOrientationForRotation(sensorOrientation))
            FileOutputStream(outFile).use { stream ->
                creator.writeImage(stream, underlyingImage)
            }
        }
        val dngSaveMs = SystemClock.elapsedRealtime() - dngWriteStartMs
        Log.i(
            TAG,
            "DNG written: path=${outFile.absolutePath} size=${outFile.length()} " +
                "width=${image.width} height=${image.height} save=${dngSaveMs}ms"
        )
        return CapturedPhoto(
            dngPath = "file://${outFile.absolutePath}",
            jpegPath = jpegPath,
            width = image.width.toDouble(),
            height = image.height.toDouble(),
            retries = 0.0,
        )
    }

    // ------------------------------------------------------------------
    // MediaStore session output (research data-collection path)
    // ------------------------------------------------------------------

    // Base subdirectory under the phone's public Downloads folder where
    // every research-data-collection session lands. Chosen so the shared
    // location is discoverable via Files / Drive apps and pullable via
    // `adb pull /sdcard/Download/soilcap` in one shot.
    private const val SOILCAP_ROOT = "Download/soilcap"

    // Delete a MediaStore row by Uri. Best-effort — swallow errors.
    // Uri.EMPTY is a no-op (we don't always have a concrete Uri).
    private fun deleteMediaStoreUri(uri: Uri) {
        if (uri == Uri.EMPTY) return
        try {
            context.contentResolver.delete(uri, null, null)
        } catch (e: Throwable) {
            Log.w(TAG, "deleteMediaStoreUri: failed for $uri", e)
        }
    }

    // Insert a MediaStore.Downloads row for a DNG, write the DNG bytes
    // via DngCreator into the ContentResolver's OutputStream, and
    // finalize the row (clear IS_PENDING) so other apps can see it.
    private fun writeDngMediaStore(
        image: ImageProxy,
        characteristics: CameraCharacteristics,
        result: TotalCaptureResult,
        sessionSubdir: String,
        stem: String,
        jpegPath: String?,
    ): CapturedPhoto {
        val underlyingImage =
            image.image
                ?: throw RuntimeException(
                    "ImageProxy has no underlying android.media.Image"
                )
        val displayName = "$stem.dng"
        val relativePath = "$SOILCAP_ROOT/$sessionSubdir"
        val cropRegion = result.get(CaptureResult.SCALER_CROP_REGION)
        Log.i(TAG, "CAPTURE result (mediastore): sensorCropRegion=$cropRegion")

        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, "image/x-adobe-dng")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(downloadsCollection(), values)
            ?: throw RuntimeException("MediaStore.insert returned null for $displayName")
        try {
            resolver.openOutputStream(uri, "w")?.use { stream ->
                DngCreator(characteristics, result).use { creator ->
                    val sensorOrientation =
                        characteristics.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 0
                    creator.setOrientation(exifOrientationForRotation(sensorOrientation))
                    creator.writeImage(stream, underlyingImage)
                }
            } ?: throw RuntimeException("openOutputStream returned null for $uri")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val finalize = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, finalize, null, null)
            }
        } catch (e: Throwable) {
            deleteMediaStoreUri(uri)
            throw e
        }
        val displayPath = "/sdcard/$relativePath/$displayName"
        Log.i(TAG, "DNG written (mediastore): path=$displayPath uri=$uri")
        return CapturedPhoto(
            dngPath = "file://$displayPath",
            jpegPath = jpegPath,
            width = image.width.toDouble(),
            height = image.height.toDouble(),
            retries = 0.0,
        )
    }

    // MediaStore.Downloads collection URI. Only available on API 29+
    // (the app's minSdk is 26). On older devices we fall back to legacy
    // external media collection — captureSession callers should still
    // see something usable, though the sdcard/Download/ path may not be
    // enforced.
    private fun downloadsCollection(): Uri =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)
        } else {
            MediaStore.Files.getContentUri("external")
        }

    // Compact timestamp for shared use across burst frames + filename
    // stems. Sortable, no colons/slashes/etc. that would need escaping
    // in a file path. Example: "20260817T143052-123".
    private fun timestampNowCompact(): String =
        SimpleDateFormat("yyyyMMdd'T'HHmmss-SSS", Locale.US).format(Date())

    // Build the filename stem (no extension) encoding this capture's
    // parameters so we can reconstruct the settings from the on-disk
    // filename during offline analysis. Example results:
    //   "RawCameraAndroid_20260817T143052-123_ev0"
    //   "RawCameraAndroid_20260817T143052-123_ev+1.5_burst3of5"
    //   "RawCameraAndroid_20260817T143052-123_ev0_iso100_shut67ms"
    private fun buildFileStem(
        stamp: String,
        options: CaptureOptions,
        evStepNum: Int,
        evStepDen: Int,
        burstIdx: Int,
        burstTotal: Int,
    ): String {
        val parts = mutableListOf("RawCameraAndroid", stamp)
        val evIndex = options.aeCompensation?.toInt() ?: 0
        parts.add("ev" + formatEv(evIndex, evStepNum, evStepDen))
        options.sensorSensitivity?.let { parts.add("iso${it.toInt()}") }
        options.sensorExposureTimeNs?.let { parts.add("shut${formatShutter(it.toLong())}") }
        if (burstTotal > 1) parts.add("burst${burstIdx}of${burstTotal}")
        return parts.joinToString("_")
    }

    // Session-mode stem — used when the file lands inside a
    // session_<ts>/ directory. Fully self-labelled: sequence, device
    // slug, user context tokens (page/bg/refcard/illuminant), shot
    // kind, ACTUAL sensor params from TotalCaptureResult, and burst
    // suffix.
    //
    // Example (all context tokens set, auto burst frame 3 of 5):
    //   03_pixel6a_10YR_dark_multi_sun_auto_iso61_shut25ms_burst3of5_awblock
    // Example (context omitted, manual):
    //   06_pixel6a_manual_iso100_shut33ms
    //
    // Order rationale:
    //   seq first  → files sort in capture order regardless of param
    //   device     → cross-device pulls group nicely by device
    //   context    → visually stable across a session, easy to grep
    //   kind       → auto vs manual sharpens the read
    //   iso/shut   → actual sensor state (post-AE resolution)
    //   burst tail → sort adjacent within a burst
    private fun buildSessionShotStem(
        seq: Int,
        sessionTotal: Int,
        deviceSlug: String,
        contextTokens: List<String>,
        options: CaptureOptions,
        actual: ActualSensorParams,
        burstIdx: Int,
        burstTotal: Int,
        bracketInfo: BracketInfo? = null,
    ): String {
        val parts = mutableListOf<String>()
        // Zero-pad seq so lexical sort matches capture order for
        // sessions up to 99 shots.
        val seqWidth = if (sessionTotal >= 10) 2 else 1
        parts.add(seq.toString().padStart(seqWidth, '0'))
        parts.add(deviceSlug)
        parts.addAll(contextTokens)
        val kind =
            if (bracketInfo != null) "bracket"
            else if (burstTotal > 1) "auto"
            else if (options.sensorSensitivity != null) "manual"
            else "auto"
        parts.add(kind)
        // Bracket level: the TRUE stop offset from the burst's locked
        // exposure (ev-1 / ev+1 / ev-0.5 …) plus the replicate index.
        bracketInfo?.let {
            parts.add("ev" + formatSignedStops(it.stops))
            if (it.repTotal > 1) parts.add("rep${it.repIdx}of${it.repTotal}")
        }
        actual.iso?.let { parts.add("iso$it") }
        actual.shutterNs?.let { parts.add("shut${formatShutter(it)}") }
        if (burstTotal > 1) parts.add("burst${burstIdx}of${burstTotal}")
        if (actual.awbLocked) parts.add("awblock")
        return parts.joinToString("_")
    }

    // Slugify Build.MODEL for filename use. Lowercases, strips
    // punctuation, collapses runs of non-alnum to nothing. Examples:
    //   "Pixel 6a"      → "pixel6a"
    //   "Pixel 7 Pro"   → "pixel7pro"
    //   "SM-G998U"      → "smg998u"
    private fun deviceSlug(): String {
        val raw = android.os.Build.MODEL ?: "unknown"
        val s = raw.lowercase(Locale.US).replace("[^a-z0-9]".toRegex(), "")
        return if (s.isEmpty()) "unknown" else s
    }

    // Convert a SessionContext to the list of filename tokens in
    // canonical order. Fields the user hasn't set are simply skipped —
    // resulting filenames are shorter but still uniquely identify
    // what's known. Sanitises everything to filename-safe chars.
    private fun buildSessionContextTokens(context: SessionContext?): List<String> {
        if (context == null) return emptyList()
        val out = mutableListOf<String>()
        context.page?.let { if (it.isNotBlank()) out.add(sanitizeToken(it)) }
        context.background?.let { if (it.isNotBlank()) out.add(sanitizeToken(it)) }
        context.refCard?.let { if (it.isNotBlank()) out.add("ref${sanitizeToken(it)}") }
        context.illuminant?.let { if (it.isNotBlank()) out.add("light${sanitizeToken(it)}") }
        return out
    }

    private fun sanitizeToken(s: String): String =
        s.trim().replace("[^A-Za-z0-9.]".toRegex(), "")

    // Snapshot of what the sensor actually did on this shot. Pulled
    // from TotalCaptureResult (as opposed to the CaptureOptions we
    // requested — those diverge whenever AE picked its own iso/shutter
    // instead of accepting our overrides).
    private data class ActualSensorParams(
        val iso: Int?,
        val shutterNs: Long?,
        val aeMode: Int?,
        val awbMode: Int?,
        val awbLocked: Boolean,
        val aeLocked: Boolean,
    )

    // What captureLocked hands back: the photo, this shot's session.json
    // entry (empty string for non-session shots), and the sensor params
    // the shot actually resolved to (so captureSession can anchor the
    // derived bracket on the burst's locked exposure).
    private data class CaptureOutcome(
        val photo: CapturedPhoto,
        val shotJson: String,
        val actual: ActualSensorParams,
    )

    // Label for one derived exposure-bracket shot. `stops` is the TRUE
    // stop offset from the burst's locked exposure (log2 of the shutter
    // multiplier) — distinct from AE-compensation EV, which the Pixel
    // caps. repIdx/repTotal track replicate frames at the same level.
    private data class BracketInfo(
        val stops: Double,
        val repIdx: Int,
        val repTotal: Int,
    )

    private fun extractActualSensorParams(r: TotalCaptureResult): ActualSensorParams =
        ActualSensorParams(
            iso = r.get(CaptureResult.SENSOR_SENSITIVITY),
            shutterNs = r.get(CaptureResult.SENSOR_EXPOSURE_TIME),
            aeMode = r.get(CaptureResult.CONTROL_AE_MODE),
            awbMode = r.get(CaptureResult.CONTROL_AWB_MODE),
            awbLocked = r.get(CaptureResult.CONTROL_AWB_LOCK) == true,
            aeLocked = r.get(CaptureResult.CONTROL_AE_LOCK) == true,
        )

    // Copy a JPEG from a private cacheDir tempfile to a
    // MediaStore.Downloads entry under the given session subdir. Used
    // by the session flow because the final filename isn't known until
    // AFTER capture (needs actual sensor params from TotalCaptureResult).
    // Returns the sdcard-style display path suitable for the JS side.
    private fun copyToMediaStoreJpeg(
        sessionSubdir: String,
        stem: String,
        source: File,
    ): String {
        val displayName = "$stem.jpg"
        val relativePath = "$SOILCAP_ROOT/$sessionSubdir"
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(downloadsCollection(), values)
            ?: throw RuntimeException("MediaStore.insert returned null for $displayName")
        try {
            resolver.openOutputStream(uri, "w")?.use { out ->
                java.io.FileInputStream(source).use { input ->
                    input.copyTo(out)
                }
            } ?: throw RuntimeException("openOutputStream returned null for $uri")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val finalize = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, finalize, null, null)
            }
        } catch (e: Throwable) {
            deleteMediaStoreUri(uri)
            throw e
        }
        val displayPath = "/sdcard/$relativePath/$displayName"
        Log.i(TAG, "JPEG copied (mediastore): path=$displayPath uri=$uri")
        return "file://$displayPath"
    }

    // Build the JSON string for one shot's entry inside session.json.
    // Emitted as a naked object literal (the caller comma-joins these
    // into a JSON array). No dependency on any JSON lib — the data
    // shape is fixed and small.
    private fun buildShotJson(
        stem: String,
        burstIdx: Int,
        burstTotal: Int,
        options: CaptureOptions,
        actual: ActualSensorParams,
        bracketInfo: BracketInfo? = null,
    ): String {
        val kind =
            if (bracketInfo != null) "bracket"
            else if (burstTotal > 1) "auto_burst"
            else if (options.sensorSensitivity != null) "manual"
            else "auto_single"
        val requested = buildString {
            append('{')
            options.aeCompensation?.let { append("\"ae_comp_idx\":").append(it.toInt()).append(',') }
            options.sensorSensitivity?.let { append("\"iso\":").append(it.toInt()).append(',') }
            options.sensorExposureTimeNs?.let { append("\"shutter_ns\":").append(it.toLong()).append(',') }
            append("\"ae_lock\":").append(burstTotal > 1).append(',')
            append("\"awb_lock\":").append(burstTotal > 1)
            append('}')
        }
        val actualJson = buildString {
            append('{')
            actual.iso?.let { append("\"iso\":").append(it).append(',') }
            actual.shutterNs?.let { append("\"shutter_ns\":").append(it).append(',') }
            actual.aeMode?.let { append("\"ae_mode\":").append(it).append(',') }
            actual.awbMode?.let { append("\"awb_mode\":").append(it).append(',') }
            append("\"ae_locked\":").append(actual.aeLocked).append(',')
            append("\"awb_locked\":").append(actual.awbLocked)
            append('}')
        }
        val burstJson =
            if (burstTotal > 1) ",\"burst_idx\":$burstIdx,\"burst_total\":$burstTotal"
            else ""
        val bracketJson =
            bracketInfo?.let {
                ",\"bracket_stops\":${"%.4f".format(Locale.US, it.stops)}" +
                    ",\"bracket_rep\":${it.repIdx},\"bracket_rep_total\":${it.repTotal}"
            } ?: ""
        return "{\"filename\":\"$stem\",\"kind\":\"$kind\"$burstJson$bracketJson,\"requested\":$requested,\"actual\":$actualJson}"
    }

    // Write session.json (and note.txt if the user typed one) into the
    // session's MediaStore.Downloads/soilcap/session_<ts>/ dir. Best-
    // effort — errors are logged but don't fail the captures.
    private fun writeSessionSidecars(
        sessionSubdir: String,
        sessionStamp: String,
        device: String,
        context: SessionContext?,
        shotsJsonArray: String,
    ) {
        val relativePath = "$SOILCAP_ROOT/$sessionSubdir"
        val note = context?.note?.trim().orEmpty()

        val ctxJson = buildString {
            append('{')
            append("\"page\":").append(jsonStr(context?.page)).append(',')
            append("\"background\":").append(jsonStr(context?.background)).append(',')
            append("\"ref_card\":").append(jsonStr(context?.refCard)).append(',')
            append("\"illuminant\":").append(jsonStr(context?.illuminant)).append(',')
            append("\"note\":").append(jsonStr(note))
            append('}')
        }
        val deviceJson = buildString {
            append('{')
            append("\"make\":").append(jsonStr(android.os.Build.MANUFACTURER)).append(',')
            append("\"model\":").append(jsonStr(android.os.Build.MODEL)).append(',')
            append("\"slug\":").append(jsonStr(device)).append(',')
            append("\"android_release\":").append(jsonStr(android.os.Build.VERSION.RELEASE)).append(',')
            append("\"android_sdk_int\":").append(android.os.Build.VERSION.SDK_INT)
            append('}')
        }
        val topJson = buildString {
            append('{')
            append("\"session_id\":").append(jsonStr(sessionStamp)).append(',')
            append("\"schema_version\":\"1\",\n")
            append("\"device\":").append(deviceJson).append(',')
            append("\"context\":").append(ctxJson).append(',')
            append("\"shots\":[").append(shotsJsonArray).append("]")
            append('}')
        }
        writeSessionTextFile(relativePath, "session.json", topJson, "application/json")
        if (note.isNotEmpty()) {
            writeSessionTextFile(relativePath, "note.txt", note, "text/plain")
        }
    }

    // JSON-string helper. Returns the literal "null" (unquoted) for
    // null / blank input, otherwise a proper double-quoted escaped
    // string. Handles the small set of chars that appear in our
    // context values (backslash, quote, newline).
    private fun jsonStr(s: String?): String {
        if (s.isNullOrBlank()) return "null"
        val sb = StringBuilder("\"")
        for (c in s) {
            when (c) {
                '\\', '"' -> { sb.append('\\'); sb.append(c) }
                '\n' -> sb.append("\\n")
                '\r' -> sb.append("\\r")
                '\t' -> sb.append("\\t")
                else -> sb.append(c)
            }
        }
        sb.append('"')
        return sb.toString()
    }

    private fun writeSessionTextFile(
        relativePath: String,
        displayName: String,
        content: String,
        mime: String,
    ) {
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, displayName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                put(MediaStore.MediaColumns.RELATIVE_PATH, relativePath)
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(downloadsCollection(), values)
            ?: throw RuntimeException("MediaStore.insert returned null for $displayName")
        try {
            resolver.openOutputStream(uri, "w")?.use { out ->
                out.write(content.toByteArray(Charsets.UTF_8))
            } ?: throw RuntimeException("openOutputStream returned null for $uri")
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val finalize = ContentValues().apply {
                    put(MediaStore.MediaColumns.IS_PENDING, 0)
                }
                resolver.update(uri, finalize, null, null)
            }
        } catch (e: Throwable) {
            deleteMediaStoreUri(uri)
            throw e
        }
        Log.i(TAG, "sidecar written: $relativePath/$displayName")
    }

    // Format an AE compensation index as an EV string with sign, up to
    // two decimal places, trailing zeros dropped. Examples (step 1/3):
    //   idx  0 → "0"
    //   idx +1 → "+0.33"
    //   idx +3 → "+1"
    //   idx -3 → "-1"
    private fun formatEv(idx: Int, stepNum: Int, stepDen: Int): String {
        if (idx == 0) return "0"
        return formatSignedStops(idx.toDouble() * stepNum / stepDen)
    }

    // Format a stop offset as a signed string, up to two decimals with
    // trailing zeros dropped. Examples: 0.0→"0", 1.0→"+1", -1.0→"-1",
    // -0.5→"-0.5", 0.33→"+0.33". Shared by formatEv (AE-comp labels) and
    // the derived-bracket stem/JSON.
    private fun formatSignedStops(stops: Double): String {
        val rounded = Math.round(stops * 100.0) / 100.0
        if (rounded == 0.0) return "0"
        val body =
            if (rounded == rounded.toLong().toDouble()) {
                rounded.toLong().toString()
            } else {
                "%.2f".format(Locale.US, rounded).trimEnd('0').trimEnd('.')
            }
        return if (rounded > 0) "+$body" else body
    }

    // Format a sensor exposure time (nanoseconds) as a compact
    // human-legible token. Rounds to the nearest useful unit so the
    // filename stays short. Examples: 1e9→"1s", 6.67e7→"67ms", 5e5→"500us".
    private fun formatShutter(ns: Long): String =
        when {
            ns >= 1_000_000_000L -> "${(ns + 500_000_000L) / 1_000_000_000L}s"
            ns >= 1_000_000L -> "${(ns + 500_000L) / 1_000_000L}ms"
            ns >= 1_000L -> "${(ns + 500L) / 1_000L}us"
            else -> "${ns}ns"
        }

    private fun exifOrientationForRotation(degrees: Int): Int =
        when ((degrees % 360 + 360) % 360) {
            0 -> android.media.ExifInterface.ORIENTATION_NORMAL
            90 -> android.media.ExifInterface.ORIENTATION_ROTATE_90
            180 -> android.media.ExifInterface.ORIENTATION_ROTATE_180
            270 -> android.media.ExifInterface.ORIENTATION_ROTATE_270
            else -> android.media.ExifInterface.ORIENTATION_NORMAL
        }

    // Phase-8 real-time analyzer. Runs on the single-threaded
    // analysisExecutor. Skips entirely when nobody's subscribed (JS
    // isn't showing the overlay), so the CameraX repeating request
    // still fires but we don't waste JNI + native cycles on a frame
    // no one will look at.
    private fun analyzeFrame(proxy: ImageProxy) {
        val listener = frameColorListener
        val analyzer = injectedAnalyzer as? HybridFrameAnalyzer
        // Skip entirely when nobody's looking (native overlay OR injected
        // analyzer) — the repeating request still fires, we just don't burn
        // JNI cycles on a frame no one will use.
        if (listener == null && analyzer == null) return
        if (proxy.format != ImageFormat.YUV_420_888) return
        val yPlane = proxy.planes[0]
        val w = proxy.width
        val h = proxy.height

        // Legacy native-overlay path (RoiOverlayView). JS-driven display-space
        // ROIs, rotated to sensor-space for the Y-plane read. Pixel 6a/7 rear
        // cam is landscape 4:3 with rotationDegrees=90 (portrait-up display),
        // which maps a display rect (dx, dy, dw, dh) to a sensor rect
        // (dy, dx, dh, dw) — simple axis swap, no mirroring.
        if (listener != null) {
            val ref = analyzerRefRoi
            val refCode = analyzeRoiToCode(
                yPlane, w, h,
                (ref[1] * w).toInt(), (ref[0] * h).toInt(),
                (ref[3] * w).toInt(), (ref[2] * h).toInt(),
            )
            val sample = analyzerSampleRoi
            val sampleCode = analyzeRoiToCode(
                yPlane, w, h,
                (sample[1] * w).toInt(), (sample[0] * h).toInt(),
                (sample[3] * w).toInt(), (sample[2] * h).toInt(),
            )
            listener(refCode, sampleCode)
        }

        // Injected-analyzer path (RawColorCamera): the analyzer owns its ROIs
        // + the same axis-swap mapping and emits onStats to JS. Hand it the Y
        // plus the U/V chroma planes so the quality metric is colour-aware (U
        // and V share rowStride/pixelStride in YUV_420_888).
        if (analyzer != null) {
            val uPlane = proxy.planes[1]
            val vPlane = proxy.planes[2]
            analyzer.onFrameNative(
                yPlane.buffer,
                yPlane.rowStride,
                uPlane.buffer,
                vPlane.buffer,
                uPlane.rowStride,
                uPlane.pixelStride,
                w,
                h,
            )
        }
    }

    private fun analyzeRoiToCode(
        yPlane: ImageProxy.PlaneProxy,
        planeWidth: Int,
        planeHeight: Int,
        x: Int,
        y: Int,
        w: Int,
        h: Int,
    ): Int {
        FrameAnalyzer.nativeAnalyzeYPlane(
            yPlane.buffer,
            yPlane.rowStride,
            planeWidth,
            planeHeight,
            x,
            y,
            w,
            h,
            statsBuf,
        )
        val variance = statsBuf[FrameAnalyzer.OUT_VARIANCE]
        return if (variance < VARIANCE_GREEN_THRESHOLD) {
            RoiOverlayView.COLOR_GREEN
        } else {
            RoiOverlayView.COLOR_RED
        }
    }
}
