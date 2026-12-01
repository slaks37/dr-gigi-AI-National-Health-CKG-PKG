/**
 * On-Device Rp0 Dental Object Detection using ONNX Runtime Web + YOLO
 * Executes YOLOv8 / YOLOv11 ONNX dental lesion models directly in the browser
 * (WebGPU with automatic WASM fallback) and caches weights from Cloudflare R2
 * or local user files at Rp0 inference cost.
 */

export interface DentalYoloClassSpec {
  id: number;
  name: string;
  labelId: string;
  icd10Candidate: string;
  color: string;
}

/**
 * Standard dental YOLO class map aligned with WHO ICD-10 K00-K14 screening candidates.
 * Every detection remains review_required=true and is NOT a confirmed diagnosis.
 */
export const DENTAL_YOLO_CLASSES: readonly DentalYoloClassSpec[] = [
  { id: 0, name: 'caries', labelId: 'Dugaan Karies / Lubang Gigi', icd10Candidate: 'K02.9', color: '#ef4444' },
  { id: 1, name: 'calculus', labelId: 'Dugaan Karang Gigi (Kalkulus)', icd10Candidate: 'K03.6', color: '#f59e0b' },
  { id: 2, name: 'gingivitis', labelId: 'Dugaan Radang Gusi (Gingivitis)', icd10Candidate: 'K05.0', color: '#ec4899' },
  { id: 3, name: 'plaque', labelId: 'Dugaan Plak Gigi', icd10Candidate: 'K03.6', color: '#eab308' },
  { id: 4, name: 'ulcer', labelId: 'Dugaan Sariawan / Ulkus Oral', icd10Candidate: 'K12.0', color: '#f97316' },
  { id: 5, name: 'discoloration', labelId: 'Perubahan Warna / Stain Gigi', icd10Candidate: 'K03.7', color: '#8b5cf6' },
  { id: 6, name: 'tooth_fracture', labelId: 'Dugaan Fraktur / Gigi Patah', icd10Candidate: 'S02.5', color: '#dc2626' },
  { id: 7, name: 'root_remnant', labelId: 'Dugaan Sisa Akar Gigi', icd10Candidate: 'K08.3', color: '#991b1b' },
  { id: 8, name: 'missing_tooth', labelId: 'Area Gigi Hilang', icd10Candidate: 'K08.1', color: '#64748b' },
  { id: 9, name: 'healthy_tooth', labelId: 'Area Gigi Tampak Normal', icd10Candidate: 'Z01.2', color: '#10b981' },
] as const;

export interface YoloBoxNormalized {
  /** Center X in [0, 1] (YOLO format) */
  cx: number;
  /** Center Y in [0, 1] (YOLO format) */
  cy: number;
  /** Width in [0, 1] (YOLO format) */
  w: number;
  /** Height in [0, 1] (YOLO format) */
  h: number;
}

export interface DentalYoloDetection {
  id: string;
  classId: number;
  className: string;
  labelId: string;
  icd10Candidate: string;
  color: string;
  confidence: number;
  /** Normalized 0 - 1000 coordinates matching existing dr Gigi AI boxStyle overlay */
  bbox: { xmin: number; ymin: number; xmax: number; ymax: number };
  /** Native YOLO normalized format for direct RLHF / Ultralytics training export */
  yolo: YoloBoxNormalized;
  reviewRequired: true;
}

export interface LocalYoloRunResult {
  engine: 'onnx-webgpu' | 'onnx-wasm' | 'local-heuristic-fallback';
  modelId: string;
  modelVersion: string;
  modelSource: 'local-file' | 'r2-worker' | 'cache' | 'heuristic-fallback';
  inputSize: number;
  inferenceMs: number;
  imageWidth: number;
  imageHeight: number;
  detections: DentalYoloDetection[];
  classMaxScores?: number[];
  yoloLabelTxt: string;
  notice: string;
}

export interface LetterboxMeta {
  inputSize: number;
  origWidth: number;
  origHeight: number;
  scale: number;
  padX: number;
  padY: number;
  resizedWidth: number;
  resizedHeight: number;
}

