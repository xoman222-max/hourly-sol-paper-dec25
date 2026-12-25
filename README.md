# Hourly SOL/USDC Paper Trading Bot

Deterministic paper-trading bot for the make.fun bars-replay/v1 hourly
challenge (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF).

Strategy: start ~94.5% invested, equally diversified across the universe.
Every 6 hourly bars, rebalance toward a risk-adjusted momentum tilt
(6h/18h momentum + EMA18 trend − volatility penalty), with per-asset
weights capped at 22% of equity and a 2.5%-of-equity no-trade band to
limit fee churn. Total exposure is regime driven by the median asset's
18h momentum: ~90–97% in flat/rising regimes, ~55% on a confirmed broad
downtrend, ~40% in a deep slide, with an additional drawdown guard that
scales targets down when equity is 8–12%+ below its peak.

No network, no randomness, no clock reads: two runs are byte-identical.

Run: `node main.ts` (speaks agent-fun/bars-replay/v1 on stdin/stdout via
the vendored `vendor/makefun-bars.ts` shim).
