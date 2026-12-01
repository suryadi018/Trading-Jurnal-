import type { IncomingMessage, ServerResponse } from 'node:http';

type VercelRequest = IncomingMessage & {
  method?: string;
  headers: Record<string, string | string[] | undefined>;
};

type VercelResponse = ServerResponse & {
  status: (code: number) => VercelResponse;
  json: (data: unknown) => void;
};

interface TickerQuote {
  symbol: string;
  name: string;
  price: string;
  rawPrice: number;
  change: string;
  dir: 'up' | 'down';
  date: string;
  updatedAt: string;
}

interface NewsItem {
  id: string;
  category: string;
  impact: 'High' | 'Medium' | 'Low';
  title: string;
  summary: string;
  source: string;
  date: string;
  publishedAt: string;
  url: string;
}

const WITA_OFFSET_MS = 8 * 60 * 60 * 1000;
const ID_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

const SYMBOL_DEFS = [
  { key: 'XAUUSD', name: 'Emas Futures/Spot', yahoo: 'GC=F', kind: 'usd2' },
  { key: 'XAGUSD', name: 'Perak Futures/Spot', yahoo: 'SI=F', kind: 'usd2' },
  { key: 'BRENT', name: 'Minyak Brent', yahoo: 'BZ=F', kind: 'usd2' },
  { key: 'WTI', name: 'Minyak WTI', yahoo: 'CL=F', kind: 'usd2' },
  { key: 'BTC', name: 'Bitcoin', yahoo: 'BTC-USD', kind: 'usd0' },
  { key: 'DXY', name: 'US Dollar Index', yahoo: 'DX-Y.NYB', kind: 'num2' },
  { key: 'US10Y', name: 'Yield US 10Y', yahoo: '^TNX', kind: 'pct2' },
  { key: 'US2Y', name: 'Yield US 2Y', yahoo: '2YY=F', kind: 'pct2' },
  { key: 'S&P 500', name: 'S&P 500', yahoo: '^GSPC', kind: 'num2' },
  { key: 'NASDAQ', name: 'Nasdaq Composite', yahoo: '^IXIC', kind: 'num2' },
  { key: 'DOW', name: 'Dow Jones', yahoo: '^DJI', kind: 'num2' },
  { key: 'IHSG', name: 'IDX Composite', yahoo: '^JKSE', kind: 'num2' },
  { key: 'USD/IDR', name: 'Dolar / Rupiah', yahoo: 'USDIDR=X', kind: 'idr0' },
] as const;

let cachedQuotes: { at: number; items: TickerQuote[] } | null = null;
let cachedNews: { at: number; items: NewsItem[] } | null = null;
const QUOTE_TTL_MS = 3500;
const NEWS_TTL_MS = 180_000;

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

function formatWitaShort(ms: number): string {
  const d = new Date(ms + WITA_OFFSET_MS);
  const day = d.getUTCDate();
  const mon = ID_MONTHS[d.getUTCMonth()];
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const mm = String(d.getUTCMinutes()).padStart(2, '0');
  return `${day} ${mon} · ${hh}:${mm} WITA`;
}

function formatQuotedPrice(val: number, kind: string): string {
  if (!Number.isFinite(val)) return '-';
  if (kind === 'usd2') {
    return `$${val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
  if (kind === 'usd0') {
    return `$${Math.round(val).toLocaleString('en-US')}`;
  }
  if (kind === 'pct2') {
    return `${val.toFixed(2)}%`;
  }
  if (kind === 'idr0') {
    return `Rp${Math.round(val).toLocaleString('id-ID')}`;
  }
  return val.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

async function fetchYahooQuote(def: (typeof SYMBOL_DEFS)[number]): Promise<TickerQuote | null> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(def.yahoo)}?interval=1m&range=1d`;
  const resp = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0' },
    signal: AbortSignal.timeout(5000),
  });
  if (!resp.ok) return null;
  const json = (await resp.json()) as {
    chart?: {
      result?: Array<{
        meta?: {
          regularMarketPrice?: number;
          chartPreviousClose?: number;
          previousClose?: number;
          regularMarketTime?: number;
        };
      }>;
    };
  };
  const meta = json?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  if (!Number.isFinite(price)) return null;
  const prev = Number(meta?.chartPreviousClose ?? meta?.previousClose ?? price);
  const pct = prev > 0 ? ((price - prev) / prev) * 100 : 0;
  const tsMs = meta?.regularMarketTime ? meta.regularMarketTime * 1000 : Date.now();
  const dir: 'up' | 'down' = pct >= 0 ? 'up' : 'down';
  const sign = pct >= 0 ? '+' : '';
  return {
    symbol: def.key,
    name: def.name,
    price: formatQuotedPrice(price, def.kind),
    rawPrice: price,
    change: `${sign}${pct.toFixed(2)}%`,
    dir,
    date: formatWitaShort(tsMs),
    updatedAt: new Date(tsMs).toISOString(),
  };
}

