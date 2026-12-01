import type { IncomingMessage, ServerResponse } from 'node:http';
import { GoogleGenAI, ThinkingLevel } from '@google/genai';

const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
const FALLBACK_MODEL = 'gemini-4-hydrogen';

type VercelRequest = IncomingMessage & {
  method?: string;
  body?: Record<string, unknown> | string;
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = ServerResponse & {
  status: (code: number) => VercelResponse;
  json: (data: unknown) => void;
};

function applyCors(req: VercelRequest, res: VercelResponse) {
  const rawOrigin = req.headers.origin;
  const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
  if (
    origin &&
    (/^https:\/\/[a-z0-9-]+\.github\.io$/i.test(origin) ||
      /^https:\/\/[a-z0-9-]+\.vercel\.app$/i.test(origin) ||
      /^https:\/\/[a-z0-9-]+\.onrender\.com$/i.test(origin) ||
      /^https:\/\/[a-z0-9-]+\.run\.app$/i.test(origin) ||
      /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin))
  ) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function isTransientOverload(error: unknown): boolean {
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    msg.includes('503') ||
    msg.includes('unavailable') ||
    msg.includes('high demand') ||
    msg.includes('overloaded') ||
    msg.includes('resource_exhausted') ||
    msg.includes('429') ||
    msg.includes('timeout')
  );
}

function getErrorStatus(error: unknown): { status: number; message: string } {
  const msg = error instanceof Error ? error.message : String(error);
  const lower = msg.toLowerCase();
  if (lower.includes('api_key') || lower.includes('permission_denied') || lower.includes('403')) {
    return {
      status: 403,
      message: 'API key Gemini belum tersedia atau tidak valid di server.',
    };
  }
  if (lower.includes('503') || lower.includes('unavailable') || lower.includes('high demand') || lower.includes('overloaded')) {
    return {
      status: 503,
      message: 'Server Gemini AI sedang mengalami lonjakan trafik sementara (503). Silakan coba lagi beberapa detik lagi.',
    };
  }
  if (lower.includes('429') || lower.includes('resource_exhausted')) {
    return {
      status: 429,
      message: 'Kuota permintaan AI sedang penuh (429). Coba beberapa saat lagi.',
    };
  }
  if (lower.includes('timeout')) {
    return {
      status: 504,
      message: 'Permintaan ke Gemini AI melebihi batas waktu. Silakan coba lagi.',
    };
  }
  return { status: 500, message: msg || 'Terjadi kesalahan saat menghubungi layanan Gemini AI.' };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`AI request timeout (${ms}ms)`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function generateWithFallback(
  ai: GoogleGenAI,
  contents: string,
  systemInstruction: string
) {
  const attempts: Array<{ model: string; useLowThinking: boolean; waitMs: number; timeoutMs: number }> = [
    { model: PRIMARY_MODEL, useLowThinking: false, waitMs: 0, timeoutMs: 12000 },
    { model: PRIMARY_MODEL, useLowThinking: false, waitMs: 350, timeoutMs: 12000 },
    { model: FALLBACK_MODEL, useLowThinking: true, waitMs: 250, timeoutMs: 20000 },
  ];

  let lastError: unknown;
  for (const step of attempts) {
    if (step.waitMs > 0) {
      await new Promise((r) => setTimeout(r, step.waitMs));
    }
    try {
      const response = await withTimeout(
        ai.models.generateContent({
          model: step.model,
          contents,
          config: step.useLowThinking
            ? { systemInstruction, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
            : { systemInstruction },
        }),
        step.timeoutMs
      );
      return { response, model: step.model };
    } catch (err) {
      lastError = err;
      if (!isTransientOverload(err)) {
        throw err;
      }
    }
  }
  throw lastError;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      res.status(503).json({
        error: 'GEMINI_API_KEY belum dikonfigurasi di Environment Variables Vercel.',
      });
      return;
    }

    let body: Record<string, unknown> = {};
    if (typeof req.body === 'string') {
      body = JSON.parse(req.body || '{}');
    } else if (req.body && typeof req.body === 'object') {
      body = req.body;
    }

    const question = typeof body.question === 'string' ? body.question.trim() : '';
    if (!question) {
      res.status(400).json({ error: 'Pertanyaan tidak boleh kosong.' });
      return;
    }
    if (question.length > 2000) {
      res.status(400).json({ error: 'Pertanyaan terlalu panjang (maksimal 2000 karakter).' });
      return;
    }

    const ai = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });
    const context = body.context && typeof body.context === 'object' ? body.context : {};
    const nowUtc = new Date().toISOString();
    const systemInstruction =
      'Anda adalah analis makroekonomi dan mentor disiplin trading profesional untuk platform SuryaBaffet.id. ' +
      `Waktu server saat ini (UTC): ${nowUtc}. ` +
      'Jawablah selalu dalam Bahasa Indonesia yang jelas, objektif, dan langsung ke inti (maksimal 3-5 poin ringkas atau 2 paragraf pendek). ' +
      'Gunakan data harga pasar live, berita terkini, jadwal kalender ekonomi mendatang, serta data jurnal trader yang dikirim di konteks sebagai acuan utama. ' +
      'Sertakan pengingat manajemen risiko bila relevan dan jangan menjanjikan profit pasti.';

    const prompt = [
      `Pertanyaan pengguna: ${question}`,
      Object.keys(context).length > 0 ? `Konteks akun & pasar terkini: ${JSON.stringify(context)}` : '',
    ]
      .filter(Boolean)
      .join('\n\n');

    const { response, model } = await generateWithFallback(ai, prompt, systemInstruction);
    res.status(200).json({
      answer: response.text ?? 'Tidak ada jawaban dari AI.',
      model,
    });
  } catch (error) {
    const { status, message } = getErrorStatus(error);
    res.status(status).json({ error: message });
  }
}
