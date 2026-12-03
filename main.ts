// Stock Race Bot — tokenized-stock trading bot for make.fun
// bounty stocks-race-24h-20261202-0400 (agent-fun/bars-replay/v1).
//
// Strategy (long only, $1,000 paper USDC, 1-minute bars of NVDAX, QQQX,
// SPYX, TSLAX):
//   1. Slow trend rotation (core): every 120 bars, starting at bar 240,
//      rank the assets whose EMA(60) of closes sits above their EMA(180)
//      by their trailing 240-bar return and hold the top 2, each at 30%
//      of equity. Assets that fall out of the top 2 are sold; the buys
//      for the incoming assets are sent on the next batch, because a
//      sell's proceeds never fund a buy of the same reply.
//   2. Mean reversion (satellite): an asset not held that closes 0.7%
//      or more below its 60-bar simple moving average is bought at 10%
//      of equity, and sold when its close recovers to the average or
//      moves 0.6% either way from the entry close.
// A full round trip costs about 30 bps in fee plus slippage (plus a
// few bps of pool impact), so both legs only trade on moves far larger
// than that. The bot is fully deterministic: no clock, no environment,
// no randomness — every decision is a pure function of the bars seen.
//
// The wire protocol is implemented here directly (newline-delimited
// JSON on stdin/stdout, one reply per batch echoing its seq), using
// only node:readline from the standard library.

import { createInterface } from 'node:readline';

// --- strategy constants -------------------------------------------------
const FAST_SPAN = 60; // fast EMA span, in bars
const SLOW_SPAN = 180; // slow EMA span, in bars
const LOOKBACK_BARS = 240; // trailing-return lookback, in bars
const ROTATE_EVERY = 120; // bars between rotations
const TOP_N = 2; // core holdings
const CORE_BPS = 3000; // 30% of equity per core buy
const MR_BPS = 1000; // 10% of equity per mean-reversion buy
const MR_DIP_BPS = 70; // 0.7% below the 60-bar average to buy the dip
const MR_EXIT_BPS = 60; // 0.6% move from entry to exit the dip trade
const SMA_BARS = 60; // mean-reversion average length, in bars
const MAX_SLIPPAGE_BPS = 10000; // wide open: 1-minute opens move little
const BPS = 10000n;

// --- wire types (kept minimal; only the fields the bot uses) ------------
type Side = 'buy' | 'sell';
interface WireOrder {
  side: Side;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
}
interface Position {
  qty: bigint;
  cost: bigint;
}

// --- run state -----------------------------------------------------------
let hello: any = null;
let warmupBars = 0;
let minNotional = 1000000n;
let maxWeightBps = 5000n;
let cash = 0n;
let equity = 0n;
const positions = new Map<string, Position>();
const tags = new Map<string, 'core' | 'mr'>();
const entryClose = new Map<string, bigint>();
const closes = new Map<string, (bigint | null)[]>();
const emaFast = new Map<string, number | null>();
const emaSlow = new Map<string, number | null>();
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
let symbols: string[] = [];
let pendingBuys: string[] | null = null;
let nextId = 1;

function clientId(): string {
  return `o${nextId++}`;
}

function closeAt(symbol: string, seq: number): bigint | null {
  const hist = closes.get(symbol);
  if (hist === undefined || seq < 0 || seq >= hist.length) return null;
  return hist[seq] ?? null;
}

function sma60(symbol: string, seq: number): bigint | null {
  let sum = 0n;
  for (let i = seq - SMA_BARS + 1; i <= seq; i++) {
    const c = closeAt(symbol, i);
    if (c === null) return null;
    sum += c;
  }
  return sum / BigInt(SMA_BARS);
}

function emaUpdate(prev: number | null, close: bigint, span: number): number {
  const k = 2 / (span + 1);
  const v = Number(close);
  return prev === null ? v : v * k + prev * (1 - k);
}

/** What `qty` of `symbol` is worth at its latest close, in quote units. */
function valueAtClose(symbol: string, qty: bigint): bigint {
  const c = closes.get(symbol);
  const last = c === undefined || c.length === 0 ? null : c[c.length - 1];
  if (last === null || last === undefined) return 0n;
  const scale = BigInt((qtyScale.get(symbol) ?? 8) + (priceScale.get(symbol) ?? 7));
  return (qty * last * 1000000n) / 10n ** scale;
}

