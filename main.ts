// BTC Ledger bot: EMA trend rider with a drawdown guard.
//
// Strategy, in one paragraph: for each of ETH, SOL and RAY, quoted in BTC, the
// bot tracks a fast EMA (12 candles) and a slow EMA (48 candles) of the close.
// It buys 25 pct of total holdings when the fast EMA crosses above the slow
// EMA by more than 0.2 pct, and sells the whole position when the fast EMA
// crosses back below the slow EMA by more than 0.2 pct. A buy fills at the
// asset's next open with a 0.3 pct fee, so the bot only trades on confirmed
// trend changes and never chases a single candle. A drawdown guard watches
// total holdings E against its peak: if E falls more than 6 pct below the
// peak, the bot sells every position and re-arms from the flat point, so a
// crash can cost at most one guard leg. The score is final BTC times
// (1 - worst drawdown), so protecting the drawdown matters as much as the
// final BTC.
//
// Ledger tracking: the bot mirrors the harness exactly, in BigInt pBTC
// (10^-12 BTC). It tracks its BTC balance, each asset's quantity (in 10^-12
// units) and each pending order. A pending order fills at its asset's next
// candle open; a buy spends floor(E * 25 / 100) and buys
// floor(floor(spend * 9970 / 10000) * 10^12 / open) units, a sell of 100 pct
// sells the whole position for floor(value(qty, open) * 9970 / 10000). Total
// holdings E is the balance plus every position valued at its latest close.
// No randomness, no wall clock, no network: two runs on the same candles
// give the same decisions on every line.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON candle line per asset per
// 15-minute step on stdin, answered with exactly one decision line on stdout:
// {"action":"hold"} or {"action":"buy","pct":N} or {"action":"sell","pct":N}
// with N a whole number from 20 to 100. stdin closes after the last line.

const STEP_MS = 15 * 60_000;
const START_BTC = 1_000_000_000_000n; // 1 BTC in pBTC
const PICO = 1_000_000_000_000n; // 10^12, the pBTC / quantity scale
const FEE_NUM = 9970n; // a fill keeps 99.7 pct after the 0.3 pct fee
const FEE_DEN = 10000n;
const FAST_N = 12;
const SLOW_N = 48;
const CROSS_PCT = 0.002; // 0.2 pct of slack around the slow EMA
const BUY_PCT = 25;
const SELL_PCT = 100;
const GUARD_DD_NUM = 6n; // sell everything past a 6 pct drawdown
const GUARD_DD_DEN = 100n;
const HOLD = { action: 'hold' } as const;

/** What the bot holds of one asset, and the order decided on its last line. */
interface AssetState {
  closes: number[]; // closes so far, as floats, for the EMAs
  fast: number; // fast EMA of the close
  slow: number; // slow EMA of the close
  prevFast: number; // fast EMA one candle ago
  prevSlow: number; // slow EMA one candle ago
  qty: bigint; // units held, in 10^-12 units
  latestClose: bigint; // latest close in pBTC per whole unit
  pending: { side: 'buy' | 'sell'; t: number; spend: bigint; qty: bigint } | null;
}

const assets = new Map<string, AssetState>();
let balance: bigint = START_BTC; // BTC balance in pBTC
let pendingBuySpend: bigint = 0n; // spends of buys decided but not yet filled
let peakE: bigint = START_BTC; // highest total holdings seen
let liquidating: boolean = false; // true while the guard is selling everything

function assetState(name: string): AssetState {
  let s = assets.get(name);
  if (s === undefined) {
    s = {
      closes: [],
      fast: 0,
      slow: 0,
      prevFast: 0,
      prevSlow: 0,
      qty: 0n,
      latestClose: 0n,
      pending: null,
    };
    assets.set(name, s);
  }
  return s;
}

/** Total holdings E: balance plus every position at its latest close. */
function totalHoldings(): bigint {
  let e = balance;
  for (const s of assets.values()) {
    if (s.qty > 0n && s.latestClose > 0n) e += (s.qty * s.latestClose) / PICO;
  }
  return e;
}

/**
 * Settle the pending order of one asset against the line just received: it
 * filled at this candle's open when this is the very next step, and was
 * rejected when the asset had no candle at the next step.
 */
