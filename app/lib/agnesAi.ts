import 'server-only';

/**
 * Multimodal AI Client for Agnes AI (https://platform.agnes-ai.com)
 * OpenAI-compatible endpoint: https://apihub.agnes-ai.com/v1/chat/completions
 * Used as optional cloud clinical-explanation / consultation assistant alongside
 * Rp0 on-device OpenCV.js + ONNX Runtime Web (YOLO) dental detection.
 */

export interface AgnesImagePart {
  data?: string;
  url?: string;
  mimeType?: string;
}

export interface AgnesAnalyzeRequest {
  systemInstruction?: string;
  prompt: string;
  images?: AgnesImagePart[];
  temperature?: number;
  maxTokens?: number;
}

export interface AgnesConsultationTurn {
  role: 'user' | 'model' | 'assistant';
  text: string;
  image?: string;
}

export interface AgnesConsultationRequest {
  systemInstruction?: string;
  history?: AgnesConsultationTurn[];
  message: string;
  image?: string | AgnesImagePart;
  temperature?: number;
  maxTokens?: number;
}

export interface AgnesCallResult {
  text: string;
  model: string;
  provider: 'agnes-ai';
}

const DEFAULT_BASE_URL = 'https://apihub.agnes-ai.com/v1';
const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const REQUEST_TIMEOUT_MS = 45_000;

export function isAgnesConfigured(): boolean {
  const key = process.env.AGNES_API_KEY?.trim();
  return Boolean(key && key.length > 0 && key !== 'MY_AGNES_API_KEY');
}

export function getAgnesBaseUrl(): string {
  const raw = (process.env.AGNES_BASE_URL || DEFAULT_BASE_URL).trim();
  if (!/^https:\/\/[a-zA-Z0-9.-]+(:\d+)?(\/[^\s]*)?$/.test(raw)) {
    return DEFAULT_BASE_URL;
  }
  return raw.replace(/\/+$/, '');
}

export function normalizeAgnesModel(raw?: string): string {
  if (!raw || !raw.trim()) return 'agnes-2.5-flash';
  const clean = raw.trim().toLowerCase().replace(/\s+/g, '-');
  if (clean.includes('2.5') && clean.includes('pro')) return 'agnes-2.5-pro';
  if (clean.includes('3.0') || clean === 'agnes-3-flash') return 'agnes-3.0-flash';
  if (clean.includes('2.0') || clean === 'agnes-2-flash') return 'agnes-2.0-flash';
  if (clean.includes('2.5') || clean === 'agnes-flash') return 'agnes-2.5-flash';
  return clean;
}

export function getAgnesCandidateModels(): string[] {
  const configured = normalizeAgnesModel(process.env.AGNES_MODEL);
  const fallbacks = ['agnes-2.5-flash', 'agnes-3.0-flash', 'agnes-2.0-flash', 'agnes-2.5-pro'];
  return Array.from(new Set([configured, ...fallbacks]));
}

