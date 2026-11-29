import { z } from 'zod';
import { api, ApiError, readJson } from '@/src/server/security';
import {
  boxesToYoloTxt,
  getRlDetectionById,
  isNeonRlConfigured,
  recordRlFeedback,
  type RlBoundingBox,
} from '@/src/server/neon-rl';
import { isR2WorkerConfigured, syncVerifiedRlLabelToR2 } from '@/src/server/r2-worker-client';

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

const FeedbackSchema = z.object({
  detectionId: z.string().regex(/^[A-Za-z0-9_-]{4,128}$/),
  feedbackType: z.enum(['approve', 'correct_boxes', 'correct_diagnosis', 'reject_quality', 'false_positive']),
  correctedBoxes: z.array(YoloBoxSchema).max(100).optional(),
  correctedIcd10: z.array(z.string().regex(/^K\d{2}\.\d$|^Z01\.2$|^S02\.5$/)).max(15).optional(),
  correctedNotes: z.string().trim().max(2000).optional(),
});

export const POST = api(async (req, principal) => {
  if (!isNeonRlConfigured()) {
    throw new ApiError(503, 'NEON_DATABASE_URL belum dikonfigurasi untuk Reinforcement Learning.');
  }

  const body = await readJson(req, 500_000);
  const parsed = FeedbackSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError(400, 'Payload umpan balik RL tidak valid.');
  }

  const input = parsed.data;
  const detection = await getRlDetectionById(input.detectionId);
  if (!detection) {
    throw new ApiError(404, 'Data deteksi RL tidak ditemukan.');
  }

  const isReviewer = principal.role === 'doctor' || principal.role === 'admin';
  if (!isReviewer && detection.user_id !== principal.uid) {
    throw new ApiError(403, 'Tidak berwenang memberikan umpan balik pada deteksi pasien lain.');
  }

  const finalBoxes: RlBoundingBox[] =
    input.feedbackType === 'false_positive' || input.feedbackType === 'reject_quality'
      ? []
      : input.correctedBoxes && input.correctedBoxes.length > 0
        ? (input.correctedBoxes as RlBoundingBox[])
        : detection.raw_detections;

  const yoloLabelTxt = boxesToYoloTxt(finalBoxes);
  let yoloLabelR2Key: string | null = null;
  let r2SyncStatus: 'SYNCED' | 'NOT_CONFIGURED' | 'SYNC_FAILED' = 'NOT_CONFIGURED';

  if (isR2WorkerConfigured()) {
    try {
      const synced = await syncVerifiedRlLabelToR2({
        detectionId: detection.id,
        trainingSplit: detection.training_split,
        yoloLabelTxt,
        rlhfPayload: {
          detection_id: detection.id,
          image_r2_key: detection.image_r2_key,
          training_split: detection.training_split,
          reviewer_role: principal.role,
          feedback_type: input.feedbackType,
          predicted_boxes: detection.raw_detections,
          ground_truth_boxes: finalBoxes,
          corrected_icd10: input.correctedIcd10 ?? [],
          corrected_notes: input.correctedNotes ?? null,
          recorded_at: new Date().toISOString(),
        },
      });
      yoloLabelR2Key = synced.yolo_label_key;
      r2SyncStatus = 'SYNCED';
    } catch {
      r2SyncStatus = 'SYNC_FAILED';
    }
  }

  const result = await recordRlFeedback({
    detectionId: detection.id,
    reviewerId: principal.uid,
    reviewerRole: principal.role,
    feedbackType: input.feedbackType,
    correctedBoxes: finalBoxes,
    correctedIcd10: input.correctedIcd10 ?? null,
    correctedNotes: input.correctedNotes ?? null,
    yoloLabelR2Key,
  });

  return {
    success: true,
    feedback_id: result.feedback.id,
    detection_id: detection.id,
    status: result.status,
    reward_score: result.reward,
    yolo_label_r2_key: yoloLabelR2Key,
    storage: {
      neon_db: 'UPDATED',
      cloudflare_r2_worker: r2SyncStatus,
    },
  };
});
