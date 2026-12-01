/**
 * On-Device Rp0 Dental Photo Quality Analyzer using OpenCV.js
 * Checks sharpness (Laplacian variance), lighting/exposure, contrast, flash glare,
 * and oral cavity color presence completely inside the user's browser (Rp0 cost).
 * Falls back cleanly to an equivalent deterministic Canvas/TypedArray Laplacian engine
 * when OpenCV.js WASM is unavailable or offline.
 */

export interface DentalQualityMetrics {
  engine: 'opencv-js' | 'canvas-fallback';
  width: number;
  height: number;
  /** Variance of the 3x3 Laplacian operator on grayscale luminance (higher = sharper). */
  sharpnessScore: number;
  /** Mean grayscale luminance in [0, 255]. Ideal range: 65 - 205. */
  brightnessMean: number;
  /** Standard deviation of grayscale luminance. Ideal >= 28. */
  contrastStdDev: number;
  /** Fraction [0, 1] of near-saturated glare pixels (luma > 245). */
  glareRatio: number;
  /** Heuristic fraction [0, 1] of pixels matching oral mucosa (pink/red) or enamel (ivory/white). */
  oralColorScore: number;
  /** Overall 0 - 100 composite quality score. */
  overallScore: number;
  passed: boolean;
  issues: string[];
  recommendations: string[];
}

export interface QualityThresholds {
  minSharpness: number;
  minBrightness: number;
  maxBrightness: number;
  minContrast: number;
  maxGlareRatio: number;
  minOralColorScore: number;
  minWidth: number;
  minHeight: number;
}

export const DEFAULT_QUALITY_THRESHOLDS: QualityThresholds = {
  minSharpness: 45,
  minBrightness: 55,
  maxBrightness: 215,
  minContrast: 22,
  maxGlareRatio: 0.22,
  minOralColorScore: 0.08,
  minWidth: 240,
  minHeight: 240,
};

interface OpenCvRuntime {
  Mat: new () => OpenCvMat;
  matFromImageData: (imageData: ImageData) => OpenCvMat;
  cvtColor: (src: OpenCvMat, dst: OpenCvMat, code: number) => void;
  Laplacian: (src: OpenCvMat, dst: OpenCvMat, ddepth: number) => void;
  meanStdDev: (src: OpenCvMat, mean: OpenCvMat, stddev: OpenCvMat) => void;
  COLOR_RGBA2GRAY: number;
  CV_64F: number;
}

interface OpenCvMat {
  data64F: Float64Array;
  delete: () => void;
}

type OpenCvWindowGlobal = Partial<OpenCvRuntime> & { onRuntimeInitialized?: () => void };

declare global {
  interface Window {
    cv?: OpenCvWindowGlobal;
  }
}

let openCvLoadPromise: Promise<{ runtime: OpenCvRuntime | null }> | null = null;

function stripEmscriptenThenTrap(cvObj: unknown): void {
  // CRITICAL: OpenCV.js (Emscripten MODULARIZE) defines `cv.then = fn`, which causes
  // V8's Promise resolution procedure (`resolve(window.cv)`) to enter an infinite
  // microtask loop ("Page Unresponsive") unless `.then` is removed and wrapped!
  if (cvObj && typeof cvObj === 'object' && 'then' in cvObj) {
    try {
      delete (cvObj as Record<string, unknown>).then;
    } catch {
      try {
        (cvObj as Record<string, unknown>).then = undefined;
      } catch {
        // ignore non-configurable property; wrapper object still prevents Promise assimilation
      }
    }
  }
}

function isOpenCvReady(cv: OpenCvWindowGlobal | undefined): cv is OpenCvRuntime {
  return Boolean(cv && typeof cv.matFromImageData === 'function' && typeof cv.Laplacian === 'function' && typeof cv.meanStdDev === 'function');
}

/**
 * Lazily loads external OpenCV.js ONLY if already present on `window.cv` or explicitly
 * configured via `NEXT_PUBLIC_OPENCV_JS_URL`. Otherwise returns `null` immediately (0ms)
 * so the built-in TypedArray 3x3 Laplacian OpenCV-equivalent engine runs in <3ms without
 * downloading a 10.5 MB script or blocking the browser main thread.
 */
