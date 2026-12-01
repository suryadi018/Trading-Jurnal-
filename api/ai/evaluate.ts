import type { IncomingMessage, ServerResponse } from 'node:http';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';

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

    const trades = Array.isArray(body.trades) ? body.trades : [];
    const kpis = body.kpis && typeof body.kpis === 'object' ? body.kpis : {};

    if (trades.length === 0) {
      res.status(400).json({ error: 'Belum ada data jurnal untuk dievaluasi.' });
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
    const trimmedTrades = trades.slice(-40);
    const systemInstruction =
      'Anda adalah pelatih psikologi dan manajemen risiko trading profesional di SuryaBaffet.id. ' +
      'Evaluasi data jurnal trading dan KPI berikut secara jujur, tajam, dan praktis dalam Bahasa Indonesia. ' +
      'Identifikasi pola kemenangan, kebocoran risiko (overtrading, R:R buruk, emosi seperti FOMO/Revenge), dan berikan langkah perbaikan konkret.';

    const contents = `Analisis KPI dan riwayat transaksi berikut:\nKPI: ${JSON.stringify(kpis)}\nTransaksi terbaru (maks 40): ${JSON.stringify(trimmedTrades)}`;
    const responseSchema = {
      type: Type.OBJECT,
      required: ['ringkasan', 'kekuatan', 'kelemahan', 'saranAksi', 'fokusPsikologi'],
      properties: {
        ringkasan: {
          type: Type.STRING,
          description: 'Ringkasan evaluasi performa trading dalam 2 kalimat.',
        },
        kekuatan: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '2-3 poin kekuatan utama dari jurnal.',
        },
        kelemahan: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '2-3 poin kelemahan atau kebocoran risiko.',
        },
        saranAksi: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
          description: '3 langkah perbaikan konkret untuk trade berikutnya.',
        },
        fokusPsikologi: {
          type: Type.STRING,
          description: '1 saran singkat terkait kontrol emosi dan disiplin eksekusi.',
        },
      },
    };

    const attempts: Array<{ model: string; useLowThinking: boolean; waitMs: number; timeoutMs: number }> = [
      { model: PRIMARY_MODEL, useLowThinking: false, waitMs: 0, timeoutMs: 12000 },
      { model: PRIMARY_MODEL, useLowThinking: false, waitMs: 350, timeoutMs: 12000 },
      { model: FALLBACK_MODEL, useLowThinking: true, waitMs: 250, timeoutMs: 20000 },
    ];

    let response;
    let lastError: unknown;
    for (const step of attempts) {
      if (step.waitMs > 0) {
        await new Promise((r) => setTimeout(r, step.waitMs));
      }
      try {
        response = await withTimeout(
          ai.models.generateContent({
            model: step.model,
            contents,
            config: {
              systemInstruction,
              responseMimeType: 'application/json',
              responseSchema,
              ...(step.useLowThinking ? { thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } } : {}),
            },
          }),
          step.timeoutMs
        );
        break;
      } catch (err) {
        lastError = err;
        if (!isTransientOverload(err)) {
          throw err;
        }
      }
    }

    if (!response) throw lastError;

    const raw = (response.text ?? '{}').trim();
    const parsed = JSON.parse(raw);
    res.status(200).json(parsed);
  } catch (error) {
    const { status, message } = getErrorStatus(error);
    res.status(status).json({ error: message });
  }
}
