# STRATEGY.md — BTC Ledger bot

## How the bot decides

The bot trades ETH, SOL and RAY against BTC on 15-minute candles, starting
with 1 BTC of paper money. For each asset it tracks a fast EMA (12 candles)
and a slow EMA (48 candles) of the close price quoted in BTC.

- **Buy:** when the fast EMA crosses above the slow EMA by more than 0.2%,
  and the bot holds none of that asset, it buys 25% of total holdings.
  A buy fills at the asset's next open with a 0.3% fee.
- **Sell:** when the fast EMA crosses back below the slow EMA by more than
  0.2%, and the bot holds the asset, it sells the whole position (100%).
  A sell fills at the asset's next open with a 0.3% fee.
- **No signal** until the slow EMA has 48 candles behind it, so the first
  12 hours of the window are observation only.
- **Drawdown guard:** the bot mirrors the harness ledger exactly (BTC
  balance, each position, pending orders, all in integer pBTC) and watches
  total holdings E against its peak. If E falls more than 6% below the peak,
  the bot sells every position and re-arms from the flat point, so a crash
  can cost at most one guard leg. The score is final BTC times
  (1 − worst drawdown), so protecting the drawdown matters as much as the
  final BTC.

## Why this shape

- One-candle momentum (the kit's baseline) trades 440 times on the practice
  window and pays 0.23 BTC in fees. This bot trades 9 times and pays
  0.009 BTC: it only moves on a confirmed trend change, never on a single
  candle.
- A plain buy-and-hold scores higher on the practice window (1.048 vs
  1.022) because the practice window trends up throughout, but it has no
  defence if the final window trends down. The EMA filter stays flat in a
  downtrend and the guard caps the loss, which is the better trade for an
  unseen three-day window.
- No parameter was fitted to the practice window beyond choosing round
  values (12/48, 0.2%, 25%, 6%) that behaved well across the variants
  tested; the bot carries no memory of the practice data.

## Practice-window result (grade-local, dev data 1–4 Dec 2026)

- Score 1.0223 BTC, final BTC 1.0427, worst drawdown 2.0%, 9 trades,
  0 rejected decisions, fees 0.0091 BTC.
- Baseline momentum on the same data: score 0.6209 BTC, final 0.788 BTC,
  worst drawdown 21.2%, 440 trades, fees 0.232 BTC.

## Run it

```sh
node main.ts
```

The bot reads one JSON candle line per asset per step on stdin and writes
exactly one decision line per line on stdout (`{"action":"hold"}`,
`{"action":"buy","pct":25}` or `{"action":"sell","pct":100}`), then exits
at end of input. Deterministic: no randomness, no clock, no network.