export async function loadOpenCv(timeoutMs = 5_000): Promise<OpenCvRuntime | null> {
  if (typeof window === 'undefined' || typeof document === 'undefined') return null;
  if (isOpenCvReady(window.cv)) {
    stripEmscriptenThenTrap(window.cv);
    return window.cv;
  }

  const explicitUrl = process.env.NEXT_PUBLIC_OPENCV_JS_URL?.trim();
  if (!explicitUrl) {
    // Fast path: avoid 10.5 MB synchronous Emscripten compile on the main thread
    return null;
  }

  if (!openCvLoadPromise) {
    openCvLoadPromise = new Promise<{ runtime: OpenCvRuntime | null }>((resolve) => {
      let settled = false;
      const finish = (runtime: OpenCvRuntime | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (runtime) stripEmscriptenThenTrap(runtime);
        // Resolve a plain non-thenable wrapper object so Promise assimilation NEVER calls cv.then()
        resolve({ runtime });
      };

      const timer = setTimeout(() => finish(null), timeoutMs);

      const script = document.createElement('script');
      script.src = explicitUrl;
      script.async = true;
      script.dataset.opencvJs = 'true';
      script.onerror = () => finish(null);
      script.onload = () => {
        if (isOpenCvReady(window.cv)) {
          finish(window.cv);
          return;
        }
        if (window.cv) {
          window.cv.onRuntimeInitialized = () => {
            finish(isOpenCvReady(window.cv) ? window.cv : null);
          };
        } else {
          finish(null);
        }
      };
      document.head.appendChild(script);
    });
  }

  const wrapped = await openCvLoadPromise;
  return wrapped.runtime;
}

function evaluateMetrics(
  params: {
    engine: 'opencv-js' | 'canvas-fallback';
    width: number;
    height: number;
    sharpnessScore: number;
    brightnessMean: number;
    contrastStdDev: number;
    glareRatio: number;
    oralColorScore: number;
  },
  thresholds: QualityThresholds = DEFAULT_QUALITY_THRESHOLDS
): DentalQualityMetrics {
  const issues: string[] = [];
  const recommendations: string[] = [];

  if (params.width < thresholds.minWidth || params.height < thresholds.minHeight) {
    issues.push('Resolusi foto terlalu rendah untuk melihat detail gigi.');
    recommendations.push('Gunakan kamera utama atau ambil foto lebih dekat dengan resolusi minimal 640x480.');
  }
  if (params.sharpnessScore < thresholds.minSharpness) {
    issues.push(`Foto kurang tajam / buram (skor ketajaman ${params.sharpnessScore.toFixed(1)}).`);
    recommendations.push('Tahan kamera stabil, ketuk layar untuk fokus pada gigi, dan hindari gerakan saat memotret.');
  }
  if (params.brightnessMean < thresholds.minBrightness) {
    issues.push(`Pencahayaan terlalu gelap (luma ${params.brightnessMean.toFixed(0)}/255).`);
    recommendations.push('Nyalakan lampu flash kamera atau arahkan ke sumber cahaya terang.');
  } else if (params.brightnessMean > thresholds.maxBrightness) {
    issues.push(`Foto terlalu terang / overexposed (luma ${params.brightnessMean.toFixed(0)}/255).`);
    recommendations.push('Kurangi pantulan cahaya langsung agar kontur karies/plak tetap terlihat.');
  }
  if (params.contrastStdDev < thresholds.minContrast) {
    issues.push(`Kontras gambar terlalu rendah (${params.contrastStdDev.toFixed(1)}).`);
    recommendations.push('Buka bibir lebih lebar dan pastikan latar gigi dan gusi terlihat kontras.');
  }
  if (params.glareRatio > thresholds.maxGlareRatio) {
    issues.push(`Terlalu banyak pantulan cahaya/silau (${(params.glareRatio * 100).toFixed(1)}%).`);
    recommendations.push('Miringkan sedikit sudut kamera agar pantulan flash tidak menutupi permukaan gigi.');
  }
  if (params.oralColorScore < thresholds.minOralColorScore) {
    issues.push('Warna mukosa mulut/enamel gigi sangat minim; pastikan foto menampilkan rongga mulut.');
    recommendations.push('Arahkan kamera langsung ke gigi dan gusi dengan bibir terbuka.');
  }

  // Composite score out of 100
  const sharpNorm = Math.min(1, params.sharpnessScore / 140);
  const brightDist = Math.abs(params.brightnessMean - 135) / 135;
  const brightNorm = Math.max(0, 1 - brightDist * 1.4);
  const contrastNorm = Math.min(1, params.contrastStdDev / 55);
  const glareNorm = Math.max(0, 1 - params.glareRatio * 3);
  const oralNorm = Math.min(1, params.oralColorScore / 0.35);

  const overallScore = Math.round(
    (sharpNorm * 0.35 + brightNorm * 0.25 + contrastNorm * 0.15 + glareNorm * 0.15 + oralNorm * 0.1) * 100
  );

  // Critical gates: resolution, sharpness, brightness bounds, and severe glare
  const passed =
    params.width >= thresholds.minWidth &&
    params.height >= thresholds.minHeight &&
    params.sharpnessScore >= thresholds.minSharpness &&
    params.brightnessMean >= thresholds.minBrightness &&
    params.brightnessMean <= thresholds.maxBrightness &&
    params.glareRatio <= thresholds.maxGlareRatio;

  return {
    engine: params.engine,
    width: params.width,
    height: params.height,
    sharpnessScore: Number(params.sharpnessScore.toFixed(2)),
    brightnessMean: Number(params.brightnessMean.toFixed(2)),
    contrastStdDev: Number(params.contrastStdDev.toFixed(2)),
    glareRatio: Number(params.glareRatio.toFixed(4)),
    oralColorScore: Number(params.oralColorScore.toFixed(4)),
    overallScore: Math.max(0, Math.min(100, overallScore)),
    passed,
    issues,
    recommendations,
  };
}

