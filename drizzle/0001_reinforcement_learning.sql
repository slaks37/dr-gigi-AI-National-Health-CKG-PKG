-- Reinforcement Learning & Active Learning Data Flywheel for dr Gigi AI
-- Target database: Neon Serverless PostgreSQL (Free Tier 1 GB / Rp0)
-- Binary media (dental images, YOLO .txt labels, ONNX weights, manifests) live in Cloudflare R2 via Cloudflare Workers.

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
);

CREATE INDEX IF NOT EXISTS idx_rl_detections_user_id ON rl_detections (user_id);
CREATE INDEX IF NOT EXISTS idx_rl_detections_status ON rl_detections (status);
CREATE INDEX IF NOT EXISTS idx_rl_detections_split ON rl_detections (training_split);
CREATE INDEX IF NOT EXISTS idx_rl_detections_created_at ON rl_detections (created_at DESC);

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
);

CREATE INDEX IF NOT EXISTS idx_rl_feedback_detection_id ON rl_feedback (detection_id);
CREATE INDEX IF NOT EXISTS idx_rl_feedback_reviewer_id ON rl_feedback (reviewer_id);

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
);
