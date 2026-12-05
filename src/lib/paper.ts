// Paper trading state + math for PaperPerps.
// Everything is PRACTICE: paper USDC in localStorage, no real money,
// no on-chain settlement. The perps margin engine and the prediction-market
// AMM are client-side simulations, labelled as such in the UI.

export type Side = 'long' | 'short';

export interface Position {
  id: string;
  market: string;
  side: Side;
  entryPrice: number;
  margin: number; // paper USDC committed
  leverage: number;
  notional: number; // margin * leverage
  openedAt: number;
  status: 'open' | 'closed' | 'liquidated';
  closePrice?: number;
  realizedPnl?: number;
  closedAt?: number;
}

export interface PredMarket {
  id: string;
  asset: string; // e.g. SOL
  question: string;
  strike: number;
  expiry: number; // ms epoch
  qYes: number; // outstanding YES shares (LMSR)
  qNo: number; // outstanding NO shares (LMSR)
  resolved: boolean;
  outcome?: 'yes' | 'no';
  resolvePrice?: number;
}

export interface PredHolding {
  yes: number;
  no: number;
  spent: number;
}

export interface PaperState {
  balance: number; // paper USDC available
  positions: Position[];
  predMarkets: PredMarket[];
  predHoldings: Record<string, PredHolding>;
  createdAt: number;
}

export const START_BALANCE = 10_000;
const KEY = 'paperperps-v1';
const LMSR_B = 100; // LMSR liquidity parameter

export function freshState(): PaperState {
  return {
    balance: START_BALANCE,
    positions: [],
    predMarkets: [],
    predHoldings: {},
    createdAt: Date.now(),
  };
}

export function loadState(): PaperState {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return freshState();
    const parsed = JSON.parse(raw) as PaperState;
    if (typeof parsed.balance !== 'number' || !Array.isArray(parsed.positions)) {
      return freshState();
    }
    return {
      balance: parsed.balance,
      positions: parsed.positions,
      predMarkets: Array.isArray(parsed.predMarkets) ? parsed.predMarkets : [],
      predHoldings: parsed.predHoldings ?? {},
      createdAt: parsed.createdAt ?? Date.now(),
    };
  } catch {
    return freshState();
  }
}

export function saveState(s: PaperState): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // storage full/blocked — trading still works in-memory for the session
  }
}

export function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ---------- Perps math ----------

/** Liquidation price. Position dies when the loss reaches 90% of margin
 *  (10% maintenance buffer). Long: price falls; short: price rises. */
export function liqPrice(entry: number, leverage: number, side: Side): number {
  const d = 0.9 / leverage;
  return side === 'long' ? entry * (1 - d) : entry * (1 + d);
}

/** Unrealized PnL of an open position at the current mark price. */
export function unrealizedPnl(p: Position, mark: number): number {
  const ret = (mark - p.entryPrice) / p.entryPrice;
  return (p.side === 'long' ? ret : -ret) * p.notional;
}

export function isLiquidated(p: Position, mark: number): boolean {
  if (p.status !== 'open') return false;
  return p.side === 'long' ? mark <= liqPrice(p.entryPrice, p.leverage, 'long')
    : mark >= liqPrice(p.entryPrice, p.leverage, 'short');
}

// ---------- LMSR prediction-market math ----------

function lmsrCost(qYes: number, qNo: number): number {
  return LMSR_B * Math.log(Math.exp(qYes / LMSR_B) + Math.exp(qNo / LMSR_B));
}

/** Current price of a YES share (0..1). NO price = 1 - yesPrice. */
export function lmsrYesPrice(m: PredMarket): number {
  const ey = Math.exp(m.qYes / LMSR_B);
  const en = Math.exp(m.qNo / LMSR_B);
  return ey / (ey + en);
}

/** Cost in paper USDC to buy `shares` of YES (true) or NO (false). */
export function lmsrBuyCost(m: PredMarket, isYes: boolean, shares: number): number {
  const before = lmsrCost(m.qYes, m.qNo);
  const after = isYes
    ? lmsrCost(m.qYes + shares, m.qNo)
    : lmsrCost(m.qYes, m.qNo + shares);
  return after - before;
}

/** Shares you get for spending `usd` on YES (true) or NO (false).
 *  Solved by bisection on the cost function. */
export function lmsrSharesForUsd(m: PredMarket, isYes: boolean, usd: number): number {
  let lo = 0;
  let hi = usd * 4 + 100; // shares cost at most ~$1 each, plus slack
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (lmsrBuyCost(m, isYes, mid) <= usd) lo = mid;
    else hi = mid;
  }
  return lo;
}

// ---------- Prediction market generation ----------

/** Build the day's short-horizon markets around the current price.
 *  Strikes sit ~0.5% away so a 1h move can plausibly resolve either way. */
export function generatePredMarkets(now: number, solPrice: number): PredMarket[] {
  const hour = 3_600_000;
  const nextHour = Math.ceil(now / hour) * hour;
  const mk = (
    id: string,
    asset: string,
    strike: number,
    expiry: number,
    label: string,
  ): PredMarket => ({
    id,
    asset,
    question: `${asset} ${label} $${strike.toLocaleString('en-US', { maximumFractionDigits: 2 })} at ${new Date(expiry).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}?`,
    strike,
    expiry,
    qYes: 100,
    qNo: 100,
    resolved: false,
  });
  const up1 = Math.round(solPrice * 1.005 * 100) / 100;
  const dn1 = Math.round(solPrice * 0.995 * 100) / 100;
  const up2 = Math.round(solPrice * 1.01 * 100) / 100;
  return [
    mk('sol-up-1h', 'SOL', up1, nextHour + hour, 'above'),
    mk('sol-down-1h', 'SOL', dn1, nextHour + hour, 'below'),
    mk('sol-up-2h', 'SOL', up2, nextHour + 2 * hour, 'above'),
  ];
}

/** Resolve a market at expiry against the live price. */
export function resolveMarket(m: PredMarket, price: number): PredMarket {
  if (m.resolved) return m;
  const isAbove = m.question.includes('above');
  const wonYes = isAbove ? price > m.strike : price < m.strike;
  return { ...m, resolved: true, outcome: wonYes ? 'yes' : 'no', resolvePrice: price };
}
