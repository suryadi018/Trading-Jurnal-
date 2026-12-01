import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import liveMarketHandler from './api/market/live.ts';
import liveCalendarHandler from './api/market/calendar.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
const FALLBACK_MODEL = 'gemini-4-hydrogen';

function createAiClient() {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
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
      message: 'API key Gemini belum tersedia atau tidak valid. Periksa panel Settings > Secrets.',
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
  if (lower.includes('404') || lower.includes('not_found')) {
    return {
      status: 404,
      message: `Model AI (${PRIMARY_MODEL}) tidak ditemukan.`,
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
  baseConfig: Record<string, unknown>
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
      const config = step.useLowThinking
        ? { ...baseConfig, thinkingConfig: { thinkingLevel: ThinkingLevel.LOW } }
        : { ...baseConfig };
      const response = await withTimeout(
        ai.models.generateContent({
          model: step.model,
          contents,
          config,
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

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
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
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    if (req.method === 'OPTIONS') {
      return res.sendStatus(204);
    }
    return next();
  });

  app.get('/api/market/live', (req, res) => {
    void liveMarketHandler(
      req as unknown as Parameters<typeof liveMarketHandler>[0],
      res as unknown as Parameters<typeof liveMarketHandler>[1]
    );
  });

  app.get('/api/market/calendar', (req, res) => {
    void liveCalendarHandler(
      req as unknown as Parameters<typeof liveCalendarHandler>[0],
      res as unknown as Parameters<typeof liveCalendarHandler>[1]
    );
  });

  app.get('/api/ai/health', (_req, res) => {
    return res.json({
      ok: Boolean(process.env.GEMINI_API_KEY),
      model: PRIMARY_MODEL,
      fallbackModel: FALLBACK_MODEL,
    });
  });

  app.post('/api/ai/ask', async (req, res) => {
    try {
      const ai = createAiClient();
      if (!ai) {
        return res.status(503).json({
          error: 'GEMINI_API_KEY belum dikonfigurasi di server. Periksa panel Settings > Secrets.',
        });
      }

      const question = typeof req.body?.question === 'string' ? req.body.question.trim() : '';
      if (!question) {
        return res.status(400).json({ error: 'Pertanyaan tidak boleh kosong.' });
      }
      if (question.length > 2000) {
        return res.status(400).json({ error: 'Pertanyaan terlalu panjang (maksimal 2000 karakter).' });
      }

      const context = req.body?.context ?? {};
      const nowUtc = new Date().toISOString();
      const systemInstruction =
        'Anda adalah analis makroekonomi dan mentor disiplin trading profesional untuk platform SuryaBaffet.id. ' +
        `Waktu server saat ini (UTC): ${nowUtc}. ` +
        'Jawablah selalu dalam Bahasa Indonesia yang jelas, objektif, dan langsung ke inti (maksimal 3-5 poin ringkas atau 2 paragraf pendek). ' +
        'Gunakan data harga pasar live, berita terkini, jadwal kalender ekonomi mendatang, serta data jurnal trader yang dikirim di konteks sebagai acuan utama. ' +
        'Sertakan pengingat manajemen risiko bila relevan dan jangan menjanjikan profit pasti.';

      const prompt = [
        `Pertanyaan pengguna: ${question}`,
        context && Object.keys(context).length > 0
          ? `Konteks akun & pasar terkini: ${JSON.stringify(context)}`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n');

      const { response, model } = await generateWithFallback(ai, prompt, { systemInstruction });
      return res.json({
        answer: response.text ?? 'Tidak ada jawaban dari AI.',
        model,
      });
    } catch (error) {
      const { status, message } = getErrorStatus(error);
      return res.status(status).json({ error: message });
    }
  });

  app.post('/api/ai/evaluate', async (req, res) => {
    try {
      const ai = createAiClient();
      if (!ai) {
        return res.status(503).json({
          error: 'GEMINI_API_KEY belum dikonfigurasi di server. Periksa panel Settings > Secrets.',
        });
      }

      const trades = Array.isArray(req.body?.trades) ? req.body.trades : [];
      const kpis = req.body?.kpis ?? {};

      if (trades.length === 0) {
        return res.status(400).json({ error: 'Belum ada data jurnal untuk dievaluasi.' });
      }

      const trimmedTrades = trades.slice(-40);
      const systemInstruction =
        'Anda adalah pelatih psikologi dan manajemen risiko trading profesional di SuryaBaffet.id. ' +
        'Evaluasi data jurnal trading dan KPI berikut secara jujur, tajam, dan praktis dalam Bahasa Indonesia. ' +
        'Identifikasi pola kemenangan, kebocoran risiko (overtrading, R:R buruk, emosi seperti FOMO/Revenge), dan berikan langkah perbaikan konkret.';

      const { response } = await generateWithFallback(
        ai,
        `Analisis KPI dan riwayat transaksi berikut:\nKPI: ${JSON.stringify(kpis)}\nTransaksi terbaru (maks 40): ${JSON.stringify(trimmedTrades)}`,
        {
          systemInstruction,
          responseMimeType: 'application/json',
          responseSchema: {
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
          },
        }
      );

      const raw = (response.text ?? '{}').trim();
      const parsed = JSON.parse(raw);
      return res.json(parsed);
    } catch (error) {
      const { status, message } = getErrorStatus(error);
      return res.status(status).json({ error: message });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('/{*splat}', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`SuryaBaffet.id server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
