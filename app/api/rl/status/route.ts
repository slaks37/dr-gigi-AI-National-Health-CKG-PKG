import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { api } from '@/src/server/security';
import { getNeonRlSummary } from '@/src/server/neon-rl';
import { checkRlWorkerHealth, getRlWorkerBaseUrl } from '@/src/server/r2-worker-client';
import { isAgnesConfigured, getAgnesCandidateModels } from '@/app/lib/agnesAi';
import { BUNDLED_RL_YOLO_URL } from '@/src/lib/dental-ai/yolo-onnx';

export const dynamic = 'force-dynamic';

async function readModelManifest(): Promise<Record<string, unknown> | null> {
  try {
    const p = path.join(process.cwd(), 'public', 'dental-rl-models', 'manifest.json');
    return JSON.parse(await readFile(p, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export const GET = api(async (_req, principal) => {
  const [neonStatus, workerStatus, manifest] = await Promise.all([
    getNeonRlSummary(),
    checkRlWorkerHealth(),
    readModelManifest(),
  ]);

  const workerBase = getRlWorkerBaseUrl();
  const yoloModelUrl =
    process.env.NEXT_PUBLIC_YOLO_MODEL_URL?.trim() ||
    (workerBase ? `${workerBase}/v1/models/dental-yolo.onnx` : BUNDLED_RL_YOLO_URL);

  return {
    success: true,
    role: principal.role,
    architecture: {
      local_ai_cost_idr: 0,
      opencv_js: { enabled: true, mode: 'browser-wasm-with-canvas-fallback' },
      onnx_runtime_web: {
        enabled: true,
        providers: ['webgpu', 'wasm'],
        yolo_model_url: yoloModelUrl,
        trained_models_loaded: Boolean(manifest),
      },
      agnes_ai: { configured: isAgnesConfigured(), models: isAgnesConfigured() ? getAgnesCandidateModels() : [] },
      gemini_ai: { configured: Boolean(process.env.GEMINI_API_KEY?.trim() && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY') },
    },
    trained_rl_manifest: manifest,
    reinforcement_storage: {
      neon_db: neonStatus,
      cloudflare_r2_worker: workerStatus,
    },
  };
});
