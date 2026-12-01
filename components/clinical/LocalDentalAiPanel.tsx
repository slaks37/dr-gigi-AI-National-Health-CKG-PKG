'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import ReactMarkdown from 'react-markdown';
import {
  Camera,
  CheckCircle2,
  Cpu,
  Database,
  Sparkles,
  ThumbsDown,
  ThumbsUp,
  Upload,
  AlertTriangle,
  Edit3,
  Layers,
} from 'lucide-react';
import { useAuth } from '@/components/AuthProvider';
import { authenticatedFetch } from '@/app/lib/apiClient';
import { compressImageToGenerativePart, safeCallGeminiAnalyze } from '@/app/lib/imageUtils';
import { analyzeDentalPhotoQuality, type DentalQualityMetrics } from '@/src/lib/dental-ai/opencv-quality';
import {
  getDefaultYoloModelUrl,
  runLocalYoloDentalDetection,
  type LocalYoloRunResult,
} from '@/src/lib/dental-ai/yolo-onnx';
import { runOnDeviceRlEnsemble, type RlEnsembleSummary } from '@/src/lib/dental-ai/rl-ensemble';
import { buildLocalExplanationMarkdown } from '@/src/lib/dental-ai/local-assistant';

export default function LocalDentalAiPanel({ context }: { context: 'ADULT' | 'PEDIATRIC' }) {
  const { user, role } = useAuth();
  const [photoFile, setPhotoFile] = useState<File | null>(null);
  const [photoUrl, setPhotoUrl] = useState<string | null>(null);
  const [modelFile, setModelFile] = useState<File | null>(null);
  const [symptomsNote, setSymptomsNote] = useState('');
  const [consentForRl, setConsentForRl] = useState(true);

  const [busyStep, setBusyStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [quality, setQuality] = useState<DentalQualityMetrics | null>(null);
  const [yoloResult, setYoloResult] = useState<LocalYoloRunResult | null>(null);
  const [rlEnsemble, setRlEnsemble] = useState<RlEnsembleSummary | null>(null);
  const [agnesSummary, setAgnesSummary] = useState<string | null>(null);
  const [agnesLoading, setAgnesLoading] = useState(false);

  const [rlSaved, setRlSaved] = useState<{
    detectionId: string;
    trainingSplit: string;
    neon: string;
    r2: string;
  } | null>(null);
  const [rlSaveNote, setRlSaveNote] = useState<string | null>(null);
  const [feedbackState, setFeedbackState] = useState<string | null>(null);
  const [correctionNote, setCorrectionNote] = useState('');
  const [showCorrection, setShowCorrection] = useState(false);

  const photoUrlRef = useRef<string | null>(null);
  useEffect(() => {
    photoUrlRef.current = photoUrl;
  }, [photoUrl]);
  useEffect(() => {
    return () => {
      if (photoUrlRef.current?.startsWith('blob:')) URL.revokeObjectURL(photoUrlRef.current);
    };
  }, []);

  const defaultR2ModelUrl = getDefaultYoloModelUrl();

  const onSelectPhoto = (file: File | null) => {
    if (!file) return;
    if (photoUrl?.startsWith('blob:')) URL.revokeObjectURL(photoUrl);
    setPhotoFile(file);
    setPhotoUrl(URL.createObjectURL(file));
    setQuality(null);
    setYoloResult(null);
    setRlEnsemble(null);
    setAgnesSummary(null);
    setRlSaved(null);
    setRlSaveNote(null);
    setFeedbackState(null);
    setError(null);
  };

  const runOnDevicePipeline = async () => {
    if (!photoFile) return;
    setError(null);
    setAgnesSummary(null);
    setRlSaved(null);
    setRlSaveNote(null);
    setFeedbackState(null);

    try {
      setBusyStep('1/3 Memeriksa ketajaman & pencahayaan via OpenCV.js (Rp0)...');
      const q = await analyzeDentalPhotoQuality(photoFile, { preferOpenCv: true });
      setQuality(q);

      setBusyStep('2/3 Menjalankan 4 Model ONNX Terlatih (YOLO + Classifier-7c + QualityGate + PPO RL Policy)...');
      const yolo = await runLocalYoloDentalDetection(photoFile, {
        modelFile,
        modelUrl: defaultR2ModelUrl,
      });
      setYoloResult(yolo);

      // Run multi-model ONNX + PPO RL Policy Agent in browser
      const imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const u = URL.createObjectURL(photoFile);
        const im = new Image();
        im.onload = () => {
          URL.revokeObjectURL(u);
          resolve(im);
        };
        im.onerror = () => {
          URL.revokeObjectURL(u);
          reject(new Error('Image decode failed'));
        };
        im.src = u;
      }).catch(() => null);

      const ensemble = imgEl
        ? await runOnDeviceRlEnsemble({
            imageElement: imgEl,
            quality: q,
            yoloClassMaxScores: yolo.classMaxScores ?? new Array<number>(10).fill(0),
            symptomUrgent: /nyeri|bengkak|darah|nanah|berdenyut/i.test(symptomsNote),
          })
        : null;
      setRlEnsemble(ensemble);
      // Automatically generate 100% local zero-API-key clinical screening summary
      setAgnesSummary(
        buildLocalExplanationMarkdown({
          context,
          symptomsText: symptomsNote,
          quality: q,
          yolo,
          ensemble,
        })
      );

      if (consentForRl && user) {
        setBusyStep('3/3 Menyimpan hasil deteksi ke Neon DB + Cloudflare R2 untuk Reinforcement Learning...');
        try {
          const compressed = await compressImageToGenerativePart(photoFile, 960, 0.8);
          const res = await authenticatedFetch('/api/rl/detections', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              context,
              imageBase64: compressed.data,
              imageMimeType: compressed.mimeType,
              imageWidth: yolo.imageWidth,
              imageHeight: yolo.imageHeight,
              qualityMetrics: q,
              aiProvider: yolo.engine,
              modelId: yolo.modelId,
              modelVersion: yolo.modelVersion,
              rawDetections: yolo.detections.map((d) => ({
                classId: d.classId,
                className: d.className,
                confidence: d.confidence,
                icd10Candidate: d.icd10Candidate,
                bbox: d.bbox,
                yolo: d.yolo,
              })),
              aiSummary: {
                notice: yolo.notice,
                detectionCount: yolo.detections.length,
                qualityPassed: q.passed,
                rlPolicyDecision: ensemble?.rlActionCode ?? null,
                rlExpectedReward: ensemble?.rlExpectedReward ?? null,
                classifierTopClass: ensemble?.classifierTopClass ?? null,
              },
              symptomsSnapshot: symptomsNote.trim() ? { freeText: symptomsNote.trim() } : null,
              consentForRl: true,
            }),
          });
          const data = await res.json();
          setRlSaved({
            detectionId: data.detection_id,
            trainingSplit: data.training_split,
            neon: data.storage?.neon_db ?? 'STORED',
            r2: data.storage?.cloudflare_r2_worker ?? 'NOT_CONFIGURED',
          });
          setRlSaveNote('Data deteksi tersimpan untuk Reinforcement Learning (Neon DB + Cloudflare R2).');
        } catch (saveErr) {
          setRlSaveNote(
            saveErr instanceof Error
              ? `Deteksi lokal berhasil, tetapi penyimpanan RL belum aktif: ${saveErr.message}`
              : 'Deteksi lokal berhasil; konfigurasi Neon/R2 diperlukan untuk menyimpan data RL.'
          );
        }
      } else if (consentForRl && !user) {
        setRlSaveNote('Deteksi lokal Rp0 selesai. Masuk akun untuk menyimpan otomatis ke Neon + Cloudflare R2.');
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menjalankan pipeline AI lokal.');
    } finally {
      setBusyStep(null);
    }
  };

  const runAgnesExplanation = async () => {
    if (!photoFile || !yoloResult) return;
    setAgnesLoading(true);
    setError(null);
    try {
      const compressed = await compressImageToGenerativePart(photoFile, 800, 0.78);
      const prompt = `Berikan penjelasan edukatif dan rekomendasi skrining awal (Bahasa Indonesia, singkat & terstruktur) untuk pasien ${
        context === 'PEDIATRIC' ? 'anak' : 'dewasa'
      } berdasarkan foto rongga mulut, metrik kualitas OpenCV.js, dan hasil deteksi lokal YOLO ONNX.\nKeluhan pasien: ${
        symptomsNote.trim() || 'Tidak diisi'
      }\nSertakan disclaimer bahwa ini skrining awal bukan diagnosis definitif dokter gigi.`;

      const text = await safeCallGeminiAnalyze({
        prompt,
        images: [compressed],
        systemInstruction:
          'Anda adalah asisten edukasi skrining gigi dr Gigi AI (Agnes AI). Jelaskan hasil deteksi lokal secara jelas, empatik, aman, dan arahkan ke dokter gigi untuk konfirmasi klinis.',
        // Extra fields accepted by hardened /api/gemini/analyze
        ...({
          localDetections: yoloResult.detections.map((d) => ({
            className: d.className,
            labelId: d.labelId,
            confidence: d.confidence,
            icd10Candidate: d.icd10Candidate,
            bbox: d.bbox,
          })),
          qualityMetrics: quality,
          preferredProvider: 'agnes',
        } as Record<string, unknown>),
      });
      setAgnesSummary(text);
    } catch {
      // Zero-API-key fallback: generate explanation locally when AGNES_API_KEY is not set
      if (quality) {
        setAgnesSummary(
          buildLocalExplanationMarkdown({
            context,
            symptomsText: symptomsNote,
            quality,
            yolo: yoloResult,
            ensemble: rlEnsemble,
          })
        );
      }
    } finally {
      setAgnesLoading(false);
    }
  };

  const submitRlFeedback = async (
    feedbackType: 'approve' | 'correct_diagnosis' | 'false_positive'
  ) => {
    if (!rlSaved) return;
    setFeedbackState('Menyimpan reward Reinforcement Learning...');
    try {
      const res = await authenticatedFetch('/api/rl/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          detectionId: rlSaved.detectionId,
          feedbackType,
          correctedNotes: correctionNote.trim() || undefined,
        }),
      });
      const body = await res.json();
      setFeedbackState(
        `Reward RL tersimpan (${body.reward_score > 0 ? '+' : ''}${body.reward_score}) · Status: ${body.status} · R2 Sync: ${body.storage?.cloudflare_r2_worker}`
      );
      setShowCorrection(false);
    } catch (err) {
      setFeedbackState(err instanceof Error ? err.message : 'Gagal menyimpan umpan balik RL.');
    }
  };

  return (
    <section className="max-w-5xl mx-auto my-6 rounded-2xl border border-indigo-200 bg-white p-5 md:p-8 space-y-5 shadow-sm">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-50 text-emerald-800 text-xs font-semibold border border-emerald-200 mb-2">
            <Cpu size={14} /> AI Lokal Rp0 · OpenCV.js + ONNX Runtime Web (YOLO) + Neon/R2 RL
          </div>
          <h2 className="text-2xl font-bold text-slate-900">
            Deteksi Gigi On-Device Rp0 &amp; Reinforcement Learning ({context === 'PEDIATRIC' ? 'Anak' : 'Dewasa'})
          </h2>
          <p className="text-sm text-slate-600 mt-1">
            Ketajaman &amp; pencahayaan dicek lokal pakai <strong>OpenCV.js</strong>, deteksi area gigi berjalan langsung di perangkat via{' '}
            <strong>ONNX Runtime Web + YOLO</strong> (Rp0), opsi narasi klinis <strong>Agnes AI</strong>, lalu disimpan ke{' '}
            <strong>Neon DB + Cloudflare R2 + Workers</strong> untuk pelatihan Reinforcement Learning.
          </p>
        </div>
        {(role === 'admin' || role === 'doctor') && (
          <Link
            href="/dokter"
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border border-indigo-200 bg-indigo-50 text-indigo-800 text-sm font-medium hover:bg-indigo-100 transition-colors"
          >
            <Database size={16} /> Portal Dokter &amp; RL
          </Link>
        )}
      </div>

      {/* Photo & Optional Local ONNX Model Inputs */}
      <div className="grid md:grid-cols-2 gap-4">
        <label className="flex flex-col gap-2 rounded-xl border border-dashed border-slate-300 p-4 bg-slate-50/70 hover:bg-slate-50 cursor-pointer">
          <span className="flex items-center gap-2 font-semibold text-slate-800 text-sm">
            <Camera size={16} className="text-emerald-600" /> 1. Pilih / Ambil Foto Gigi
          </span>
          <input
            type="file"
            accept="image/jpeg,image/png,image/webp"
            capture="environment"
            className="text-sm"
            onChange={(e) => onSelectPhoto(e.target.files?.[0] ?? null)}
          />
          <span className="text-xs text-slate-500">Diproses lokal di browser via OpenCV.js &amp; ONNX Web.</span>
        </label>

        <label className="flex flex-col gap-2 rounded-xl border border-dashed border-indigo-200 p-4 bg-indigo-50/40 hover:bg-indigo-50/70 cursor-pointer">
          <span className="flex items-center gap-2 font-semibold text-slate-800 text-sm">
            <Upload size={16} className="text-indigo-600" /> 2. Model YOLO .onnx (Opsional)
          </span>
          <input
            type="file"
            accept=".onnx"
            className="text-sm"
            onChange={(e) => setModelFile(e.target.files?.[0] ?? null)}
          />
          <span className="text-xs text-slate-500">
            {modelFile
              ? `File lokal siap: ${modelFile.name}`
              : defaultR2ModelUrl
                ? `Default R2 Worker: ${defaultR2ModelUrl}`
                : 'Belum ada file .onnx — gunakan file lokal atau unggah ke R2 Worker (/v1/models/dental-yolo.onnx).'}
          </span>
        </label>
      </div>

      <div className="space-y-3">
        <label className="block text-sm font-medium text-slate-700">
          Keluhan Singkat Pasien (Opsional, ikut disimpan ke snapshot RL &amp; konteks Agnes AI)
          <input
            type="text"
            value={symptomsNote}
            onChange={(e) => setSymptomsNote(e.target.value)}
            placeholder="Contoh: geraham bawah kanan ngilu saat minum dingin..."
            className="mt-1 block w-full rounded-xl border border-slate-300 px-3 py-2 text-sm"
            maxLength={400}
          />
        </label>

        <label className="flex items-start gap-2 text-sm text-slate-700">
          <input
            type="checkbox"
            checked={consentForRl}
            onChange={(e) => setConsentForRl(e.target.checked)}
            className="mt-1"
          />
          <span>
            Simpan hasil deteksi &amp; foto terkompresi ke <strong>Neon DB + Cloudflare R2</strong> untuk peningkatan akurasi model (Reinforcement Learning).
          </span>
        </label>

        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={!photoFile || Boolean(busyStep)}
            onClick={runOnDevicePipeline}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-700 text-white px-5 py-2.5 text-sm font-semibold hover:bg-emerald-800 disabled:opacity-50 transition-colors"
          >
            <Layers size={16} />
            {busyStep || 'Jalankan Cek Kualitas OpenCV + Deteksi YOLO Lokal (Rp0)'}
          </button>

          {yoloResult && (
            <button
              type="button"
              disabled={agnesLoading || !user}
              onClick={runAgnesExplanation}
              className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 text-white px-4 py-2.5 text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50 transition-colors"
            >
              <Sparkles size={16} />
              {agnesLoading ? 'Meminta penjelasan Agnes AI...' : 'Minta Penjelasan Agnes AI (Opsional)'}
            </button>
          )}
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 p-3.5 text-sm text-rose-800 flex items-start gap-2">
          <AlertTriangle size={16} className="shrink-0 mt-0.5" />
          <span>{error}</span>
        </div>
      )}

      {/* Results Grid: Annotated Image + OpenCV Quality + YOLO Detections */}
      {(photoUrl || quality || yoloResult) && (
        <div className="grid md:grid-cols-2 gap-5 pt-2">
          {photoUrl && (
            <div className="space-y-2">
              <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
                Pratinjau &amp; Bounding Box Deteksi YOLO
              </p>
              <div className="relative rounded-xl overflow-hidden border border-slate-200 bg-slate-900">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={photoUrl} alt="Foto pemeriksaan gigi lokal" className="w-full h-auto block" />
                {yoloResult?.detections.map((det) => (
                  <div
                    key={det.id}
                    style={{
                      position: 'absolute',
                      left: `${det.bbox.xmin / 10}%`,
                      top: `${det.bbox.ymin / 10}%`,
                      width: `${(det.bbox.xmax - det.bbox.xmin) / 10}%`,
                      height: `${(det.bbox.ymax - det.bbox.ymin) / 10}%`,
                      border: `2px solid ${det.color}`,
                    }}
                    className="pointer-events-none rounded-sm"
                  >
                    <span
                      style={{ backgroundColor: det.color }}
                      className="inline-block text-[10px] font-semibold text-white px-1.5 py-0.5 rounded-br"
                    >
                      {det.className} {(det.confidence * 100).toFixed(0)}%
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-4">
            {quality && (
              <div className="rounded-xl border border-slate-200 p-4 space-y-2 bg-slate-50/70">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-sm text-slate-900">
                    Kualitas Foto ({quality.engine === 'opencv-js' ? 'OpenCV.js WASM' : 'Canvas Laplacian'})
                  </span>
                  <span
                    className={`text-xs font-bold px-2.5 py-0.5 rounded-full ${
                      quality.passed ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-800'
                    }`}
                  >
                    {quality.passed ? 'LAYAK' : 'PERLU PERBAIKAN'} · {quality.overallScore}/100
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs text-slate-700">
                  <div>Ketajaman (Laplacian): <strong>{quality.sharpnessScore}</strong></div>
                  <div>Pencahayaan (Luma): <strong>{quality.brightnessMean}/255</strong></div>
                  <div>Kontras (StdDev): <strong>{quality.contrastStdDev}</strong></div>
                  <div>Pantulan/Glare: <strong>{(quality.glareRatio * 100).toFixed(1)}%</strong></div>
                </div>
                {quality.issues.length > 0 && (
                  <ul className="list-disc pl-4 text-xs text-amber-800 space-y-0.5">
                    {quality.issues.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {yoloResult && (
              <div className="rounded-xl border border-slate-200 p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-sm text-slate-900">
                    Hasil Deteksi Lokal ({yoloResult.engine})
                  </span>
                  <span className="text-xs text-slate-500">{yoloResult.inferenceMs} ms · Rp0</span>
                </div>
                <p className="text-xs text-slate-600">{yoloResult.notice}</p>
                {yoloResult.detections.length === 0 ? (
                  <p className="text-xs text-emerald-700 bg-emerald-50 rounded-lg p-2">
                    Tidak ada area lesi mencolok yang terdeteksi pada ambang kepercayaan saat ini. Tetap konfirmasi ke dokter gigi.
                  </p>
                ) : (
                  <ul className="space-y-1.5 text-xs">
                    {yoloResult.detections.map((d) => (
                      <li key={d.id} className="flex items-center justify-between rounded-lg bg-slate-50 border px-2.5 py-1.5">
                        <span className="font-medium text-slate-800">
                          {d.labelId} <span className="text-slate-500">({d.icd10Candidate})</span>
                        </span>
                        <span className="font-semibold text-slate-700">{(d.confidence * 100).toFixed(0)}%</span>
                      </li>
                    ))}
                  </ul>
                )}
                {rlEnsemble && (
                  <div className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50/70 p-2.5 text-xs space-y-1">
                    <div className="font-semibold text-indigo-900">
                      Keputusan Agen RL (PPO Actor-Critic): {rlEnsemble.rlActionLabel} ({Math.round(rlEnsemble.rlActionConfidence * 100)}%)
                    </div>
                    <div className="text-slate-700">
                      OralClassifier-7c-RL: <strong>{rlEnsemble.classifierTopClass}</strong> ({Math.round(rlEnsemble.classifierConfidence * 100)}%) · Expected Clinician Reward V(s):{' '}
                      <strong>{rlEnsemble.rlExpectedReward >= 0 ? '+' : ''}{rlEnsemble.rlExpectedReward}</strong>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {agnesSummary && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50/40 p-4 space-y-2">
          <h3 className="font-semibold text-sm text-indigo-900 flex items-center gap-1.5">
            <Sparkles size={15} /> Ringkasan Edukatif AI Lokal &amp; Agnes AI
          </h3>
          <div className="prose prose-sm max-w-none text-slate-800">
            <ReactMarkdown>{agnesSummary}</ReactMarkdown>
          </div>
        </div>
      )}

      {/* Reinforcement Learning Capture Status + Instant Reward Controls */}
      {(rlSaveNote || rlSaved) && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="font-semibold text-emerald-900 flex items-center gap-1.5">
              <CheckCircle2 size={16} /> Pipeline Reinforcement Learning (Neon + Cloudflare R2)
            </span>
            {rlSaved && (
              <span className="text-xs font-mono text-emerald-800">
                ID: {rlSaved.detectionId} · Split: {rlSaved.trainingSplit} · Neon: {rlSaved.neon} · R2: {rlSaved.r2}
              </span>
            )}
          </div>
          {rlSaveNote && <p className="text-xs text-slate-700">{rlSaveNote}</p>}

          {rlSaved && (
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-700">
                Beri umpan balik (reward signal) agar model YOLO &amp; AI semakin akurat:
              </p>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => submitRlFeedback('approve')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 text-white px-3 py-1.5 text-xs font-semibold hover:bg-emerald-800"
                >
                  <ThumbsUp size={14} /> Deteksi Akurat (+Reward)
                </button>
                <button
                  type="button"
                  onClick={() => setShowCorrection((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-amber-600 text-white px-3 py-1.5 text-xs font-semibold hover:bg-amber-700"
                >
                  <Edit3 size={14} /> Koreksi Temuan
                </button>
                <button
                  type="button"
                  onClick={() => submitRlFeedback('false_positive')}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 text-white px-3 py-1.5 text-xs font-semibold hover:bg-rose-700"
                >
                  <ThumbsDown size={14} /> Salah / False Positive (-Reward)
                </button>
              </div>
              {showCorrection && (
                <div className="flex flex-col sm:flex-row gap-2 pt-1">
                  <input
                    type="text"
                    value={correctionNote}
                    onChange={(e) => setCorrectionNote(e.target.value)}
                    placeholder="Tulis koreksi dokter/pasien (misal: hanya stain bukan karies, kode K03.7)..."
                    className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs"
                  />
                  <button
                    type="button"
                    onClick={() => submitRlFeedback('correct_diagnosis')}
                    className="rounded-lg bg-slate-900 text-white px-3 py-1.5 text-xs font-semibold"
                  >
                    Simpan Koreksi RL
                  </button>
                </div>
              )}
              {feedbackState && <p className="text-xs font-medium text-emerald-900">{feedbackState}</p>}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
