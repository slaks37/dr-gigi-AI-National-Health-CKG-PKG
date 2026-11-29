import 'server-only';

/**
 * Server-side client for the Cloudflare Workers + Cloudflare R2 RL Storage Service.
 * Handles uploading dental photos, syncing verified YOLO .txt & RLHF preference JSONs,
 * uploading training manifests, and checking worker health — zero egress cost on R2.
 */

export interface R2UploadResult {
  r2_key: string;
  sha256: string;
  bytes: number;
  raw_label_key?: string | null;
}

export interface R2LabelSyncResult {
  yolo_label_key: string;
  rlhf_record_key: string;
}

export function getRlWorkerBaseUrl(): string | null {
  const raw = (process.env.RL_WORKER_URL || process.env.NEXT_PUBLIC_RL_WORKER_URL || '').trim();
  if (!raw || !/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/[^\s]*)?$/.test(raw)) {
    return null;
  }
  return raw.replace(/\/+$/, '');
}

export function getRlWorkerToken(): string | null {
  const token = (process.env.RL_WORKER_API_TOKEN || '').trim();
  return token.length >= 16 ? token : null;
}

export function isR2WorkerConfigured(): boolean {
  return Boolean(getRlWorkerBaseUrl() && getRlWorkerToken());
}

async function workerFetch<T>(path: string, init: RequestInit): Promise<T> {
  const baseUrl = getRlWorkerBaseUrl();
  const token = getRlWorkerToken();
  if (!baseUrl || !token) {
    throw new Error('Cloudflare Workers + R2 belum dikonfigurasi (RL_WORKER_URL / RL_WORKER_API_TOKEN).');
  }

  const response = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(25_000),
  });

  if (!response.ok) {
    throw new Error(`Cloudflare R2 Worker HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

export async function uploadDetectionImageToR2(input: {
  detectionId: string;
  imageBase64: string;
  mimeType: string;
  trainingSplit: 'train' | 'val' | 'holdout';
  rawYoloTxt?: string;
  metadata?: Record<string, string>;
}): Promise<R2UploadResult> {
  return workerFetch<R2UploadResult>('/v1/detections/upload', {
    method: 'POST',
    body: JSON.stringify({
      detection_id: input.detectionId,
      image_base64: input.imageBase64,
      mime_type: input.mimeType,
      training_split: input.trainingSplit,
      raw_yolo_txt: input.rawYoloTxt ?? '',
      metadata: input.metadata ?? {},
    }),
  });
}

export async function syncVerifiedRlLabelToR2(input: {
  detectionId: string;
  trainingSplit: 'train' | 'val' | 'holdout';
  yoloLabelTxt: string;
  rlhfPayload: Record<string, unknown>;
}): Promise<R2LabelSyncResult> {
  return workerFetch<R2LabelSyncResult>('/v1/labels/sync', {
    method: 'POST',
    body: JSON.stringify({
      detection_id: input.detectionId,
      training_split: input.trainingSplit,
      yolo_label_txt: input.yoloLabelTxt,
      rlhf_payload: input.rlhfPayload,
    }),
  });
}

export async function uploadExportManifestToR2(input: {
  batchId: string;
  format: 'rlhf-jsonl' | 'yolo';
  manifestContent: string;
  yoloDataYaml: string;
}): Promise<{ manifest_key: string; data_yaml_key: string }> {
  return workerFetch<{ manifest_key: string; data_yaml_key: string }>('/v1/exports/upload', {
    method: 'POST',
    body: JSON.stringify({
      batch_id: input.batchId,
      format: input.format,
      manifest_content: input.manifestContent,
      yolo_data_yaml: input.yoloDataYaml,
    }),
  });
}

export async function checkRlWorkerHealth(): Promise<{ configured: boolean; reachable: boolean; bucketBound?: boolean }> {
  const baseUrl = getRlWorkerBaseUrl();
  if (!baseUrl) return { configured: false, reachable: false };
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return { configured: isR2WorkerConfigured(), reachable: false };
    const body = (await res.json()) as { r2_bound?: boolean };
    return { configured: isR2WorkerConfigured(), reachable: true, bucketBound: Boolean(body.r2_bound) };
  } catch {
    return { configured: isR2WorkerConfigured(), reachable: false };
  }
}