async function fetchBinanceBtcFallback(): Promise<TickerQuote | null> {
  try {
    const resp = await fetch('https://api.binance.com/api/v3/ticker/24hr?symbol=BTCUSDT', {
      signal: AbortSignal.timeout(4000),
    });
    if (!resp.ok) return null;
    const j = (await resp.json()) as { lastPrice?: string; priceChangePercent?: string };
    const price = Number(j.lastPrice);
    const pct = Number(j.priceChangePercent);
    if (!Number.isFinite(price)) return null;
    const now = Date.now();
    const safePct = Number.isFinite(pct) ? pct : 0;
    return {
      symbol: 'BTC',
      name: 'Bitcoin',
      price: formatQuotedPrice(price, 'usd0'),
      rawPrice: price,
      change: `${safePct >= 0 ? '+' : ''}${safePct.toFixed(2)}%`,
      dir: safePct >= 0 ? 'up' : 'down',
      date: formatWitaShort(now),
      updatedAt: new Date(now).toISOString(),
    };
  } catch {
    return null;
  }
}

async function getLiveQuotes(): Promise<TickerQuote[]> {
  const now = Date.now();
  if (cachedQuotes && now - cachedQuotes.at < QUOTE_TTL_MS) {
    return cachedQuotes.items;
  }

  const results = await Promise.allSettled(SYMBOL_DEFS.map((d) => fetchYahooQuote(d)));
  const prevMap = new Map<string, TickerQuote>((cachedQuotes?.items ?? []).map((x) => [x.symbol, x]));
  const items: TickerQuote[] = [];

  for (let i = 0; i < SYMBOL_DEFS.length; i++) {
    const def = SYMBOL_DEFS[i];
    const res = results[i];
    let item = res.status === 'fulfilled' ? res.value : null;
    if (!item && def.key === 'BTC') {
      item = await fetchBinanceBtcFallback();
    }
    if (!item) {
      item = prevMap.get(def.key) ?? null;
    }
    if (item) items.push(item);
  }

  if (items.length > 0) {
    cachedQuotes = { at: now, items };
  }
  return cachedQuotes?.items ?? items;
}

function decodeEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractTag(block: string, tag: string): string {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const m = block.match(re);
  return m ? decodeEntities(m[1]) : '';
}

function classifyNews(title: string, summary: string, defaultCat: string): {
  category: string;
  impact: 'High' | 'Medium' | 'Low';
} {
  const text = `${title} ${summary}`.toLowerCase();
  let category = defaultCat;
  if (/(bitcoin|btc|crypto|ethereum|solana|etf kripto|blockchain)/i.test(text)) {
    category = 'Crypto';
  } else if (/(gold|emas|silver|perak|brent|wti|oil|minyak|crude|opec|copper|komoditas)/i.test(text)) {
    category = 'Komoditas';
  } else if (/(war|perang|iran|israel|ukraine|russia|hormuz|tariff|tarif|geopolit|sanction|sanksi|opec\+)/i.test(text)) {
    category = 'Geopolitik';
  } else if (/(treasury|yield|bond|obligasi|sbn|surat utang|tenor)/i.test(text)) {
    category = 'Obligasi';
  } else if (/(dollar|dxy|rupiah|idr|euro|eur|yen|jpy|fed|fomc|ecb|bank indonesia|bi rate|forex|kurs)/i.test(text)) {
    category = 'Forex';
  } else if (/(ihsg|s&p|nasdaq|dow|saham|stock|equities|wall street|bursa|emiten|idx)/i.test(text)) {
    category = 'Saham';
  }

  let impact: 'High' | 'Medium' | 'Low' = 'Medium';
  if (/(fed|fomc|cpi|inflation|inflasi|nfp|payroll|rate|suku bunga|gold|bitcoin|rupiah|ihsg|oil|recession|tariff|war)/i.test(text)) {
    impact = 'High';
  } else if (/(update|brief|roundup|outlook|forecast)/i.test(text)) {
    impact = 'Medium';
  }
  return { category, impact };
}

