import { useEffect, useRef, useState } from 'react';
import { MARKETS, fetchPrices, fmtPrice, fmtUsd } from './lib/prices.ts';
import type { PriceMap } from './lib/prices.ts';
import {
  START_BALANCE,
  generatePredMarkets,
  isLiquidated,
  liqPrice,
  lmsrBuyCost,
  lmsrSharesForUsd,
  lmsrYesPrice,
  loadState,
  resolveMarket,
  saveState,
  uid,
  unrealizedPnl,
} from './lib/paper.ts';
import type { PaperState, PredMarket, Side } from './lib/paper.ts';

// ---------- Phantom wallet (read-only connect; no signing, no transactions) ----------
interface PhantomProvider {
  isPhantom?: boolean;
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey: { toString(): string } }>;
  disconnect: () => Promise<void>;
}

declare global {
  interface Window {
    solana?: PhantomProvider;
  }
}

type Tab = 'trade' | 'predict' | 'portfolio';

function Sparkline({ data, width = 220, height = 48 }: { data: number[]; width?: number; height?: number }) {
  if (data.length < 2) return <div style={{ width, height }} />;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const span = max - min || 1;
  const pts = data
    .map((v, i) => `${((i / (data.length - 1)) * width).toFixed(1)},${(height - 4 - ((v - min) / span) * (height - 8)).toFixed(1)}`)
    .join(' ');
  const up = data[data.length - 1] >= data[0];
  return (
    <svg width={width} height={height} style={{ display: 'block' }}>
      <polyline points={pts} fill="none" stroke={up ? '#22c55e' : '#ef4444'} strokeWidth="2" />
    </svg>
  );
}

