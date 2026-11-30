/**
 * 100% On-Device (Zero API Key / Rp0) Dental Screening Report & Triage Consultation Engine.
 * Combines outputs from the 4 local ONNX models (OpenCV QualityGate, DentalYOLO-Tiny-RL,
 * OralClassifier-7c-RL, DentalRL-PPO-Policy) with deterministic red-flag triage & ICD-10 K00-K14
 * candidate mapping so checkup, pediatric checkup, and consultation work with ZERO cloud API keys.
 */

import { analyzeDentalPhotoQuality, type DentalQualityMetrics } from './opencv-quality';
import { runLocalYoloDentalDetection, type DentalYoloDetection, type LocalYoloRunResult } from './yolo-onnx';
import { runOnDeviceRlEnsemble, type RlEnsembleSummary } from './rl-ensemble';

const ACTION_RECOMMENDATIONS: Record<string, string[]> = {
  caries: ['Pemeriksaan Klinis Dokter Gigi', 'Restorasi / Penambalan Gigi (bila terkonfirmasi)', 'Sikat gigi 2x sehari dengan pasta berfluoride'],
  calculus: ['Scaling / Pembersihan Karang Gigi', 'Edukasi dental floss & teknik sikat gigi Bass', 'Kontrol rutin 6 bulan'],
  gingivitis: ['Pemeriksaan Periodontal & Scaling', 'Sikat gigi lembut di tepi gusi', 'Evaluasi perdarahan gusi'],
  plaque: ['Pembersihan Plak & Edukasi Kebersihan Mulut', 'Kurangi makanan/minuman tinggi gula', 'Sikat gigi pagi setelah sarapan & malam sebelum tidur'],
  ulcer: ['Evaluasi Mukosa Oral', 'Hindari makanan pedas/asam/keras sementara', 'Periksa ke dokter gigi bila sariawan menetap > 2 minggu'],
  discoloration: ['Evaluasi Penyebab Perubahan Warna (Stain Ekstrinsik vs Intrinsik)', 'Polishing / Prophylaxis bila indikasi'],
  tooth_fracture: ['Pemeriksaan Struktur Gigi & Vitalitas Pulpa', 'Foto Rontgen Periapikal bila indikasi', 'Hindari mengunyah keras pada sisi tersebut'],
  root_remnant: ['Pemeriksaan Klinis & Radiografi Sisa Akar', 'Rencana Pencabutan / Perawatan sesuai indikasi dokter gigi'],
  missing_tooth: ['Evaluasi Ruang Edentulous & Oklusi', 'Konsultasi Rehabilitasi / Gigi Tiruan bila diperlukan'],
  healthy_tooth: ['Kontrol Rutin Dokter Gigi Setiap 6 Bulan', 'Pertahankan sikat gigi 2x sehari dengan pasta berfluoride'],
};

function detectRedFlagSymptoms(text: string): boolean {
  return /bengkak\s*(pipi|wajah|rahang|leher)|sulit\s*(napas|bernapas|menelan|buka\s*mulut)|demam\s*tinggi|nanah\s*banyak/i.test(text);
}

