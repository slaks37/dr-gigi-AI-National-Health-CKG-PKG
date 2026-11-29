import 'server-only';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { neon } from '@neondatabase/serverless';
import { DENTAL_YOLO_CLASSES } from '@/src/lib/dental-ai/yolo-onnx';

export type RlDetectionStatus = 'pending_feedback' | 'confirmed' | 'corrected' | 'rejected' | 'exported';
export type RlFeedbackType = 'approve' | 'correct_boxes' | 'correct_diagnosis' | 'reject_quality' | 'false_positive';
export type TrainingSplit = 'train' | 'val' | 'holdout';

export interface RlBoundingBox {
  classId: number;
  className: string;
  confidence?: number;
  icd10Candidate?: string;
  bbox?: { xmin: number; ymin: number; xmax: number; ymax: number };
  yolo: { cx: number; cy: number; w: number; h: number };
}

export interface RlDetectionRecord {
  id: string;
  user_id: string;
  patient_id: string | null;
  screening_id: string | null;
  context: 'ADULT' | 'PEDIATRIC';
  image_r2_key: string | null;
  image_sha256: string;
  image_mime_type: string;
  image_width: number | null;
  image_height: number | null;
  quality_metrics: Record<string, unknown>;
  ai_provider: string;
  model_id: string;
  model_version: string;
  raw_detections: RlBoundingBox[];
  ai_summary: Record<string, unknown>;
  symptoms_snapshot: Record<string, unknown> | null;
  status: RlDetectionStatus;
  reward_score: number | null;
  training_split: TrainingSplit;
  consent_for_rl: boolean;
  created_at: string;
  updated_at: string;
}

export interface RlFeedbackRecord {
  id: string;
  detection_id: string;
  reviewer_id: string;
  reviewer_role: 'patient' | 'doctor' | 'admin';
  feedback_type: RlFeedbackType;
  reward: number;
  corrected_boxes: RlBoundingBox[] | null;
  corrected_icd10: string[] | null;
  corrected_notes: string | null;
  yolo_label_r2_key: string | null;
  created_at: string;
}

interface LocalRlLedger {
  detections: RlDetectionRecord[];
  feedback: RlFeedbackRecord[];
  exports: Array<{
    id: string;
    batch_name: string;
    format: string;
    sample_count: number;
    positive_count: number;
    corrected_count: number;
    r2_manifest_key: string | null;
    created_by: string;
    created_at: string;
  }>;
}

function resolveLocalLedgerPath(): string {
  if (process.env.VERCEL === '1' || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return path.join(os.tmpdir(), 'drgigi-rl-local-store.json');
  }
  return path.join(process.cwd(), 'private', 'rl-local-store.json');
}

const FALLBACK_TMP_LEDGER_PATH = path.join(os.tmpdir(), 'drgigi-rl-local-store.json');

async function readLocalLedger(): Promise<LocalRlLedger> {
  for (const candidate of [resolveLocalLedgerPath(), FALLBACK_TMP_LEDGER_PATH, path.join(process.cwd(), 'private', 'rl-local-store.json')]) {
    try {
      const raw = await readFile(candidate, 'utf8');
      const parsed = JSON.parse(raw) as Partial<LocalRlLedger>;
      return {
        detections: Array.isArray(parsed.detections) ? parsed.detections : [],
        feedback: Array.isArray(parsed.feedback) ? parsed.feedback : [],
        exports: Array.isArray(parsed.exports) ? parsed.exports : [],
      };
    } catch {
      // try next path
    }
  }
  return { detections: [], feedback: [], exports: [] };
}

async function writeLocalLedger(ledger: LocalRlLedger): Promise<void> {
  const target = resolveLocalLedgerPath();
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(ledger, null, 2), 'utf8');
  } catch {
    await mkdir(path.dirname(FALLBACK_TMP_LEDGER_PATH), { recursive: true });
    await writeFile(FALLBACK_TMP_LEDGER_PATH, JSON.stringify(ledger, null, 2), 'utf8');
  }
}

export function getNeonDatabaseUrl(): string | null {
  const url = (process.env.NEON_DATABASE_URL || process.env.DATABASE_URL || '').trim();
  if (!url || url.includes('YOUR_NEON_') || !/^postgres(ql)?:\/\//i.test(url)) {
    return null;
  }
  return url;
}

