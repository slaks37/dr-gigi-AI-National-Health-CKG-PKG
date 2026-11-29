'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  ArrowLeft,
  CheckCircle2,
  Cloud,
  Cpu,
  Database,
  Download,
  RefreshCw,
  ThumbsDown,
  ThumbsUp,
  Edit3,
} from 'lucide-react';
import { useAuth } from '@/components/AuthProvider';
import LoginButton from '@/components/LoginButton';
import { authenticatedFetch } from '@/app/lib/apiClient';

interface RlStatusPayload {
  role: string;
  architecture: {
    local_ai_cost_idr: number;
    opencv_js: { enabled: boolean; mode: string };
    onnx_runtime_web: { enabled: boolean; providers: string[]; yolo_model_url: string | null };
    agnes_ai: { configured: boolean; models: string[] };
    gemini_ai: { configured: boolean };
  };
  reinforcement_storage: {
    neon_db: {
      configured: boolean;
      connected: boolean;
      counts?: { total: number; pending: number; confirmed: number; corrected: number; rejected: number };
    };
    cloudflare_r2_worker: { configured: boolean; reachable: boolean; bucketBound?: boolean };
  };
}

interface RlDetectionItem {
  id: string;
  context: string;
  ai_provider: string;
  model_id: string;
  image_r2_key: string | null;
  status: string;
  reward_score: number | null;
  training_split: string;
  raw_detections: Array<{ className: string; confidence?: number; icd10Candidate?: string }>;
  quality_metrics: { overallScore?: number; sharpnessScore?: number; passed?: boolean };
  created_at: string;
}