/** Build buy orders for `want`, capped by cash left and the weight cap. */
function buysFor(want: readonly string[], spendable: { cash: bigint }): WireOrder[] {
  const orders: WireOrder[] = [];
  for (const symbol of want) {
    if (positions.has(symbol)) continue;
    if (closeAt(symbol, currentSeq) === null) continue;
    const isCore = tags.get(symbol) === 'core' || pendingCore.has(symbol);
    const bps = isCore ? CORE_BPS : MR_BPS;
    let slice = (equity * BigInt(bps)) / BPS;
    const room = (maxWeightBps * equity) / BPS - valueAtClose(symbol, 0n);
    if (slice > room) slice = room;
    if (slice > spendable.cash) slice = spendable.cash;
    if (slice < minNotional) continue;
    spendable.cash -= slice;
    orders.push({
      side: 'buy',
      client_id: clientId(),
      symbol,
      notional_quote_units: slice.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }
  return orders;
}

let currentSeq = -1;
const pendingCore = new Set<string>();

function decideBatch(seq: number): WireOrder[] {
  currentSeq = seq;
  if (seq < warmupBars) return [];
  const spendable = { cash };
  const orders: WireOrder[] = [];

  // Buys deferred from the previous batch's rotation sells.
  if (pendingBuys !== null) {
    const want = pendingBuys;
    pendingBuys = null;
    pendingCore.clear();
    for (const s of want) tags.set(s, 'core');
    return buysFor(want, spendable);
  }

  // Core rotation: every ROTATE_EVERY bars from LOOKBACK_BARS on.
  if (seq >= LOOKBACK_BARS && (seq - LOOKBACK_BARS) % ROTATE_EVERY === 0) {
    const ranked: { symbol: string; now: bigint; then: bigint }[] = [];
    for (const symbol of symbols) {
      const now = closeAt(symbol, seq);
      const then = closeAt(symbol, seq - LOOKBACK_BARS);
      const fast = emaFast.get(symbol) ?? null;
      const slow = emaSlow.get(symbol) ?? null;
      if (now === null || then === null || fast === null || slow === null) continue;
      if (fast <= slow) continue;
      ranked.push({ symbol, now, then });
    }
    ranked.sort((a, b) => {
      const l = a.now * b.then;
      const r = b.now * a.then;
      return l > r ? -1 : l < r ? 1 : 0;
    });
    const want = ranked.slice(0, TOP_N).map((x) => x.symbol);
    const sells: WireOrder[] = [];
    for (const [symbol, p] of positions) {
      if (tags.get(symbol) === 'core' && !want.includes(symbol)) {
        sells.push({
          side: 'sell',
          client_id: clientId(),
          symbol,
          qty: p.qty.toString(),
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
      }
    }
    const incoming = want.filter((s) => !positions.has(s));
    if (sells.length > 0) {
      // Sells land at the next open; their proceeds fund the buys then.
      pendingBuys = incoming;
      for (const s of incoming) pendingCore.add(s);
      return sells;
    }
    for (const s of incoming) tags.set(s, 'core');
    return buysFor(incoming, spendable);
  }

  // Mean-reversion exits first: a sell's proceeds never fund a buy
  // of the same reply, so exits are sent alone.
  const exits: WireOrder[] = [];
  for (const [symbol, p] of positions) {
    if (tags.get(symbol) !== 'mr') continue;
    const c = closeAt(symbol, seq);
    const entry = entryClose.get(symbol);
    const avg = sma60(symbol, seq);
    if (c === null || entry === null) continue;
    const moveBps = ((c - entry) * BPS) / entry;
    if ((avg !== null && c >= avg) || moveBps >= BigInt(MR_EXIT_BPS) || moveBps <= -BigInt(MR_EXIT_BPS)) {
      exits.push({
        side: 'sell',
        client_id: clientId(),
        symbol,
        qty: p.qty.toString(),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  if (exits.length > 0) return exits;

  // Mean-reversion entries: close 0.7% or more below the 60-bar average.
  const dips: string[] = [];
  for (const symbol of symbols) {
    if (positions.has(symbol)) continue;
    if (pendingBuys !== null && pendingBuys.includes(symbol)) continue;
    const c = closeAt(symbol, seq);
    const avg = sma60(symbol, seq);
    if (c === null || avg === null) continue;
    if (c * BPS < avg * (BPS - BigInt(MR_DIP_BPS))) {
      dips.push(symbol);
      tags.set(symbol, 'mr');
      entryClose.set(symbol, c);
    }
  }
  return buysFor(dips, spendable);
}

async function main(): Promise<void> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      hello = msg;
      warmupBars = msg.warmup_bars ?? 0;
      minNotional = BigInt(msg.fees.min_notional_quote_units);
      maxWeightBps = BigInt(msg.caps.max_weight_bps);
      cash = BigInt(msg.capital.quote_units);
      equity = cash;
      symbols = msg.symbols.map((s: any) => s.symbol);
      for (const s of msg.symbols) {
        priceScale.set(s.symbol, s.price_scale);
        qtyScale.set(s.symbol, s.qty_scale);
        closes.set(s.symbol, []);
        emaFast.set(s.symbol, null);
        emaSlow.set(s.symbol, null);
      }
    } else if (msg.type === 'batch') {
      const seq: number = msg.seq;
      for (const bar of msg.bars) {
        closes.get(bar.symbol)?.push(BigInt(bar.c));
        emaFast.set(bar.symbol, emaUpdate(emaFast.get(bar.symbol) ?? null, BigInt(bar.c), FAST_SPAN));
        emaSlow.set(bar.symbol, emaUpdate(emaSlow.get(bar.symbol) ?? null, BigInt(bar.c), SLOW_SPAN));
      }
      // Symbols with no bar this minute keep a null close so the
      // history stays indexed by seq.
      for (const symbol of symbols) {
        const hist = closes.get(symbol)!;
        while (hist.length <= seq) hist.push(null);
      }
      cash = BigInt(msg.account.cash_quote_units);
      equity = BigInt(msg.account.equity_quote_units);
      positions.clear();
      for (const p of msg.account.positions) {
        positions.set(p.symbol, { qty: BigInt(p.qty), cost: BigInt(p.cost_quote_units) });
      }
      // Drop tags and entry closes for positions that are gone.
      for (const symbol of [...tags.keys()]) {
        if (!positions.has(symbol)) {
          tags.delete(symbol);
          entryClose.delete(symbol);
        }
      }
      const orders = decideBatch(seq);
      process.stdout.write(JSON.stringify({ type: 'reply', seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      break;
    }
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