export function computeLetterboxMeta(origWidth: number, origHeight: number, inputSize = 640): LetterboxMeta {
  const scale = Math.min(inputSize / Math.max(origWidth, 1), inputSize / Math.max(origHeight, 1));
  const resizedWidth = Math.round(origWidth * scale);
  const resizedHeight = Math.round(origHeight * scale);
  const padX = Math.floor((inputSize - resizedWidth) / 2);
  const padY = Math.floor((inputSize - resizedHeight) / 2);
  return { inputSize, origWidth, origHeight, scale, padX, padY, resizedWidth, resizedHeight };
}

/**
 * Converts letterboxed RGBA pixels (inputSize x inputSize x 4) into CHW Float32 tensor [1, 3, H, W] normalized to [0, 1].
 */
export function rgbaToChwFloat32(rgba: Uint8ClampedArray | Uint8Array, size: number): Float32Array {
  const area = size * size;
  const tensor = new Float32Array(3 * area);
  for (let i = 0; i < area; i++) {
    const p = i * 4;
    tensor[i] = rgba[p] / 255;
    tensor[area + i] = rgba[p + 1] / 255;
    tensor[2 * area + i] = rgba[p + 2] / 255;
  }
  return tensor;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function computeIoU(
  a: { xmin: number; ymin: number; xmax: number; ymax: number },
  b: { xmin: number; ymin: number; xmax: number; ymax: number }
): number {
  const ix1 = Math.max(a.xmin, b.xmin);
  const iy1 = Math.max(a.ymin, b.ymin);
  const ix2 = Math.min(a.xmax, b.xmax);
  const iy2 = Math.min(a.ymax, b.ymax);
  const iw = Math.max(0, ix2 - ix1);
  const ih = Math.max(0, iy2 - iy1);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(0, a.xmax - a.xmin) * Math.max(0, a.ymax - a.ymin);
  const areaB = Math.max(0, b.xmax - b.xmin) * Math.max(0, b.ymax - b.ymin);
  return inter / Math.max(areaA + areaB - inter, 1e-6);
}

export function nonMaxSuppression(
  candidates: DentalYoloDetection[],
  iouThreshold = 0.45,
  maxDetections = 30
): DentalYoloDetection[] {
  const sorted = [...candidates].sort((a, b) => b.confidence - a.confidence);
  const kept: DentalYoloDetection[] = [];

  for (const det of sorted) {
    if (kept.length >= maxDetections) break;
    const overlaps = kept.some(
      (existing) => existing.classId === det.classId && computeIoU(existing.bbox, det.bbox) > iouThreshold
    );
    if (!overlaps) kept.push(det);
  }
  return kept;
}

function mapBoxFromLetterbox(
  cxIn: number,
  cyIn: number,
  wIn: number,
  hIn: number,
  isXYXY: boolean,
  meta: LetterboxMeta
): { bbox: DentalYoloDetection['bbox']; yolo: YoloBoxNormalized } | null {
  // Handle models that emit normalized [0, 1] coords vs pixel [0, inputSize] coords
  const maxCoord = Math.max(Math.abs(cxIn), Math.abs(cyIn), Math.abs(wIn), Math.abs(hIn));
  const multiplier = maxCoord <= 1.5 ? meta.inputSize : 1;

  let x1: number;
  let y1: number;
  let x2: number;
  let y2: number;
  if (isXYXY) {
    x1 = cxIn * multiplier;
    y1 = cyIn * multiplier;
    x2 = wIn * multiplier;
    y2 = hIn * multiplier;
  } else {
    const cx = cxIn * multiplier;
    const cy = cyIn * multiplier;
    const bw = wIn * multiplier;
    const bh = hIn * multiplier;
    x1 = cx - bw / 2;
    y1 = cy - bh / 2;
    x2 = cx + bw / 2;
    y2 = cy + bh / 2;
  }

  const origX1 = clamp((x1 - meta.padX) / meta.scale, 0, meta.origWidth);
  const origY1 = clamp((y1 - meta.padY) / meta.scale, 0, meta.origHeight);
  const origX2 = clamp((x2 - meta.padX) / meta.scale, 0, meta.origWidth);
  const origY2 = clamp((y2 - meta.padY) / meta.scale, 0, meta.origHeight);

  if (origX2 - origX1 < 2 || origY2 - origY1 < 2) return null;

  const nx1 = origX1 / meta.origWidth;
  const ny1 = origY1 / meta.origHeight;
  const nx2 = origX2 / meta.origWidth;
  const ny2 = origY2 / meta.origHeight;

  return {
    bbox: {
      xmin: Math.round(nx1 * 1000),
      ymin: Math.round(ny1 * 1000),
      xmax: Math.round(nx2 * 1000),
      ymax: Math.round(ny2 * 1000),
    },
    yolo: {
      cx: Number(((nx1 + nx2) / 2).toFixed(6)),
      cy: Number(((ny1 + ny2) / 2).toFixed(6)),
      w: Number((nx2 - nx1).toFixed(6)),
      h: Number((ny2 - ny1).toFixed(6)),
    },
  };
}

/**
 * Decodes YOLOv8/YOLOv11 ONNX output tensor across all 3 standard export shapes:
 *  - [1, 4 + C, N]  (default Ultralytics YOLOv8/v11 ONNX export)
 *  - [1, N, 4 + C]  (transposed YOLO export)
 *  - [1, D, 6]      (end-to-end NMS YOLO export: [x1, y1, x2, y2, score, classId])
 */
export function decodeYoloTensor(
  data: Float32Array | number[],
  dims: readonly number[],
  meta: LetterboxMeta,
  options: {
    confidenceThreshold?: number;
    iouThreshold?: number;
    classes?: readonly DentalYoloClassSpec[];
  } = {}
): DentalYoloDetection[] {
  const confThreshold = options.confidenceThreshold ?? 0.25;
  const iouThreshold = options.iouThreshold ?? 0.45;
  const classes = options.classes ?? DENTAL_YOLO_CLASSES;

  const candidates: DentalYoloDetection[] = [];

  if (dims.length !== 3 || dims[0] !== 1) return [];
  const d1 = dims[1];
  const d2 = dims[2];

  // Case A: End-to-end NMS output [1, D, 6] => [x1, y1, x2, y2, conf, classId]
  if (d2 === 6 && d1 <= 1000) {
    for (let i = 0; i < d1; i++) {
      const off = i * 6;
      const conf = data[off + 4];
      if (!Number.isFinite(conf) || conf < confThreshold) continue;
      const classId = Math.max(0, Math.round(data[off + 5]));
      const mapped = mapBoxFromLetterbox(data[off], data[off + 1], data[off + 2], data[off + 3], true, meta);
      if (!mapped) continue;
      const spec = classes[classId] ?? {
        id: classId,
        name: `class_${classId}`,
        labelId: `Temuan Oral #${classId}`,
        icd10Candidate: 'K08.9',
        color: '#0ea5e9',
      };
      candidates.push({
        id: `det_${i}_${classId}`,
        classId: spec.id,
        className: spec.name,
        labelId: spec.labelId,
        icd10Candidate: spec.icd10Candidate,
        color: spec.color,
        confidence: Number(clamp(conf, 0, 1).toFixed(4)),
        bbox: mapped.bbox,
        yolo: mapped.yolo,
        reviewRequired: true,
      });
    }
    return nonMaxSuppression(candidates, iouThreshold);
  }

  // Case B: [1, 4 + C, N] (standard YOLOv8/YOLOv11) vs [1, N, 4 + C] (transposed)
  const expectedChannels = 4 + classes.length;
  const channelsFirst =
    d1 === expectedChannels && d2 !== expectedChannels
      ? true
      : d2 === expectedChannels && d1 !== expectedChannels
        ? false
        : d1 < d2;
  const channels = channelsFirst ? d1 : d2;
  const numAnchors = channelsFirst ? d2 : d1;
  const numClasses = channels - 4;
  if (numClasses <= 0) return [];

  for (let a = 0; a < numAnchors; a++) {
    let bestClass = -1;
    let bestScore = confThreshold;

    for (let c = 0; c < numClasses; c++) {
      const rawScore = channelsFirst ? data[(4 + c) * numAnchors + a] : data[a * channels + (4 + c)];
      if (rawScore > bestScore) {
        bestScore = rawScore;
        bestClass = c;
      }
    }
    if (bestClass < 0) continue;

    const cx = channelsFirst ? data[0 * numAnchors + a] : data[a * channels + 0];
    const cy = channelsFirst ? data[1 * numAnchors + a] : data[a * channels + 1];
    const bw = channelsFirst ? data[2 * numAnchors + a] : data[a * channels + 2];
    const bh = channelsFirst ? data[3 * numAnchors + a] : data[a * channels + 3];

    const mapped = mapBoxFromLetterbox(cx, cy, bw, bh, false, meta);
    if (!mapped) continue;

    const spec = classes[bestClass] ?? {
      id: bestClass,
      name: `class_${bestClass}`,
      labelId: `Temuan Oral #${bestClass}`,
      icd10Candidate: 'K08.9',
      color: '#0ea5e9',
    };

    candidates.push({
      id: `det_${a}_${bestClass}`,
      classId: spec.id,
      className: spec.name,
      labelId: spec.labelId,
      icd10Candidate: spec.icd10Candidate,
      color: spec.color,
      confidence: Number(clamp(bestScore, 0, 1).toFixed(4)),
      bbox: mapped.bbox,
      yolo: mapped.yolo,
      reviewRequired: true,
    });
  }

  return nonMaxSuppression(candidates, iouThreshold);
}

/**
 * Exports detections in standard Ultralytics YOLO label format (`class_id cx cy w h` per line).
 * Used directly when syncing verified labels to Cloudflare R2 for reinforcement learning.
 */
export function toYoloTxtLines(detections: readonly Pick<DentalYoloDetection, 'classId' | 'yolo'>[]): string {
  return detections
    .map(
      (d) =>
        `${d.classId} ${clamp(d.yolo.cx, 0, 1).toFixed(6)} ${clamp(d.yolo.cy, 0, 1).toFixed(6)} ${clamp(d.yolo.w, 0, 1).toFixed(6)} ${clamp(d.yolo.h, 0, 1).toFixed(6)}`
    )
    .join('\n');
}

const MODEL_CACHE_NAME = 'drgigi-yolo-onnx-v1';

interface CachedSession {
  key: string;
  engine: 'onnx-webgpu' | 'onnx-wasm';
  session: import('onnxruntime-web').InferenceSession;
  inputName: string;
  inputSize: number;
}

let activeSession: CachedSession | null = null;

export const BUNDLED_RL_YOLO_URL = '/dental-rl-models/dental-yolo-tiny-rl.onnx.bin';

export function getDefaultYoloModelUrl(): string {
  const direct = process.env.NEXT_PUBLIC_YOLO_MODEL_URL?.trim();
  if (direct) return direct;
  const workerBase = process.env.NEXT_PUBLIC_RL_WORKER_URL?.trim();
  if (workerBase) return `${workerBase.replace(/\/+$/, '')}/v1/models/dental-yolo.onnx`;
  return BUNDLED_RL_YOLO_URL;
}

async function fetchModelBytes(
  options: { modelFile?: File | null; modelUrl?: string | null }
): Promise<{ bytes: Uint8Array; source: 'local-file' | 'r2-worker' | 'cache'; key: string; modelId: string } | null> {
  if (options.modelFile) {
    const buffer = await options.modelFile.arrayBuffer();
    return {
      bytes: new Uint8Array(buffer),
      source: 'local-file',
      key: `file:${options.modelFile.name}:${options.modelFile.size}`,
      modelId: options.modelFile.name.replace(/\.onnx$/i, ''),
    };
  }

  const url = options.modelUrl ?? getDefaultYoloModelUrl();
  if (!url) return null;

  const cache = typeof caches !== 'undefined' ? await caches.open(MODEL_CACHE_NAME).catch(() => null) : null;
  if (cache) {
    const hit = await cache.match(url);
    if (hit && hit.ok) {
      const buf = await hit.arrayBuffer();
      if (buf.byteLength > 0) {
        return {
          bytes: new Uint8Array(buf),
          source: 'cache',
          key: url,
          modelId: url.split('/').pop()?.replace(/\.onnx$/i, '') || 'dental-yolo-r2',
        };
      }
    }
  }

  try {
    const res = await fetch(url, { mode: 'cors' });
    if (!res.ok) return null;
    const buf = await res.arrayBuffer();
    if (buf.byteLength < 64) return null;
    if (cache) {
      await cache
        .put(url, new Response(buf.slice(0), { headers: { 'Content-Type': 'application/octet-stream' } }))
        .catch(() => {});
    }
    return {
      bytes: new Uint8Array(buf),
      source: 'r2-worker',
      key: url,
      modelId: url.split('/').pop()?.replace(/\.onnx$/i, '') || 'dental-yolo-r2',
    };
  } catch {
    return null;
  }
}

let cachedOrtModule: typeof import('onnxruntime-web') | null = null;

export async function loadBrowserOrt(): Promise<typeof import('onnxruntime-web')> {
  if (cachedOrtModule) return cachedOrtModule;
  if (typeof window !== 'undefined') {
    const runtimePath = '/ort/1.30.0/ort.webgpu.bundle.min.mjs';
    const ort = (await import(/* webpackIgnore: true */ runtimePath)) as typeof import('onnxruntime-web');
    ort.env.wasm.wasmPaths = new URL('/ort/1.30.0/', window.location.origin).href;
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.proxy = false;
    cachedOrtModule = ort;
    return ort;
  }
  const ort = await import('onnxruntime-web');
  ort.env.wasm.numThreads = 1;
  cachedOrtModule = ort;
  return ort;
}

async function getOrCreateOnnxSession(
  bytes: Uint8Array,
  key: string
): Promise<CachedSession> {
  if (activeSession && activeSession.key === key) {
    return activeSession;
  }

  const ort = await loadBrowserOrt();
  const session = await ort.InferenceSession.create(bytes, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
  });
  const engine: 'onnx-webgpu' | 'onnx-wasm' = 'onnx-wasm';

  const inputName = session.inputNames[0] || 'images';
  activeSession = { key, engine, session, inputName, inputSize: 640 };
  return activeSession;
}