export function isNeonRlConfigured(): boolean {
  return getNeonDatabaseUrl() !== null;
}

export function getRlStorageBackend(): 'neon-postgres' | 'local-ledger-fallback' {
  return isNeonRlConfigured() ? 'neon-postgres' : 'local-ledger-fallback';
}

/**
 * Deterministic patient-level split (80% train / 10% val / 10% holdout) so photos
 * from the same patient never leak across train and evaluation splits.
 */
export function assignPatientTrainingSplit(patientOrUserKey: string): TrainingSplit {
  const hash = createHash('sha256').update(`sonri-rl-split:${patientOrUserKey}`).digest();
  const bucket = hash.readUInt16BE(0) % 100;
  if (bucket < 80) return 'train';
  if (bucket < 90) return 'val';
  return 'holdout';
}

export function computeReinforcementReward(
  feedbackType: RlFeedbackType,
  reviewerRole: 'patient' | 'doctor' | 'admin'
): number {
  const isClinician = reviewerRole === 'doctor' || reviewerRole === 'admin';
  switch (feedbackType) {
    case 'approve':
      return isClinician ? 1.0 : 0.7;
    case 'correct_boxes':
      return isClinician ? 0.85 : 0.4;
    case 'correct_diagnosis':
      return isClinician ? 0.65 : 0.3;
    case 'reject_quality':
      return -0.5;
    case 'false_positive':
      return -1.0;
  }
}

export function statusFromFeedback(feedbackType: RlFeedbackType): RlDetectionStatus {
  switch (feedbackType) {
    case 'approve':
      return 'confirmed';
    case 'correct_boxes':
    case 'correct_diagnosis':
      return 'corrected';
    case 'reject_quality':
    case 'false_positive':
      return 'rejected';
  }
}

let schemaInitialized = false;

function getSql() {
  const url = getNeonDatabaseUrl();
  if (!url) {
    throw new Error('NEON_DATABASE_URL belum dikonfigurasi.');
  }
  return neon(url);
}