function settlePending(s: AssetState, t: number, open: bigint): void {
  const p = s.pending;
  s.pending = null;
  if (p === null) return;
  if (t !== p.t + STEP_MS) {
    // Rejected: no candle at the next step, so nothing changed.
    if (p.side === 'buy') pendingBuySpend -= p.spend;
    return;
  }
  if (p.side === 'buy') {
    pendingBuySpend -= p.spend;
    const afterFee = (p.spend * FEE_NUM) / FEE_DEN;
    const qty = (afterFee * PICO) / open;
    if (qty > 0n) {
      s.qty += qty;
      balance -= p.spend;
    }
    // A buy whose quantity floors to 0 is rejected at the fill: no BTC moves.
  } else {
    const proceeds = ((p.qty * open) / PICO) * FEE_NUM / FEE_DEN;
    if (p.qty > 0n) {
      s.qty -= p.qty;
      balance += proceeds;
    }
  }
}

/**
 * The decision for one candle line. The line's own order is decided after its
 * pending order settles, so the ledger the decision reads is current.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const s = assetState(asset as string);
  const openB = BigInt(open as string);
  const closeB = BigInt(close as string);
  settlePending(s, t as number, openB);
  s.latestClose = closeB;

  // Update the EMAs with this candle's close.
  const closeN = Number(closeB);
  s.closes.push(closeN);
  if (s.closes.length === 1) {
    s.fast = closeN;
    s.slow = closeN;
    s.prevFast = closeN;
    s.prevSlow = closeN;
  } else {
    s.prevFast = s.fast;
    s.prevSlow = s.slow;
    s.fast = closeN * (2 / (FAST_N + 1)) + s.fast * (1 - 2 / (FAST_N + 1));
    s.slow = closeN * (2 / (SLOW_N + 1)) + s.slow * (1 - 2 / (SLOW_N + 1));
  }

  // Total holdings and the drawdown guard, read after the settle. The guard
  // trips when E has fallen more than 6 pct below its peak: it sells every
  // position, one per line as each asset's line arrives, then re-arms from
  // the flat point so a fresh confirmed uptrend can be ridden again.
  const e = totalHoldings();
  if (e > peakE) peakE = e;
  const tripped = (peakE - e) * GUARD_DD_DEN > GUARD_DD_NUM * peakE;
  if (tripped && !liquidating) liquidating = true;
  if (liquidating) {
    let anyHeld = false;
    for (const a of assets.values()) if (a.qty > 0n) anyHeld = true;
    if (!anyHeld) {
      // Flat: the guard is done, re-arm from here.
      liquidating = false;
      peakE = e;
    } else if (s.qty > 0n && s.pending === null) {
      const qty = (e * PICO) / closeB < s.qty ? (e * PICO) / closeB : s.qty;
      s.pending = { side: 'sell', t: t as number, spend: 0n, qty };
      return { action: 'sell', pct: SELL_PCT };
    }
    if (liquidating) return HOLD;
  }

  // No trend signal until the slow EMA has 48 candles behind it.
  if (s.closes.length <= SLOW_N) return HOLD;

  const up = s.fast > s.slow * (1 + CROSS_PCT) && s.prevFast <= s.prevSlow * (1 + CROSS_PCT);
  const down = s.fast < s.slow * (1 - CROSS_PCT) && s.prevFast >= s.prevSlow * (1 - CROSS_PCT);

  if (up && s.qty === 0n && s.pending === null) {
    const spend = (e * BigInt(BUY_PCT)) / 100n;
    if (spend > 0n && spend <= balance - pendingBuySpend) {
      pendingBuySpend += spend;
      s.pending = { side: 'buy', t: t as number, spend, qty: 0n };
      return { action: 'buy', pct: BUY_PCT };
    }
    return HOLD;
  }
  if (down && s.qty > 0n && s.pending === null) {
    // A sell of 100 pct sells floor(E * 10^12 / latest close) units, or the
    // whole position when that is as much or more.
    const qty = (e * PICO) / closeB < s.qty ? (e * PICO) / closeB : s.qty;
    s.pending = { side: 'sell', t: t as number, spend: 0n, qty };
    return { action: 'sell', pct: SELL_PCT };
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line, an empty line is a line, and a last line with no newline
 * is yielded too. Each is answered before the next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per
  // line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
