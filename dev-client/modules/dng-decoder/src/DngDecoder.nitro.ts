import type {HybridObject} from 'react-native-nitro-modules';

export type Roi = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type LinearRgb = {
  r: number;
  g: number;
  b: number;
};

// Dual-reducer per-ROI result: `mean` is the classic per-channel
// arithmetic average (biased by highlights + off-tone flecks); `dominant`
// is the median-cut posterise "biggest colour cluster" — matches the
// legacy JPEG dominantColor algorithm and is robust to outlier pixels.
// The Android C++ path computes both natively. iOS/mac's CIRAWFilter
// path only computes the mean; `dominant` is a placeholder equal to
// `mean` there until a per-pixel iOS path lands.
export type LinearRgbReduced = {
  mean: LinearRgb;
  dominant: LinearRgb;
};

// One cluster of the median-cut palette: its linear-sRGB centroid (`mean`) and
// the number of ROI pixels that fell in it. Feeds the dominant-colour editor's
// histogram (bucket list + checkboxes + kept-average).
export type HistogramBucket = {
  mean: LinearRgb;
  count: number;
};

export type DngMetadata = {
  width: number;
  height: number;
  bitsPerSample: number;
  cfaPattern: string;
  blackLevel: number;
  whiteLevel: number;
  isMonochrome: boolean;
};

export type PreviewImage = {
  uri: string;
  width: number;
  height: number;
};

export type PreviewGrayscale = {
  width: number;
  height: number;
  // Row-major 8-bit luma bytes. Length = width * height. Values are on
  // the standard 0..255 luma scale (Rec709-ish; near-neutral surfaces
  // sit around their RGB brightness). Used by JS-side CV — thresholding,
  // connected-components, blob shape analysis — where we want raw pixel
  // access without paying for a PNG encode/decode round-trip.
  pixels: ArrayBuffer;
  // Full-resolution source dimensions from CIRAWFilter, before the
  // maxDim downscale. Same coordinate space that decodeDngRois works
  // in — callers use the ratio (sourceWidth / width) etc. to scale
  // preview-space ROIs back up before decoding.
  sourceWidth: number;
  sourceHeight: number;
};

export type PreviewRgb = {
  width: number;
  height: number;
  // Row-major interleaved RGB bytes, 3 per pixel (no alpha, no padding).
  // Length = width * height * 3. Rendered through CIRAWFilter in
  // gamma-encoded sRGB — same numeric convention as readPreviewGrayscale
  // — so CV thresholds picked on eyeballed screenshots apply directly.
  // Callers that need chromaticity in addition to luminance (e.g. the
  // Munsell chart validator's white-mask stage) use this instead of the
  // grayscale variant.
  pixels: ArrayBuffer;
  sourceWidth: number;
  sourceHeight: number;
};

