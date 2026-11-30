/**
 * Multi-Model ONNX + Reinforcement Learning (PPO Policy) Ensemble Runner for Browser (Rp0)
 * Coordinates all 4 trained ONNX models in-device via onnxruntime-web:
 *   1. OpenCVQualityGate-MLP (/dental-rl-models/quality-gate-mlp.onnx.bin)
 *   2. DentalYOLO-Tiny-RL    (/dental-rl-models/dental-yolo-tiny-rl.onnx.bin)
 *   3. OralClassifier-7c-RL  (/dental-rl-models/oral-classifier-7c-rl.onnx.bin)
 *   4. DentalRL-PPO-Policy   (/dental-rl-models/rl-ppo-policy.onnx.bin)
 */

import type { DentalQualityMetrics } from './opencv-quality';
import { rgbaToChwFloat32 } from './yolo-onnx';

export const ORAL_CLASSIFIER_LABELS = [
  'Calculus (Karang Gigi)',
  'Caries (Karies Gigi)',
  'Gingivitis (Radang Gusi)',
  'Hypodontia / Sisa Akar / Gigi Hilang',
  'Mouth Ulcer (Sariawan)',
  'Tooth Discoloration (Perubahan Warna)',
  'Healthy / Tampak Normal',
] as const;

export const QUALITY_GATE_LABELS = [
  'PASS_SUITABLE',
  'RETAKE_BLUR_OR_DARK',
  'INVALID_NON_ORAL',
] as const;

export const RL_POLICY_ACTIONS = [
  { id: 0, code: 'ACCEPT_CALIBRATED', label: 'Terima Deteksi Terkalibrasi RL' },
  { id: 1, code: 'BOOST_RECALL_SENSITIVITY', label: 'Tingkatkan Sensitivitas Deteksi Dini' },
  { id: 2, code: 'SUPPRESS_FALSE_POSITIVES', label: 'Tekan False Positive (Presisi Ketat)' },
  { id: 3, code: 'ESCALATE_CLINICIAN_REVIEW', label: 'Prioritaskan Tinjauan Dokter Gigi' },
  { id: 4, code: 'REQUEST_PHOTO_RETAKE', label: 'Minta Foto Ulang (Kualitas Belum Memadai)' },
] as const;

export interface RlEnsembleSummary {
  classifierTopClass: string;
  classifierConfidence: number;
  classifierProbs: Record<string, number>;
  qualityGateDecision: string;
  qualityGateConfidence: number;
  rlActionCode: string;
  rlActionLabel: string;
  rlActionConfidence: number;
  rlExpectedReward: number;
  rlThresholdDeltas: number[];
}

const sessionCache = new Map<string, import('onnxruntime-web').InferenceSession>();

async function loadOrtSession(url: string): Promise<import('onnxruntime-web').InferenceSession | null> {
  if (sessionCache.has(url)) return sessionCache.get(url)!;
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (bytes.byteLength < 64) return null;

    const ort = await import('onnxruntime-web');
    ort.env.wasm.wasmPaths = '/ort/1.30.0/';
    ort.env.wasm.numThreads = 1;
    const sess = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'] });
    sessionCache.set(url, sess);
    return sess;
  } catch {
    return null;
  }
}

export function build24DimRlState(params: {
  quality: DentalQualityMetrics;
  yoloClassMaxScores: readonly number[]; // length 10
  classifierProbs: readonly number[]; // length 7
  symptomUrgent: boolean;
}): Float32Array {
  const s = new Float32Array(24);
  const q = params.quality;
  // 8 normalized OpenCV features matching train_and_evaluate_all.py
  s[0] = Math.min(q.sharpnessScore / 250, 2.0);
  s[1] = q.brightnessMean / 255;
  s[2] = Math.min(q.contrastStdDev / 80, 1.5);
  s[3] = q.glareRatio;
  s[4] = q.oralColorScore;
  s[5] = Math.min(q.sharpnessScore / 600, 0.5);
  s[6] = 1.05;
  s[7] = 0.42;

  for (let c = 0; c < 10; c++) {
    s[8 + c] = params.yoloClassMaxScores[c] ?? 0;
  }

  const cp = params.classifierProbs.length === 7 ? params.classifierProbs : [0, 0, 0, 0, 0, 0, 1];
  const diseaseSorted = [...cp.slice(0, 6)].sort((a, b) => b - a);
  s[18] = diseaseSorted[0] ?? 0;
  s[19] = diseaseSorted[1] ?? 0;
  s[20] = diseaseSorted[2] ?? 0;
  s[21] = cp[6] ?? 0;

  let entropy = 0;
  for (const p of cp) {
    const clamped = Math.max(1e-6, Math.min(1, p));
    entropy -= clamped * Math.log(clamped);
  }
  s[22] = entropy / Math.log(7);
  s[23] = params.symptomUrgent ? 1.0 : 0.0;
  return s;
}