export async function ensureNeonRlSchema(): Promise<void> {
  if (!isNeonRlConfigured() || schemaInitialized) return;
  const sql = getSql();
  await sql`
    CREATE TABLE IF NOT EXISTS rl_detections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      patient_id TEXT,
      screening_id TEXT,
      context TEXT NOT NULL DEFAULT 'ADULT',
      image_r2_key TEXT,
      image_sha256 TEXT NOT NULL,
      image_mime_type TEXT NOT NULL DEFAULT 'image/jpeg',
      image_width INTEGER,
      image_height INTEGER,
      quality_metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
      ai_provider TEXT NOT NULL,
      model_id TEXT NOT NULL,
      model_version TEXT NOT NULL,
      raw_detections JSONB NOT NULL DEFAULT '[]'::jsonb,
      ai_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
      symptoms_snapshot JSONB,
      status TEXT NOT NULL DEFAULT 'pending_feedback',
      reward_score REAL,
      training_split TEXT NOT NULL DEFAULT 'train',
      consent_for_rl BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_rl_detections_user_id ON rl_detections (user_id)`;
  await sql`CREATE INDEX IF NOT EXISTS idx_rl_detections_status ON rl_detections (status)`;
  await sql`
    CREATE TABLE IF NOT EXISTS rl_feedback (
      id TEXT PRIMARY KEY,
      detection_id TEXT NOT NULL REFERENCES rl_detections(id) ON DELETE CASCADE,
      reviewer_id TEXT NOT NULL,
      reviewer_role TEXT NOT NULL,
      feedback_type TEXT NOT NULL,
      reward REAL NOT NULL,
      corrected_boxes JSONB,
      corrected_icd10 JSONB,
      corrected_notes TEXT,
      yolo_label_r2_key TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  await sql`CREATE INDEX IF NOT EXISTS idx_rl_feedback_detection_id ON rl_feedback (detection_id)`;
  await sql`
    CREATE TABLE IF NOT EXISTS rl_training_exports (
      id TEXT PRIMARY KEY,
      batch_name TEXT NOT NULL,
      format TEXT NOT NULL,
      sample_count INTEGER NOT NULL,
      positive_count INTEGER NOT NULL,
      corrected_count INTEGER NOT NULL,
      r2_manifest_key TEXT,
      created_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;
  schemaInitialized = true;
}

export async function insertRlDetection(input: {
  id?: string;
  userId: string;
  patientId?: string | null;
  screeningId?: string | null;
  context?: 'ADULT' | 'PEDIATRIC';
  imageR2Key?: string | null;
  imageSha256: string;
  imageMimeType?: string;
  imageWidth?: number | null;
  imageHeight?: number | null;
  qualityMetrics: Record<string, unknown>;
  aiProvider: string;
  modelId: string;
  modelVersion: string;
  rawDetections: RlBoundingBox[];
  aiSummary?: Record<string, unknown>;
  symptomsSnapshot?: Record<string, unknown> | null;
  consentForRl: boolean;
}): Promise<RlDetectionRecord> {
  const id = input.id || `rld_${randomUUID().replace(/-/g, '')}`;
  const split = assignPatientTrainingSplit(input.patientId || input.userId);

  if (!isNeonRlConfigured()) {
    const now = new Date().toISOString();
    const record: RlDetectionRecord = {
      id,
      user_id: input.userId,
      patient_id: input.patientId ?? null,
      screening_id: input.screeningId ?? null,
      context: input.context ?? 'ADULT',
      image_r2_key: input.imageR2Key ?? null,
      image_sha256: input.imageSha256,
      image_mime_type: input.imageMimeType ?? 'image/jpeg',
      image_width: input.imageWidth ?? null,
      image_height: input.imageHeight ?? null,
      quality_metrics: input.qualityMetrics,
      ai_provider: input.aiProvider,
      model_id: input.modelId,
      model_version: input.modelVersion,
      raw_detections: input.rawDetections,
      ai_summary: input.aiSummary ?? {},
      symptoms_snapshot: input.symptomsSnapshot ?? null,
      status: 'pending_feedback',
      reward_score: null,
      training_split: split,
      consent_for_rl: input.consentForRl,
      created_at: now,
      updated_at: now,
    };
    const ledger = await readLocalLedger();
    ledger.detections.unshift(record);
    await writeLocalLedger(ledger);
    return record;
  }

  await ensureNeonRlSchema();
  const sql = getSql();
  const rows = await sql`
    INSERT INTO rl_detections (
      id, user_id, patient_id, screening_id, context,
      image_r2_key, image_sha256, image_mime_type, image_width, image_height,
      quality_metrics, ai_provider, model_id, model_version,
      raw_detections, ai_summary, symptoms_snapshot,
      status, training_split, consent_for_rl
    ) VALUES (
      ${id}, ${input.userId}, ${input.patientId ?? null}, ${input.screeningId ?? null}, ${input.context ?? 'ADULT'},
      ${input.imageR2Key ?? null}, ${input.imageSha256}, ${input.imageMimeType ?? 'image/jpeg'},
      ${input.imageWidth ?? null}, ${input.imageHeight ?? null},
      ${JSON.stringify(input.qualityMetrics)}::jsonb, ${input.aiProvider}, ${input.modelId}, ${input.modelVersion},
      ${JSON.stringify(input.rawDetections)}::jsonb, ${JSON.stringify(input.aiSummary ?? {})}::jsonb,
      ${input.symptomsSnapshot ? JSON.stringify(input.symptomsSnapshot) : null}::jsonb,
      'pending_feedback', ${split}, ${input.consentForRl}
    )
    RETURNING *
  `;
  return rows[0] as unknown as RlDetectionRecord;
}

export async function listRlDetections(params: {
  userId?: string;
  status?: RlDetectionStatus;
  limit?: number;
}): Promise<RlDetectionRecord[]> {
  const limit = Math.max(1, Math.min(100, params.limit ?? 30));

  if (!isNeonRlConfigured()) {
    const ledger = await readLocalLedger();
    return ledger.detections
      .filter((d) => (!params.userId || d.user_id === params.userId) && (!params.status || d.status === params.status))
      .slice(0, limit);
  }

  await ensureNeonRlSchema();
  const sql = getSql();

  if (params.userId && params.status) {
    const rows = await sql`
      SELECT * FROM rl_detections
      WHERE user_id = ${params.userId} AND status = ${params.status}
      ORDER BY created_at DESC
      LIMIT ${limit}
    `;
    return rows as unknown as RlDetectionRecord[];
  }
  if (params.userId) {
    const rows = await sql`
      SELECT * FROM rl_detections
      WHERE user_id = ${params.userId}
      ORDER BY created_at DESC
      LIMIT ${limit}
    `;
    return rows as unknown as RlDetectionRecord[];
  }
  if (params.status) {
    const rows = await sql`
      SELECT * FROM rl_detections
      WHERE status = ${params.status}
      ORDER BY created_at DESC
      LIMIT ${limit}
    `;
    return rows as unknown as RlDetectionRecord[];
  }
  const rows = await sql`
    SELECT * FROM rl_detections
    ORDER BY created_at DESC
    LIMIT ${limit}
  `;
  return rows as unknown as RlDetectionRecord[];
}

export async function getRlDetectionById(id: string): Promise<RlDetectionRecord | null> {
  if (!isNeonRlConfigured()) {
    const ledger = await readLocalLedger();
    return ledger.detections.find((d) => d.id === id) ?? null;
  }
  await ensureNeonRlSchema();
  const sql = getSql();
  const rows = await sql`SELECT * FROM rl_detections WHERE id = ${id} LIMIT 1`;
  return (rows[0] as unknown as RlDetectionRecord) ?? null;
}

export async function recordRlFeedback(input: {
  detectionId: string;
  reviewerId: string;
  reviewerRole: 'patient' | 'doctor' | 'admin';
  feedbackType: RlFeedbackType;
  correctedBoxes?: RlBoundingBox[] | null;
  correctedIcd10?: string[] | null;
  correctedNotes?: string | null;
  yoloLabelR2Key?: string | null;
}): Promise<{ feedback: RlFeedbackRecord; status: RlDetectionStatus; reward: number }> {
  const id = `rlf_${randomUUID().replace(/-/g, '')}`;
  const reward = computeReinforcementReward(input.feedbackType, input.reviewerRole);
  const nextStatus = statusFromFeedback(input.feedbackType);

  if (!isNeonRlConfigured()) {
    const now = new Date().toISOString();
    const feedback: RlFeedbackRecord = {
      id,
      detection_id: input.detectionId,
      reviewer_id: input.reviewerId,
      reviewer_role: input.reviewerRole,
      feedback_type: input.feedbackType,
      reward,
      corrected_boxes: input.correctedBoxes ?? null,
      corrected_icd10: input.correctedIcd10 ?? null,
      corrected_notes: input.correctedNotes ?? null,
      yolo_label_r2_key: input.yoloLabelR2Key ?? null,
      created_at: now,
    };
    const ledger = await readLocalLedger();
    ledger.feedback.unshift(feedback);
    const target = ledger.detections.find((d) => d.id === input.detectionId);
    if (target) {
      target.status = nextStatus;
      target.reward_score = reward;
      target.updated_at = now;
    }
    await writeLocalLedger(ledger);
    return { feedback, status: nextStatus, reward };
  }

  await ensureNeonRlSchema();
  const sql = getSql();

  const feedbackRows = await sql`
    INSERT INTO rl_feedback (
      id, detection_id, reviewer_id, reviewer_role, feedback_type,
      reward, corrected_boxes, corrected_icd10, corrected_notes, yolo_label_r2_key
    ) VALUES (
      ${id}, ${input.detectionId}, ${input.reviewerId}, ${input.reviewerRole}, ${input.feedbackType},
      ${reward},
      ${input.correctedBoxes ? JSON.stringify(input.correctedBoxes) : null}::jsonb,
      ${input.correctedIcd10 ? JSON.stringify(input.correctedIcd10) : null}::jsonb,
      ${input.correctedNotes ?? null},
      ${input.yoloLabelR2Key ?? null}
    )
    RETURNING *
  `;

  await sql`
    UPDATE rl_detections
    SET status = ${nextStatus}, reward_score = ${reward}, updated_at = NOW()
    WHERE id = ${input.detectionId}
  `;

  return {
    feedback: feedbackRows[0] as unknown as RlFeedbackRecord,
    status: nextStatus,
    reward,
  };
}

export interface RlExportSample {
  detection_id: string;
  image_r2_key: string | null;
  image_sha256: string;
  context: string;
  training_split: TrainingSplit;
  status: RlDetectionStatus;
  reward_score: number;
  ai_provider: string;
  model_id: string;
  predicted_boxes: RlBoundingBox[];
  ground_truth_boxes: RlBoundingBox[];
  yolo_label_txt: string;
  corrected_icd10: string[];
  quality_metrics: Record<string, unknown>;
}

export function buildYoloDataYaml(): string {
  const names = DENTAL_YOLO_CLASSES.map((c) => `  ${c.id}: ${c.name}`).join('\n');
  return [
    '# Auto-generated Ultralytics YOLO dataset config for dr Gigi AI Reinforcement Learning',
    'path: ./dental-rl-dataset',
    'train: images/train',
    'val: images/val',
    'test: images/holdout',
    'names:',
    names,
  ].join('\n');
}

export function boxesToYoloTxt(boxes: readonly RlBoundingBox[]): string {
  return boxes
    .map(
      (b) =>
        `${b.classId} ${b.yolo.cx.toFixed(6)} ${b.yolo.cy.toFixed(6)} ${b.yolo.w.toFixed(6)} ${b.yolo.h.toFixed(6)}`
    )
    .join('\n');
}

export async function exportRlTrainingSamples(params: {
  createdBy: string;
  format: 'rlhf-jsonl' | 'yolo';
  minReward?: number;
  limit?: number;
  r2ManifestKey?: string | null;
}): Promise<{
  batchId: string;
  samples: RlExportSample[];
  stats: { total: number; positive: number; corrected: number; bySplit: Record<TrainingSplit, number> };
  yoloDataYaml: string;
}> {
  const limit = Math.max(1, Math.min(2000, params.limit ?? 500));
  const minReward = params.minReward ?? -1;
  const batchId = `rlb_${randomUUID().replace(/-/g, '').slice(0, 16)}`;

  let rawRows: Array<Record<string, unknown>> = [];

  if (!isNeonRlConfigured()) {
    const ledger = await readLocalLedger();
    rawRows = ledger.detections
      .filter(
        (d) =>
          d.consent_for_rl &&
          ['confirmed', 'corrected', 'rejected'].includes(d.status) &&
          (d.reward_score ?? 0) >= minReward
      )
      .slice(0, limit)
      .map((d) => {
        const latestFb = ledger.feedback.find((f) => f.detection_id === d.id);
        return {
          ...d,
          corrected_boxes: latestFb?.corrected_boxes ?? null,
          corrected_icd10: latestFb?.corrected_icd10 ?? null,
          latest_reward: latestFb?.reward ?? d.reward_score,
        };
      });
  } else {
    await ensureNeonRlSchema();
    const sql = getSql();
    const rows = await sql`
      SELECT
        d.*,
        f.corrected_boxes,
        f.corrected_icd10,
        f.feedback_type,
        f.reward AS latest_reward
      FROM rl_detections d
      LEFT JOIN LATERAL (
        SELECT corrected_boxes, corrected_icd10, feedback_type, reward
        FROM rl_feedback
        WHERE detection_id = d.id
        ORDER BY created_at DESC
        LIMIT 1
      ) f ON TRUE
      WHERE d.consent_for_rl = TRUE
        AND d.status IN ('confirmed', 'corrected', 'rejected')
        AND COALESCE(d.reward_score, 0) >= ${minReward}
      ORDER BY d.updated_at DESC
      LIMIT ${limit}
    `;
    rawRows = rows as Array<Record<string, unknown>>;
  }

  const bySplit: Record<TrainingSplit, number> = { train: 0, val: 0, holdout: 0 };
  let positive = 0;
  let corrected = 0;

  const samples: RlExportSample[] = rawRows.map((r) => {
    const predicted = Array.isArray(r.raw_detections) ? (r.raw_detections as RlBoundingBox[]) : [];
    const gt =
      Array.isArray(r.corrected_boxes) && r.corrected_boxes.length > 0
        ? (r.corrected_boxes as RlBoundingBox[])
        : r.status === 'rejected'
          ? []
          : predicted;
    const reward = Number(r.reward_score ?? r.latest_reward ?? 0);
    const split = (['train', 'val', 'holdout'].includes(String(r.training_split))
      ? String(r.training_split)
      : 'train') as TrainingSplit;
    bySplit[split]++;
    if (reward > 0) positive++;
    if (r.status === 'corrected') corrected++;

    return {
      detection_id: String(r.id),
      image_r2_key: r.image_r2_key ? String(r.image_r2_key) : null,
      image_sha256: String(r.image_sha256),
      context: String(r.context || 'ADULT'),
      training_split: split,
      status: String(r.status) as RlDetectionStatus,
      reward_score: reward,
      ai_provider: String(r.ai_provider),
      model_id: String(r.model_id),
      predicted_boxes: predicted,
      ground_truth_boxes: gt,
      yolo_label_txt: boxesToYoloTxt(gt),
      corrected_icd10: Array.isArray(r.corrected_icd10) ? (r.corrected_icd10 as string[]) : [],
      quality_metrics: (r.quality_metrics as Record<string, unknown>) ?? {},
    };
  });

  if (!isNeonRlConfigured()) {
    const ledger = await readLocalLedger();
    ledger.exports.unshift({
      id: batchId,
      batch_name: `batch-${new Date().toISOString().slice(0, 10)}`,
      format: params.format,
      sample_count: samples.length,
      positive_count: positive,
      corrected_count: corrected,
      r2_manifest_key: params.r2ManifestKey ?? null,
      created_by: params.createdBy,
      created_at: new Date().toISOString(),
    });
    await writeLocalLedger(ledger);
  } else {
    const sql = getSql();
    await sql`
      INSERT INTO rl_training_exports (
        id, batch_name, format, sample_count, positive_count, corrected_count, r2_manifest_key, created_by
      ) VALUES (
        ${batchId}, ${`batch-${new Date().toISOString().slice(0, 10)}`}, ${params.format},
        ${samples.length}, ${positive}, ${corrected}, ${params.r2ManifestKey ?? null}, ${params.createdBy}
      )
    `;
  }

  return {
    batchId,
    samples,
    stats: { total: samples.length, positive, corrected, bySplit },
    yoloDataYaml: buildYoloDataYaml(),
  };
}

export async function getNeonRlSummary(): Promise<{
  configured: boolean;
  connected: boolean;
  backend: 'neon-postgres' | 'local-ledger-fallback';
  counts?: { total: number; pending: number; confirmed: number; corrected: number; rejected: number };
}> {
  if (!isNeonRlConfigured()) {
    const ledger = await readLocalLedger();
    const d = ledger.detections;
    return {
      configured: false,
      connected: true,
      backend: 'local-ledger-fallback',
      counts: {
        total: d.length,
        pending: d.filter((x) => x.status === 'pending_feedback').length,
        confirmed: d.filter((x) => x.status === 'confirmed').length,
        corrected: d.filter((x) => x.status === 'corrected').length,
        rejected: d.filter((x) => x.status === 'rejected').length,
      },
    };
  }
  try {
    await ensureNeonRlSchema();
    const sql = getSql();
    const rows = await sql`
      SELECT
        COUNT(*)::int AS total,
        COUNT(*) FILTER (WHERE status = 'pending_feedback')::int AS pending,
        COUNT(*) FILTER (WHERE status = 'confirmed')::int AS confirmed,
        COUNT(*) FILTER (WHERE status = 'corrected')::int AS corrected,
        COUNT(*) FILTER (WHERE status = 'rejected')::int AS rejected
      FROM rl_detections
    `;
    const r = rows[0] as Record<string, number>;
    return {
      configured: true,
      connected: true,
      backend: 'neon-postgres',
      counts: {
        total: r?.total ?? 0,
        pending: r?.pending ?? 0,
        confirmed: r?.confirmed ?? 0,
        corrected: r?.corrected ?? 0,
        rejected: r?.rejected ?? 0,
      },
    };
  } catch {
    return { configured: true, connected: false, backend: 'neon-postgres' };
  }
}