export function buildLocalExplanationMarkdown(params: {
  context: 'ADULT' | 'PEDIATRIC';
  patientName?: string;
  patientAge?: string;
  symptomsText?: string;
  quality: DentalQualityMetrics;
  yolo: LocalYoloRunResult;
  ensemble: RlEnsembleSummary | null;
}): string {
  const { context, patientName, patientAge, symptomsText, quality, yolo, ensemble } = params;
  const isEmergency = detectRedFlagSymptoms(symptomsText || '');
  const dets = yolo.detections;

  const actionsSet = new Set<string>();
  dets.forEach((d) => {
    (ACTION_RECOMMENDATIONS[d.className] || ACTION_RECOMMENDATIONS.healthy_tooth).forEach((a) => actionsSet.add(a));
  });
  if (actionsSet.size === 0) {
    ACTION_RECOMMENDATIONS.healthy_tooth.forEach((a) => actionsSet.add(a));
  }

  const lines: string[] = [];
  lines.push(`### Ringkasan Pemeriksaan AI Lokal Rp0 (${context === 'PEDIATRIC' ? 'Anak' : 'Dewasa'})`);
  if (patientName || patientAge) {
    lines.push(`- **Pasien:** ${patientName || 'Pasien'}${patientAge ? ` (${patientAge} tahun)` : ''}`);
  }
  lines.push(`- **Kualitas Foto (OpenCV.js):** ${quality.overallScore}/100 (${quality.passed ? 'Layak' : 'Perlu Pencahayaan/Fokus Lebih Baik'})`);
  if (ensemble) {
    lines.push(`- **Klasifikasi OralClassifier-7c-RL:** ${ensemble.classifierTopClass} (${Math.round(ensemble.classifierConfidence * 100)}%)`);
    lines.push(`- **Keputusan Kebijakan Agen PPO RL:** ${ensemble.rlActionLabel} (Expected Reward \`${ensemble.rlExpectedReward >= 0 ? '+' : ''}${ensemble.rlExpectedReward}\`)`);
  }

  if (isEmergency) {
    lines.push('\n### Peringatan Tanda Bahaya (Red Flag)');
    lines.push('- Keluhan menunjukkan potensi kegawatdaruratan odontogenik (bengkak wajah/sulit menelan/napas). **Segera periksakan ke IGD atau Dokter Gigi hari ini.**');
  }

  lines.push('\n### Temuan Deteksi Visual (ONNX Runtime Web — Tanpa Cloud API)');
  if (!quality.passed && quality.issues.length > 0) {
    lines.push(`- Catatan kualitas foto: ${quality.issues.join(' ')}`);
  }
  if (dets.length === 0) {
    lines.push('- Tidak tampak area lesi karies/kalkulus yang melewati ambang kalibrasi RL pada foto ini. Pemeriksaan klinis langsung tetap diperlukan.');
  } else {
    dets.forEach((d, idx) => {
      lines.push(`- **Temuan ${idx + 1}:** ${d.labelId} — kandidat referensi ICD-10 \`${d.icd10Candidate}\` (skor deteksi lokal ${Math.round(d.confidence * 100)}%, *perlu konfirmasi dokter gigi*)`);
    });
  }

  lines.push('\n### Rekomendasi Tindak Lanjut');
  Array.from(actionsSet)
    .slice(0, 5)
    .forEach((act) => lines.push(`- ${act}`));

  lines.push('\n---\n*Disclaimer: Analisis ini dijalankan 100% lokal di perangkat menggunakan model ONNX + Reinforcement Learning (Rp0, tanpa API key eksternal) sebagai skrining awal, bukan diagnosis definitif dokter gigi.*');
  return lines.join('\n');
}

/**
 * Produces the full `{ json_output, markdown_report }` structure expected by
 * `/checkup` and `/checkup-anak` completely on-device without Agnes/Gemini API keys.
 */
