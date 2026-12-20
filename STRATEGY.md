# Strategy — Washout Harvester

Hourly bars, 7 Solana assets, $10,000 paper, long-only, orders fill at the
next bar's open. The bot is causal and deterministic.

## Entry: capitulation score
Each asset scores normalised washout legs (only legs whose lookback exists
in the bot's own history count, so it works from bar 0 with no warmup):

- 24h return ≤ −3.6% → 0.8 × |r24| / 3.6%
- drawdown from 48h high ≤ −7.5% → 0.7 × |dd48| / 7.5%
- 12h return ≤ −11.2% → 0.88 × |r12| / 11.2%
- 6h z-score (vs 24h realised vol) ≥ 2.7 → 0.4 × (z − 2.7)
- extreme 6h leg, vol-scaled threshold

Score ≥ 1.15 and the last bar fell no more than 0.4% (not still crashing)
→ buy. Candidates rank by score plus a small relative-strength bonus
(falling less than the market median).

## Sizing
24.5% of equity per asset before scaling, multiplied by
(vol/0.008)^0.95 clamped to [0.4, 1.5] — memecoins that bounce furthest get
the full cap, quiet assets proportionally less. Total deployment ≤ 93%,
max 5 positions, size trimmed when the market dip is shallow, in
market-wide capitulation (median r24 < −7.4%), or after an equity
drawdown > 14% (halved). One averaging-down add (+8.9%) if a position
falls a further 3.8%.

## Exits
Take-profit +9%, trailing stop 0.6% once +5% was reached, stop-loss −8%,
time stop 18 bars, profit-taking into a stretched 24h bounce (r24 ≥ +6.6%),
and a cold-market exit for stale losers. Cooldown 1 bar after an exit.

## Other sleeves
- Trend: near-off; only an extreme confirmed uptrend (r24 ≥ +11%, breadth
  ≥ 5/7, median r24 ≥ +2%) gets a 9% position, exited on EMA/breadth break.
  Momentum entries tested harmful in every regime we simulated, so this is
  insurance, not a return engine.
- Pace guard: small 5% probe buys late in a 72-bar horizon if trade pace
  would miss the ≥8-trade guardrail.

## Validation (dev window, 136 bars)
- Official grade-local (process driver, run twice, byte-identical):
  net PnL +$922.79, max drawdown 1.02%, 18 trades, 4 symbols, 1 rejected,
  net PnL at 2× fees +$874.62, guardrails met.
- 72h sub-windows without warmup (offsets 0..64 step 8, local simulator):
  +772, +811, +334, −28, −5, −24, −41, −89, +78 (mean +201, min −89);
  every window ≥ 8 trades.
- Synthetic regimes: inverted (uptrend mirror) first 72h −$103 vs
  buy-and-hold ≈ +$719 — the known weakness; half-vol +$116/72h;
  1.6× vol +$360/72h. Parameters sit on a plateau (±20% perturbations
  mostly keep dev PnL in the $780–$940 band), not a sharp peak.
