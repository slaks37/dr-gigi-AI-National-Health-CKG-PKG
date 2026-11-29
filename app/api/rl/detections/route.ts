import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { api, ApiError, readJson } from '@/src/server/security';
import {
  assignPatientTrainingSplit,
  boxesToYoloTxt,
  insertRlDetection,
  isNeonRlConfigured,
  listRlDetections,
  type RlBoundingBox,
  type RlDetectionStatus,
} from '@/src/server/neon-rl';
import { isR2WorkerConfigured, uploadDetectionImageToR2 } from '@/src/server/r2-worker-client';

export const dynamic = 'force-dynamic';

const YoloBoxSchema = z.object({
  classId: z.number().int().min(0).max(100),
  className: z.string().min(1).max(64),
  confidence: z.number().min(0).max(1).optional(),
  icd10Candidate: z.string().max(16).optional(),
  bbox: z
    .object({
      xmin: z.number().min(0).max(1000),
      ymin: z.number().min(0).max(1000),
      xmax: z.number().min(0).max(1000),
      ymax: z.number().min(0).max(1000),
    })
    .optional(),
  yolo: z.object({
    cx: z.number().min(0).max(1),
    cy: z.number().min(0).max(1),
    w: z.number().min(0).max(1),
    h: z.number().min(0).max(1),
  }),
});

const CreateRlDetectionSchema = z.object({
  patientId: z.string().max(128).nullable().optional(),
  screeningId: z.string().max(128).nullable().optional(),
  context: z.enum(['ADULT', 'PEDIATRIC']).default('ADULT'),
  imageBase64: z.string().max(4_500_000).optional(),
  imageMimeType: z.enum(['image/jpeg', 'image/png', 'image/webp']).default('image/jpeg'),
  imageWidth: z.number().int().positive().max(10000).nullable().optional(),
  imageHeight: z.number().int().positive().max(10000).nullable().optional(),
  qualityMetrics: z.record(z.string(), z.unknown()).default({}),
  aiProvider: z.enum(['onnx-webgpu', 'onnx-wasm', 'local-heuristic-fallback', 'agnes-ai', 'gemini', 'hybrid']),
  modelId: z.string().min(1).max(128),
  modelVersion: z.string().min(1).max(64),
  rawDetections: z.array(YoloBoxSchema).max(100).default([]),
  aiSummary: z.record(z.string(), z.unknown()).default({}),
  symptomsSnapshot: z.record(z.string(), z.unknown()).nullable().optional(),
  consentForRl: z.literal(true),
});

export const POST = api(async (req, principal) => {
  const body = await readJson(req, 5_000_000);
  const parsed = CreateRlDetectionSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(400, 'Payload deteksi RL tidak valid atau persetujuan (consentForRl) belum diberikan.');
  }

  const input = parsed.data;
  const detectionId = `rld_${randomUUID().replace(/-/g, '')}`;
  const split = assignPatientTrainingSplit(input.patientId || principal.uid);
  const rawYoloTxt = boxesToYoloTxt(input.rawDetections as RlBoundingBox[]);

  let imageSha256 = createHash('sha256').update(`${detectionId}:${Date.now()}`).digest('hex');
  let imageR2Key: string | null = null;
  let r2Status: 'STORED' | 'NOT_CONFIGURED' | 'UPLOAD_FAILED' = 'NOT_CONFIGURED';

  if (input.imageBase64) {
    const cleanBase64 = input.imageBase64.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
    imageSha256 = createHash('sha256').update(Buffer.from(cleanBase64, 'base64')).digest('hex');

    if (isR2WorkerConfigured()) {
      try {
        const uploaded = await uploadDetectionImageToR2({
          detectionId,
          imageBase64: cleanBase64,
          mimeType: input.imageMimeType,
          trainingSplit: split,
          rawYoloTxt,
          metadata: {
            context: input.context,
            ai_provider: input.aiProvider,
            model_id: input.modelId,
          },
        });
        imageR2Key = uploaded.r2_key;
        imageSha256 = uploaded.sha256;
        r2Status = 'STORED';
      } catch {
        r2Status = 'UPLOAD_FAILED';
      }
    }
  }

  if (!isNeonRlConfigured()) {
    throw new ApiError(
      503,
      'NEON_DATABASE_URL belum dikonfigurasi untuk menyimpan data Reinforcement Learning. Tambahkan NEON_DATABASE_URL (dan RL_WORKER_URL + RL_WORKER_API_TOKEN untuk R2) pada environment.'
    );
  }

  const saved = await insertRlDetection({
    id: detectionId,
    userId: principal.uid,
    patientId: input.patientId ?? null,
    screeningId: input.screeningId ?? null,
    context: input.context,
    imageR2Key,
    imageSha256,
    imageMimeType: input.imageMimeType,
    imageWidth: input.imageWidth ?? null,
    imageHeight: input.imageHeight ?? null,
    qualityMetrics: input.qualityMetrics,
    aiProvider: input.aiProvider,
    modelId: input.modelId,
    modelVersion: input.modelVersion,
    rawDetections: input.rawDetections as RlBoundingBox[],
    aiSummary: input.aiSummary,
    symptomsSnapshot: input.symptomsSnapshot ?? null,
    consentForRl: true,
  });

  return {
    success: true,
    detection_id: saved.id,
    training_split: saved.training_split,
    image_r2_key: saved.image_r2_key,
    image_sha256: saved.image_sha256,
    storage: {
      neon_db: 'STORED',
      cloudflare_r2_worker: r2Status,
    },
  };
});

export const GET = api(async (req, principal) => {
  if (!isNeonRlConfigured()) {
    return {
      success: true,
      configured: false,
      detections: [],
      notice: 'NEON_DATABASE_URL belum dikonfigurasi.',
    };
  }

  const statusParam = req.nextUrl.searchParams.get('status');
  const limitParam = Number(req.nextUrl.searchParams.get('limit') || '30');
  const validStatuses: RlDetectionStatus[] = ['pending_feedback', 'confirmed', 'corrected', 'rejected', 'exported'];
  const status = statusParam && validStatuses.includes(statusParam as RlDetectionStatus)
    ? (statusParam as RlDetectionStatus)
    : undefined;

  // Patients only see their own RL detections; doctors/admins see the review queue.
  const isReviewer = principal.role === 'doctor' || principal.role === 'admin';
  const detections = await listRlDetections({
    userId: isReviewer ? undefined : principal.uid,
    status,
    limit: Number.isFinite(limitParam) ? limitParam : 30,
  });

  return {
    success: true,
    configured: true,
    detections,
  };
});
