import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import { api, ApiError, readJson } from '@/src/server/security';
import { callAgnesConsultationWithMeta, isAgnesConfigured } from '@/app/lib/agnesAi';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const GEMINI_CANDIDATE_MODELS = ['gemini-2.5-flash', 'gemini-flash-latest', 'gemini-2.0-flash'];

const TurnSchema = z.object({
  role: z.enum(['user', 'model', 'assistant']),
  text: z.string().max(12_000),
  image: z.string().max(4_000_000).optional(),
  isReport: z.boolean().optional(),
  reportData: z.unknown().optional(),
});

const ImageUnionSchema = z.union([
  z.string().max(4_000_000),
  z.object({
    data: z.string().max(4_000_000).optional(),
    url: z.string().max(4_000_000).optional(),
    mimeType: z.string().max(64).optional(),
  }),
]);

// Supports both legacy `{ messages, currentMessage }` from app/consultation/page.tsx
// and normalized `{ history, message, image }` callers.
const ConsultationSchema = z.object({
  systemInstruction: z.string().max(16_000).optional(),
  history: z.array(TurnSchema).max(25).optional(),
  messages: z.array(TurnSchema).max(25).optional(),
  message: z.string().trim().max(8000).optional(),
  image: ImageUnionSchema.nullable().optional(),
  currentMessage: z
    .object({
      text: z.string().max(8000).optional().default(''),
      image: ImageUnionSchema.nullable().optional(),
    })
    .optional(),
  preferredProvider: z.enum(['auto', 'agnes', 'gemini']).optional().default('auto'),
});

function isGeminiConfigured(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length > 0 && key !== 'MY_GEMINI_API_KEY');
}

interface NormalizedConsultationInput {
  systemInstruction?: string;
  history: Array<{ role: 'user' | 'model' | 'assistant'; text: string; image?: string }>;
  message: string;
  image?: string | { data?: string; url?: string; mimeType?: string };
  preferredProvider: 'auto' | 'agnes' | 'gemini';
}

function normalizeConsultationInput(raw: z.infer<typeof ConsultationSchema>): NormalizedConsultationInput {
  const history = (raw.history ?? raw.messages ?? []).map((t) => ({
    role: t.role,
    text: t.text || '',
    image: t.image,
  }));
  const message = (raw.message ?? raw.currentMessage?.text ?? '').trim();
  const image = (raw.image ?? raw.currentMessage?.image ?? undefined) || undefined;
  return {
    systemInstruction: raw.systemInstruction,
    history,
    message,
    image,
    preferredProvider: raw.preferredProvider,
  };
}

async function callGeminiConsultation(
  input: NormalizedConsultationInput
): Promise<{ text: string; model: string; provider: 'gemini' }> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') throw new Error('GEMINI_API_KEY belum dikonfigurasi.');

  const ai = new GoogleGenAI({ apiKey });
  const contents: Array<{
    role: 'user' | 'model';
    parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }>;
  }> = [];

  for (const turn of input.history.slice(-12)) {
    const role = turn.role === 'user' ? 'user' : 'model';
    const parts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [];
    if (turn.text.trim()) parts.push({ text: turn.text.trim() });
    if (parts.length > 0) contents.push({ role, parts });
  }

  const latestParts: Array<{ text: string } | { inlineData: { data: string; mimeType: string } }> = [];
  if (input.message) latestParts.push({ text: input.message });
  const rawImg = typeof input.image === 'string' ? input.image : input.image?.data || input.image?.url || '';
  if (rawImg) {
    const match = rawImg.match(/^data:(image\/(?:jpeg|png|webp));base64,(.+)$/);
    if (match) {
      latestParts.push({ inlineData: { mimeType: match[1], data: match[2] } });
    } else if (/^[A-Za-z0-9+/=\s]+$/.test(rawImg)) {
      latestParts.push({ inlineData: { mimeType: 'image/jpeg', data: rawImg.replace(/\s+/g, '') } });
    }
  }
  contents.push({ role: 'user', parts: latestParts });

  let lastErr = 'Gemini consultation failed';
  for (const model of GEMINI_CANDIDATE_MODELS) {
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: input.systemInstruction ? { systemInstruction: input.systemInstruction } : undefined,
      });
      const text = response.text?.trim() || '';
      if (text) return { text, model, provider: 'gemini' };
      lastErr = `Gemini empty consultation response (${model})`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : 'Gemini consultation error';
    }
  }
  throw new Error(lastErr);
}

export const POST = api(async (req) => {
  const agnesReady = isAgnesConfigured();
  const geminiReady = isGeminiConfigured();

  if (!agnesReady && !geminiReady) {
    throw new ApiError(
      503,
      'Konsultasi cloud AI belum dikonfigurasi (set AGNES_API_KEY atau GEMINI_API_KEY).'
    );
  }

  const rawBody = await readJson(req, 4_500_000);
  const parsed = ConsultationSchema.safeParse(rawBody);
  if (!parsed.success) {
    throw new ApiError(400, 'Format permintaan konsultasi tidak valid.');
  }

  const input = normalizeConsultationInput(parsed.data);
  if (!input.message && !input.image) {
    throw new ApiError(400, 'Pesan keluhan atau foto gigi wajib diisi.');
  }

  const order: Array<'agnes' | 'gemini'> =
    input.preferredProvider === 'gemini'
      ? ['gemini', 'agnes']
      : input.preferredProvider === 'agnes'
        ? ['agnes', 'gemini']
        : agnesReady
          ? ['agnes', 'gemini']
          : ['gemini', 'agnes'];

  let lastFailure = 'Penyedia AI sedang tidak tersedia.';
  for (const provider of order) {
    if (provider === 'agnes' && agnesReady) {
      try {
        const res = await callAgnesConsultationWithMeta({
          systemInstruction: input.systemInstruction,
          history: input.history,
          message: input.message,
          image: input.image,
        });
        return {
          success: true,
          text: res.text,
          result: res.text,
          provider: res.provider,
          model: res.model,
          review_required: true,
        };
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : lastFailure;
      }
    }
    if (provider === 'gemini' && geminiReady) {
      try {
        const res = await callGeminiConsultation(input);
        return {
          success: true,
          text: res.text,
          result: res.text,
          provider: res.provider,
          model: res.model,
          review_required: true,
        };
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : lastFailure;
      }
    }
  }

  throw new ApiError(503, `Konsultasi AI gagal (${lastFailure}).`);
});
