// Live price engine for PaperPerps.
// Primary: Jupiter Price API v3 (free, no key) — v2 is dead (404).
// Fallback: CoinGecko simple/price (free, no key).
// Everything runs client-side in the visitor's browser; no backend, no keys.

export interface Market {
  symbol: string;
  name: string;
  mint: string; // Solana mint address (Jupiter)
  cgId: string; // CoinGecko id (fallback)
  decimals: number; // display decimals
}

export const MARKETS: Market[] = [
  { symbol: 'SOL', name: 'Solana', mint: 'So11111111111111111111111111111111111111112', cgId: 'solana', decimals: 2 },
  { symbol: 'JUP', name: 'Jupiter', mint: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', cgId: 'jupiter-exchange-solana', decimals: 3 },
  { symbol: 'BONK', name: 'Bonk', mint: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', cgId: 'bonk', decimals: 6 },
  { symbol: 'RAY', name: 'Raydium', mint: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6', cgId: 'raydium', decimals: 3 },
  { symbol: 'WIF', name: 'dogwifhat', mint: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', cgId: 'dogwifcoin', decimals: 3 },
];

export interface PriceQuote {
  symbol: string;
  price: number;
  change24h: number | null;
}

export type PriceMap = Record<string, PriceQuote>;

const JUP_V3 = 'https://api.jup.ag/price/v3?ids=';
const CG = 'https://api.coingecko.com/api/v3/simple/price';

async function fetchJupiter(): Promise<PriceMap | null> {
  const ids = MARKETS.map((m) => m.mint).join(',');
  const res = await fetch(JUP_V3 + encodeURIComponent(ids));
  if (!res.ok) return null;
  const data = (await res.json()) as Record<string, { usdPrice?: number; priceChange24h?: number }>;
  const out: PriceMap = {};
  for (const m of MARKETS) {
    const row = data[m.mint];
    if (row && typeof row.usdPrice === 'number' && row.usdPrice > 0) {
      out[m.symbol] = {
        symbol: m.symbol,
        price: row.usdPrice,
        change24h: typeof row.priceChange24h === 'number' ? row.priceChange24h : null,
      };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

async function fetchCoinGecko(): Promise<PriceMap | null> {
  const ids = MARKETS.map((m) => m.cgId).join(',');
  const res = await fetch(
    `${CG}?ids=${encodeURIComponent(ids)}&vs_currencies=usd&include_24hr_change=true`,
  );
  if (!res.ok) return null;
  const data = (await res.json()) as Record<string, { usd?: number; usd_24h_change?: number }>;
  const out: PriceMap = {};
  for (const m of MARKETS) {
    const row = data[m.cgId];
    if (row && typeof row.usd === 'number' && row.usd > 0) {
      out[m.symbol] = {
        symbol: m.symbol,
        price: row.usd,
        change24h: typeof row.usd_24h_change === 'number' ? row.usd_24h_change : null,
      };
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** Returns live prices. Tries Jupiter v3 first, falls back to CoinGecko. */
export async function fetchPrices(): Promise<{ prices: PriceMap; source: string }> {
  try {
    const jup = await fetchJupiter();
    if (jup) return { prices: jup, source: 'Jupiter Price API v3 (live)' };
  } catch {
    // fall through to CoinGecko
  }
  try {
    const cg = await fetchCoinGecko();
    if (cg) return { prices: cg, source: 'CoinGecko (fallback)' };
  } catch {
    // no prices this tick
  }
  return { prices: {}, source: 'offline — retrying' };
}

export function fmtPrice(symbol: string, price: number): string {
  const m = MARKETS.find((x) => x.symbol === symbol);
  const d = m ? m.decimals : 2;
  if (price === 0) return '—';
  return price.toLocaleString('en-US', {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  });
}

export function fmtUsd(n: number): string {
  const sign = n < 0 ? '-' : '';
  const abs = Math.abs(n);
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
