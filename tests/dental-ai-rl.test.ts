import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  neonSql: vi.fn(),
}));

vi.mock('../src/lib/firebase-admin', () => ({
  adminAuth: { verifyIdToken: mocks.verify },
}));

vi.mock('@neondatabase/serverless', () => ({
  neon: () => mocks.neonSql,
}));

import { computeImageQualityFromRgba } from '../src/lib/dental-ai/opencv-quality';
import { build24DimRlState } from '../src/lib/dental-ai/rl-ensemble';
import {
  buildLocalExplanationMarkdown,
  runLocalAnthropometryAnalysis,
  runLocalConsultationReply,
} from '../src/lib/dental-ai/local-assistant';
import {
  computeLetterboxMeta,
  decodeYoloTensor,
  nonMaxSuppression,
  rgbaToChwFloat32,
  toYoloTxtLines,
  DENTAL_YOLO_CLASSES,
} from '../src/lib/dental-ai/yolo-onnx';
import {
  assignPatientTrainingSplit,
  buildYoloDataYaml,
  computeReinforcementReward,
  statusFromFeedback,
} from '../src/server/neon-rl';
import * as analyzeRoute from '../app/api/gemini/analyze/route';
import * as consultationRoute from '../app/api/gemini/consultation/route';
import * as rlStatusRoute from '../app/api/rl/status/route';
import * as rlDetectionsRoute from '../app/api/rl/detections/route';
import * as rlFeedbackRoute from '../app/api/rl/feedback/route';
import * as rlExportRoute from '../app/api/rl/export/route';
import rlWorker from '../workers/rl-storage-worker/src/index';