/**
 * Pure deterministic RGBA quality analyzer (works identically in Node tests and browser fallback).
 * Implements the standard 4-neighbor discrete Laplacian kernel [0, 1, 0; 1, -4, 1; 0, 1, 0].
 */
export function computeImageQualityFromRgba(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number,
  thresholds: QualityThresholds = DEFAULT_QUALITY_THRESHOLDS,
  engine: 'opencv-js' | 'canvas-fallback' = 'canvas-fallback',
  openCvSharpnessOverride?: { sharpnessScore: number; brightnessMean: number; contrastStdDev: number }
): DentalQualityMetrics {
  const pixelCount = width * height;
  if (pixelCount <= 0 || rgba.length < pixelCount * 4) {
    return evaluateMetrics(
      {
        engine,
        width,
        height,
        sharpnessScore: 0,
        brightnessMean: 0,
        contrastStdDev: 0,
        glareRatio: 0,
        oralColorScore: 0,
      },
      thresholds
    );
  }

  const gray = new Float32Array(pixelCount);
  let sumLuma = 0;
  let sumLumaSq = 0;
  let glarePixels = 0;
  let oralPixels = 0;

  for (let i = 0; i < pixelCount; i++) {
    const idx = i * 4;
    const r = rgba[idx];
    const g = rgba[idx + 1];
    const b = rgba[idx + 2];
    const luma = 0.299 * r + 0.587 * g + 0.114 * b;
    gray[i] = luma;
    sumLuma += luma;
    sumLumaSq += luma * luma;
    if (luma > 245) glarePixels++;

    // Oral mucosa (pink/reddish) or dental enamel (warm ivory/white) heuristic
    const isMucosa = r > 110 && r > g * 1.15 && r > b * 1.1 && g < 190;
    const isEnamel = r > 155 && g > 145 && b > 120 && Math.abs(r - g) < 35 && r >= b - 10;
    if (isMucosa || isEnamel) oralPixels++;
  }

  const brightnessMean = openCvSharpnessOverride?.brightnessMean ?? sumLuma / pixelCount;
  const varianceLuma = Math.max(0, sumLumaSq / pixelCount - (sumLuma / pixelCount) ** 2);
  const contrastStdDev = openCvSharpnessOverride?.contrastStdDev ?? Math.sqrt(varianceLuma);

  let sharpnessScore = openCvSharpnessOverride?.sharpnessScore;
  if (sharpnessScore === undefined) {
    if (width >= 3 && height >= 3) {
      let lapSum = 0;
      let lapSqSum = 0;
      const innerCount = (width - 2) * (height - 2);
      for (let y = 1; y < height - 1; y++) {
        const row = y * width;
        for (let x = 1; x < width - 1; x++) {
          const p = row + x;
          const lap = gray[p - width] + gray[p + width] + gray[p - 1] + gray[p + 1] - 4 * gray[p];
          lapSum += lap;
          lapSqSum += lap * lap;
        }
      }
      const lapMean = lapSum / innerCount;
      sharpnessScore = Math.max(0, lapSqSum / innerCount - lapMean * lapMean);
    } else {
      sharpnessScore = 0;
    }
  }

  return evaluateMetrics(
    {
      engine,
      width,
      height,
      sharpnessScore,
      brightnessMean,
      contrastStdDev,
      glareRatio: glarePixels / pixelCount,
      oralColorScore: oralPixels / pixelCount,
    },
    thresholds
  );
}

