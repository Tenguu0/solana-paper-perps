# PaperPerps — Paper Perps & Prediction Markets on Solana

A trading terminal where anyone can practice perpetuals and prediction markets
on Solana prices — with zero real money at stake.

**Live demo:** https://tenguu0.github.io/solana-paper-perps/
**Hackathon:** Solana Perps and Prediction Markets Hackathon (Solana Foundation),
Dec 2026 — submission deadline 8 Dec 2026 16:00 ET.

## What it does

- **Paper perps** — long/short SOL, JUP, BONK, RAY, WIF with 2–20x leverage,
  live mark prices, unrealized PnL, liquidation prices, and auto-liquidation.
  Every account starts with 10,000 paper USDC (localStorage).
- **Prediction markets** — binary YES/NO markets on SOL prices ("SOL above $X at
  HH:00?") priced by a transparent LMSR automated market maker. Shares pay
  $1 paper USDC if correct. Markets resolve against the live price feed at
  expiry, including short-horizon (~1h) markets so judges can watch a
  resolution happen.
- **Phantom connect** — read-only wallet connect (displays your address, no
  signing, no transactions).

## What is real vs what is simulated (honest labels, also shown in the app)

| Part | Status |
|---|---|
| Live prices | **Real** — Jupiter Price API v3 (free, no key), CoinGecko fallback |
| Phantom wallet connect | **Real** — read-only, no signing |
| Paper margin engine, PnL, liquidation | **Simulated** — client-side, in your browser |
| Prediction-market LMSR AMM + resolution | **Simulated** — client-side, labelled in the UI |
| Money movement / settlement | **None** — no real money, nothing settles on-chain |

## Roadmap

1. Solana devnet settlement for paper trades (real transactions, devnet SOL).
2. Drift / Phoenix integration for real perps with real liquidity.
3. On-chain prediction-market AMM (e.g. Manifest-style order book or a
   dedicated program) once traction justifies it.

## Run it locally

```bash
npm install
npm run dev     # http://localhost:5173/solana-paper-perps/
npm run build   # production build into dist/
```

## Tech

Vite + React 19 + TypeScript. No backend, no API keys, no database.
State lives in `localStorage` (`paperperps-v1`).

## License

MIT.
