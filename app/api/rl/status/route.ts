import { api } from '@/src/server/security';
import { getNeonRlSummary } from '@/src/server/neon-rl';
import { checkRlWorkerHealth, getRlWorkerBaseUrl } from '@/src/server/r2-worker-client';
import { isAgnesConfigured, getAgnesCandidateModels } from '@/app/lib/agnesAi';

export const dynamic = 'force-dynamic';

export const GET = api(async (_req, principal) => {
  const [neonStatus, workerStatus] = await Promise.all([
    getNeonRlSummary(),
    checkRlWorkerHealth(),
  ]);

  const workerBase = getRlWorkerBaseUrl();
  const yoloModelUrl =
    process.env.NEXT_PUBLIC_YOLO_MODEL_URL?.trim() ||
    (workerBase ? `${workerBase}/v1/models/dental-yolo.onnx` : null);

  return {
    success: true,
    role: principal.role,
    architecture: {
      local_ai_cost_idr: 0,
      opencv_js: { enabled: true, mode: 'browser-wasm-with-canvas-fallback' },
      onnx_runtime_web: { enabled: true, providers: ['webgpu', 'wasm'], yolo_model_url: yoloModelUrl },
      agnes_ai: { configured: isAgnesConfigured(), models: isAgnesConfigured() ? getAgnesCandidateModels() : [] },
      gemini_ai: { configured: Boolean(process.env.GEMINI_API_KEY?.trim() && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY') },
    },
    reinforcement_storage: {
      neon_db: neonStatus,
      cloudflare_r2_worker: workerStatus,
    },
  };
});