export default function RlStudioPage() {
  const { user, role } = useAuth();
  const [status, setStatus] = useState<RlStatusPayload | null>(null);
  const [detections, setDetections] = useState<RlDetectionItem[]>([]);
  const [filterStatus, setFilterStatus] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setMessage(null);
    try {
      const [statusRes, listRes] = await Promise.all([
        authenticatedFetch('/api/rl/status'),
        authenticatedFetch(`/api/rl/detections${filterStatus ? `?status=${encodeURIComponent(filterStatus)}` : ''}`),
      ]);
      const statusJson = await statusRes.json();
      const listJson = await listRes.json();
      setStatus(statusJson);
      setDetections(Array.isArray(listJson.detections) ? listJson.detections : []);
      if (listJson.notice) setMessage(listJson.notice);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Gagal memuat status Reinforcement Learning.');
    } finally {
      setLoading(false);
    }
  }, [user, filterStatus]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const giveReward = async (
    detectionId: string,
    feedbackType: 'approve' | 'correct_diagnosis' | 'false_positive'
  ) => {
    setMessage(null);
    try {
      const res = await authenticatedFetch('/api/rl/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ detectionId, feedbackType }),
      });
      const data = await res.json();
      setMessage(
        `Reward tersimpan untuk ${detectionId}: ${data.reward_score > 0 ? '+' : ''}${data.reward_score} (status: ${data.status}, R2: ${data.storage?.cloudflare_r2_worker}).`
      );
      await loadAll();
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Gagal menyimpan reward RL.');
    }
  };

  const downloadExport = async (format: 'rlhf-jsonl' | 'yolo') => {
    setMessage(null);
    try {
      const res = await authenticatedFetch(`/api/rl/export?format=${format}&download=1`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `dr-gigi-rl-${format}.${format === 'rlhf-jsonl' ? 'jsonl' : 'json'}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setMessage(`Dataset ${format} berhasil diekspor dan disinkronkan.`);
    } catch (err) {
      setMessage(err instanceof Error ? err.message : 'Gagal mengekspor dataset RL.');
    }
  };

  const canExport = role === 'admin' || role === 'doctor';

  return (
    <main className="min-h-screen bg-slate-50 text-slate-900 p-6">
      <div className="max-w-6xl mx-auto space-y-6">
        <header className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <Link href="/dashboard" className="inline-flex items-center gap-1.5 text-sm text-emerald-700 font-medium">
              <ArrowLeft size={15} /> Kembali ke Dashboard
            </Link>
            <h1 className="text-3xl font-bold">Reinforcement Learning Studio (Rp0 Stack)</h1>
            <p className="text-sm text-slate-600">
              OpenCV.js + ONNX Runtime Web (YOLO) + Agnes AI → Data Flywheel di Neon PostgreSQL + Cloudflare R2 + Cloudflare Workers
            </p>
          </div>
          <div className="flex items-center gap-3">
            <LoginButton />
            {user && (
              <button
                type="button"
                onClick={loadAll}
                disabled={loading}
                className="inline-flex items-center gap-1.5 rounded-xl border bg-white px-3.5 py-2 text-sm font-medium hover:bg-slate-100"
              >
                <RefreshCw size={15} className={loading ? 'animate-spin' : ''} /> Muat Ulang
              </button>
            )}
          </div>
        </header>

        {!user && (
          <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5 text-sm text-amber-900">
            Silakan masuk akun terlebih dahulu untuk melihat data deteksi dan mengekspor dataset Reinforcement Learning.
          </div>
        )}

        {message && (
          <div role="status" className="rounded-xl border border-indigo-200 bg-indigo-50 p-3.5 text-sm text-indigo-900">
            {message}
          </div>
        )}

        {status && (
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="rounded-2xl border bg-white p-4 space-y-1">
              <div className="flex items-center gap-2 text-emerald-700 font-semibold text-sm">
                <Cpu size={16} /> AI Lokal (Rp0)
              </div>
              <p className="text-xs text-slate-600">OpenCV.js Quality Gate: Aktif</p>
              <p className="text-xs text-slate-600">ONNX Runtime Web: WebGPU / WASM</p>
              <p className="text-xs text-slate-500 truncate">
                YOLO Model: {status.architecture.onnx_runtime_web.yolo_model_url || 'File lokal / belum di-set'}
              </p>
            </div>

            <div className="rounded-2xl border bg-white p-4 space-y-1">
              <div className="flex items-center gap-2 text-indigo-700 font-semibold text-sm">
                <Database size={16} /> Neon PostgreSQL
              </div>
              <p className="text-xs font-medium">
                {status.reinforcement_storage.neon_db.connected
                  ? 'Terhubung (Siap RL)'
                  : status.reinforcement_storage.neon_db.configured
                    ? 'Terkonfigurasi (cek koneksi)'
                    : 'Belum dikonfigurasi (set NEON_DATABASE_URL)'}
              </p>
              {status.reinforcement_storage.neon_db.counts && (
                <p className="text-xs text-slate-600">
                  Total: {status.reinforcement_storage.neon_db.counts.total} · Terkonfirmasi:{' '}
                  {status.reinforcement_storage.neon_db.counts.confirmed} · Koreksi:{' '}
                  {status.reinforcement_storage.neon_db.counts.corrected}
                </p>
              )}
            </div>

            <div className="rounded-2xl border bg-white p-4 space-y-1">
              <div className="flex items-center gap-2 text-amber-700 font-semibold text-sm">
                <Cloud size={16} /> Cloudflare R2 + Workers
              </div>
              <p className="text-xs font-medium">
                {status.reinforcement_storage.cloudflare_r2_worker.reachable
                  ? 'Worker Online & R2 Siap'
                  : status.reinforcement_storage.cloudflare_r2_worker.configured
                    ? 'Terkonfigurasi (Worker belum terjangkau)'
                    : 'Belum dikonfigurasi (set RL_WORKER_URL)'}
              </p>
              <p className="text-xs text-slate-500">Menyimpan foto, label YOLO .txt, RLHF .json, &amp; model .onnx (Rp0 egress)</p>
            </div>

            <div className="rounded-2xl border bg-white p-4 space-y-1">
              <div className="flex items-center gap-2 text-purple-700 font-semibold text-sm">
                <CheckCircle2 size={16} /> Agnes AI (Opsional)
              </div>
              <p className="text-xs font-medium">
                {status.architecture.agnes_ai.configured ? 'Aktif (Failover / Narasi Klinis)' : 'Opsional (set AGNES_API_KEY)'}
              </p>
              <p className="text-xs text-slate-500">
                Gemini Backup: {status.architecture.gemini_ai.configured ? 'Aktif' : 'Tidak dikonfigurasi'}
              </p>
            </div>
          </div>
        )}

        {user && (
          <section className="rounded-2xl border bg-white p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <h2 className="text-lg font-bold">Antrean Data Deteksi Reinforcement Learning</h2>
                <select
                  value={filterStatus}
                  onChange={(e) => setFilterStatus(e.target.value)}
                  className="rounded-lg border px-2.5 py-1 text-sm bg-slate-50"
                >
                  <option value="">Semua Status</option>
                  <option value="pending_feedback">Menunggu Feedback</option>
                  <option value="confirmed">Terkonfirmasi (+Reward)</option>
                  <option value="corrected">Terkoreksi (+Reward)</option>
                  <option value="rejected">Ditolak (-Reward)</option>
                </select>
              </div>

              {canExport && (
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => downloadExport('rlhf-jsonl')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 text-white px-3.5 py-2 text-xs font-semibold hover:bg-slate-800"
                  >
                    <Download size={14} /> Ekspor RLHF JSONL
                  </button>
                  <button
                    type="button"
                    onClick={() => downloadExport('yolo')}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-700 text-white px-3.5 py-2 text-xs font-semibold hover:bg-emerald-800"
                  >
                    <Download size={14} /> Ekspor YOLO Dataset
                  </button>
                </div>
              )}
            </div>

            {detections.length === 0 ? (
              <p className="text-sm text-slate-500 py-6 text-center">
                Belum ada sampel deteksi tersimpan. Lakukan pemeriksaan di{' '}
                <Link href="/checkup" className="text-emerald-700 underline">
                  Dental Check-up
                </Link>{' '}
                untuk mulai mengumpulkan data Reinforcement Learning.
              </p>
            ) : (
              <div className="space-y-3">
                {detections.map((item) => (
                  <div
                    key={item.id}
                    className="rounded-xl border border-slate-200 p-4 flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span className="font-mono font-semibold text-slate-800">{item.id}</span>
                        <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">{item.context}</span>
                        <span className="px-2 py-0.5 rounded-full bg-indigo-50 text-indigo-800">{item.ai_provider}</span>
                        <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-800">
                          split: {item.training_split}
                        </span>
                        <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800">
                          status: {item.status}
                        </span>
                        {item.reward_score !== null && (
                          <span className="font-bold text-emerald-700">
                            reward: {item.reward_score > 0 ? '+' : ''}
                            {item.reward_score}
                          </span>
                        )}
                      </div>
                      <p className="text-xs text-slate-600">
                        Model: <strong>{item.model_id}</strong> · Kualitas OpenCV:{' '}
                        <strong>{item.quality_metrics?.overallScore ?? '-'} / 100</strong> · R2 Key:{' '}
                        <code className="text-[11px]">{item.image_r2_key || 'belum diunggah ke R2'}</code>
                      </p>
                      <p className="text-xs text-slate-700">
                        Temuan ({item.raw_detections?.length ?? 0}):{' '}
                        {item.raw_detections?.length
                          ? item.raw_detections
                              .map((d) => `${d.className}${d.confidence ? ` (${Math.round(d.confidence * 100)}%)` : ''}`)
                              .join(', ')
                          : 'Tidak ada kotak deteksi'}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => giveReward(item.id, 'approve')}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-emerald-800"
                      >
                        <ThumbsUp size={13} /> Konfirmasi
                      </button>
                      <button
                        type="button"
                        onClick={() => giveReward(item.id, 'correct_diagnosis')}
                        className="inline-flex items-center gap-1 rounded-lg bg-amber-600 text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-amber-700"
                      >
                        <Edit3 size={13} /> Koreksi
                      </button>
                      <button
                        type="button"
                        onClick={() => giveReward(item.id, 'false_positive')}
                        className="inline-flex items-center gap-1 rounded-lg bg-rose-600 text-white px-2.5 py-1.5 text-xs font-semibold hover:bg-rose-700"
                      >
                        <ThumbsDown size={13} /> Tolak
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