export async function runFullLocalCheckupAnalysis(params: {
  context: 'ADULT' | 'PEDIATRIC';
  sources: Array<File | string>;
  patientName?: string;
  patientAge?: string;
  symptomsText?: string;
}) {
  const allFindings: Array<{
    image_index: number;
    tooth_number: string;
    tooth_name: string;
    medis: string;
    icd10: string;
    caries_depth: string;
    confidence_score: string;
    lokasi_sakit: DentalYoloDetection['bbox'];
  }> = [];

  let firstQuality: DentalQualityMetrics | null = null;
  let firstYolo: LocalYoloRunResult | null = null;
  let firstEnsemble: RlEnsembleSummary | null = null;

  for (let idx = 0; idx < params.sources.length; idx++) {
    const src = params.sources[idx];
    const quality = await analyzeDentalPhotoQuality(src, { preferOpenCv: true });
    const yolo = await runLocalYoloDentalDetection(src);

    let ensemble: RlEnsembleSummary | null = null;
    if (idx === 0) {
      firstQuality = quality;
      firstYolo = yolo;
      const imgEl = await new Promise<HTMLImageElement>((resolve, reject) => {
        const isF = typeof src !== 'string';
        const u = typeof src === 'string' ? src : URL.createObjectURL(src);
        const im = new Image();
        im.crossOrigin = 'anonymous';
        im.onload = () => {
          if (isF) URL.revokeObjectURL(u);
          resolve(im);
        };
        im.onerror = () => {
          if (isF) URL.revokeObjectURL(u);
          reject(new Error('Image load failed'));
        };
        im.src = u;
      }).catch(() => null);

      if (imgEl) {
        ensemble = await runOnDeviceRlEnsemble({
          imageElement: imgEl,
          quality,
          yoloClassMaxScores: yolo.classMaxScores ?? new Array<number>(10).fill(0),
          symptomUrgent: detectRedFlagSymptoms(params.symptomsText || ''),
        });
        firstEnsemble = ensemble;
      }
    }

    for (const det of yolo.detections) {
      if (det.className === 'healthy_tooth') continue;
      allFindings.push({
        image_index: idx,
        tooth_number: '-',
        tooth_name: 'Area Intraoral (Deteksi Lokal ONNX)',
        medis: det.labelId,
        icd10: det.icd10Candidate,
        caries_depth: det.className === 'caries' ? 'Dugaan Karies (Perlu Pemeriksaan Dokter)' : 'Non-Karies',
        confidence_score: `${Math.round(det.confidence * 100)}% (Lokal ONNX-RL)`,
        lokasi_sakit: det.bbox,
      });
    }
  }

  const q = firstQuality!;
  const y = firstYolo!;
  const isEmergency = detectRedFlagSymptoms(params.symptomsText || '');
  const isInvalid = firstEnsemble?.qualityGateDecision === 'INVALID_NON_ORAL';

  const status = isInvalid ? 'INVALID' : allFindings.length > 0 ? 'SAKIT' : 'SEHAT';
  const urgencyLevel = isEmergency ? 'DARURAT' : allFindings.length > 0 ? 'PERLU_TINDAKAN' : 'NORMAL';

  const markdownReport = buildLocalExplanationMarkdown({
    context: params.context,
    patientName: params.patientName,
    patientAge: params.patientAge,
    symptomsText: params.symptomsText,
    quality: q,
    yolo: y,
    ensemble: firstEnsemble,
  });

  return {
    json_output: {
      status: 'success',
      is_dental_image: !isInvalid,
      analysis_state: !q.passed ? 'LOW_QUALITY' : allFindings.length > 0 ? 'REVIEW_REQUIRED' : 'NO_VISIBLE_FINDINGS',
      patient_id: 'local-onnx-rl',
      patient_name: params.patientName || 'Pasien',
      patient_age: params.patientAge || '-',
      timestamp: new Date().toISOString(),
      analysis_type: params.context === 'PEDIATRIC' ? 'LOCAL_ONNX_RL_PEDIATRIC' : 'LOCAL_ONNX_RL_ADULT',
      symptoms_analysis: {
        category: isEmergency ? 'Tanda Bahaya / Darurat' : params.symptomsText?.trim() ? 'Keluhan Terlapor' : 'Skrining Visual Lokal',
        interpretation: params.symptomsText?.trim() || 'Dievaluasi menggunakan 4 model ONNX + PPO Reinforcement Learning di perangkat (Rp0).',
      },
      findings: allFindings,
      summary: {
        status,
        pesan: isInvalid
          ? 'Foto terdeteksi bukan area rongga mulut yang jelas. Mohon ambil foto ulang memperlihatkan gigi dan gusi.'
          : allFindings.length > 0
            ? `Ditemukan ${allFindings.length} area kandidat temuan visual oleh model ONNX-RL lokal. Konfirmasi ke dokter gigi diperlukan.`
            : 'Tidak tampak kavitas/lesi mencolok pada skrining visual lokal; tetap lakukan pemeriksaan dokter gigi berkala.',
      },
      urgency_level: urgencyLevel,
      action_required:
        allFindings.length > 0
          ? ['Pemeriksaan Dokter Gigi', 'Evaluasi Klinis & Scaling/Restorasi sesuai indikasi']
          : ['Kontrol Rutin 6 Bulan', 'Sikat Gigi 2x Sehari dengan Pasta Berfluoride'],
      is_emergency: isEmergency,
    },
    markdown_report: markdownReport,
  };
}

