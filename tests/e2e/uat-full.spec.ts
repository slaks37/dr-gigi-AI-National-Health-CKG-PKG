import { test, expect } from '@playwright/test';

// 640x480 synthetic oral cavity SVG -> PNG generated inline as Buffer for deterministic UAT
const SAMPLE_SVG = `<svg width="640" height="480" xmlns="http://www.w3.org/2000/svg">
  <rect width="640" height="480" fill="#d96b78"/>
  <ellipse cx="320" cy="240" rx="260" ry="160" fill="#b83b4a"/>
  <rect x="130" y="150" width="60" height="80" rx="12" fill="#f7f4eb" stroke="#cbbfa8" stroke-width="3"/>
  <rect x="195" y="145" width="65" height="88" rx="12" fill="#faf8f0" stroke="#cbbfa8" stroke-width="3"/>
  <rect x="265" y="142" width="70" height="92" rx="12" fill="#faf8f0" stroke="#cbbfa8" stroke-width="3"/>
  <circle cx="298" cy="195" r="14" fill="#2d1e18"/>
  <rect x="340" y="145" width="65" height="88" rx="12" fill="#faf8f0" stroke="#cbbfa8" stroke-width="3"/>
  <rect x="410" y="150" width="60" height="80" rx="12" fill="#f5eedc" stroke="#d4af37" stroke-width="4"/>
  <rect x="145" y="255" width="58" height="75" rx="12" fill="#f7f4eb" stroke="#cbbfa8" stroke-width="3"/>
  <rect x="208" y="258" width="62" height="78" rx="12" fill="#faf8f0" stroke="#cbbfa8" stroke-width="3"/>
  <rect x="275" y="258" width="65" height="78" rx="12" fill="#faf8f0" stroke="#cbbfa8" stroke-width="3"/>
</svg>`;

async function makeSamplePngBuffer(): Promise<Buffer> {
  const sharp = (await import('sharp')).default;
  return sharp(Buffer.from(SAMPLE_SVG)).png().toBuffer();
}

test('CTO & QA Full UAT: homepage, /dokter, /rl-studio, /checkup ONNX-RL without freeze, /consultation, and /antropometri', async ({ page }) => {
  test.setTimeout(90_000);
  const brokenStaticAssets: string[] = [];
  page.on('response', (res) => {
    const u = res.url();
    if (res.status() >= 400 && (u.includes('/ort/') || u.includes('/dental-rl-models/') || u.includes('/_next/'))) {
      brokenStaticAssets.push(`${res.status()} ${u}`);
    }
  });

  // 1. Homepage: no admin links, has free clinic finder
  await page.goto('/');
  await expect(page.locator('header')).not.toContainText('RL Studio');
  await expect(page.locator('header')).not.toContainText('Ruang SONRI');
  await expect(page.getByRole('button', { name: /Deteksi Lokasi Saya/i })).toBeVisible();

  // 2. /dokter portal & /rl-studio charts
  await page.goto('/dokter');
  await expect(page.getByRole('heading', { name: /Pusat Kendali Dokter Gigi/i })).toBeVisible();
  await expect(page.getByRole('link', { name: /Buka RL Studio/i })).toBeVisible();
  await expect(page.getByRole('link', { name: /Buka Ruang SONRI/i })).toBeVisible();

  await page.goto('/rl-studio');
  await expect(page.getByRole('heading', { name: /Reinforcement Learning Studio/i })).toBeVisible();
  await expect(page.getByText('DentalYOLO-Tiny-RL', { exact: false }).first()).toBeVisible();

  // 3. /checkup: upload photo & run ONNX-RL in real Chromium — MUST finish fast without freezing!
  const pngBuffer = await makeSamplePngBuffer();
  await page.goto('/checkup');
  await expect(page.getByText('Analisis foto klinis dinonaktifkan')).toHaveCount(0);

  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.setInputFiles({
    name: 'sample-tooth-uat.png',
    mimeType: 'image/png',
    buffer: pngBuffer,
  });

  const t0 = Date.now();
  const runBtn = page.getByRole('button', { name: /Jalankan Cek Kualitas OpenCV/i });
  await expect(runBtn).toBeEnabled();
  await runBtn.click();

  // Verify ONNX-WASM + PPO RL ensemble completes quickly without hanging main thread
  await expect(page.getByText(/Hasil Deteksi Lokal \(onnx-wasm\)/i)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(/Keputusan Agen RL \(PPO Actor-Critic\)/i)).toBeVisible({ timeout: 10_000 });
  const elapsedCheckupMs = Date.now() - t0;
  expect(elapsedCheckupMs).toBeLessThan(15_000);

  // Also test bottom full-report section on /checkup
  await page.locator('details summary').first().click();
  const detailFileInput = page.locator('details input[type="file"]').first();
  await detailFileInput.setInputFiles({
    name: 'sample-tooth-uat.png',
    mimeType: 'image/png',
    buffer: pngBuffer,
  });
  await page.locator('details').getByRole('button', { name: /Analisis/i }).first().click();
  await expect(page.getByText('Hasil belum tersimpan')).toHaveCount(0);

  // 4. /consultation: no disabled banner, multi-turn produces report with zero error bubble
  await page.goto('/consultation');
  await expect(page.getByText('Konsultasi AI dinonaktifkan')).toHaveCount(0);
  const chatInput = page.locator('input[type="text"], textarea').first();
  await chatInput.fill('Gigi geraham bawah kiri ngilu saat minum es');
  await page.locator('button[type="submit"], button:has(svg)').last().click();
  await expect(page.getByText(/K02\.9/i).first()).toBeVisible({ timeout: 10_000 });

  // 5. /antropometri: no disabled banner, local Rp0 BMI + OpenCV analysis succeeds without 503
  await page.goto('/antropometri');
  await expect(page.getByText('Analisis klinis dinonaktifkan')).toHaveCount(0);
  await page.locator('input[placeholder*="Tinggi"], input[placeholder*="170"]').first().fill('170');
  await page.locator('input[placeholder*="Berat"], input[placeholder*="65"]').first().fill('78');
  await page.locator('input[type="file"]').first().setInputFiles({
    name: 'sample-posture.png',
    mimeType: 'image/png',
    buffer: pngBuffer,
  });
  await page.getByRole('button', { name: /Mulai Analisis/i }).first().click();
  await expect(page.getByText(/27(\.0)?\s*kg\/m²/i).first()).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('Hasil belum tersimpan')).toHaveCount(0);

  expect(brokenStaticAssets).toEqual([]);
});
