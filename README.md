# Pump.fun Sharpe Sprint — Patient Momentum Sniper (v3)

[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ovokai/pump-sharpe-sprint-3/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/ovokai/pump-sharpe-sprint-3/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

Entry for [Pump.fun Sharpe Sprint — Cleanest Paper Bot Wins](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532) on make.fun: a paper-trading bot scored by hourly Sharpe ratio on a 6-hour pump.fun forward replay, where a placement also requires net PnL above zero after fees.

## Strategy

A round trip costs roughly 2.5% in curve fees plus two transaction fees, so casual trading bleeds. This bot trades rarely:

- **Selective entries.** A coin qualifies only with deep real SOL reserves, an intact medium-horizon uptrend of at least +30% (but not a vertical blow-off), and buy flow dominating sell flow over the trailing window.
- **Buy the dip, not the chase.** The first draft required short momentum on top of the run-up and kept buying local tops (171 of 245 exits were hard stops). The final version instead requires the price to sit 1.5–7% *below* its medium-window peak while the trend and flow stay strong.
- **Mechanical exits.** Take profit at +9% net, hard stop at −5% net, a trailing stop once well in profit, and a time stop that recycles the slot. Positions are small (≤0.055 SOL) and capped at the harness maximum of 5 open.
- **Quota insurance.** A pace watcher tracks completed round trips against the guardrail (≥20 distinct mints with ≥0.01 SOL round trips). If pace lags deep into the window, a "scavenger" mode loosens the entry bar with smaller, pickier trades until the quota is safely met, then hands control back.

## Local results (kit dev window, `grade-local`)

Five graded revisions, each driven by the previous run's exit/bucket diagnostics:

| Revision | Change | Net PnL (SOL) | Round trips / coins | Max drawdown |
|---|---|---|---|---|
| Draft | chase entries (short momentum ≥ +1.2%), TP +7.5% / SL −7% | −0.395 | 260 / 80 | 4.28% |
| Rev 2 | pullback entries, TP +9% / SL −5%, longer cooldown | −0.160 | 109 / 57 | 1.69% |
| Rev 3 | only mid-momentum ≥ +25% (weaker buckets all lost) | −0.004 | 77 / 46 | 0.65% |
| Rev 4 | bar to +30%, pace watcher delayed | +0.001 | 70 / 43 | 0.49% |
| Rev 5 (final) | scavenger insurance made cheaper (pickier, smaller) | **+0.008** | 68 / 42 | 0.42% |

Final dev grade: net PnL **+0.0084 SOL**, win rate 0.353, guardrails met, prize-eligible on the dev window (above hold-cash).

**Stress test, stated plainly:** `grade-local --stress 20` rebuilt copies of the dev window give a **median of −0.08 SOL (p10 −0.13, p90 −0.04); all 20 copies lost money**, and the dev score sits above all 20. The dev window's profit is concentrated (top 3 coins made 65% of the gains) and does not survive reshuffling — per-trade gross expectancy is near zero, so fee drag decides reshuffled windows. What the revisions did buy is a much smaller, controlled loss profile (drawdown ≤0.5%, bounded fee spend) versus the draft's −0.395 SOL, but a positive final-window result is **not** assured.

## Layout

- `main.ts` — the strategy (hand-written for this entry).
- `vendor/makefun-bot.ts` — the kit's replay protocol shim, vendored per the competition kit.
- `.makefun/owner.json` — entrant wallet claim file.