export interface DngDecoder
  extends HybridObject<{ios: 'swift'; android: 'kotlin'}> {
  readMetadata(dngPath: string): DngMetadata;

  decodeDngRois(dngPath: string, rois: Roi[]): LinearRgb[];

  /**
   * Dual-reducer variant of decodeDngRois. Returns both the per-channel
   * arithmetic mean AND the median-cut dominant colour (biggest of 5
   * quantised vboxes — same semantic as the legacy JPEG dominantColor
   * pipeline). Callers that only care about one can ignore the other;
   * the mean field is byte-identical to what decodeDngRois returns for
   * the same ROI. See LinearRgbReduced for platform notes.
   */
  decodeDngRoisReduced(dngPath: string, rois: Roi[]): LinearRgbReduced[];

  /**
   * Full median-cut palette of a single ROI, for the dominant-colour editor's
   * histogram. Runs the same decode + median-cut as decodeDngRoisReduced but
   * returns every cluster (up to `paletteSize`) with its linear-sRGB centroid
   * and pixel count, sorted most-common first — rather than only the biggest.
   * Full-resolution and native, so it's fast where a JS quantize over millions
   * of pixels is not. (iOS: CIRAWFilter render → C++ median-cut; Android: the
   * C++ parser decodes the ROI → median-cut.)
   */
  decodeDngRoiHistogram(
    dngPath: string,
    roi: Roi,
    paletteSize: number,
  ): HistogramBucket[];

  /**
   * Render the DNG to a display-friendly PNG file for use as a preview in
   * ROI-picker UI. The PNG is written to a temp path; caller should not
   * assume long-term persistence. `maxDim` is the largest allowed
   * width/height in pixels; the renderer scales down to fit while
   * preserving aspect ratio.
   */
  renderPreview(dngPath: string, maxDim: number): PreviewImage;

  /**
   * Decode the DNG and return a downscaled grayscale bitmap for
   * JS-side CV (Munsell chart auto-registration). Same
   * scale-to-fit-maxDim behaviour as renderPreview, but skips the PNG
   * step and returns raw luma bytes in an ArrayBuffer.
   */
  readPreviewGrayscale(dngPath: string, maxDim: number): PreviewGrayscale;

  /**
   * Same as readPreviewGrayscale but returns interleaved RGB bytes
   * (3 per pixel). Used by CV that needs chromaticity in addition to
   * luminance — currently the Munsell chart validator's white-mask
   * stage, which needs to distinguish paper-white from off-white chart
   * body based on chroma, not just brightness.
   */
  readPreviewRgb(dngPath: string, maxDim: number): PreviewRgb;

  /**
   * Photo-file (JPEG / HEIC / PNG) variant of readPreviewRgb. Loads
   * the file via CIImage (no CIRAWFilter) and renders through the
   * same linear-sRGB working space, so the caller receives the same
   * shape of data as the RAW path. Lets the Munsell chart validator
   * work from ordinary phone photos as well as DNGs when a RAW isn't
   * available — with the caveat that photo pixels have already been
   * WB-corrected and tone-curved by Apple's ISP, so downstream WB
   * correction is applied on top of Apple's decisions.
   */
  readPreviewRgbPhoto(imagePath: string, maxDim: number): PreviewRgb;

  /**
   * Photo-file variant of decodeDngRois. Loads via CIImage, renders
   * in linear-sRGB working space; same output convention as the RAW
   * variant. Same photo-pipeline caveat as readPreviewRgbPhoto.
   */
  decodePhotoRois(imagePath: string, rois: Roi[]): LinearRgb[];

  /**
   * Photo-file (JPEG / HEIC / PNG) twin of decodeDngRoiHistogram: the full
   * median-cut palette of one ROI for the dominant-colour editor + the default
   * measurement, computed natively at full resolution. `roi` is in pixels of
   * the ORIENTED image (same space decodePhotoRois uses) — i.e. fractional ROI
   * × the display photo's width/height. iOS loads via CIImage (orientation
   * baked in) and runs the shared C++ median-cut; Android decodes via
   * ImageDecoder (API 28+; throws below that so callers fall back to the JS
   * jpeg path), crops the ROI, converts sRGB→linear and runs the same C++
   * median-cut. Same photo-pipeline caveat as readPreviewRgbPhoto (pixels are
   * already ISP-processed).
   */
  decodePhotoRoiHistogram(
    imagePath: string,
    roi: Roi,
    paletteSize: number,
  ): HistogramBucket[];

  /**
   * Extract the embedded Apple-processed JPEG preview from an iOS
   * DNG and save it as a sibling file with the same stem and `.jpg`
   * extension. iOS DNGs from AVCapturePhoto embed a full-resolution
   * ISP-processed JPEG in the preview IFD — pulling it out with
   * ImageIO's CGImageSource copy is a lossless byte-for-byte extract
   * (no re-encode), so the result is bit-identical to what a
   * JPEG-mode capture would have produced for the same shutter.
   * Returns the sibling JPEG's file path. iOS-only; Android throws.
   */
  extractDngPreviewJpeg(dngPath: string): string;

  /**
   * Set (iOS) the `NSURLIsExcludedFromBackupKey` flag on a file or directory so
   * iCloud / Finder backups skip it and its contents. Used to keep the soil-image
   * store's PROTECTED tier (un-uploaded / in-use captures, which can grow large
   * in the field) out of the user's iCloud backup while remaining safe from OS
   * purge. Setting it on a directory excludes the whole subtree, including files
   * added later. Returns whether the flag was applied. Android: no-op returning
   * true (Auto Backup exclusion is declarative — handled by backup-rules XML at
   * build time, not a runtime per-file API).
   */
  setExcludedFromBackup(path: string): boolean;

  /**
   * Bytes the OS will grant an "important" write right now — i.e. free space
   * including what it can reclaim on demand. iOS returns
   * `volumeAvailableCapacityForImportantUsage` (the number Apple says to gate
   * user-initiated saves on; larger and more honest than raw free space on
   * APFS). Android returns the app files dir's `usableSpace`. Used by the
   * colour capture flow's pre-capture space guard to refuse early (and show an
   * actionable message) when a capture couldn't be saved. Returns a double for
   * JS-number range; -1 if the value can't be read.
   */
  availableImportantCapacity(): number;
}
