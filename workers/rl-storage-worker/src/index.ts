/**
 * Cloudflare Worker for dr Gigi AI Reinforcement Learning Storage (Cloudflare R2 + Workers, Rp0 Free Tier)
 *
 * Responsibilities:
 * - POST /v1/detections/upload : Stores post-AI dental images + initial YOLO raw labels in R2
 * - POST /v1/labels/sync       : Stores clinician/RL verified YOLO .txt labels + RLHF preference JSON in R2
 * - POST /v1/exports/upload    : Stores exported training batch manifests + YOLO data.yaml in R2
 * - GET  /v1/images/<r2_key>   : Authenticated image retrieval for dentist RL review
 * - GET  /v1/models/<filename> : Public CORS + immutable cached ONNX YOLO weight delivery (Rp0 egress!)
 * - GET  /health               : Worker + R2 binding readiness check
 */

interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string,
    options?: { httpMetadata?: { contentType?: string; cacheControl?: string }; customMetadata?: Record<string, string> }
  ): Promise<unknown>;
  get(key: string): Promise<{
    body: ReadableStream | null;
    httpMetadata?: { contentType?: string };
    size: number;
  } | null>;
}

export interface Env {
  DENTAL_RL_BUCKET: R2BucketLike;
  WORKER_API_TOKEN: string;
  ALLOWED_ORIGIN?: string;
}

const SAFE_ID = /^[A-Za-z0-9_-]{4,128}$/;
const SAFE_MODEL = /^[A-Za-z0-9._-]{3,128}\.onnx$/;
const ALLOWED_SPLITS = new Set(['train', 'val', 'holdout']);
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

function corsHeaders(env: Env): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  };
}

