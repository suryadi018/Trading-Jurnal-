import type { IncomingMessage, ServerResponse } from 'node:http';

type VercelRequest = IncomingMessage & {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = ServerResponse & {
  status: (code: number) => VercelResponse;
  json: (data: unknown) => void;
};

export interface CalendarEventItem {
  id: string;
  utc: string;
  currency: string;
  name: string;
  impact: 'High' | 'Medium' | 'Low';
  actual: string;
  forecast: string;
  previous: string;
  source?: string;
}

let cachedCalendar: { at: number; events: CalendarEventItem[]; source: string } | null = null;
const CALENDAR_TTL_MS = 20 * 60 * 1000; // 20 menit agar bebas rate-limit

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
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function normalizeImpact(raw: unknown): 'High' | 'Medium' | 'Low' | null {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'high') return 'High';
  if (s === 'medium') return 'Medium';
  if (s === 'low') return 'Low';
  return null;
}

async function fetchFeedJson(url: string): Promise<CalendarEventItem[]> {
  try {
    const resp = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (compatible; SuryaBaffet/1.0)',
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(7000),
    });
    if (!resp.ok) return [];
    const text = await resp.text();
    if (!text.trim().startsWith('[')) return [];
    const raw = JSON.parse(text) as Array<Record<string, unknown>>;
    const out: CalendarEventItem[] = [];
    for (let i = 0; i < raw.length; i++) {
      const row = raw[i];
      const impact = normalizeImpact(row.impact);
      if (!impact) continue;
      const ms = Date.parse(String(row.date || ''));
      if (!Number.isFinite(ms)) continue;
      const title = String(row.title || '').trim();
      const country = String(row.country || 'All').trim().toUpperCase();
      if (!title) continue;
      out.push({
        id: `ff-${ms}-${country}-${i}`,
        utc: new Date(ms).toISOString(),
        currency: country === 'ALL' ? 'GLB' : country,
        name: title,
        impact,
        actual: String(row.actual || '').trim(),
        forecast: String(row.forecast || '').trim(),
        previous: String(row.previous || '').trim(),
        source: 'Forex Factory Live',
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function getLiveCalendar() {
  const now = Date.now();
  if (cachedCalendar && now - cachedCalendar.at < CALENDAR_TTL_MS && cachedCalendar.events.length > 0) {
    return cachedCalendar;
  }

  const [thisWeek, nextWeek] = await Promise.all([
    fetchFeedJson('https://nfs.faireconomy.media/ff_calendar_thisweek.json'),
    fetchFeedJson('https://nfs.faireconomy.media/ff_calendar_nextweek.json'),
  ]);

  const seen = new Set<string>();
  const merged = [...thisWeek, ...nextWeek]
    .filter((ev) => {
      const key = `${ev.utc.slice(0, 16)}|${ev.currency}|${ev.name.toLowerCase()}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => Date.parse(a.utc) - Date.parse(b.utc));

  if (merged.length > 0) {
    cachedCalendar = {
      at: now,
      events: merged,
      source: 'Forex Factory Live Feed',
    };
    return cachedCalendar;
  }

  return (
    cachedCalendar ?? {
      at: now,
      events: [],
      source: 'Fallback',
    }
  );
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  applyCors(req, res);
  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }
  if (req.method !== 'GET') {
    res.status(405).json({ error: 'Method not allowed' });
    return;
  }

  try {
    const result = await getLiveCalendar();
    res.setHeader('Cache-Control', 's-maxage=600, stale-while-revalidate=1200');
    res.status(200).json({
      ok: result.events.length > 0,
      fetchedAt: new Date(result.at).toISOString(),
      source: result.source,
      events: result.events,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      events: [],
      error: error instanceof Error ? error.message : 'Gagal mengambil kalender ekonomi live.',
    });
  }
}