/**
 * Lightweight deterministic visual region pre-screening fallback used ONLY when no `.onnx`
 * model file is loaded yet, so the Rp0 pipeline and Reinforcement Learning data capture work
 * end-to-end immediately while transparently signaling that ONNX weights are not yet loaded.
 */
export function heuristicDentalPreScreen(
  rgba: Uint8ClampedArray | Uint8Array,
  width: number,
  height: number
): DentalYoloDetection[] {
  if (width < 32 || height < 32) return [];
  // Grid scan (8x8 cells) to flag localized dark discoloration/cavitation candidates on ivory tooth regions
  const grid = 8;
  const cellW = Math.floor(width / grid);
  const cellH = Math.floor(height / grid);
  const detections: DentalYoloDetection[] = [];

  for (let gy = 1; gy < grid - 1; gy++) {
    for (let gx = 1; gx < grid - 1; gx++) {
      let darkSpots = 0;
      let brightEnamel = 0;
      let inflamedRed = 0;
      let total = 0;

      for (let y = gy * cellH; y < (gy + 1) * cellH; y += 2) {
        for (let x = gx * cellW; x < (gx + 1) * cellW; x += 2) {
          const i = (y * width + x) * 4;
          const r = rgba[i];
          const g = rgba[i + 1];
          const b = rgba[i + 2];
          const luma = 0.299 * r + 0.587 * g + 0.114 * b;
          total++;
          if (luma > 165 && Math.abs(r - g) < 28) brightEnamel++;
          if (luma < 70 && r >= b) darkSpots++;
          if (r > 155 && r > g * 1.45 && r > b * 1.45) inflamedRed++;
        }
      }

      if (total === 0) continue;
      const enamelRatio = brightEnamel / total;
      const darkRatio = darkSpots / total;
      const redRatio = inflamedRed / total;

      const x1 = gx / grid;
      const y1 = gy / grid;
      const x2 = (gx + 1) / grid;
      const y2 = (gy + 1) / grid;

      if (enamelRatio > 0.2 && darkRatio > 0.12 && darkRatio < 0.65) {
        const spec = DENTAL_YOLO_CLASSES[0]; // caries candidate
        detections.push({
          id: `heur_caries_${gx}_${gy}`,
          classId: spec.id,
          className: spec.name,
          labelId: `${spec.labelId} (Pra-skrining Lokal)`,
          icd10Candidate: spec.icd10Candidate,
          color: spec.color,
          confidence: Number(clamp(0.32 + darkRatio * 0.6, 0.3, 0.72).toFixed(4)),
          bbox: { xmin: Math.round(x1 * 1000), ymin: Math.round(y1 * 1000), xmax: Math.round(x2 * 1000), ymax: Math.round(y2 * 1000) },
          yolo: { cx: Number(((x1 + x2) / 2).toFixed(6)), cy: Number(((y1 + y2) / 2).toFixed(6)), w: Number((x2 - x1).toFixed(6)), h: Number((y2 - y1).toFixed(6)) },
          reviewRequired: true,
        });
      } else if (redRatio > 0.42 && enamelRatio > 0.08) {
        const spec = DENTAL_YOLO_CLASSES[2]; // gingivitis candidate
        detections.push({
          id: `heur_gingiva_${gx}_${gy}`,
          classId: spec.id,
          className: spec.name,
          labelId: `${spec.labelId} (Pra-skrining Lokal)`,
          icd10Candidate: spec.icd10Candidate,
          color: spec.color,
          confidence: Number(clamp(0.3 + redRatio * 0.45, 0.3, 0.68).toFixed(4)),
          bbox: { xmin: Math.round(x1 * 1000), ymin: Math.round(y1 * 1000), xmax: Math.round(x2 * 1000), ymax: Math.round(y2 * 1000) },
          yolo: { cx: Number(((x1 + x2) / 2).toFixed(6)), cy: Number(((y1 + y2) / 2).toFixed(6)), w: Number((x2 - x1).toFixed(6)), h: Number((y2 - y1).toFixed(6)) },
          reviewRequired: true,
        });
      }
    }
  }

  return nonMaxSuppression(detections, 0.4, 6);
}

