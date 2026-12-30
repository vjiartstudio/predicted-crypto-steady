// Vji Crypto Steady — live spot bot for predicted-crypto-week-02 (Node 22+, stdlib only).
// Paper trading on predicted.gg; runs on the entrant's own machine during the race window.
//
// Strategy (built for MPPM gamma=10, which penalises variance steeply):
//   - Spot only, long-or-flat: BTC-USD, ETH-USD, SOL-USD. No perpetuals, no leverage,
//     no shorts, so there is no liquidation path and no funding bleed.
//   - Trend filter from Kraken public hourly OHLC (no key needed): a symbol is only
//     held while its last close sits above both its 24h EMA and its 7-day (168h) EMA.
//     When either trend turns down the symbol is flattened to cash.
//   - Small hard caps per symbol (BTC 12%, ETH 8%, SOL 5% of equity; <=25% gross,
//     the rest cash ballast), scaled down when the trend is only weakly positive,
//     so daily volatility stays low relative to any drift captured.
//   - Rebalance band: orders only when the gap to target exceeds 1.5% of equity,
//     which avoids churn and fee drag from hourly noise.
//
// Every race order carries client_order_id "mf1.<commit8>.<seq>", asset_class "crypto",
// time_in_force "gtc".
//
// Modes:
//   node node/bot.mjs            continuous loop (POLL_INTERVAL_SEC, default 3600)
//   ONCE=1 node node/bot.mjs     single evaluation cycle, then exit
//   node node/bot.mjs status     print equity + positions only; places no orders
//
// Required environment variables (never commit keys):
//   CT_API_KEY        API key for the bound predicted.gg agent
//   RACE_COMMIT8      First 8 hex chars of the submitted git commit SHA (not needed for status)
// Optional:
//   PREDICTED_API_URL or CT_API_URL   API base URL (default "https://api.predicted.gg")
//   POLL_INTERVAL_SEC                 Seconds between cycles in loop mode (default 3600)

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const QTY_DECIMALS = 6;
// Rebalance only when |target - current| exceeds this fraction of equity.
const REBALANCE_BAND = 0.015;
// Trend-strength scale: full cap once price is this far above the slower EMA.
const FULL_STRENGTH = 0.03;

// symbol -> Kraken OHLC pair, hard cap as equity fraction.
const UNIVERSE = [
  { symbol: 'BTC-USD', pair: 'XBTUSD', cap: 0.12 },
  { symbol: 'ETH-USD', pair: 'ETHUSD', cap: 0.08 },
  { symbol: 'SOL-USD', pair: 'SOLUSD', cap: 0.05 },
];
// Hard gross ceiling across the whole book; the caps above sum to exactly this.
const MAX_GROSS_FRAC = 0.25;
if (UNIVERSE.reduce((sum, u) => sum + u.cap, 0) > MAX_GROSS_FRAC + 1e-9) {
  throw new Error('Universe caps exceed MAX_GROSS_FRAC');
}

function requiredEnv(names) {
  for (const name of names) {
    const val = process.env[name]?.trim();
    if (val) return val;
  }
  throw new Error(`Missing required environment variable: ${names.join(' or ')}`);
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return res.json();
}

/** Exponential moving average of the last `period` closes (seeded with the SMA of the first window). */
function ema(closes, period) {
  if (closes.length < period) return null;
  const k = 2 / (period + 1);
  let value = closes.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < closes.length; i += 1) {
    value = closes[i] * k + value * (1 - k);
  }
  return value;
}

/**
 * Hourly closes + last price for one Kraken pair.
 * Kraken OHLC interval=60 returns up to ~720 hourly candles (~30 days),
 * plenty for 24h and 168h (7-day) EMAs. The final candle is still forming,
 * so it is dropped for the trend read and only its close is used as price.
 */