/**
 * Zero-API-key interactive dental triage consultation responder for `/consultation`.
 * Uses local ONNX vision models when a photo is attached and structured PDGI/WHO symptom triage.
 */
export async function runLocalConsultationReply(params: {
  message: string;
  imageDataUrl?: string | null;
  turnCount: number;
}): Promise<string> {
  const msg = params.message.trim();
  const isEmergency = detectRedFlagSymptoms(msg);

  if (params.imageDataUrl) {
    const report = await runFullLocalCheckupAnalysis({
      context: 'ADULT',
      sources: [params.imageDataUrl],
      symptomsText: msg,
    });
    const topFinding = report.json_output.findings[0];
    return JSON.stringify({
      json_output: {
        status: 'success',
        analysis_type: 'LOCAL_ONNX_CONSULTATION',
        diagnosa_utama: {
          medis: topFinding?.medis || 'Skrining Visual Lokal (Perlu Pemeriksaan Dokter Gigi)',
          icd10: topFinding?.icd10 || 'Z01.2',
          tooth_number: '-',
          confidence_score: topFinding?.confidence_score || 'Belum tervalidasi',
        },
        urgency_level: report.json_output.urgency_level,
        is_emergency: report.json_output.is_emergency,
        action_required: report.json_output.action_required,
      },
      markdown_report: report.markdown_report,
    });
  }

  if (isEmergency) {
    return '⚠️ **Peringatan Kegawatdaruratan Gigi:** Keluhan Anda mencakup tanda bahaya (bengkak wajah/rahang, sulit menelan/napas, atau demam tinggi). Jangan menunda — **segera kunjungi IGD Rumah Sakit atau Dokter Gigi hari ini** untuk penanganan infeksi akut.';
  }

  if (/berdenyut|malam|spontan|tidak bisa tidur/i.test(msg)) {
    return 'Keluhan **nyeri berdenyut spontan / malam hari** mengarah pada dugaan iritasi pulpa dalam (*pulpitis*, kandidat ICD-10 `K04.0` — perlu uji vitalitas & foto rontgen oleh dokter gigi).\n\n1. Sudah berapa hari nyeri ini berlangsung?\n2. Gigi sebelah mana yang terasa sakit (atas/bawah, depan/geraham)?\n3. Anda juga dapat melampirkan **foto gigi** di kolom chat ini agar dianalisis langsung oleh model **ONNX-RL lokal (Rp0)**.';
  }

  if (/ngilu|dingin|manis|lubang|hitam/i.test(msg)) {
    return 'Keluhan **ngilu saat dingin/manis atau tampak lubang** sering berkaitan dengan dugaan karies email/dentin (kandidat ICD-10 `K02.9`) atau hipersensitivitas dentin.\n\n- Apakah nyeri langsung hilang setelah rangsang dingin/manis berhenti, atau bertahan lama?\n- Silakan kirimkan **foto area gigi** bila memungkinkan agar model **DentalYOLO-Tiny-RL** kami dapat menandai area lesi secara lokal.';
  }

  if (/berdarah|gusi|karang|bau mulut/i.test(msg)) {
    return 'Keluhan **gusi mudah berdarah saat menyikat gigi atau karang gigi** umumnya mengarah pada dugaan peradangan gusi (*gingivitis*, `K05.0`) akibat akumulasi plak/kalkulus (`K03.6`).\n\n- Apakah ada gigi yang terasa goyang atau gusi tampak turun (resesi)?\n- Disarankan menjadwalkan *scaling* di dokter gigi serta menyikat gigi lembut 2x sehari. Anda juga bisa mengunggah foto gusi/gigi untuk skrining visual lokal.';
  }

  if (/sariawan|perih|putih|luka/i.test(msg)) {
    return 'Untuk **sariawan / lesi mukosa mulut** (kandidat `K12.0`):\n\n1. Sudah berapa hari luka/sariawan tersebut muncul? *(Bila menetap > 14 hari tanpa membaik, wajib diperiksa langsung oleh dokter gigi)*.\n2. Hindari makanan pedas/asam sementara dan jaga kebersihan mulut. Anda dapat melampirkan foto area tersebut untuk dievaluasi secara lokal.';
  }

  if (params.turnCount >= 2) {
    return JSON.stringify({
      json_output: {
        status: 'success',
        analysis_type: 'LOCAL_TRIAGE_CONSULTATION',
        diagnosa_utama: {
          medis: 'Anamnesa Awal Tercatat — Perlu Pemeriksaan Klinis Dokter Gigi',
          icd10: 'Z01.2',
          tooth_number: '-',
          confidence_score: 'Belum tervalidasi',
        },
        urgency_level: 'PERLU_TINDAKAN',
        is_emergency: false,
        action_required: ['Pemeriksaan Klinis Dokter Gigi', 'Unggah Foto di Menu Check-up ONNX-RL'],
      },
      markdown_report: `### Ringkasan Konsultasi Awal (Mode Lokal Rp0)\n- **Keluhan Terakhir:** ${msg}\n- **Rekomendasi:** Lakukan pemeriksaan langsung ke dokter gigi terdekat (lihat menu **Klinik Terdekat**) atau unggah foto gigi untuk deteksi bounding-box menggunakan 4 model **ONNX + PPO RL**.\n\n---\n*Disclaimer: Skrining edukatif awal tanpa API eksternal; diagnosis pasti memerlukan pemeriksaan fisik dokter gigi.*`,
    });
  }

  return 'Terima kasih atas informasinya. Agar asisten triase lokal **dr Gigi AI (Mode Rp0 Tanpa API Key)** dapat mengerucutkan dugaan awal:\n\n1. Di bagian gigi mana keluhan dirasakan (rahang atas/bawah, gigi depan/geraham)?\n2. Apakah disertai rasa ngilu dingin, nyeri berdenyut spontan, gusi berdarah, atau bengkak?\n3. Anda juga dapat menekan ikon kamera/unggah untuk mengirim **foto gigi** yang akan dipindai langsung di perangkat Anda menggunakan **OpenCV.js + ONNX YOLO-RL**.';
}