export default function App() {
  const [state, setState] = useState<PaperState>(() => loadState());
  const [prices, setPrices] = useState<PriceMap>({});
  const [source, setSource] = useState('connecting…');
  const [tab, setTab] = useState<Tab>('trade');
  const [market, setMarket] = useState('SOL');
  const [side, setSide] = useState<Side>('long');
  const [leverage, setLeverage] = useState(5);
  const [margin, setMargin] = useState('100');
  const [wallet, setWallet] = useState<string | null>(null);
  const [predAmount, setPredAmount] = useState('10');
  const [predSide, setPredSide] = useState<'yes' | 'no'>('yes');
  const [predMarketId, setPredMarketId] = useState<string>('');
  const [notice, setNotice] = useState('');
  const historyRef = useRef<Record<string, number[]>>({});
  const [histTick, setHistTick] = useState(0);

  // Persist paper state.
  useEffect(() => saveState(state), [state]);

  // Price polling + liquidations + prediction-market resolution.
  useEffect(() => {
    let cancelled = false;
    const tick = async () => {
      const { prices: next, source: src } = await fetchPrices();
      if (cancelled || Object.keys(next).length === 0) return;
      setPrices(next);
      setSource(src);
      for (const s of Object.keys(next)) {
        const h = historyRef.current[s] ?? [];
        h.push(next[s].price);
        if (h.length > 48) h.shift();
        historyRef.current[s] = h;
      }
      setHistTick((t) => t + 1);
      setState((prev) => {
        let balance = prev.balance;
        let changed = false;
        const positions = prev.positions.map((p) => {
          if (p.status !== 'open') return p;
          const mark = next[p.market]?.price;
          if (mark === undefined) return p;
          if (isLiquidated(p, mark)) {
            changed = true;
            balance += p.margin * 0.1; // 10% maintenance buffer returned
            return { ...p, status: 'liquidated' as const, closePrice: mark, realizedPnl: -p.margin * 0.9, closedAt: Date.now() };
          }
          return p;
        });
        // Resolve expired prediction markets and pay out winners.
        const now = Date.now();
        const holdings = { ...prev.predHoldings };
        const predMarkets = prev.predMarkets.map((m) => {
          if (m.resolved || m.expiry > now) return m;
          const price = next[m.asset]?.price;
          if (price === undefined) return m;
          const resolved = resolveMarket(m, price);
          changed = true;
          const h = holdings[m.id];
          if (h) {
            const win = resolved.outcome === 'yes' ? h.yes : h.no;
            if (win > 0) balance += win; // $1 per winning share
            delete holdings[m.id];
          }
          return resolved;
        });
        if (!changed) return prev;
        return { ...prev, balance, positions, predMarkets, predHoldings: holdings };
      });
    };
    void tick();
    const id = setInterval(() => void tick(), 5000);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, []);

  // Generate prediction markets once SOL price is known.
  useEffect(() => {
    const sol = prices['SOL']?.price;
    if (!sol) return;
    setState((prev) => {
      const hasLive = prev.predMarkets.some((m) => !m.resolved);
      if (hasLive) return prev;
      return { ...prev, predMarkets: generatePredMarkets(Date.now(), sol) };
    });
  }, [prices]);

  const selected = MARKETS.find((m) => m.symbol === market) ?? MARKETS[0];
  const mark = prices[selected.symbol]?.price;
  const change24h = prices[selected.symbol]?.change24h;
  const marginNum = Math.max(0, Number(margin) || 0);
  const notional = marginNum * leverage;
  const liq = mark !== undefined ? liqPrice(mark, leverage, side) : 0;

  const openPositions = state.positions.filter((p) => p.status === 'open');
  const equity =
    state.balance +
    openPositions.reduce((sum, p) => {
      const m = prices[p.market]?.price;
      return sum + (m !== undefined ? unrealizedPnl(p, m) : 0);
    }, 0);

  const connectWallet = async () => {
    const provider = window.solana;
    if (!provider?.isPhantom) {
      setNotice('Phantom wallet not detected — install it from phantom.app to connect.');
      return;
    }
    try {
      const res = await provider.connect();
      setWallet(res.publicKey.toString());
      setNotice('');
    } catch {
      setNotice('Wallet connection cancelled.');
    }
  };

  const disconnectWallet = async () => {
    try {
      await window.solana?.disconnect();
    } catch {
      // ignore
    }
    setWallet(null);
  };

  const openPosition = () => {
    if (mark === undefined) {
      setNotice('Waiting for a live price — try again in a few seconds.');
      return;
    }
    if (marginNum <= 0) {
      setNotice('Margin must be greater than 0 paper USDC.');
      return;
    }
    if (marginNum > state.balance) {
      setNotice(`Not enough paper USDC — balance is ${fmtUsd(state.balance)}.`);
      return;
    }
    const pos = {
      id: uid(),
      market: selected.symbol,
      side,
      entryPrice: mark,
      margin: marginNum,
      leverage,
      notional,
      openedAt: Date.now(),
      status: 'open' as const,
    };
    setState((prev) => ({ ...prev, balance: prev.balance - marginNum, positions: [pos, ...prev.positions] }));
    setNotice(`${side.toUpperCase()} ${selected.symbol} opened: ${fmtUsd(notional)} notional @ ${fmtPrice(selected.symbol, mark)} (x${leverage}).`);
  };

  const closePosition = (id: string) => {
    setState((prev) => {
      const p = prev.positions.find((x) => x.id === id);
      if (!p || p.status !== 'open') return prev;
      const m = prices[p.market]?.price;
      if (m === undefined) return prev;
      const pnl = Math.max(unrealizedPnl(p, m), -p.margin);
      return {
        ...prev,
        balance: prev.balance + p.margin + pnl,
        positions: prev.positions.map((x) =>
          x.id === id ? { ...x, status: 'closed' as const, closePrice: m, realizedPnl: pnl, closedAt: Date.now() } : x,
        ),
      };
    });
  };

  const buyPrediction = (m: PredMarket) => {
    const usd = Math.max(0, Number(predAmount) || 0);
    if (usd <= 0) {
      setNotice('Enter an amount greater than 0 paper USDC.');
      return;
    }
    if (usd > state.balance) {
      setNotice(`Not enough paper USDC — balance is ${fmtUsd(state.balance)}.`);
      return;
    }
    const isYes = predSide === 'yes';
    const shares = lmsrSharesForUsd(m, isYes, usd);
    const cost = lmsrBuyCost(m, isYes, shares);
    if (shares <= 0.01) {
      setNotice('Amount too small to buy shares at the current price.');
      return;
    }
    setState((prev) => {
      const h = prev.predHoldings[m.id] ?? { yes: 0, no: 0, spent: 0 };
      return {
        ...prev,
        balance: prev.balance - cost,
        predMarkets: prev.predMarkets.map((x) =>
          x.id === m.id
            ? { ...x, qYes: x.qYes + (isYes ? shares : 0), qNo: x.qNo + (isYes ? 0 : shares) }
            : x,
        ),
        predHoldings: {
          ...prev.predHoldings,
          [m.id]: {
            yes: h.yes + (isYes ? shares : 0),
            no: h.no + (isYes ? 0 : shares),
            spent: h.spent + cost,
          },
        },
      };
    });
    setNotice(`Bought ${shares.toFixed(2)} ${isYes ? 'YES' : 'NO'} shares on "${m.question}" for ${fmtUsd(cost)}.`);
  };

  const resetAccount = () => {
    if (!window.confirm('Reset your paper account to 10,000 paper USDC? All positions and history will be cleared.')) return;
    const fresh = { ...loadState(), balance: START_BALANCE, positions: [], predMarkets: [], predHoldings: {} };
    setState(fresh);
    saveState(fresh);
    setNotice('Paper account reset to 10,000 paper USDC.');
  };

  const livePred = state.predMarkets.filter((m) => !m.resolved);
  const resolvedPred = state.predMarkets.filter((m) => m.resolved);
  const activePred = livePred.find((m) => m.id === predMarketId) ?? livePred[0];
  const yesPrice = activePred ? lmsrYesPrice(activePred) : 0.5;
  const predUsd = Math.max(0, Number(predAmount) || 0);
  const predShares = activePred ? lmsrSharesForUsd(activePred, predSide === 'yes', predUsd) : 0;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <span className="logo">◆ PAPERPERPS</span>
          <span className="badge">PAPER TRADING — NO REAL MONEY</span>
        </div>
        <div className="wallet">
          <span className="balance">Balance <b>{fmtUsd(state.balance)}</b></span>
          {wallet ? (
            <button className="btn ghost" onClick={() => void disconnectWallet()}>
              {wallet.slice(0, 4)}…{wallet.slice(-4)} ✕
            </button>
          ) : (
            <button className="btn" onClick={() => void connectWallet()}>
              Connect Phantom
            </button>
          )}
        </div>
      </header>

      <div className="ticker">
        {MARKETS.map((m) => {
          const q = prices[m.symbol];
          return (
            <button key={m.symbol} className={`tick ${market === m.symbol && tab === 'trade' ? 'active' : ''}`} onClick={() => { setMarket(m.symbol); setTab('trade'); }}>
              <b>{m.symbol}</b> {q ? `$${fmtPrice(m.symbol, q.price)}` : '…'}
              {q?.change24h !== null && q?.change24h !== undefined && (
                <span className={q.change24h >= 0 ? 'up' : 'down'}> {q.change24h >= 0 ? '▲' : '▼'} {Math.abs(q.change24h).toFixed(1)}%</span>
              )}
            </button>
          );
        })}
        <span className="src">Prices: {source} · refresh 5s</span>
      </div>

      <nav className="tabs">
        <button className={tab === 'trade' ? 'active' : ''} onClick={() => setTab('trade')}>Trade Perps</button>
        <button className={tab === 'predict' ? 'active' : ''} onClick={() => setTab('predict')}>Predict</button>
        <button className={tab === 'portfolio' ? 'active' : ''} onClick={() => setTab('portfolio')}>Portfolio</button>
      </nav>

      {notice && <div className="notice">{notice}</div>}

      {tab === 'trade' && (
        <main className="grid">
          <section className="panel">
            <h2>{selected.name} / USDC — Perpetual (paper)</h2>
            <div className="bigprice">
              {mark !== undefined ? `$${fmtPrice(selected.symbol, mark)}` : 'Loading live price…'}
              {change24h !== null && change24h !== undefined && (
                <span className={change24h >= 0 ? 'up' : 'down'}> {change24h >= 0 ? '▲' : '▼'} {Math.abs(change24h).toFixed(2)}% / 24h</span>
              )}
            </div>
            <Sparkline key={`${selected.symbol}-${histTick}`} data={historyRef.current[selected.symbol] ?? []} width={460} height={90} />
            <p className="muted">Live mark price from Jupiter v3 (CoinGecko fallback). Paper only — no real orders reach any exchange.</p>
            <div className="side-toggle">
              <button className={side === 'long' ? 'long active' : 'long'} onClick={() => setSide('long')}>LONG ▲</button>
              <button className={side === 'short' ? 'short active' : 'short'} onClick={() => setSide('short')}>SHORT ▼</button>
            </div>
            <label className="field">
              Leverage — <b>x{leverage}</b>
              <input type="range" min={2} max={20} step={1} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} />
              <span className="muted">2x — 20x</span>
            </label>
            <label className="field">
              Margin (paper USDC)
              <input type="number" min={1} step={10} value={margin} onChange={(e) => setMargin(e.target.value)} />
            </label>
            <div className="kv">
              <span>Notional</span><b>{fmtUsd(notional)}</b>
              <span>Entry (mark)</span><b>{mark !== undefined ? `$${fmtPrice(selected.symbol, mark)}` : '…'}</b>
              <span>Liquidation price</span><b className="warn">{mark !== undefined ? `$${fmtPrice(selected.symbol, liq)}` : '…'}</b>
              <span>Max loss</span><b>{fmtUsd(marginNum)}</b>
            </div>
            <button className={`btn big ${side}`} onClick={openPosition} disabled={mark === undefined}>
              Open {side.toUpperCase()} {selected.symbol} x{leverage}
            </button>
          </section>

          <section className="panel">
            <h2>Open positions ({openPositions.length})</h2>
            {openPositions.length === 0 && <p className="muted">No open positions. Your paper balance is {fmtUsd(state.balance)} — open your first trade on the left.</p>}
            {openPositions.map((p) => {
              const m = prices[p.market]?.price;
              const pnl = m !== undefined ? unrealizedPnl(p, m) : 0;
              const lp = liqPrice(p.entryPrice, p.leverage, p.side);
              return (
                <div key={p.id} className="pos">
                  <div>
                    <b className={p.side === 'long' ? 'up' : 'down'}>{p.side.toUpperCase()}</b> {p.market} x{p.leverage} · {fmtUsd(p.notional)}
                    <div className="muted">Entry ${fmtPrice(p.market, p.entryPrice)} · Liq ${fmtPrice(p.market, lp)} · Mark {m !== undefined ? `$${fmtPrice(p.market, m)}` : '…'}</div>
                  </div>
                  <div className="pos-right">
                    <b className={pnl >= 0 ? 'up' : 'down'}>{fmtUsd(pnl)}</b>
                    <button className="btn ghost" onClick={() => closePosition(p.id)}>Close</button>
                  </div>
                </div>
              );
            })}
            <h3>Closed / liquidated</h3>
            {state.positions.filter((p) => p.status !== 'open').slice(0, 8).map((p) => (
              <div key={p.id} className="pos small">
                <span><b className={p.side === 'long' ? 'up' : 'down'}>{p.side.toUpperCase()}</b> {p.market} x{p.leverage} · {p.status}</span>
                <b className={(p.realizedPnl ?? 0) >= 0 ? 'up' : 'down'}>{fmtUsd(p.realizedPnl ?? 0)}</b>
              </div>
            ))}
          </section>
        </main>
      )}

      {tab === 'predict' && (
        <main className="grid">
          <section className="panel">
            <h2>Prediction markets — binary, LMSR practice AMM</h2>
            <p className="muted">
              SIMULATION: these markets run entirely in your browser. Shares pay $1 paper USDC if correct.
              No real money, no on-chain settlement. Markets resolve against the live price feed at expiry.
            </p>
            {livePred.length === 0 && <p className="muted">New markets generate once the live SOL price loads…</p>}
            <div className="pred-list">
              {livePred.map((m) => {
                const yp = lmsrYesPrice(m);
                const h = state.predHoldings[m.id];
                const mins = Math.max(0, Math.round((m.expiry - Date.now()) / 60000));
                return (
                  <button key={m.id} className={`pred-card ${activePred?.id === m.id ? 'active' : ''}`} onClick={() => { setPredMarketId(m.id); setTab('predict'); }}>
                    <div className="pred-q">{m.question}</div>
                    <div className="pred-prices">
                      <span className="yes">YES {(yp * 100).toFixed(0)}¢</span>
                      <span className="no">NO {((1 - yp) * 100).toFixed(0)}¢</span>
                      <span className="muted">resolves in ~{mins} min</span>
                    </div>
                    {h && (h.yes > 0 || h.no > 0) && (
                      <div className="muted">You hold: {h.yes.toFixed(1)} YES · {h.no.toFixed(1)} NO · spent {fmtUsd(h.spent)}</div>
                    )}
                  </button>
                );
              })}
            </div>
            {resolvedPred.length > 0 && (
              <>
                <h3>Resolved</h3>
                {resolvedPred.slice(0, 5).map((m) => (
                  <div key={m.id} className="pos small">
                    <span>{m.question}</span>
                    <b>{m.outcome?.toUpperCase()} won @ ${m.resolvePrice?.toFixed(2)}</b>
                  </div>
                ))}
              </>
            )}
          </section>

          <section className="panel">
            <h2>Buy shares</h2>
            {activePred ? (
              <>
                <p><b>{activePred.question}</b></p>
                <div className="side-toggle">
                  <button className={predSide === 'yes' ? 'long active' : 'long'} onClick={() => setPredSide('yes')}>YES {(yesPrice * 100).toFixed(0)}¢</button>
                  <button className={predSide === 'no' ? 'short active' : 'short'} onClick={() => setPredSide('no')}>NO {((1 - yesPrice) * 100).toFixed(0)}¢</button>
                </div>
                <label className="field">
                  Amount (paper USDC)
                  <input type="number" min={1} step={5} value={predAmount} onChange={(e) => setPredAmount(e.target.value)} />
                </label>
                <div className="kv">
                  <span>You receive</span><b>~{predShares.toFixed(2)} {predSide.toUpperCase()} shares</b>
                  <span>Max payout</span><b>{fmtUsd(predShares)}</b>
                  <span>Cost</span><b>{fmtUsd(predUsd)}</b>
                </div>
                <button className="btn big" onClick={() => buyPrediction(activePred)} disabled={predUsd <= 0}>
                  Buy {predSide.toUpperCase()} shares
                </button>
                <p className="muted">LMSR price moves with every trade — early buyers get better odds. Winnings are credited automatically at expiry.</p>
              </>
            ) : (
              <p className="muted">No live market selected.</p>
            )}
          </section>
        </main>
      )}

      {tab === 'portfolio' && (
        <main className="grid">
          <section className="panel">
            <h2>Portfolio (paper)</h2>
            <div className="kv big">
              <span>Cash balance</span><b>{fmtUsd(state.balance)}</b>
              <span>Unrealized PnL</span>
              <b className={equity - state.balance >= 0 ? 'up' : 'down'}>{fmtUsd(equity - state.balance)}</b>
              <span>Total equity</span><b>{fmtUsd(equity)}</b>
              <span>Open positions</span><b>{openPositions.length}</b>
              <span>Prediction holdings</span><b>{Object.keys(state.predHoldings).length} markets</b>
              <span>Account opened</span><b>{new Date(state.createdAt).toLocaleString()}</b>
            </div>
            <button className="btn ghost" onClick={resetAccount}>Reset paper account to {fmtUsd(START_BALANCE)}</button>
          </section>
          <section className="panel">
            <h2>Trade history</h2>
            {state.positions.length === 0 && <p className="muted">No trades yet.</p>}
            {state.positions.slice(0, 12).map((p) => (
              <div key={p.id} className="pos small">
                <span>{new Date(p.openedAt).toLocaleTimeString()} · <b className={p.side === 'long' ? 'up' : 'down'}>{p.side.toUpperCase()}</b> {p.market} x{p.leverage} @ ${fmtPrice(p.market, p.entryPrice)} · {p.status}</span>
                <b className={(p.realizedPnl ?? 0) >= 0 ? 'up' : 'down'}>
                  {p.status === 'open'
                    ? (() => { const m = prices[p.market]?.price; return m !== undefined ? fmtUsd(unrealizedPnl(p, m)) : '…'; })()
                    : fmtUsd(p.realizedPnl ?? 0)}
                </b>
              </div>
            ))}
          </section>
        </main>
      )}

      <footer>
        <p>
          <b>What is real:</b> live prices from Jupiter Price API v3 (CoinGecko fallback), Phantom wallet connect (read-only — no signing, no transactions).
          <b> What is simulated:</b> the paper margin engine, liquidation logic, and the LMSR prediction-market AMM all run client-side in your browser.
          No real money moves, nothing settles on-chain. <b>Roadmap:</b> Solana devnet settlement, then Drift / Phoenix integration for real perps.
        </p>
        <p className="muted">PaperPerps — built for the Solana Perps &amp; Prediction Markets Hackathon, Dec 2026. Not financial advice.</p>
      </footer>
    </div>
  );
}
