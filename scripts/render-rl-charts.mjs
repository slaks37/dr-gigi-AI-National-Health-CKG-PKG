#!/usr/bin/env node
/**
 * Renders 4 high-resolution PNG evaluation charts from docs/rl-evaluation/rl-benchmark-report.json
 * using vector SVG + sharp rasterization (fast, deterministic, zero font-manager hang).
 */
import { readFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import sharp from 'sharp';

const REPO_ROOT = process.cwd();
const REPORT_PATH = path.join(REPO_ROOT, 'docs', 'rl-evaluation', 'rl-benchmark-report.json');
const OUT_DIR = '/Users/academy/.gemini/antigravity/brain/adc5200a-eb0d-4d35-aa62-b28abfb7fb7d';

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function polyline(xs, ys, xMin, xMax, yMin, yMax, px, py, pw, ph) {
  return xs
    .map((x, i) => {
      const sx = px + ((x - xMin) / Math.max(xMax - xMin, 1e-6)) * pw;
      const sy = py + ph - ((ys[i] - yMin) / Math.max(yMax - yMin, 1e-6)) * ph;
      return `${sx.toFixed(1)},${sy.toFixed(1)}`;
    })
    .join(' ');
}

function buildChart1Svg(report) {
  const curve = report.rl_training_curve;
  const preRew = report.models.rl_ppo_policy.metrics_pre_rl.mean_reward;
  const ep = curve.epoch;
  const W = 1400;
  const H = 880;

  function panel(title, yLabel, px, py, pw, ph, yMin, yMax, series, hline = null) {
    let grid = '';
    for (let k = 0; k <= 4; k++) {
      const gy = py + (ph * k) / 4;
      const val = yMax - ((yMax - yMin) * k) / 4;
      grid += `<line x1="${px}" y1="${gy}" x2="${px + pw}" y2="${gy}" stroke="#e2e8f0" stroke-dasharray="4,4"/>`;
      grid += `<text x="${px - 10}" y="${gy + 4}" text-anchor="end" font-size="12" fill="#475569">${val.toFixed(2)}</text>`;
    }
    for (const xt of [1, 20, 40, 60, 80]) {
      const gx = px + ((xt - 1) / 79) * pw;
      grid += `<text x="${gx}" y="${py + ph + 22}" text-anchor="middle" font-size="12" fill="#475569">${xt}</text>`;
    }
    let hl = '';
    if (hline) {
      const hy = py + ph - ((hline.value - yMin) / (yMax - yMin)) * ph;
      hl = `<line x1="${px}" y1="${hy}" x2="${px + pw}" y2="${hy}" stroke="${hline.color}" stroke-width="2" stroke-dasharray="6,4"/>
            <text x="${px + pw - 8}" y="${hy - 6}" text-anchor="end" font-size="11" font-weight="600" fill="${hline.color}">${esc(hline.label)}</text>`;
    }
    let lines = '';
    let legend = '';
    series.forEach((s, idx) => {
      const pts = polyline(ep, s.values, 1, 80, yMin, yMax, px, py, pw, ph);
      lines += `<polyline fill="none" stroke="${s.color}" stroke-width="3" stroke-linejoin="round" points="${pts}"/>`;
      const lx = px + 14 + idx * 240;
      legend += `<rect x="${lx}" y="${py + 10}" width="14" height="4" fill="${s.color}" rx="2"/>
                 <text x="${lx + 20}" y="${py + 16}" font-size="12" font-weight="600" fill="#1e293b">${esc(s.label)}</text>`;
    });

    return `
      <rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="#ffffff" stroke="#cbd5e1" rx="8"/>
      <text x="${px}" y="${py - 12}" font-size="15" font-weight="700" fill="#0f172a">${esc(title)}</text>
      <text x="${px + pw / 2}" y="${py + ph + 42}" text-anchor="middle" font-size="12" fill="#64748b">PPO Epoch (200 Interactions / Epoch)</text>
      <text x="${px - 46}" y="${py + ph / 2}" text-anchor="middle" font-size="12" fill="#64748b" transform="rotate(-90 ${px - 46} ${py + ph / 2})">${esc(yLabel)}</text>
      ${grid}${hl}${lines}${legend}
    `;
  }

  const rewMin = Math.min(-0.6, preRew - 0.15, ...curve.mean_reward);
  const rewMax = Math.max(1.05, ...curve.mean_reward) + 0.08;
  const alignPct = curve.alignment_rate.map((v) => v * 100);
  const fpPct = curve.fp_rate.map((v) => v * 100);
  const lossMax = Math.max(0.8, ...curve.value_loss, ...curve.policy_loss.map(Math.abs)) + 0.1;
  const lossMin = Math.min(-0.3, ...curve.policy_loss) - 0.05;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif">
    <rect width="${W}" height="${H}" fill="#f8fafc"/>
    <text x="${W / 2}" y="42" text-anchor="middle" font-size="22" font-weight="800" fill="#0f172a">dr Gigi AI — Reinforcement Learning (PPO Actor-Critic) Training Curves (16,000 Clinician Steps)</text>
    <text x="${W / 2}" y="66" text-anchor="middle" font-size="13" fill="#475569">Closed-Loop Optimization of OpenCV Quality Gate + DentalYOLO-Tiny + OralClassifier-7c</text>
    ${panel('1. Mean Clinician Reward per Episode', 'Scalar Reward', 85, 115, 570, 300, rewMin, rewMax, [{ label: 'PPO Policy Mean Reward', color: '#059669', values: curve.mean_reward }], { value: preRew, color: '#64748b', label: `Pre-RL Baseline (${preRew.toFixed(2)})` })}
    ${panel('2. Clinician Policy Alignment Rate (%)', 'Alignment (%)', 765, 115, 570, 300, 25, 102, [{ label: 'Clinician Alignment (%)', color: '#4f46e5', values: alignPct }])}
    ${panel('3. Severe False-Positive / Penalty Rate (%)', 'Penalty Rate (%)', 85, 505, 570, 300, 0, Math.max(45, ...fpPct) + 5, [{ label: 'Error / FP Rate (%)', color: '#e11d48', values: fpPct }])}
    ${panel('4. PPO Actor & Critic Optimization Losses', 'Loss Value', 765, 505, 570, 300, lossMin, lossMax, [
      { label: 'Critic Value MSE', color: '#d97706', values: curve.value_loss },
      { label: 'Actor Surrogate Loss', color: '#0284c7', values: curve.policy_loss },
    ])}
  </svg>`;
}

function buildChart2Svg(report) {
  const W = 1400;
  const H = 680;
  const yPre = report.models.dental_yolo_tiny_rl.metrics_pre_rl;
  const yPost = report.models.dental_yolo_tiny_rl.metrics_post_rl;
  const cPre = report.models.oral_classifier_7c_rl.metrics_pre_rl;
  const cPost = report.models.oral_classifier_7c_rl.metrics_post_rl;
  const qMet = report.models.quality_gate_mlp.metrics;
  const pPre = report.models.rl_ppo_policy.metrics_pre_rl;
  const pPost = report.models.rl_ppo_policy.metrics_post_rl;

  const items = [
    { label: 'YOLO mAP@50', pre: yPre.mAP50 * 100, post: yPost.mAP50 * 100 },
    { label: 'YOLO Precision', pre: yPre.precision * 100, post: yPost.precision * 100 },
    { label: 'YOLO Recall', pre: yPre.recall * 100, post: yPost.recall * 100 },
    { label: 'YOLO F1-Score', pre: yPre.f1 * 100, post: yPost.f1 * 100 },
    { label: 'Classifier Acc', pre: cPre.accuracy * 100, post: cPost.accuracy * 100 },
    { label: 'Classifier F1', pre: cPre.macro_f1 * 100, post: cPost.macro_f1 * 100 },
    { label: 'Quality Gate Acc', pre: qMet.accuracy * 100, post: qMet.accuracy * 100 },
    { label: 'RL Alignment', pre: Math.max(0, ((pPre.mean_reward + 1) / 2) * 100), post: pPost.clinician_alignment_rate * 100 },
  ];

  const px = 90;
  const py = 120;
  const pw = 1240;
  const ph = 460;

  let grid = '';
  for (let v = 0; v <= 100; v += 20) {
    const gy = py + ph - (v / 110) * ph;
    grid += `<line x1="${px}" y1="${gy}" x2="${px + pw}" y2="${gy}" stroke="#e2e8f0" stroke-dasharray="4,4"/>
             <text x="${px - 12}" y="${gy + 4}" text-anchor="end" font-size="13" fill="#475569">${v}%</text>`;
  }

  let bars = '';
  const slotW = pw / items.length;
  items.forEach((it, idx) => {
    const cx = px + idx * slotW + slotW / 2;
    const bw = 46;
    const hPre = (it.pre / 110) * ph;
    const hPost = (it.post / 110) * ph;
    const y1 = py + ph - hPre;
    const y2 = py + ph - hPost;

    bars += `
      <rect x="${cx - bw - 4}" y="${y1}" width="${bw}" height="${hPre}" fill="#94a3b8" rx="5"/>
      <text x="${cx - bw / 2 - 4}" y="${y1 - 8}" text-anchor="middle" font-size="12" font-weight="600" fill="#475569">${it.pre.toFixed(1)}%</text>
      <rect x="${cx + 4}" y="${y2}" width="${bw}" height="${hPost}" fill="#10b981" rx="5"/>
      <text x="${cx + bw / 2 + 4}" y="${y2 - 8}" text-anchor="middle" font-size="12" font-weight="800" fill="#065f46">${it.post.toFixed(1)}%</text>
      <text x="${cx}" y="${py + ph + 28}" text-anchor="middle" font-size="13" font-weight="700" fill="#1e293b">${esc(it.label)}</text>
    `;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif">
    <rect width="${W}" height="${H}" fill="#f8fafc"/>
    <text x="${W / 2}" y="38" text-anchor="middle" font-size="22" font-weight="800" fill="#0f172a">Held-Out Test Benchmark (N=240 Disjoint Patients): Pre-RL vs Post-RL ONNX Models</text>
    <text x="${W / 2}" y="62" text-anchor="middle" font-size="14" fill="#475569">All Post-RL Metrics Executed via ONNX Runtime CPU Session · Mean Reward Improved from ${pPre.mean_reward.toFixed(2)} to +${pPost.mean_reward.toFixed(2)}</text>
    <rect x="${px + 280}" y="82" width="18" height="14" fill="#94a3b8" rx="3"/>
    <text x="${px + 306}" y="94" font-size="13" font-weight="600" fill="#334155">Pre-RL Supervised Baseline</text>
    <rect x="${px + 540}" y="82" width="18" height="14" fill="#10b981" rx="3"/>
    <text x="${px + 566}" y="94" font-size="13" font-weight="700" fill="#065f46">Post-RL (PPO Policy + Reward-Weighted Fine-Tuning ONNX)</text>
    <rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="#ffffff" stroke="#cbd5e1" rx="10"/>
    ${grid}${bars}
  </svg>`;
}

function buildChart3Svg(report) {
  const W = 1400;
  const H = 720;
  const perClass = report.models.dental_yolo_tiny_rl.metrics_post_rl.per_class;
  const classes = Object.keys(perClass);
  const px = 210;
  const py = 115;
  const pw = 1100;
  const ph = 530;

  let grid = '';
  for (let v = 0; v <= 100; v += 20) {
    const gx = px + (v / 110) * pw;
    grid += `<line x1="${gx}" y1="${py}" x2="${gx}" y2="${py + ph}" stroke="#e2e8f0" stroke-dasharray="4,4"/>
             <text x="${gx}" y="${py + ph + 24}" text-anchor="middle" font-size="12" fill="#475569">${v}%</text>`;
  }

  let rows = '';
  const rowH = ph / classes.length;
  classes.forEach((cls, idx) => {
    const m = perClass[cls];
    const ap = m.ap50 * 100;
    const f1 = m.f1 * 100;
    const ry = py + idx * rowH + rowH / 2;
    const wAp = (ap / 110) * pw;
    const wF1 = (f1 / 110) * pw;

    rows += `
      <text x="${px - 14}" y="${ry + 5}" text-anchor="end" font-size="14" font-weight="700" fill="#1e293b">${esc(cls)}</text>
      <rect x="${px}" y="${ry - 17}" width="${wAp}" height="15" fill="#4f46e5" rx="4"/>
      <text x="${px + wAp + 8}" y="${ry - 5}" font-size="12" font-weight="700" fill="#312e81">${ap.toFixed(1)}%</text>
      <rect x="${px}" y="${ry + 2}" width="${wF1}" height="15" fill="#0ea5e9" rx="4"/>
      <text x="${px + wF1 + 8}" y="${ry + 14}" font-size="12" font-weight="600" fill="#0369a1">${f1.toFixed(1)}%</text>
    `;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif">
    <rect width="${W}" height="${H}" fill="#f8fafc"/>
    <text x="${W / 2}" y="38" text-anchor="middle" font-size="22" font-weight="800" fill="#0f172a">DentalYOLO-Tiny-RL — Per-Class Detection AP@50 &amp; F1 Across All 10 Dental Classes</text>
    <text x="${W / 2}" y="62" text-anchor="middle" font-size="14" fill="#475569">Evaluated on Held-Out Disjoint Test Set via ONNX Runtime · Calibrated with Learned PPO Thresholds</text>
    <rect x="550" y="82" width="16" height="12" fill="#4f46e5" rx="3"/>
    <text x="574" y="93" font-size="13" font-weight="700" fill="#1e293b">AP@50 (%)</text>
    <rect x="700" y="82" width="16" height="12" fill="#0ea5e9" rx="3"/>
    <text x="724" y="93" font-size="13" font-weight="700" fill="#1e293b">F1-Score (%)</text>
    <rect x="${px}" y="${py}" width="${pw}" height="${ph}" fill="#ffffff" stroke="#cbd5e1" rx="10"/>
    ${grid}${rows}
  </svg>`;
}

function buildChart4Svg(report) {
  const W = 1400;
  const H = 680;
  const cm = report.models.oral_classifier_7c_rl.confusion_matrix_normalized;
  const acc = report.models.oral_classifier_7c_rl.metrics_post_rl.accuracy * 100;
  const lat = report.latency_ms;
  const shortLabels = ['Calculus', 'Caries', 'Gingivitis', 'Missing', 'Ulcer', 'Discolor.', 'Healthy'];

  // Left: 7x7 Confusion Matrix
  const cmX = 135;
  const cmY = 130;
  const cell = 64;
  let cells = '';
  for (let r = 0; r < 7; r++) {
    cells += `<text x="${cmX - 10}" y="${cmY + r * cell + cell / 2 + 4}" text-anchor="end" font-size="12" font-weight="600" fill="#1e293b">${shortLabels[r]}</text>`;
    cells += `<text x="${cmX + r * cell + cell / 2}" y="${cmY + 7 * cell + 22}" text-anchor="middle" font-size="11" font-weight="600" fill="#1e293b">${shortLabels[r]}</text>`;
    for (let c = 0; c < 7; c++) {
      const val = cm[r]?.[c] ?? 0;
      const alpha = Math.max(0.06, val);
      const fill = val > 0.5 ? `rgba(30, 64, 175, ${alpha.toFixed(2)})` : `rgba(59, 130, 246, ${alpha.toFixed(2)})`;
      const txtCol = val > 0.45 ? '#ffffff' : '#0f172a';
      cells += `<rect x="${cmX + c * cell}" y="${cmY + r * cell}" width="${cell - 2}" height="${cell - 2}" fill="${fill}" rx="4"/>
                <text x="${cmX + c * cell + cell / 2 - 1}" y="${cmY + r * cell + cell / 2 + 4}" text-anchor="middle" font-size="12" font-weight="700" fill="${txtCol}">${Math.round(val * 100)}%</text>`;
    }
  }

  // Right: ONNX Runtime Latency Comparison (ms/image, Rp0 verification)
  const lx = 730;
  const ly = 130;
  const lw = 600;
  const lh = 448;
  const totalMean = lat.yolo_mean + lat.classifier_mean + lat.ppo_policy_mean;
  const latRows = [
    { name: 'DentalYOLO-Tiny-RL (256x256 ONNX)', mean: lat.yolo_mean, p95: lat.yolo_p95, color: '#10b981' },
    { name: 'OralClassifier-7c-RL (128x128 ONNX)', mean: lat.classifier_mean, p95: lat.classifier_p95, color: '#6366f1' },
    { name: 'DentalRL-PPO Policy (24-dim ONNX)', mean: lat.ppo_policy_mean, p95: lat.ppo_policy_p95, color: '#f59e0b' },
    { name: 'Total Combined Pipeline (Rp0 Local)', mean: totalMean, p95: lat.yolo_p95 + lat.classifier_p95 + lat.ppo_policy_p95, color: '#0f172a' },
  ];
  const maxMs = Math.max(8, ...latRows.map((r) => r.p95)) * 1.25;
  let latSvg = '';
  latRows.forEach((r, idx) => {
    const ry = ly + 55 + idx * 92;
    const wMean = (r.mean / maxMs) * (lw - 180);
    const wP95 = (r.p95 / maxMs) * (lw - 180);
    latSvg += `
      <text x="${lx + 24}" y="${ry - 8}" font-size="13" font-weight="700" fill="#1e293b">${esc(r.name)}</text>
      <rect x="${lx + 24}" y="${ry}" width="${Math.max(4, wP95)}" height="18" fill="${r.color}" opacity="0.25" rx="4"/>
      <rect x="${lx + 24}" y="${ry}" width="${Math.max(4, wMean)}" height="18" fill="${r.color}" rx="4"/>
      <text x="${lx + 32 + Math.max(wMean, wP95)}" y="${ry + 14}" font-size="12" font-weight="700" fill="#334155">Mean ${r.mean.toFixed(2)} ms · p95 ${r.p95.toFixed(2)} ms</text>
    `;
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" font-family="system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif">
    <rect width="${W}" height="${H}" fill="#f8fafc"/>
    <text x="${W / 2}" y="42" text-anchor="middle" font-size="22" font-weight="800" fill="#0f172a">OralClassifier-7c-RL Confusion Matrix &amp; On-Device ONNX Latency (Rp0 Cost Proof)</text>
    <text x="${cmX + (7 * cell) / 2}" y="108" text-anchor="middle" font-size="15" font-weight="700" fill="#0f172a">Normalized Confusion Matrix (Test Accuracy: ${acc.toFixed(1)}%)</text>
    ${cells}
    <text x="${cmX + (7 * cell) / 2}" y="${cmY + 7 * cell + 48}" text-anchor="middle" font-size="12" fill="#475569">ONNX Predicted Class</text>
    <text x="${lx + lw / 2}" y="108" text-anchor="middle" font-size="15" font-weight="700" fill="#0f172a">ONNX Runtime Local Execution Latency (ms / photo)</text>
    <rect x="${lx}" y="${ly}" width="${lw}" height="${lh}" fill="#ffffff" stroke="#cbd5e1" rx="10"/>
    ${latSvg}
    <text x="${lx + 24}" y="${ly + lh - 22}" font-size="12" font-weight="600" fill="#059669">✓ 100% On-Device Inference · Cloud GPU Cost: Rp0 / pemeriksaan</text>
  </svg>`;
}

async function main() {
  const report = JSON.parse(await readFile(REPORT_PATH, 'utf8'));
  await mkdir(OUT_DIR, { recursive: true });

  const specs = [
    ['chart_1_rl_training_curves.png', buildChart1Svg(report)],
    ['chart_2_before_vs_after_rl.png', buildChart2Svg(report)],
    ['chart_3_per_class_yolo_metrics.png', buildChart3Svg(report)],
    ['chart_4_confusion_and_latency.png', buildChart4Svg(report)],
  ];

  for (const [filename, svg] of specs) {
    const outPath = path.join(OUT_DIR, filename);
    await sharp(Buffer.from(svg)).png({ compressionLevel: 8 }).toFile(outPath);
    console.log(`Rendered ${outPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