function json(env: Env, body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...corsHeaders(env),
    },
  });
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function authorize(request: Request, env: Env): boolean {
  const token = env.WORKER_API_TOKEN?.trim();
  if (!token || token.length < 16) return false;
  const auth = request.headers.get('Authorization') || '';
  if (!auth.startsWith('Bearer ')) return false;
  return timingSafeEqual(auth.slice(7).trim(), token);
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const clean = raw.replace(/^data:[^;]+;base64,/, '').replace(/\s+/g, '');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return bytes;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function extensionForMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

const workerHandler = {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Public health check
    if (request.method === 'GET' && path === '/health') {
      return json(env, {
        ok: true,
        service: 'dr-gigi-rl-storage-worker',
        r2_bound: Boolean(env.DENTAL_RL_BUCKET),
        auth_configured: Boolean(env.WORKER_API_TOKEN && env.WORKER_API_TOKEN.length >= 16),
      });
    }

    // 2. Public Rp0 ONNX YOLO weight hosting from R2 (CORS + immutable browser cache)
    if (request.method === 'GET' && path.startsWith('/v1/models/')) {
      const filename = path.slice('/v1/models/'.length);
      if (!SAFE_MODEL.test(filename)) {
        return json(env, { error: 'Invalid ONNX model filename' }, 400);
      }
      const obj = await env.DENTAL_RL_BUCKET.get(`models/${filename}`);
      if (!obj || !obj.body) {
        return json(env, { error: 'ONNX model not found in R2 bucket under models/' }, 404);
      }
      return new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Cache-Control': 'public, max-age=31536000, immutable',
          ...corsHeaders(env),
        },
      });
    }

    // All remaining endpoints require Bearer WORKER_API_TOKEN
    if (!authorize(request, env)) {
      return json(env, { error: 'Unauthorized' }, 401);
    }

    // 3. Upload dental image + optional raw YOLO labels after AI detection
    if (request.method === 'POST' && path === '/v1/detections/upload') {
      const body = (await request.json().catch(() => null)) as {
        detection_id?: string;
        image_base64?: string;
        mime_type?: string;
        training_split?: string;
        raw_yolo_txt?: string;
        metadata?: Record<string, string>;
      } | null;

      if (!body?.detection_id || !SAFE_ID.test(body.detection_id) || !body.image_base64) {
        return json(env, { error: 'Valid detection_id and image_base64 required' }, 400);
      }

      const mime = ['image/jpeg', 'image/png', 'image/webp'].includes(String(body.mime_type))
        ? String(body.mime_type)
        : 'image/jpeg';
      const split = ALLOWED_SPLITS.has(String(body.training_split)) ? String(body.training_split) : 'train';
      const bytes = decodeBase64ToBytes(body.image_base64);

      if (bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
        return json(env, { error: 'Image size out of bounds (max 8MB)' }, 413);
      }

      const sha256 = await sha256Hex(bytes);
      const ext = extensionForMime(mime);
      const r2Key = `images/${split}/${body.detection_id}.${ext}`;

      await env.DENTAL_RL_BUCKET.put(r2Key, bytes, {
        httpMetadata: { contentType: mime, cacheControl: 'private, max-age=3600' },
        customMetadata: {
          detection_id: body.detection_id,
          training_split: split,
          sha256,
          ...(body.metadata || {}),
        },
      });

      let rawLabelKey: string | null = null;
      if (typeof body.raw_yolo_txt === 'string') {
        rawLabelKey = `labels/raw/${split}/${body.detection_id}.txt`;
        await env.DENTAL_RL_BUCKET.put(rawLabelKey, body.raw_yolo_txt, {
          httpMetadata: { contentType: 'text/plain; charset=utf-8' },
        });
      }

      return json(env, { r2_key: r2Key, sha256, bytes: bytes.byteLength, raw_label_key: rawLabelKey });
    }

    // 4. Sync clinician-verified / RL-corrected YOLO .txt label + RLHF preference record
    if (request.method === 'POST' && path === '/v1/labels/sync') {
      const body = (await request.json().catch(() => null)) as {
        detection_id?: string;
        training_split?: string;
        yolo_label_txt?: string;
        rlhf_payload?: Record<string, unknown>;
      } | null;

      if (!body?.detection_id || !SAFE_ID.test(body.detection_id)) {
        return json(env, { error: 'Valid detection_id required' }, 400);
      }

      const split = ALLOWED_SPLITS.has(String(body.training_split)) ? String(body.training_split) : 'train';
      const yoloLabelKey = `labels/${split}/${body.detection_id}.txt`;
      const rlhfRecordKey = `rlhf/${split}/${body.detection_id}.json`;

      await env.DENTAL_RL_BUCKET.put(yoloLabelKey, body.yolo_label_txt ?? '', {
        httpMetadata: { contentType: 'text/plain; charset=utf-8' },
      });
      await env.DENTAL_RL_BUCKET.put(rlhfRecordKey, JSON.stringify(body.rlhf_payload ?? {}, null, 2), {
        httpMetadata: { contentType: 'application/json; charset=utf-8' },
      });

      return json(env, { yolo_label_key: yoloLabelKey, rlhf_record_key: rlhfRecordKey });
    }

    // 5. Upload exported RL training manifest + YOLO data.yaml
    if (request.method === 'POST' && path === '/v1/exports/upload') {
      const body = (await request.json().catch(() => null)) as {
        batch_id?: string;
        format?: string;
        manifest_content?: string;
        yolo_data_yaml?: string;
      } | null;

      if (!body?.batch_id || !SAFE_ID.test(body.batch_id) || typeof body.manifest_content !== 'string') {
        return json(env, { error: 'Valid batch_id and manifest_content required' }, 400);
      }

      const ext = body.format === 'yolo' ? 'json' : 'jsonl';
      const manifestKey = `exports/${body.batch_id}/manifest.${ext}`;
      const dataYamlKey = `exports/${body.batch_id}/data.yaml`;

      await env.DENTAL_RL_BUCKET.put(manifestKey, body.manifest_content, {
        httpMetadata: { contentType: 'application/x-ndjson; charset=utf-8' },
      });
      if (typeof body.yolo_data_yaml === 'string') {
        await env.DENTAL_RL_BUCKET.put(dataYamlKey, body.yolo_data_yaml, {
          httpMetadata: { contentType: 'text/yaml; charset=utf-8' },
        });
      }

      return json(env, { manifest_key: manifestKey, data_yaml_key: dataYamlKey });
    }

    // 6. Authenticated image retrieval for dentist RL review
    if (request.method === 'GET' && path.startsWith('/v1/images/')) {
      const key = decodeURIComponent(path.slice('/v1/images/'.length));
      if (!/^images\/(train|val|holdout)\/[A-Za-z0-9_-]+\.(jpg|png|webp)$/.test(key)) {
        return json(env, { error: 'Invalid image key' }, 400);
      }
      const obj = await env.DENTAL_RL_BUCKET.get(key);
      if (!obj || !obj.body) {
        return json(env, { error: 'Image not found' }, 404);
      }
      return new Response(obj.body, {
        status: 200,
        headers: {
          'Content-Type': obj.httpMetadata?.contentType || 'image/jpeg',
          'Cache-Control': 'private, max-age=3600',
          ...corsHeaders(env),
        },
      });
    }

    return json(env, { error: 'Not found' }, 404);
  },
};

export default workerHandler;
