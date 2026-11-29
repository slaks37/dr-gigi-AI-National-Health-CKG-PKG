import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { api, ApiError, readJson } from '@/src/server/security';
import { callAgnesAnalyzeWithMeta, isAgnesConfigured, type AgnesImagePart } from '@/app/lib/agnesAi';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const GEMINI_CANDIDATE_MODELS = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash'];

const ImagePartSchema = z.object({
  data: z.string().max(4_000_000).optional(),
  url: z.string().max(4_000_000).optional(),
  mimeType: z.string().max(64).optional(),
});

const LocalDetectionSchema = z.object({
  className: z.string().max(64),
  labelId: z.string().max(120).optional(),
  confidence: z.number().min(0).max(1),
  icd10Candidate: z.string().max(16).optional(),
  bbox: z.object({
    xmin: z.number(),
    ymin: z.number(),
    xmax: z.number(),
    ymax: z.number(),
  }).optional(),
});

const AnalyzeRequestSchema = z.object({
  systemInstruction: z.string().max(16_000).optional(),
  prompt: z.string().trim().min(1).max(16_000),
  images: z.array(ImagePartSchema).max(4).optional().default([]),
  localDetections: z.array(LocalDetectionSchema).max(100).optional(),
  qualityMetrics: z.record(z.string(), z.unknown()).optional(),
  preferredProvider: z.enum(['auto', 'agnes', 'gemini']).optional().default('auto'),
});

function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length > 0 && key !== 'MY_GEMINI_API_KEY');
}

function buildEnrichedPrompt(
  prompt: string,
  localDetections?: z.infer<typeof LocalDetectionSchema>[],
  qualityMetrics?: Record<string, unknown>
): string {
  const sections = [prompt];
  if (qualityMetrics && Object.keys(qualityMetrics).length > 0) {
    sections.push(`\n[OpenCV.js On-Device Image Quality Metrics]\n${JSON.stringify(qualityMetrics)}`);
  }
  if (localDetections && localDetections.length > 0) {
    sections.push(`\n[ONNX Runtime Web YOLO Local Detections]\n${JSON.stringify(localDetections)}`);
  }
  return sections.join('\n');
}

async function callGeminiAnalyze(
  systemInstruction: string | undefined,
  prompt: string,
  images: AgnesImagePart[]
): Promise<{ text: string; model: string; provider: 'gemini' }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY belum dikonfigurasi.');
  }
  const ai = new GoogleGenAI({ apiKey });
  const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [];

  for (const img of images.slice(0, 4)) {
    let base64 = (img.data || img.url || '').trim();
    let mimeType = (img.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase();
    if (mimeType === 'image/jpg') mimeType = 'image/jpeg';
    if (base64.startsWith('data:')) {
      const match = base64.match(/^data:([^;]+);base64,(.+)$/);
      if (match) {
        mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
        base64 = match[2];
      }
    }
    if (base64 && ['image/jpeg', 'image/png', 'image/webp'].includes(mimeType)) {
      parts.push({ inlineData: { data: base64, mimeType } });
    }
  }
  parts.push({ text: prompt });

  let lastErr = 'Gemini API request failed';
  for (const model of GEMINI_CANDIDATE_MODELS) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: 'user', parts }],
        config: systemInstruction ? { systemInstruction } : undefined,
      });
      const text = response.text?.trim() || '';
      if (text) return { text, model, provider: 'gemini' };
      lastErr = `Gemini empty response (${model})`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : 'Gemini request error';
    }
  }
  throw new Error(lastErr);
}

export const POST = api(async (req) => {
  const agnesReady = isAgnesConfigured();
  const geminiReady = isGeminiConfigured();

  // Fail closed when no cloud AI provider is configured (Rp0 local OpenCV + ONNX Web runs in browser).
  if (!agnesReady && !geminiReady) {
    throw new ApiError(
      503,
      'Cloud AI belum dikonfigurasi (set AGNES_API_KEY atau GEMINI_API_KEY). Gunakan deteksi lokal Rp0 (OpenCV.js + ONNX Runtime Web YOLO) langsung di perangkat.'
    );
  }

  const rawBody = await readJson(req, 4_500_000);
  const parsed = AnalyzeRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new ApiError(400, 'Payload analisis tidak valid: prompt wajib diisi.');
  }

  const { systemInstruction, prompt, images, localDetections, qualityMetrics, preferredProvider } = parsed.data;
  const fullPrompt = buildEnrichedPrompt(prompt, localDetections, qualityMetrics);

  const order: Array<'agnes' | 'gemini'> =
    preferredProvider === 'gemini'
      ? ['gemini', 'agnes']
      : preferredProvider === 'agnes'
        ? ['agnes', 'gemini']
        : agnesReady
          ? ['agnes', 'gemini']
          : ['gemini', 'agnes'];

  let lastFailure = 'Penyedia AI sedang tidak tersedia.';
  for (const provider of order) {
    if (provider === 'agnes' && agnesReady) {
      try {
        const res = await callAgnesAnalyzeWithMeta({ systemInstruction, prompt: fullPrompt, images });
        return {
          success: true,
          result: res.text,
          provider: res.provider,
          model: res.model,
          review_required: true,
          disclaimer: 'Hasil AI merupakan bantuan skrining awal dan edukasi klinis, bukan pengganti diagnosis definitif dokter gigi.',
        };
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : lastFailure;
      }
    }
    if (provider === 'gemini' && geminiReady) {
      try {
        const res = await callGeminiAnalyze(systemInstruction, fullPrompt, images);
        return {
          success: true,
          result: res.text,
          provider: res.provider,
          model: res.model,
          review_required: true,
          disclaimer: 'Hasil AI merupakan bantuan skrining awal dan edukasi klinis, bukan pengganti diagnosis definitif dokter gigi.',
        };
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : lastFailure;
      }
    }
  }

  throw new ApiError(503, `Analisis cloud AI gagal (${lastFailure}). Gunakan mode lokal ONNX Runtime Web di perangkat.`);
});