export async function runOnDeviceRlEnsemble(params: {
  imageElement: HTMLImageElement;
  quality: DentalQualityMetrics;
  yoloClassMaxScores: readonly number[];
  symptomUrgent?: boolean;
}): Promise<RlEnsembleSummary | null> {
  const [sessQual, sessClf, sessPpo] = await Promise.all([
    loadOrtSession('/dental-rl-models/quality-gate-mlp.onnx.bin'),
    loadOrtSession('/dental-rl-models/oral-classifier-7c-rl.onnx.bin'),
    loadOrtSession('/dental-rl-models/rl-ppo-policy.onnx.bin'),
  ]);

  if (!sessQual || !sessClf || !sessPpo) return null;
  const ort = await import('onnxruntime-web');

  // 1. Run QualityGate-MLP
  const qVec = new Float32Array([
    Math.min(params.quality.sharpnessScore / 250, 2.0),
    params.quality.brightnessMean / 255,
    Math.min(params.quality.contrastStdDev / 80, 1.5),
    params.quality.glareRatio,
    params.quality.oralColorScore,
    Math.min(params.quality.sharpnessScore / 600, 0.5),
    1.05,
    0.42,
  ]);
  const qOut = await sessQual.run({
    [sessQual.inputNames[0]]: new ort.Tensor('float32', qVec, [1, 8]),
  });
  const qProbs = Array.from(qOut[sessQual.outputNames[0]].data as Float32Array);
  let bestQ = 0;
  for (let i = 1; i < qProbs.length; i++) if (qProbs[i] > qProbs[bestQ]) bestQ = i;

  // 2. Run OralClassifier-7c-RL on 128x128 RGB crop
  const cCanvas = document.createElement('canvas');
  cCanvas.width = 128;
  cCanvas.height = 128;
  const cCtx = cCanvas.getContext('2d', { willReadFrequently: true });
  cCtx?.drawImage(params.imageElement, 0, 0, 128, 128);
  const cRgba = cCtx?.getImageData(0, 0, 128, 128).data ?? new Uint8ClampedArray(128 * 128 * 4);
  const cTensor = new ort.Tensor('float32', rgbaToChwFloat32(cRgba, 128), [1, 3, 128, 128]);
  const cOut = await sessClf.run({ [sessClf.inputNames[0]]: cTensor });
  const cProbs = Array.from(cOut[sessClf.outputNames[0]].data as Float32Array);
  let bestC = 0;
  for (let i = 1; i < cProbs.length; i++) if (cProbs[i] > cProbs[bestC]) bestC = i;

  // 3. Run DentalRL-PPO-Policy on 24-dim combined state
  const state24 = build24DimRlState({
    quality: params.quality,
    yoloClassMaxScores: params.yoloClassMaxScores,
    classifierProbs: cProbs,
    symptomUrgent: Boolean(params.symptomUrgent),
  });
  const ppoOut = await sessPpo.run({
    [sessPpo.inputNames[0]]: new ort.Tensor('float32', state24, [1, 24]),
  });
  const actionProbs = Array.from(ppoOut[sessPpo.outputNames[0]].data as Float32Array);
  const stateVal = Number((ppoOut[sessPpo.outputNames[1]].data as Float32Array)[0] ?? 0);
  const threshDeltas = Array.from(ppoOut[sessPpo.outputNames[2]].data as Float32Array);

  let bestA = 0;
  for (let i = 1; i < actionProbs.length; i++) if (actionProbs[i] > actionProbs[bestA]) bestA = i;
  const actionMeta = RL_POLICY_ACTIONS[bestA] ?? RL_POLICY_ACTIONS[0];

  const classifierProbsMap: Record<string, number> = {};
  ORAL_CLASSIFIER_LABELS.forEach((lbl, idx) => {
    classifierProbsMap[lbl] = Number((cProbs[idx] ?? 0).toFixed(4));
  });

  return {
    classifierTopClass: ORAL_CLASSIFIER_LABELS[bestC] ?? 'Unknown',
    classifierConfidence: Number((cProbs[bestC] ?? 0).toFixed(4)),
    classifierProbs: classifierProbsMap,
    qualityGateDecision: QUALITY_GATE_LABELS[bestQ] ?? 'PASS_SUITABLE',
    qualityGateConfidence: Number((qProbs[bestQ] ?? 0).toFixed(4)),
    rlActionCode: actionMeta.code,
    rlActionLabel: actionMeta.label,
    rlActionConfidence: Number((actionProbs[bestA] ?? 0).toFixed(4)),
    rlExpectedReward: Number(stateVal.toFixed(3)),
    rlThresholdDeltas: threshDeltas.map((d) => Number(d.toFixed(4))),
  };
}