async function fetchTrend(pair) {
  const doc = await fetchJson(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=60`);
  if (!doc.result) throw new Error(`Kraken OHLC ${pair}: ${(doc.error ?? []).join(', ') || 'no result'}`);
  const key = Object.keys(doc.result).find((k) => k !== 'last');
  const candles = doc.result[key] ?? [];
  const closes = candles.map((c) => Number(c[4])).filter((n) => Number.isFinite(n) && n > 0);
  if (closes.length < 200) throw new Error(`Kraken OHLC ${pair}: only ${closes.length} closes`);
  // Refuse to trade on a stale feed: the newest hourly candle must have opened
  // within the last 3 hours, otherwise hold current positions untouched.
  const lastCandleTs = Number(candles[candles.length - 1]?.[0]);
  if (!Number.isFinite(lastCandleTs) || Date.now() / 1000 - lastCandleTs > 3 * 3600) {
    throw new Error(`Kraken OHLC ${pair}: stale candles, holding`);
  }
  const price = closes[closes.length - 1];
  const settled = closes.slice(0, -1);
  const ema24 = ema(settled, 24);
  const ema168 = ema(settled, 168);
  if (ema24 === null || ema168 === null) throw new Error(`Kraken OHLC ${pair}: EMA unavailable`);
  return { price, ema24, ema168 };
}

/**
 * Target equity fraction for a symbol: 0 unless price is above both EMAs;
 * otherwise the cap scaled by trend strength (distance above the 7-day EMA),
 * floored at 40% of cap so a fresh uptrend still gets a starter position.
 */
function targetFraction(cap, { price, ema24, ema168 }) {
  if (price <= ema24 || price <= ema168) return 0;
  const strength = Math.min(1, (price / ema168 - 1) / FULL_STRENGTH);
  return cap * (0.4 + 0.6 * strength);
}

function floorQty(qty) {
  const scale = 10 ** QTY_DECIMALS;
  return (Math.floor(qty * scale + 1e-9) / scale).toFixed(QTY_DECIMALS);
}

async function readAccount(state) {
  const [account, posList] = await Promise.all([
    apiJson(state.baseUrl, state.apiKey, '/v1/account'),
    apiJson(state.baseUrl, state.apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) {
    throw new Error('Account equity unavailable or non-positive');
  }
  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), qtyText: String(p.qty ?? '0') },
    ]),
  );
  return { equity, positions };
}

async function status(state) {
  const { equity, positions } = await readAccount(state);
  console.log(`equity: $${equity.toFixed(2)}`);
  if (positions.size === 0) {
    console.log('positions: none (all cash)');
    return;
  }
  for (const [symbol, pos] of [...positions.entries()].sort()) {
    if (pos.qty !== 0) console.log(`position: ${symbol} qty=${pos.qtyText}`);
  }
}

async function cycle(state) {
  const { equity, positions } = await readAccount(state);
  const stamp = new Date().toISOString();
  console.log(`[${stamp}] equity $${equity.toFixed(2)}`);

  for (const { symbol, pair, cap } of UNIVERSE) {
    let trend;
    try {
      trend = await fetchTrend(pair);
    } catch (err) {
      console.error(`[${stamp}] ${symbol} skipped, trend feed failed: ${err.message}`);
      continue;
    }
    const frac = targetFraction(cap, trend);
    const targetNotional = equity * frac;
    const pos = positions.get(symbol) ?? { qty: 0, qtyText: '0' };
    const currentValue = pos.qty * trend.price;
    const delta = targetNotional - currentValue;
    console.log(
      `[${stamp}] ${symbol} price=${trend.price} ema24=${trend.ema24.toFixed(2)} ` +
        `ema168=${trend.ema168.toFixed(2)} target=${(frac * 100).toFixed(2)}% ` +
        `($${targetNotional.toFixed(2)}) current=$${currentValue.toFixed(2)}`,
    );
    // Flattening a held symbol always trades; entries/adjustments respect the band.
    const flattening = frac === 0 && pos.qty > 0;
    if (!flattening && Math.abs(delta) < equity * REBALANCE_BAND) continue;
    if (Math.abs(delta) < 1) continue;

    state.seq += 1;
    const clientOrderId = `mf1.${state.commit8}.${state.seq}`;
    let orderRequest;
    if (delta > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'buy',
        type: 'market',
        notional: delta.toFixed(2),
        time_in_force: TIME_IN_FORCE,
      };
    } else {
      const sellQty = frac === 0
        ? pos.qtyText
        : floorQty(Math.min(pos.qty, Math.abs(delta) / trend.price));
      if (!(Number(sellQty) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: ASSET_CLASS,
        side: 'sell',
        type: 'market',
        qty: sellQty,
        time_in_force: TIME_IN_FORCE,
      };
    }

    try {
      const accepted = await apiJson(state.baseUrl, state.apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const sizeDesc = orderRequest.notional ? `$${orderRequest.notional}` : orderRequest.qty;
      console.log(
        `[${stamp}] ${orderRequest.side} ${sizeDesc} ${symbol} id=${clientOrderId} ` +
          `order=${accepted.receipt?.order_id ?? ''} status=${accepted.order?.status ?? 'accepted'}`,
      );
    } catch (err) {
      console.error(`[${stamp}] ${symbol} order refused: ${err.message}`);
    }
  }
}

async function main() {
  const mode = process.argv[2] ?? 'run';
  const baseUrl =
    process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = requiredEnv(['CT_API_KEY']);

  if (mode === 'status') {
    await status({ baseUrl, apiKey });
    return;
  }
  if (mode !== 'run') throw new Error(`Unknown mode "${mode}" (expected: run | status)`);

  const commit8 = requiredEnv(['RACE_COMMIT8']).toLowerCase();
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from your submitted commit SHA');
  }
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 3600);
  const state = {
    baseUrl,
    apiKey,
    commit8,
    // Starts at the clock so a restarted bot never reuses a client_order_id.
    seq: Math.floor(Date.now() / 1000),
  };
  console.log(
    `Vji Crypto Steady: spot long-or-flat BTC/ETH/SOL, caps 12/8/5%, ` +
      `commit8=${commit8}, poll=${pollSec}s${process.env.ONCE === '1' ? ', once' : ''}`,
  );
  while (true) {
    try {
      await cycle(state);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${err.message}`);
    }
    if (process.env.ONCE === '1') break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
