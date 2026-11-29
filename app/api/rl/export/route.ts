import { NextResponse } from 'next/server';
import { api, ApiError } from '@/src/server/security';
import { exportRlTrainingSamples, isNeonRlConfigured } from '@/src/server/neon-rl';
import { isR2WorkerConfigured, uploadExportManifestToR2 } from '@/src/server/r2-worker-client';

export const dynamic = 'force-dynamic';

export const GET = api(async (req, principal) => {
  if (principal.role !== 'admin' && principal.role !== 'doctor') {
    throw new ApiError(403, 'Hanya dokter gigi atau administrator yang dapat mengekspor dataset Reinforcement Learning.');
  }
  if (!isNeonRlConfigured()) {
    throw new ApiError(503, 'NEON_DATABASE_URL belum dikonfigurasi.');
  }

  const formatParam = req.nextUrl.searchParams.get('format') === 'yolo' ? 'yolo' : 'rlhf-jsonl';
  const minRewardParam = Number(req.nextUrl.searchParams.get('minReward') ?? '-1');
  const limitParam = Number(req.nextUrl.searchParams.get('limit') ?? '500');
  const download = req.nextUrl.searchParams.get('download') === '1';

  const exported = await exportRlTrainingSamples({
    createdBy: principal.uid,
    format: formatParam,
    minReward: Number.isFinite(minRewardParam) ? minRewardParam : -1,
    limit: Number.isFinite(limitParam) ? limitParam : 500,
  });

  const manifestContent =
    formatParam === 'rlhf-jsonl'
      ? exported.samples.map((s) => JSON.stringify(s)).join('\n')
      : JSON.stringify({ batch_id: exported.batchId, data_yaml: exported.yoloDataYaml, samples: exported.samples }, null, 2);

  let r2ManifestKey: string | null = null;
  if (isR2WorkerConfigured() && exported.samples.length > 0) {
    try {
      const uploaded = await uploadExportManifestToR2({
        batchId: exported.batchId,
        format: formatParam,
        manifestContent,
        yoloDataYaml: exported.yoloDataYaml,
      });
      r2ManifestKey = uploaded.manifest_key;
    } catch {
      // Non-fatal: still return the export payload directly to caller
    }
  }

  if (download) {
    const ext = formatParam === 'rlhf-jsonl' ? 'jsonl' : 'json';
    return new NextResponse(manifestContent, {
      status: 200,
      headers: {
        'Content-Type': formatParam === 'rlhf-jsonl' ? 'application/x-ndjson; charset=utf-8' : 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="dr-gigi-rl-${exported.batchId}.${ext}"`,
        'Cache-Control': 'no-store, private',
      },
    });
  }

  return {
    success: true,
    batch_id: exported.batchId,
    format: formatParam,
    stats: exported.stats,
    r2_manifest_key: r2ManifestKey,
    yolo_data_yaml: exported.yoloDataYaml,
    samples: exported.samples,
  };
});