function toImageUrlPart(img?: AgnesImagePart | string | null): { type: 'image_url'; image_url: { url: string } } | null {
  if (!img) return null;
  if (typeof img === 'string') {
    const trimmed = img.trim();
    if (!trimmed) return null;
    if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed)) {
      return { type: 'image_url', image_url: { url: trimmed } };
    }
    return null;
  }
  const raw = (img.data || img.url || '').trim();
  if (!raw) return null;
  if (/^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(raw)) {
    return { type: 'image_url', image_url: { url: raw } };
  }
  let mime = (img.mimeType || 'image/jpeg').split(';')[0].trim().toLowerCase();
  if (mime === 'image/jpg') mime = 'image/jpeg';
  if (!ALLOWED_MIME_TYPES.has(mime)) mime = 'image/jpeg';
  if (/^[A-Za-z0-9+/=\s]+$/.test(raw)) {
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${raw.replace(/\s+/g, '')}` } };
  }
  return null;
}

type ChatMessage = {
  role: 'system' | 'user' | 'assistant';
  content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
};

async function executeAgnesChat(
  messages: ChatMessage[],
  options: { temperature?: number; maxTokens?: number } = {}
): Promise<AgnesCallResult> {
  const apiKey = process.env.AGNES_API_KEY?.trim();
  if (!apiKey || apiKey === 'MY_AGNES_API_KEY') {
    throw new Error('AGNES_API_KEY belum dikonfigurasi pada environment.');
  }

  const baseUrl = getAgnesBaseUrl();
  const models = getAgnesCandidateModels();
  let lastError = 'Agnes AI request failed';

  for (const model of models) {
    try {
      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        body: JSON.stringify({
          model,
          messages,
          temperature: options.temperature ?? 0.2,
          max_tokens: options.maxTokens ?? 2048,
        }),
      });

      if (!response.ok) {
        lastError = `Agnes AI HTTP ${response.status} (${model})`;
        // Retry with next model on rate-limit, model-not-found, or transient 5xx
        if ([404, 429, 500, 502, 503, 504].includes(response.status)) {
          continue;
        }
        throw new Error(lastError);
      }

      const data = (await response.json()) as {
        choices?: Array<{ message?: { content?: string | Array<{ type?: string; text?: string }> } }>;
      };
      const rawContent = data?.choices?.[0]?.message?.content;
      const text = typeof rawContent === 'string'
        ? rawContent.trim()
        : Array.isArray(rawContent)
          ? rawContent.map(part => (part?.type === 'text' ? part.text || '' : '')).join('\n').trim()
          : '';

      if (!text) {
        lastError = `Agnes AI returned empty response (${model})`;
        continue;
      }

      return { text, model, provider: 'agnes-ai' };
    } catch (error) {
      lastError = error instanceof Error ? error.message : 'Agnes AI network error';
      // Never leak API keys if upstream message echoed anything unexpected
      if (lastError.includes(apiKey)) lastError = 'Agnes AI request error';
    }
  }

  throw new Error(lastError);
}

export async function callAgnesAnalyzeWithMeta(request: AgnesAnalyzeRequest): Promise<AgnesCallResult> {
  const contentParts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
  if (request.prompt?.trim()) {
    contentParts.push({ type: 'text', text: request.prompt.trim() });
  }
  for (const img of (request.images || []).slice(0, 4)) {
    const part = toImageUrlPart(img);
    if (part) contentParts.push(part);
  }
  if (contentParts.length === 0) {
    throw new Error('Prompt atau gambar diperlukan untuk analisis Agnes AI.');
  }

  const messages: ChatMessage[] = [];
  if (request.systemInstruction?.trim()) {
    messages.push({ role: 'system', content: request.systemInstruction.trim() });
  }
  messages.push({
    role: 'user',
    content: contentParts.length === 1 && contentParts[0].type === 'text' ? contentParts[0].text : contentParts,
  });

  return executeAgnesChat(messages, { temperature: request.temperature, maxTokens: request.maxTokens });
}

export async function callAgnesAnalyze(request: AgnesAnalyzeRequest): Promise<string> {
  const result = await callAgnesAnalyzeWithMeta(request);
  return result.text;
}

export async function callAgnesConsultationWithMeta(request: AgnesConsultationRequest): Promise<AgnesCallResult> {
  const messages: ChatMessage[] = [];
  if (request.systemInstruction?.trim()) {
    messages.push({ role: 'system', content: request.systemInstruction.trim() });
  }

  for (const turn of (request.history || []).slice(-12)) {
    const role = turn.role === 'user' ? 'user' : 'assistant';
    const imagePart = role === 'user' ? toImageUrlPart(turn.image) : null;
    if (imagePart) {
      messages.push({
        role: 'user',
        content: [{ type: 'text', text: turn.text || 'Foto gigi pasien' }, imagePart],
      });
    } else if (turn.text?.trim()) {
      messages.push({ role, content: turn.text.trim() });
    }
  }

  const userParts: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> = [];
  if (request.message?.trim()) {
    userParts.push({ type: 'text', text: request.message.trim() });
  }
  const latestImg = toImageUrlPart(request.image);
  if (latestImg) userParts.push(latestImg);

  if (userParts.length === 0) {
    throw new Error('Pesan atau foto diperlukan untuk konsultasi Agnes AI.');
  }

  messages.push({
    role: 'user',
    content: userParts.length === 1 && userParts[0].type === 'text' ? userParts[0].text : userParts,
  });

  return executeAgnesChat(messages, { temperature: request.temperature ?? 0.3, maxTokens: request.maxTokens });
}

export async function callAgnesConsultation(request: AgnesConsultationRequest): Promise<string> {
  const result = await callAgnesConsultationWithMeta(request);
  return result.text;
}