/**
 * Runs on-device YOLO detection via ONNX Runtime Web in the browser.
 * Automatically uses a provided local `.onnx` file or Cloudflare R2 hosted `.onnx` model,
 * or falls back gracefully to deterministic local pre-screening if no `.onnx` weights are present yet.
 */
export async function runLocalYoloDentalDetection(
  source: File | string,
  options: {
    modelFile?: File | null;
    modelUrl?: string | null;
    confidenceThreshold?: number;
    iouThreshold?: number;
    inputSize?: number;
  } = {}
): Promise<LocalYoloRunResult> {
  const start = performance.now();
  const targetUrl = options.modelFile ? null : (options.modelUrl ?? getDefaultYoloModelUrl());
  const defaultDim = targetUrl?.includes('dental-yolo-tiny-rl') ? 256 : 640;
  const inputSize = options.inputSize ?? defaultDim;

  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const isFile = typeof source !== 'string';
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    const el = new Image();
    el.crossOrigin = 'anonymous';
    el.onload = () => {
      if (isFile) URL.revokeObjectURL(url);
      resolve(el);
    };
    el.onerror = () => {
      if (isFile) URL.revokeObjectURL(url);
      reject(new Error('Gagal memuat gambar untuk deteksi YOLO ONNX.'));
    };
    el.src = url;
  });

  const origWidth = img.naturalWidth || img.width;
  const origHeight = img.naturalHeight || img.height;
  const meta = computeLetterboxMeta(origWidth, origHeight, inputSize);

  const canvas = document.createElement('canvas');
  canvas.width = inputSize;
  canvas.height = inputSize;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D tidak tersedia untuk preprocessing YOLO.');

  // Standard YOLO letterbox gray background (114, 114, 114)
  ctx.fillStyle = 'rgb(114,114,114)';
  ctx.fillRect(0, 0, inputSize, inputSize);
  ctx.drawImage(img, meta.padX, meta.padY, meta.resizedWidth, meta.resizedHeight);
  const letterboxData = ctx.getImageData(0, 0, inputSize, inputSize).data;

  const loadedModel = await fetchModelBytes({ modelFile: options.modelFile, modelUrl: options.modelUrl });

  if (loadedModel) {
    const ort = await loadBrowserOrt();
    const cached = await getOrCreateOnnxSession(loadedModel.bytes, loadedModel.key);
    const inputTensor = new ort.Tensor('float32', rgbaToChwFloat32(letterboxData, inputSize), [1, 3, inputSize, inputSize]);
    const outputs = await cached.session.run({ [cached.inputName]: inputTensor });
    const firstOutput = outputs[cached.session.outputNames[0]];
    const rawData = firstOutput.data as Float32Array;
    const dims = firstOutput.dims as readonly number[];

    const detections = decodeYoloTensor(rawData, dims, meta, {
      confidenceThreshold: options.confidenceThreshold ?? 0.35,
      iouThreshold: options.iouThreshold ?? 0.45,
    });

    const classMaxScores = new Array<number>(DENTAL_YOLO_CLASSES.length).fill(0);
    if (dims.length === 3 && dims[1] === 4 + DENTAL_YOLO_CLASSES.length) {
      const anchors = dims[2];
      for (let c = 0; c < DENTAL_YOLO_CLASSES.length; c++) {
        let m = 0;
        for (let a = 0; a < anchors; a++) {
          const v = rawData[(4 + c) * anchors + a];
          if (v > m) m = v;
        }
        classMaxScores[c] = Number(m.toFixed(4));
      }
    } else {
      for (const d of detections) {
        if (d.classId >= 0 && d.classId < classMaxScores.length) {
          classMaxScores[d.classId] = Math.max(classMaxScores[d.classId], d.confidence);
        }
      }
    }

    return {
      engine: cached.engine,
      modelId: loadedModel.modelId.replace(/\.onnx(\.bin)?$/i, ''),
      modelVersion: 'rl-ppo-onnx-v1',
      modelSource: loadedModel.source,
      inputSize,
      inferenceMs: Math.round(performance.now() - start),
      imageWidth: origWidth,
      imageHeight: origHeight,
      detections,
      classMaxScores,
      yoloLabelTxt: toYoloTxtLines(detections),
      notice: `Deteksi neural network terlatih RL dijalankan 100% lokal via ONNX Runtime Web (${cached.engine === 'onnx-webgpu' ? 'WebGPU' : 'WASM'}) — biaya Rp0.`,
    };
  }

  // Fallback when no .onnx weights have been uploaded to R2 or picked locally yet
  const origCanvas = document.createElement('canvas');
  const maxDim = 512;
  const sc = Math.min(1, maxDim / Math.max(origWidth, origHeight, 1));
  origCanvas.width = Math.max(32, Math.round(origWidth * sc));
  origCanvas.height = Math.max(32, Math.round(origHeight * sc));
  const origCtx = origCanvas.getContext('2d', { willReadFrequently: true });
  origCtx?.drawImage(img, 0, 0, origCanvas.width, origCanvas.height);
  const origRgba = origCtx?.getImageData(0, 0, origCanvas.width, origCanvas.height).data ?? new Uint8ClampedArray();

  const detections = heuristicDentalPreScreen(origRgba, origCanvas.width, origCanvas.height);
  return {
    engine: 'local-heuristic-fallback',
    modelId: 'local-dental-prescreen',
    modelVersion: 'heuristic-v1',
    modelSource: 'heuristic-fallback',
    inputSize,
    inferenceMs: Math.round(performance.now() - start),
    imageWidth: origWidth,
    imageHeight: origHeight,
    detections,
    yoloLabelTxt: toYoloTxtLines(detections),
    notice:
      'File model YOLO .onnx belum dimuat (unggah dental-yolo.onnx ke Cloudflare R2 atau pilih file .onnx lokal). Menampilkan pra-skrining visual lokal Rp0 + siap disimpan untuk Reinforcement Learning.',
  };
}