/**
 * Zero-API-key (Rp0) local Anthropometry & Vital-Sign Screening fallback for `/antropometri`.
 * Computes real BMI & nutritional status from measured inputs, evaluates media sharpness/lighting
 * via OpenCV.js/Canvas, checks vital-sign red flags, and never fabricates unmeasured height/weight.
 */
export async function runLocalAnthropometryAnalysis(params: {
  sessionType: 'posture' | 'face_rppg' | 'dual';
  sources: Array<File | string>;
  patientData: {
    name?: string;
    age?: string;
    height?: string;
    weight?: string;
    headCircumference?: string;
    armCircumference?: string;
    earHealth?: string;
    earNotes?: string;
    eyeHealth?: string;
    eyeNotes?: string;
    dentalHealth?: string;
    dentalNotes?: string;
    colorBlindness?: string;
    bloodPressureSystolic?: string;
    bloodPressureDiastolic?: string;
    pulseRate?: string;
    bodyTemperature?: string;
  };
}): Promise<{
  json_output: Record<string, unknown>;
  markdown_report: string;
}> {
  const firstSource = params.sources[0];
  let quality: DentalQualityMetrics | null = null;
  if (firstSource) {
    try {
      quality = await analyzeDentalPhotoQuality(firstSource);
    } catch {
      quality = null;
    }
  }

  const p = params.patientData;
  const heightCm = Number.parseFloat(p.height || '');
  const weightKg = Number.parseFloat(p.weight || '');
  const hasMeasuredBmi = Number.isFinite(heightCm) && heightCm > 30 && Number.isFinite(weightKg) && weightKg > 1;
  const bmi = hasMeasuredBmi ? Number((weightKg / Math.pow(heightCm / 100, 2)).toFixed(1)) : null;

  let nutritionalStatus = 'Perlu Pengukuran Alat Ukur Fisik (TB & BB)';
  if (bmi !== null) {
    if (bmi < 18.5) nutritionalStatus = 'Berat Badan Kurang (Underweight)';
    else if (bmi < 25.0) nutritionalStatus = 'Gizi Baik / Normal';
    else if (bmi < 30.0) nutritionalStatus = 'Berat Badan Lebih (Overweight)';
    else nutritionalStatus = 'Obesitas';
  }

  const sys = Number.parseFloat(p.bloodPressureSystolic || '');
  const dia = Number.parseFloat(p.bloodPressureDiastolic || '');
  const pulse = Number.parseFloat(p.pulseRate || '');
  const temp = Number.parseFloat(p.bodyTemperature || '');

  const isEmergency =
    (Number.isFinite(sys) && sys >= 180) ||
    (Number.isFinite(dia) && dia >= 120) ||
    (Number.isFinite(temp) && temp >= 39.5) ||
    (Number.isFinite(pulse) && (pulse >= 130 || pulse <= 42));

  const needsAction =
    isEmergency ||
    (bmi !== null && (bmi < 18.5 || bmi >= 25)) ||
    (Number.isFinite(sys) && sys >= 140) ||
    (Number.isFinite(dia) && dia >= 90) ||
    p.earHealth === 'Ada Kelainan' ||
    p.eyeHealth === 'Ada Kelainan' ||
    p.dentalHealth === 'Ada Kelainan';

  const urgencyLevel = isEmergency ? 'DARURAT' : needsAction ? 'PERLU_TINDAKAN' : 'NORMAL';
  const qualitySharp = quality ? quality.sharpnessScore >= 35 && quality.brightnessMean >= 45 : true;

  const findings: Array<Record<string, unknown>> = [];
  if (bmi !== null && (bmi < 18.5 || bmi >= 25)) {
    findings.push({
      medis: `Skrining Indeks Massa Tubuh: ${nutritionalStatus} (IMT ${bmi} kg/m²)`,
      icd10: bmi < 18.5 ? 'R63.6' : bmi >= 30 ? 'E66.9' : 'E66.3',
      confidence_score: 'Pengukuran Terinput',
    });
  }
  if (Number.isFinite(sys) && Number.isFinite(dia) && (sys >= 140 || dia >= 90)) {
    findings.push({
      medis: `Tekanan Darah Meningkat (${sys}/${dia} mmHg — Perlu Konfirmasi Nakes)`,
      icd10: 'R03.0',
      confidence_score: 'Pengukuran Terinput',
    });
  }
  if (p.dentalHealth === 'Ada Kelainan') {
    findings.push({
      medis: `Catatan Gigi & Mulut: ${p.dentalNotes || 'Perlu pemeriksaan dokter gigi'}`,
      icd10: 'K02.9',
      confidence_score: 'Belum tervalidasi',
    });
  }

  const markdownReport = [
    `### 👤 Data Pasien & Parameter Klinis (Mode Skrining Lokal Rp0)`,
    `- **Nama:** ${p.name?.trim() || 'Pasien'}`,
    `- **Umur:** ${p.age ? `${p.age} Tahun` : 'Tidak diisi'}`,
    `- **Antropometri Terukur:** ${hasMeasuredBmi ? `TB ${heightCm} cm, BB ${weightKg} kg (IMT **${bmi} kg/m²** — ${nutritionalStatus})` : 'TB/BB belum diinput dari alat ukur fisik (stadiometer & timbangan terkalibrasi)'}`,
    `- **Tanda Vital:** TD ${Number.isFinite(sys) && Number.isFinite(dia) ? `${sys}/${dia} mmHg` : 'Tidak diisi'}, Nadi ${Number.isFinite(pulse) ? `${pulse} bpm` : 'Tidak diisi'}, Suhu ${Number.isFinite(temp) ? `${temp} °C` : 'Tidak diisi'}`,
    ``,
    `### 🔍 Evaluasi Kualitas Media (OpenCV.js Lokal)`,
    quality
      ? `- **Kualitas Citra:** Skor **${quality.overallScore}/100** (Ketajaman ${quality.sharpnessScore.toFixed(1)}, Pencahayaan ${quality.brightnessMean.toFixed(0)}/255 — ${qualitySharp ? 'Memadai untuk dokumentasi skrining' : 'Disarankan pencahayaan lebih terang & kamera stabil'})`
      : `- **Media:** Berkas diterima untuk dokumentasi lokal.`,
    `- **Catatan Akurasi Klinis:** Sesuai standar keselamatan medis, estimasi tinggi/berat badan atau tanda vital tidak dikarang dari foto tunggal; gunakan hasil alat ukur fisik terstandar.`,
    ``,
    `### 🩺 Ringkasan Pemeriksaan Fisik`,
    `- **Mata:** ${p.eyeHealth || 'Normal'} ${p.eyeNotes ? `(${p.eyeNotes})` : ''}`,
    `- **Telinga:** ${p.earHealth || 'Normal'} ${p.earNotes ? `(${p.earNotes})` : ''}`,
    `- **Gigi & Mulut:** ${p.dentalHealth || 'Normal'} ${p.dentalNotes ? `(${p.dentalNotes})` : ''}`,
    `- **Buta Warna:** ${p.colorBlindness || 'Normal'}`,
    ``,
    `### 💡 Rekomendasi Tindak Lanjut`,
    isEmergency
      ? `- ⚠️ **DARURAT:** Parameter tanda vital berada pada rentang bahaya. Segera lakukan evaluasi langsung di fasilitas kesehatan / IGD.`
      : needsAction
        ? `- Jadwalkan konsultasi tenaga medis / Puskesmas / klinik terdekat untuk evaluasi parameter yang memerlukan perhatian.`
        : `- Pertahankan pola gizi seimbang, aktivitas fisik rutin minimal 150 menit/minggu, dan pemeriksaan berkala CKG/PKG.`,
    ``,
    `---`,
    `*Disclaimer: Hasil ini merupakan skrining awal berbasis kalkulasi antropometri lokal & pemeriksaan kualitas citra OpenCV.js (Rp0 tanpa API berbayar), bukan diagnosis medis definitif.*`,
  ].join('\n');

  return {
    json_output: {
      status: 'success',
      analysis_state: 'REVIEW_REQUIRED',
      patient_id: `mcu_${Date.now()}`,
      patient_name: p.name?.trim() || 'Pasien',
      patient_age: p.age || '-',
      timestamp: new Date().toISOString(),
      analysis_type: 'LOCAL_ANTHROPOMETRY_SCREENING_RP0',
      media_match_status: qualitySharp ? 'MATCH' : 'LOW_QUALITY',
      detected_media_type: params.sessionType === 'posture' ? 'FULL_BODY' : params.sessionType === 'face_rppg' ? 'FACE_ONLY' : 'DUAL',
      nutrition_metrics: {
        height_cm: hasMeasuredBmi ? heightCm : null,
        weight_kg: hasMeasuredBmi ? weightKg : null,
        imt: bmi ?? '-',
        z_score: 'Perlu tabel WHO antropometri sesuai usia',
      },
      clinical_summary: {
        nutritional_status: nutritionalStatus,
        risk_category: isEmergency ? 'Tinggi' : needsAction ? 'Sedang' : 'Rendah',
      },
      posture_analysis: {
        condition: qualitySharp ? 'Dokumentasi Visual Tersimpan (Perlu Evaluasi Fisik Nakes)' : 'Kualitas Foto Kurang Tajam/Terang',
        icd10: 'Z00.00',
      },
      findings,
      summary: {
        status: qualitySharp ? (needsAction ? 'PERLU_PERHATIAN' : 'NORMAL') : 'INVALID',
        pesan: hasMeasuredBmi
          ? `IMT terukur ${bmi} kg/m² (${nutritionalStatus}). Konfirmasi dengan tenaga kesehatan untuk tindak lanjut CKG/PKG.`
          : 'Masukkan hasil pengukuran Tinggi Badan (cm) dan Berat Badan (kg) dari alat ukur fisik untuk kalkulasi IMT akurat.',
      },
      urgency_level: urgencyLevel,
      action_required: isEmergency
        ? ['Evaluasi Segera di IGD / Fasilitas Kesehatan']
        : needsAction
          ? ['Konsultasi Dokter / Puskesmas', 'Pemantauan Gizi & Tanda Vital']
          : ['Edukasi Gizi Seimbang', 'Pemeriksaan Berkala CKG/PKG'],
      is_emergency: isEmergency,
    },
    markdown_report: markdownReport,
  };
}