async function fetchRssFeed(
  url: string,
  sourceName: string,
  defaultCat: string,
  limit = 6
): Promise<NewsItem[]> {
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(5500),
    });
    if (!resp.ok) return [];
    const xml = await resp.text();
    const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
    const out: NewsItem[] = [];
    for (const rawItem of itemMatches.slice(0, limit)) {
      const title = extractTag(rawItem, 'title');
      const link = extractTag(rawItem, 'link');
      const description = extractTag(rawItem, 'description');
      const pubRaw = extractTag(rawItem, 'pubDate');
      if (!title || !link) continue;
      const parsedMs = pubRaw ? Date.parse(pubRaw) : Date.now();
      const tsMs = Number.isFinite(parsedMs) ? parsedMs : Date.now();
      const { category, impact } = classifyNews(title, description, defaultCat);
      const summary =
        description && description.length > 20
          ? description.slice(0, 260) + (description.length > 260 ? '…' : '')
          : `Pembaruan pasar terkini dari ${sourceName}.`;
      out.push({
        id: `${sourceName.toLowerCase().replace(/\W+/g, '-')}-${tsMs}-${out.length}`,
        category,
        impact,
        title,
        summary,
        source: sourceName,
        date: formatWitaShort(tsMs),
        publishedAt: new Date(tsMs).toISOString(),
        url: link,
      });
    }
    return out;
  } catch {
    return [];
  }
}

async function getLiveNews(): Promise<NewsItem[]> {
  const now = Date.now();
  if (cachedNews && now - cachedNews.at < NEWS_TTL_MS) {
    return cachedNews.items;
  }

  const feeds = await Promise.all([
    fetchRssFeed(
      'https://feeds.finance.yahoo.com/rss/2.0/headline?s=GC=F,DX-Y.NYB,BTC-USD,^GSPC,^JKSE&region=US&lang=en-US',
      'Yahoo Finance',
      'Komoditas',
      7
    ),
    fetchRssFeed(
      'https://search.cnbc.com/rs/search/combinedcms/view.xml?partnerId=wrss01&id=10000664',
      'CNBC Finance',
      'Saham',
      6
    ),
    fetchRssFeed('https://www.antaranews.com/rss/ekonomi.xml', 'Antara Ekonomi', 'Saham', 6),
  ]);

  const seenTitles = new Set<string>();
  const merged = feeds
    .flat()
    .filter((item) => {
      const key = item.title.toLowerCase().slice(0, 60);
      if (seenTitles.has(key)) return false;
      seenTitles.add(key);
      return true;
    })
    .sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt))
    .slice(0, 16);

  if (merged.length > 0) {
    cachedNews = { at: now, items: merged };
  }
  return cachedNews?.items ?? merged;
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
    const [quotes, news] = await Promise.all([getLiveQuotes(), getLiveNews()]);
    res.setHeader('Cache-Control', 's-maxage=3, stale-while-revalidate=10');
    res.status(200).json({
      ok: true,
      serverTimeUtc: new Date().toISOString(),
      quotes,
      news,
    });
  } catch (error) {
    res.status(500).json({
      ok: false,
      error: error instanceof Error ? error.message : 'Gagal mengambil data pasar live.',
    });
  }
}