function apiReq(path: string, token?: string, method = 'GET', body?: unknown) {
  return new NextRequest(`http://localhost/api/${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

beforeEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  mocks.neonSql.mockReset();
  mocks.verify.mockImplementation(async (token: string) => ({
    uid: token,
    role: token === 'admin' ? 'admin' : token === 'doctor' ? 'doctor' : 'patient',
    email: `${token}@example.test`,
  }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('OpenCV.js / RGBA on-device dental quality gate (Rp0)', () => {
  it('passes a sharp, well-lit oral-colored synthetic frame', () => {
    const w = 320;
    const h = 320;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        // High-frequency tooth-enamel / pink mucosa checkerboard pattern for sharpness & oral hue
        const tooth = ((x >> 2) + (y >> 2)) % 2 === 0;
        rgba[i] = tooth ? 210 : 180;
        rgba[i + 1] = tooth ? 200 : 95;
        rgba[i + 2] = tooth ? 175 : 105;
        rgba[i + 3] = 255;
      }
    }
    const metrics = computeImageQualityFromRgba(rgba, w, h);
    expect(metrics.passed).toBe(true);
    expect(metrics.sharpnessScore).toBeGreaterThan(80);
    expect(metrics.oralColorScore).toBeGreaterThan(0.5);
    expect(metrics.overallScore).toBeGreaterThanOrEqual(70);
  });

  it('rejects blurry, dark, and low-resolution images with actionable issues', () => {
    const w = 320;
    const h = 320;
    const darkFlat = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < darkFlat.length; i += 4) {
      darkFlat[i] = 20;
      darkFlat[i + 1] = 20;
      darkFlat[i + 2] = 20;
      darkFlat[i + 3] = 255;
    }
    const metrics = computeImageQualityFromRgba(darkFlat, w, h);
    expect(metrics.passed).toBe(false);
    expect(metrics.sharpnessScore).toBe(0);
    expect(metrics.issues.length).toBeGreaterThanOrEqual(2);
  });
});

describe('ONNX Runtime Web + YOLO dental detector math (Rp0)', () => {
  it('computes letterbox transform and CHW Float32 normalization accurately', () => {
    const meta = computeLetterboxMeta(1280, 640, 640);
    expect(meta.scale).toBeCloseTo(0.5);
    expect(meta.resizedWidth).toBe(640);
    expect(meta.resizedHeight).toBe(320);
    expect(meta.padX).toBe(0);
    expect(meta.padY).toBe(160);

    const rgba = new Uint8ClampedArray([255, 128, 0, 255, 0, 255, 128, 255, 0, 0, 0, 255, 255, 255, 255, 255]);
    const chw = rgbaToChwFloat32(rgba, 2);
    expect(chw.length).toBe(12);
    expect(chw[0]).toBeCloseTo(1); // R pixel 0
    expect(chw[4]).toBeCloseTo(128 / 255); // G pixel 0
    expect(chw[8]).toBeCloseTo(0); // B pixel 0
  });

  it('decodes YOLOv8/v11 [1, 4+C, N] tensor, applies NMS, and exports YOLO txt lines', () => {
    const meta = computeLetterboxMeta(640, 640, 640);
    const numClasses = DENTAL_YOLO_CLASSES.length;
    const channels = 4 + numClasses;
    const anchors = 3;
    const tensor = new Float32Array(channels * anchors);

    // Anchor 0: caries (class 0) centered at (320, 320), size (100, 100), score 0.88
    tensor[0 * anchors + 0] = 320;
    tensor[1 * anchors + 0] = 320;
    tensor[2 * anchors + 0] = 100;
    tensor[3 * anchors + 0] = 100;
    tensor[(4 + 0) * anchors + 0] = 0.88;

    // Anchor 1: overlapping caries box (should be suppressed by NMS)
    tensor[0 * anchors + 1] = 325;
    tensor[1 * anchors + 1] = 322;
    tensor[2 * anchors + 1] = 100;
    tensor[3 * anchors + 1] = 100;
    tensor[(4 + 0) * anchors + 1] = 0.65;

    // Anchor 2: calculus (class 1) separate location, score 0.72
    tensor[0 * anchors + 2] = 120;
    tensor[1 * anchors + 2] = 500;
    tensor[2 * anchors + 2] = 80;
    tensor[3 * anchors + 2] = 60;
    tensor[(4 + 1) * anchors + 2] = 0.72;

    const dets = decodeYoloTensor(tensor, [1, channels, anchors], meta, {
      confidenceThreshold: 0.3,
      iouThreshold: 0.45,
    });

    expect(dets).toHaveLength(2);
    expect(dets[0].className).toBe('caries');
    expect(dets[0].confidence).toBeCloseTo(0.88, 2);
    expect(dets[1].className).toBe('calculus');

    const txt = toYoloTxtLines(dets);
    expect(txt.split('\n')).toHaveLength(2);
    expect(txt).toContain('0 0.500000 0.500000');
  });

  it('decodes end-to-end NMS [1, D, 6] YOLO export tensors', () => {
    const meta = computeLetterboxMeta(640, 640, 640);
    const data = new Float32Array([
      100, 100, 200, 200, 0.91, 2, // gingivitis
      10, 10, 20, 20, 0.1, 0, // below threshold
    ]);
    const dets = decodeYoloTensor(data, [1, 2, 6], meta, { confidenceThreshold: 0.25 });
    expect(dets).toHaveLength(1);
    expect(dets[0].className).toBe('gingivitis');
    expect(nonMaxSuppression(dets)).toHaveLength(1);
  });
});

describe('Agnes AI analyze & consultation APIs', () => {
  it('calls Agnes AI with model fallback when AGNES_API_KEY is configured', async () => {
    vi.stubEnv('AGNES_API_KEY', 'test-agnes-key-12345');
    vi.stubEnv('AGNES_MODEL', 'agnes-2.5-flash');

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('rate limited', { status: 429 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Dugaan karies enamel awal — periksa ke dokter gigi.' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );
    vi.stubGlobal('fetch', fetchMock);

    const res = await analyzeRoute.POST(
      apiReq('gemini/analyze', 'patient-a', 'POST', {
        prompt: 'Jelaskan temuan gigi',
        localDetections: [{ className: 'caries', confidence: 0.85 }],
        qualityMetrics: { overallScore: 88, passed: true },
        preferredProvider: 'agnes',
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.provider).toBe('agnes-ai');
    expect(body.model).toBe('agnes-3.0-flash');
    expect(body.review_required).toBe(true);
    expect(body.result).toContain('karies');
  });

  it('handles multi-turn consultation via Agnes AI', async () => {
    vi.stubEnv('AGNES_API_KEY', 'test-agnes-key-12345');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Apakah nyeri muncul spontan di malam hari?' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    const res = await consultationRoute.POST(
      apiReq('gemini/consultation', 'patient-a', 'POST', {
        history: [{ role: 'user', text: 'Gigi saya ngilu saat minum es' }],
        message: 'Sudah 3 hari terakhir',
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.provider).toBe('agnes-ai');
    expect(body.result).toContain('nyeri');
  });
});

describe('Cloudflare Workers + R2 RL Storage Worker', () => {
  function makeMockEnv() {
    const store = new Map<string, { value: Uint8Array | string; contentType?: string }>();
    const env = {
      WORKER_API_TOKEN: 'super-secret-rl-worker-token-2026',
      ALLOWED_ORIGIN: '*',
      DENTAL_RL_BUCKET: {
        async put(
          key: string,
          value: ArrayBuffer | Uint8Array | string,
          opts?: { httpMetadata?: { contentType?: string } }
        ) {
          const normalized = value instanceof ArrayBuffer ? new Uint8Array(value) : value;
          store.set(key, { value: normalized, contentType: opts?.httpMetadata?.contentType });
        },
        async get(key: string) {
          const entry = store.get(key);
          if (!entry) return null;
          const bytes =
            typeof entry.value === 'string' ? new TextEncoder().encode(entry.value) : entry.value;
          return {
            body: new ReadableStream({
              start(controller) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
            httpMetadata: { contentType: entry.contentType },
            size: bytes.byteLength,
          };
        },
      },
    };
    return { env, store };
  }

  it('serves health, uploads dental images + YOLO labels, syncs RLHF records, and hosts ONNX models', async () => {
    const { env, store } = makeMockEnv();

    const health = await rlWorker.fetch(new Request('https://rl.example.workers.dev/health'), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, r2_bound: true });

    // Unauthorized upload rejected
    const unauth = await rlWorker.fetch(
      new Request('https://rl.example.workers.dev/v1/detections/upload', { method: 'POST', body: '{}' }),
      env
    );
    expect(unauth.status).toBe(401);

    // Authorized upload stores image + raw YOLO txt
    const upload = await rlWorker.fetch(
      new Request('https://rl.example.workers.dev/v1/detections/upload', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.WORKER_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          detection_id: 'rld_test1234',
          image_base64: Buffer.from('synthetic-jpeg-bytes').toString('base64'),
          mime_type: 'image/jpeg',
          training_split: 'train',
          raw_yolo_txt: '0 0.500000 0.500000 0.200000 0.200000',
        }),
      }),
      env
    );
    expect(upload.status).toBe(200);
    const upBody = (await upload.json()) as { r2_key: string; sha256: string };
    expect(upBody.r2_key).toBe('images/train/rld_test1234.jpg');
    expect(store.has('labels/raw/train/rld_test1234.txt')).toBe(true);

    // Sync verified YOLO + RLHF labels
    const syncRes = await rlWorker.fetch(
      new Request('https://rl.example.workers.dev/v1/labels/sync', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.WORKER_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          detection_id: 'rld_test1234',
          training_split: 'train',
          yolo_label_txt: '0 0.510000 0.510000 0.190000 0.190000',
          rlhf_payload: { reward: 1.0 },
        }),
      }),
      env
    );
    expect(syncRes.status).toBe(200);
    expect(store.has('labels/train/rld_test1234.txt')).toBe(true);
    expect(store.has('rlhf/train/rld_test1234.json')).toBe(true);

    // Public ONNX model delivery from R2 with immutable cache
    await env.DENTAL_RL_BUCKET.put('models/dental-yolo.onnx', new Uint8Array([1, 2, 3, 4]));
    const modelRes = await rlWorker.fetch(
      new Request('https://rl.example.workers.dev/v1/models/dental-yolo.onnx'),
      env
    );
    expect(modelRes.status).toBe(200);
    expect(modelRes.headers.get('Cache-Control')).toContain('immutable');
  });
});

describe('Neon + R2 Reinforcement Learning API routes', () => {
  it('assigns deterministic patient splits and role-weighted rewards', () => {
    const s1 = assignPatientTrainingSplit('patient-001');
    const s2 = assignPatientTrainingSplit('patient-001');
    expect(s1).toBe(s2);
    expect(['train', 'val', 'holdout']).toContain(s1);
    expect(computeReinforcementReward('approve', 'doctor')).toBe(1.0);
    expect(computeReinforcementReward('approve', 'patient')).toBe(0.7);
    expect(computeReinforcementReward('false_positive', 'doctor')).toBe(-1.0);
    expect(statusFromFeedback('correct_boxes')).toBe('corrected');
    expect(buildYoloDataYaml()).toContain('0: caries');
  });

  it('requires auth on RL routes and enforces RBAC on export', async () => {
    expect((await rlStatusRoute.GET(apiReq('rl/status'))).status).toBe(401);
    expect((await rlDetectionsRoute.POST(apiReq('rl/detections', undefined, 'POST', {}))).status).toBe(401);
    expect((await rlFeedbackRoute.POST(apiReq('rl/feedback', undefined, 'POST', {}))).status).toBe(401);
    expect((await rlExportRoute.GET(apiReq('rl/export', 'patient-a'))).status).toBe(403);
  });

  it('saves detection to Neon + Cloudflare R2 Worker, records reward feedback, and exports RL dataset', async () => {
    vi.stubEnv('NEON_DATABASE_URL', 'postgresql://user:pass@ep-test.neon.tech/neondb?sslmode=require');
    vi.stubEnv('RL_WORKER_URL', 'https://rl.example.workers.dev');
    vi.stubEnv('RL_WORKER_API_TOKEN', 'super-secret-rl-worker-token-2026');

    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async (url: string) => {
        if (url.endsWith('/v1/detections/upload')) {
          return new Response(
            JSON.stringify({ r2_key: 'images/train/rld_mock.jpg', sha256: 'a'.repeat(64), bytes: 120 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/v1/labels/sync')) {
          return new Response(
            JSON.stringify({ yolo_label_key: 'labels/train/rld_mock.txt', rlhf_record_key: 'rlhf/train/rld_mock.json' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (url.endsWith('/v1/exports/upload')) {
          return new Response(
            JSON.stringify({ manifest_key: 'exports/rlb_1/manifest.jsonl', data_yaml_key: 'exports/rlb_1/data.yaml' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ ok: true, r2_bound: true }), { status: 200 });
      })
    );

    const savedRow = {
      id: 'rld_mock1234',
      user_id: 'patient-a',
      patient_id: null,
      screening_id: null,
      context: 'ADULT',
      image_r2_key: 'images/train/rld_mock.jpg',
      image_sha256: 'a'.repeat(64),
      image_mime_type: 'image/jpeg',
      image_width: 640,
      image_height: 480,
      quality_metrics: { passed: true, overallScore: 90 },
      ai_provider: 'onnx-wasm',
      model_id: 'dental-yolo',
      model_version: 'onnx-yolo-web-v1',
      raw_detections: [{ classId: 0, className: 'caries', confidence: 0.82, yolo: { cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 } }],
      ai_summary: {},
      symptoms_snapshot: null,
      status: 'pending_feedback',
      reward_score: null,
      training_split: 'train',
      consent_for_rl: true,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    // Mock Neon SQL responses for schema init + insert + select + feedback + export
    mocks.neonSql.mockImplementation(async (strings: TemplateStringsArray) => {
      const sqlText = strings.join(' ');
      if (sqlText.includes('INSERT INTO rl_detections')) return [savedRow];
      if (sqlText.includes('SELECT * FROM rl_detections WHERE id =')) return [savedRow];
      if (sqlText.includes('INSERT INTO rl_feedback')) return [{ id: 'rlf_mock1' }];
      if (sqlText.includes('FROM rl_detections d')) {
        return [{ ...savedRow, status: 'confirmed', reward_score: 1.0, corrected_boxes: null, corrected_icd10: ['K02.9'] }];
      }
      if (sqlText.includes('COUNT(*)::int AS total')) return [{ total: 1, pending: 0, confirmed: 1, corrected: 0, rejected: 0 }];
      return [];
    });

    // 1. Save detection
    const createRes = await rlDetectionsRoute.POST(
      apiReq('rl/detections', 'patient-a', 'POST', {
        context: 'ADULT',
        imageBase64: Buffer.from('fake-jpeg').toString('base64'),
        imageMimeType: 'image/jpeg',
        imageWidth: 640,
        imageHeight: 480,
        qualityMetrics: { passed: true, overallScore: 90 },
        aiProvider: 'onnx-wasm',
        modelId: 'dental-yolo',
        modelVersion: 'onnx-yolo-web-v1',
        rawDetections: [{ classId: 0, className: 'caries', confidence: 0.82, yolo: { cx: 0.5, cy: 0.5, w: 0.2, h: 0.2 } }],
        consentForRl: true,
      })
    );
    expect(createRes.status).toBe(200);
    const created = await createRes.json();
    expect(created.storage).toEqual({ neon_db: 'STORED', cloudflare_r2_worker: 'STORED' });

    // 2. Doctor gives reinforcement feedback
    const fbRes = await rlFeedbackRoute.POST(
      apiReq('rl/feedback', 'doctor', 'POST', {
        detectionId: 'rld_mock1234',
        feedbackType: 'approve',
        correctedIcd10: ['K02.9'],
      })
    );
    expect(fbRes.status).toBe(200);
    const fb = await fbRes.json();
    expect(fb.reward_score).toBe(1.0);
    expect(fb.storage.cloudflare_r2_worker).toBe('SYNCED');

    // 3. Doctor exports RLHF JSONL dataset
    const expRes = await rlExportRoute.GET(apiReq('rl/export?format=rlhf-jsonl', 'doctor'));
    expect(expRes.status).toBe(200);
    const exp = await expRes.json();
    expect(exp.stats.total).toBe(1);
    expect(exp.r2_manifest_key).toBe('exports/rlb_1/manifest.jsonl');
  });

  it('supports legacy { messages, currentMessage } consultation contract and zero-config local RL fallback', async () => {
    vi.stubEnv('AGNES_API_KEY', 'test-agnes-key-legacy');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            choices: [{ message: { content: 'Silakan periksakan gigi geraham Anda ke dokter gigi.' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
    );

    const legacyRes = await consultationRoute.POST(
      apiReq('gemini/consultation', 'patient-a', 'POST', {
        messages: [{ role: 'model', text: 'Halo!' }],
        currentMessage: { text: 'Geraham saya berlubang kecil' },
      })
    );
    expect(legacyRes.status).toBe(200);
    const legacyBody = await legacyRes.json();
    expect(legacyBody.text).toContain('dokter gigi');
    expect(legacyBody.result).toBe(legacyBody.text);

    // Without NEON_DATABASE_URL, RL detection & feedback succeed cleanly via local ledger fallback
    vi.unstubAllEnvs();
    const localSave = await rlDetectionsRoute.POST(
      apiReq('rl/detections', 'patient-a', 'POST', {
        context: 'ADULT',
        qualityMetrics: { passed: true, overallScore: 86 },
        aiProvider: 'onnx-wasm',
        modelId: 'dental-yolo-tiny-rl',
        modelVersion: 'rl-ppo-onnx-v1',
        rawDetections: [],
        consentForRl: true,
      })
    );
    expect(localSave.status).toBe(200);
    const localData = await localSave.json();
    expect(localData.storage.neon_db).toBe('LOCAL_LEDGER_STORED');

    const localFb = await rlFeedbackRoute.POST(
      apiReq('rl/feedback', 'patient-a', 'POST', {
        detectionId: localData.detection_id,
        feedbackType: 'approve',
      })
    );
    expect(localFb.status).toBe(200);
    expect((await localFb.json()).reward_score).toBe(0.7);
  });

  it('verifies all 4 trained ONNX + RL artifacts, SHA-256 hashes, and RL metric gains', async () => {
    const modelDir = path.join(process.cwd(), 'public', 'dental-rl-models');
    const manifest = JSON.parse(await readFile(path.join(modelDir, 'manifest.json'), 'utf8'));

    for (const key of ['dental_yolo_tiny_rl', 'oral_classifier_7c_rl', 'quality_gate_mlp', 'rl_ppo_policy'] as const) {
      const entry = manifest.models[key];
      const bytes = await readFile(path.join(modelDir, entry.filename));
      const sha = createHash('sha256').update(bytes).digest('hex');
      expect(bytes.byteLength).toBe(entry.bytes);
      expect(sha).toBe(entry.sha256);
    }

    expect(manifest.models.dental_yolo_tiny_rl.metrics_post_rl.f1).toBeGreaterThan(
      manifest.models.dental_yolo_tiny_rl.metrics_pre_rl.f1
    );
    expect(manifest.models.oral_classifier_7c_rl.metrics_post_rl.accuracy).toBeGreaterThan(
      manifest.models.oral_classifier_7c_rl.metrics_pre_rl.accuracy
    );
    expect(manifest.models.rl_ppo_policy.metrics_post_rl.mean_reward).toBeGreaterThan(
      manifest.models.rl_ppo_policy.metrics_pre_rl.mean_reward
    );

    const stateVec = build24DimRlState({
      quality: {
        engine: 'canvas-fallback',
        width: 256,
        height: 256,
        sharpnessScore: 120,
        brightnessMean: 140,
        contrastStdDev: 42,
        glareRatio: 0.02,
        oralColorScore: 0.65,
        overallScore: 90,
        passed: true,
        issues: [],
        recommendations: [],
      },
      yoloClassMaxScores: [0.85, 0.1, 0.05, 0.02, 0.01, 0.02, 0.01, 0.01, 0.01, 0.2],
      classifierProbs: [0.02, 0.9, 0.02, 0.01, 0.01, 0.01, 0.03],
      symptomUrgent: true,
    });
    expect(stateVec).toHaveLength(24);
    expect(Array.from(stateVec).every(Number.isFinite)).toBe(true);

    // Verify 100% zero-API-key local explanation & consultation assistant
    const md = buildLocalExplanationMarkdown({
      context: 'ADULT',
      patientName: 'Budi',
      patientAge: '29',
      symptomsText: 'gigi geraham ngilu saat dingin',
      quality: {
        engine: 'canvas-fallback',
        width: 256,
        height: 256,
        sharpnessScore: 120,
        brightnessMean: 140,
        contrastStdDev: 42,
        glareRatio: 0.02,
        oralColorScore: 0.65,
        overallScore: 90,
        passed: true,
        issues: [],
        recommendations: [],
      },
      yolo: {
        engine: 'onnx-wasm',
        modelId: 'dental-yolo-tiny-rl',
        modelVersion: 'rl-ppo-onnx-v1',
        modelSource: 'r2-worker',
        inputSize: 256,
        inferenceMs: 11,
        imageWidth: 256,
        imageHeight: 256,
        detections: [],
        yoloLabelTxt: '',
        notice: 'lokal',
      },
      ensemble: null,
    });
    expect(md).toContain('Rp0');

    const reply = await runLocalConsultationReply({
      message: 'Gigi saya ngilu sekali saat minum es',
      turnCount: 1,
    });
    expect(reply).toContain('K02.9');

    const anthro = await runLocalAnthropometryAnalysis({
      sessionType: 'posture',
      sources: [],
      patientData: {
        name: 'Budi',
        age: '30',
        height: '170',
        weight: '85',
        bloodPressureSystolic: '148',
        bloodPressureDiastolic: '92',
      },
    });
    expect(anthro.json_output.status).toBe('success');
    expect((anthro.json_output.nutrition_metrics as { imt: number }).imt).toBeCloseTo(29.4, 1);
    expect(anthro.markdown_report).toContain('29.4 kg/m²');

    // Verify Vercel serverless /tmp fallback works without EROFS
    vi.stubEnv('VERCEL', '1');
    const vercelSave = await rlDetectionsRoute.POST(
      apiReq('rl/detections', 'patient-a', 'POST', {
        context: 'ADULT',
        qualityMetrics: { passed: true, overallScore: 88 },
        aiProvider: 'onnx-wasm',
        modelId: 'dental-yolo-tiny-rl',
        modelVersion: 'rl-ppo-onnx-v1',
        rawDetections: [],
        consentForRl: true,
      })
    );
    expect(vercelSave.status).toBe(200);
  });
});