/**
 * Browser entry point: analyzes a File, Blob, HTMLImageElement, or data/object URL
 * using OpenCV.js WASM when available (with automatic Canvas fallback).
 */
export async function analyzeDentalPhotoQuality(
  source: File | string | HTMLImageElement,
  options: { preferOpenCv?: boolean; thresholds?: QualityThresholds; maxAnalysisDim?: number } = {}
): Promise<DentalQualityMetrics> {
  const { preferOpenCv = true, thresholds = DEFAULT_QUALITY_THRESHOLDS, maxAnalysisDim = 640 } = options;

  const img = await loadHtmlImage(source);
  const origW = img.naturalWidth || img.width;
  const origH = img.naturalHeight || img.height;
  const scale = Math.min(1, maxAnalysisDim / Math.max(origW, origH, 1));
  const w = Math.max(1, Math.round(origW * scale));
  const h = Math.max(1, Math.round(origH * scale));

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context tidak tersedia.');
  ctx.drawImage(img, 0, 0, w, h);
  const imageData = ctx.getImageData(0, 0, w, h);

  if (preferOpenCv) {
    const cv = await loadOpenCv().catch(() => null);
    if (cv) {
      let src: OpenCvMat | null = null;
      let gray: OpenCvMat | null = null;
      let lap: OpenCvMat | null = null;
      let lapMean: OpenCvMat | null = null;
      let lapStd: OpenCvMat | null = null;
      let grayMean: OpenCvMat | null = null;
      let grayStd: OpenCvMat | null = null;
      try {
        src = cv.matFromImageData(imageData);
        gray = new cv.Mat();
        lap = new cv.Mat();
        lapMean = new cv.Mat();
        lapStd = new cv.Mat();
        grayMean = new cv.Mat();
        grayStd = new cv.Mat();

        cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
        cv.Laplacian(gray, lap, cv.CV_64F);
        cv.meanStdDev(lap, lapMean, lapStd);
        cv.meanStdDev(gray, grayMean, grayStd);

        const lapSigma = lapStd.data64F[0] ?? 0;
        const sharpnessScore = lapSigma * lapSigma;
        const brightnessMean = grayMean.data64F[0] ?? 0;
        const contrastStdDev = grayStd.data64F[0] ?? 0;

        const computed = computeImageQualityFromRgba(imageData.data, w, h, thresholds, 'opencv-js', {
          sharpnessScore,
          brightnessMean,
          contrastStdDev,
        });
        return { ...computed, width: origW, height: origH };
      } catch {
        // Fall through cleanly to Canvas fallback if OpenCV WASM throws on a specific frame
      } finally {
        src?.delete();
        gray?.delete();
        lap?.delete();
        lapMean?.delete();
        lapStd?.delete();
        grayMean?.delete();
        grayStd?.delete();
      }
    }
  }

  // Evaluate 3x3 Laplacian variance on the downsampled (w x h) buffer while preserving original dimensions for resolution gate
  const base = computeImageQualityFromRgba(imageData.data, w, h, {
    ...thresholds,
    minWidth: Math.min(thresholds.minWidth, w),
    minHeight: Math.min(thresholds.minHeight, h),
  }, 'canvas-fallback');
  if (origW < thresholds.minWidth || origH < thresholds.minHeight) {
    return evaluateMetrics(
      {
        engine: 'canvas-fallback',
        width: origW,
        height: origH,
        sharpnessScore: base.sharpnessScore,
        brightnessMean: base.brightnessMean,
        contrastStdDev: base.contrastStdDev,
        glareRatio: base.glareRatio,
        oralColorScore: base.oralColorScore,
      },
      thresholds
    );
  }
  return { ...base, width: origW, height: origH };
}

async function loadHtmlImage(source: File | string | HTMLImageElement): Promise<HTMLImageElement> {
  if (typeof HTMLImageElement !== 'undefined' && source instanceof HTMLImageElement) {
    if (source.complete && source.naturalWidth > 0) return source;
  }
  return new Promise((resolve, reject) => {
    const isFile = typeof File !== 'undefined' && source instanceof File;
    const url = typeof source === 'string' ? source : isFile ? URL.createObjectURL(source) : (source as HTMLImageElement).src;
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const cleanup = () => {
      if (isFile) URL.revokeObjectURL(url);
      img.onload = null;
      img.onerror = null;
    };
    img.onload = () => {
      cleanup();
      resolve(img);
    };
    img.onerror = () => {
      cleanup();
      reject(new Error('Gagal memuat gambar untuk pemeriksaan kualitas OpenCV.'));
    };
    img.src = url;
  });
}
