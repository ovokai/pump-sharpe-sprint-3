// Pump.fun Sharpe Sprint — patient momentum sniper.
//
// Idea: a round trip costs roughly 2.5% in curve fees plus two transaction
// fees, so casual trading bleeds. This bot trades rarely and only when a
// coin shows all of: real SOL reserves deep enough to matter, an intact
// medium-horizon uptrend, and buy flow clearly dominating sell flow.
//
// Revision 2 (after dev grade #1: net -0.395 SOL, 171 of 245 mechanical
// exits were -7% stops): the first draft *chased* — it required short
// momentum >= +1.2% on top of the medium run-up, so entries landed on
// local tops and mean reversion stopped them out. This version buys the
// dip inside the uptrend instead: the current price must sit a few
// percent below its medium-window peak while the trend and flow stay
// strong. The hard stop is tighter (-5%) and the take profit a touch
// wider (+9%), and a mint we just exited stays off-limits three times
// longer, so the same coin cannot bleed us repeatedly. Positions stay
// small, exits stay mechanical, and a pace watcher loosens the entry
// bar if completed round trips fall behind what the guardrails need.
//
// Revision 3 (after dev grade #2: net -0.160 SOL, fees down 0.348 ->
// 0.144, drawdown 1.7%): the pullback entry works, but only where the
// trend is violent — the mid-momentum >30% bucket made +0.020 SOL at a
// 42% win rate while every weaker bucket (5-30%) lost. So the normal
// bar now demands mid momentum >= +25%; the scavenger keeps its loose
// bar purely as quota insurance (its 32 trades cost only -0.018 SOL).
//
// Revision 4 (after dev grade #3: net -0.004 SOL, drawdown 0.65%):
// selective trades were already net positive (+0.018); the remaining
// drag was the 25-30% momentum slice (-0.019) and an over-eager pace
// watcher (fired 15% into the window though selective mode finished
// with 46 qualifying coins). Bar raised to +30%, watcher delayed.
//
// Revision 5 (after dev grade #4: net +0.001 SOL — first positive,
// prize-eligible, drawdown 0.49%): selective core +0.029 vs scavenger
// -0.027. The core is left untouched; the insurance is made cheaper —
// pickier flow bar and smaller size, since the guardrail counts round
// trips, not SOL wagered.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, ChainEvent, Fill, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---------------------------------------------------------------- tuning

const P = {
  // entry filters (normal mode)
  minRealQuote: 2.5 * SOL, // real SOL reserves a curve must hold
  minAgeSlots: 120, // ignore a coin's first ~minute of life
  historySlots: 280, // price history required before momentum is trusted
  midWindow: 900, // medium momentum lookback, in slots
  midMin: 0.3, // medium momentum at least +30% (grade #3: the 25-30%
  // slice still lost, -0.019 over 8 trades; >30% made +0.037)
  midMax: 0.5, // ...but not a vertical blow-off
  shortWindow: 150, // (kept for reference; the chase filter is gone)
  pullbackMin: 0.015, // price must be at least 1.5% below its window peak
  pullbackMax: 0.07, // ...but no more than 7% (no falling knives)
  flowWindow: 300, // buy/sell flow lookback, in slots
  flowShareMin: 0.6, // buys must be >= 60% of flow SOL
  flowTotalMin: 1.2 * SOL, // and the flow itself must be real money
  // sizing
  sizeCap: 0.055 * SOL, // largest single position
  sizeMin: 0.016 * SOL, // below this a round trip cannot clear its fees
  capShare: 0.92, // use at most 92% of the harness size cap
  // exits
  takeProfit: 1.09, // net proceeds / cost at which we sell
  stopLoss: 0.95, // hard stop (was 0.93; -7% stops dominated grade #1)
  trailArm: 1.13, // trailing stop arms here
  trailGiveback: 0.065, // and sells this far below the peak
  maxHoldSlots: 6000, // time stop: recycle the slot, finish the round trip
  // housekeeping
  cooldownSlots: 3600, // no re-entry into a mint we just exited (was 1200)
  buySlippageBps: 700,
  sellSlippageBps: 1200,
  // scavenger mode: entered when round trips lag the guardrail pace
  scavengeAfterSlots: 60000, // was 25000: grade #3's selective mode
  // reached 46 qualifying coins unaided, so the insurance can wait
  // longer before paying its small negative carry (-0.024 SOL)
  scavengeRoundTrips: 10,
};

// ---------------------------------------------------------------- state

interface Sample {
  slot: number;
  price: number;
}

interface FlowTick {
  slot: number;
  buy: number;
  sell: number;
}

interface MintTrack {
  createdSlot: number | null;
  samples: Sample[];
  flow: FlowTick[];
  buyVol: number;
  sellVol: number;
  feeBps: number;
  complete: boolean;
  lastTradeSlot: number;
}

interface PosMeta {
  entrySlot: number;
  peakRatio: number;
}

const tracks = new Map<Pubkey, MintTrack>();
const posMeta = new Map<Pubkey, PosMeta>();
const episodeBuys = new Map<Pubkey, number>();
const cooldownUntil = new Map<Pubkey, number>();
const roundTrips = new Set<Pubkey>();

// ------------------------------------------------------- diagnostics only
// Everything in this block writes to stderr; it never touches an order.

interface EntrySignal {
  momMid: number;
  share: number;
  scav: boolean;
}

interface Episode {
  buyQuote: number;
  sellQuote: number;
  txFees: number;
  reason: string;
  signal: EntrySignal | null;
}

const entrySignals = new Map<Pubkey, EntrySignal>();
const exitReasons = new Map<Pubkey, string>();
const episodes = new Map<Pubkey, Episode>();
const closedEpisodes: { pnl: number; reason: string; signal: EntrySignal | null }[] = [];

function episode(mint: Pubkey): Episode {
  let ep = episodes.get(mint);
  if (ep === undefined) {
    ep = { buyQuote: 0, sellQuote: 0, txFees: 0, reason: 'open', signal: entrySignals.get(mint) ?? null };
    episodes.set(mint, ep);
  }
  return ep;
}

let startSlot = -1;
let scavenger = false;
let txFee = 0n;

function track(mint: Pubkey): MintTrack {
  let t = tracks.get(mint);
  if (t === undefined) {
    t = {
      createdSlot: null,
      samples: [],
      flow: [],
      buyVol: 0,
      sellVol: 0,
      feeBps: 125,
      complete: false,
      lastTradeSlot: -1,
    };
    tracks.set(mint, t);
  }
  return t;
}

function priceOf(vq: bigint, vt: bigint): number {
  return Number(vq) / Number(vt);
}

/** Price at or before `slot` from the sample deque, or null if not covered. */
function priceAt(t: MintTrack, slot: number): number | null {
  const s = t.samples;
  if (s.length === 0 || s[0].slot > slot) return null;
  let lo = 0;
  let hi = s.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s[mid].slot <= slot) lo = mid;
    else hi = mid - 1;
  }
  return s[lo].price;
}

/** SOL a sale of `tokens` would gross on the curve, before fees. */
function curveOut(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  return (vq * tokens) / (vt + tokens);
}

// ---------------------------------------------------------------- ingest

function ingest(events: ChainEvent[], slot: number, traded: Set<Pubkey>): void {
  for (const e of events) {
    if (e.event === 'CreateEvent') {
      track(e.mint).createdSlot = e.slot;
    } else if (e.event === 'CompleteEvent') {
      track(e.mint).complete = true;
    } else {
      const t = track(e.mint);
      t.lastTradeSlot = slot;
      t.complete = false;
      t.feeBps = Number(BigInt(e.fee_basis_points) + BigInt(e.creator_fee_basis_points));
      const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      const last = t.samples[t.samples.length - 1];
      if (last !== undefined && last.slot === slot) last.price = price;
      else t.samples.push({ slot, price });
      // keep ~1600 slots of samples, plus one older anchor sample
      while (t.samples.length > 2 && t.samples[1].slot < slot - 1600) t.samples.shift();

      const amount = Number(BigInt(e.quote_amount));
      const tick = t.flow[t.flow.length - 1];
      if (tick !== undefined && tick.slot === slot) {
        if (e.is_buy) tick.buy += amount;
        else tick.sell += amount;
      } else {
        t.flow.push({ slot, buy: e.is_buy ? amount : 0, sell: e.is_buy ? 0 : amount });
      }
      if (e.is_buy) t.buyVol += amount;
      else t.sellVol += amount;
      while (t.flow.length > 0 && t.flow[0].slot < slot - P.flowWindow) {
        const old = t.flow.shift()!;
        t.buyVol -= old.buy;
        t.sellVol -= old.sell;
      }
      traded.add(e.mint);
    }
  }
}

function ingestFills(state: BotState, fills: Fill[], slot: number): void {
  for (const f of fills) {
    if (f.status !== 'filled') continue;
    const ep = episode(f.mint);
    ep.txFees += Number(BigInt(f.tx_fee_lamports));
    if (f.side === 'buy') {
      ep.buyQuote += Number(BigInt(f.quote_lamports));
      episodeBuys.set(f.mint, (episodeBuys.get(f.mint) ?? 0) + Number(BigInt(f.quote_lamports)));
      if (!posMeta.has(f.mint)) posMeta.set(f.mint, { entrySlot: f.slot, peakRatio: 0 });
    } else {
      ep.sellQuote += Number(BigInt(f.quote_lamports));
      // A sell that leaves no position behind closes the episode.
      if (!state.positions.has(f.mint) && posMeta.has(f.mint)) {
        if ((episodeBuys.get(f.mint) ?? 0) >= 10_000_000) roundTrips.add(f.mint);
        episodeBuys.delete(f.mint);
        posMeta.delete(f.mint);
        cooldownUntil.set(f.mint, slot + P.cooldownSlots);
        closedEpisodes.push({
          pnl: ep.sellQuote - ep.buyQuote - ep.txFees,
          reason: exitReasons.get(f.mint) ?? (f.client_id.startsWith('_') ? f.client_id.split('_')[1] : 'unknown'),
          signal: ep.signal,
        });
        episodes.delete(f.mint);
        exitReasons.delete(f.mint);
        entrySignals.delete(f.mint);
      }
    }
  }
}

// ---------------------------------------------------------------- exits

function planExits(state: BotState, slot: number, orders: OrderInput[]): void {
  const pendingSells = new Set<Pubkey>();
  for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSells.add(p.order.mint);

  for (const [mint, held] of state.positions) {
    const meta = posMeta.get(mint);
    if (meta === undefined || pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue; // harness closes completes itself

    const t = tracks.get(mint);
    const feeBps = t !== undefined ? t.feeBps : 125;
    const gross = curveOut(curve.virtual_quote_reserves, curve.virtual_token_reserves, held.token_amount);
    const net = (Number(gross) * (10_000 - feeBps)) / 10_000 - Number(txFee);
    const ratio = net / Number(held.cost_lamports);
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;

    const tp = scavenger ? 1.045 : P.takeProfit;
    const sl = scavenger ? 0.955 : P.stopLoss;
    const maxHold = scavenger ? 2200 : P.maxHoldSlots;
    let reason: string | null = null;
    if (ratio >= tp) reason = 'take_profit';
    else if (ratio <= sl) reason = 'stop_loss';
    else if (meta.peakRatio >= P.trailArm && ratio <= meta.peakRatio - P.trailGiveback) reason = 'trailing';
    else if (slot - meta.entrySlot >= maxHold) reason = 'time_stop';
    if (reason !== null) {
      exitReasons.set(mint, reason);
      orders.push({ side: 'sell', mint, token_amount: held.token_amount, max_slippage_bps: P.sellSlippageBps });
    }
  }
}

// ---------------------------------------------------------------- entries

function planEntries(state: BotState, slot: number, traded: Set<Pubkey>, orders: OrderInput[]): void {
  const maxPositions = state.hello.caps.max_open_positions;
  let committed = state.committedPositionCount();
  if (committed >= maxPositions) return;

  const midMin = scavenger ? 0.03 : P.midMin;
  const shareMin = scavenger ? 0.63 : P.flowShareMin; // scav insurance
  // got pickier in rev 5 (was 0.58): its win rate sat at 0.27-0.34
  const realMin = scavenger ? 1.2 * SOL : P.minRealQuote;
  const sizeCap = scavenger ? 0.018 * SOL : P.sizeCap; // and smaller
  // (was 0.025): the quota counts round trips, not SOL, so carry less

  const candidates: { mint: Pubkey; score: number; momMid: number; share: number }[] = [];
  for (const mint of traded) {
    if (state.positions.has(mint)) continue;
    if (cooldownUntil.get(mint) !== undefined && cooldownUntil.get(mint)! > slot) continue;
    let pendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) {
        pendingBuy = true;
        break;
      }
    }
    if (pendingBuy) continue;

    const curve = state.curves.get(mint);
    const t = tracks.get(mint);
    if (curve === undefined || t === undefined || curve.complete || t.complete) continue;
    if (Number(curve.real_quote_reserves) < realMin) continue;
    if (t.createdSlot !== null && slot - t.createdSlot < P.minAgeSlots) continue;

    const now = priceAt(t, slot);
    const midAgo = priceAt(t, slot - P.midWindow);
    const hist = priceAt(t, slot - P.historySlots);
    if (now === null || midAgo === null || hist === null) continue;

    const momMid = now / midAgo - 1;
    if (momMid < midMin || momMid > P.midMax) continue;

    // Pullback: how far below the medium-window peak are we right now?
    // Samples are one per slot in increasing slot order, so scan the tail.
    let peak = now;
    for (let i = t.samples.length - 1; i >= 0 && t.samples[i].slot >= slot - P.midWindow; i--) {
      if (t.samples[i].price > peak) peak = t.samples[i].price;
    }
    const dip = 1 - now / peak;
    if (dip < P.pullbackMin || dip > P.pullbackMax) continue;

    const flowTotal = t.buyVol + t.sellVol;
    if (flowTotal < P.flowTotalMin) continue;
    const share = t.buyVol / flowTotal;
    if (share < shareMin) continue;

    candidates.push({ mint, score: momMid * share, momMid, share });
  }

  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

  for (const c of candidates) {
    if (committed >= maxPositions) break;
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    const cap = state.maxBuyLamports(c.mint);
    let size = (cap * BigInt(Math.floor(P.capShare * 100))) / 100n;
    const capTarget = BigInt(Math.floor(sizeCap));
    if (size > capTarget) size = capTarget;
    if (size < BigInt(Math.floor(P.sizeMin))) continue;
    if (BigInt(Math.floor(Number(state.freeCashLamports()))) < size + txFee) continue;
    entrySignals.set(c.mint, { momMid: c.momMid, share: c.share, scav: scavenger });
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: size, max_slippage_bps: P.buySlippageBps });
    committed += 1;
  }
}

// ---------------------------------------------------------------- main

await runBot({
  onHello(state) {
    txFee = state.txFeeLamports();
  },
  onBatch(state: BotState, batch: Batch) {
    const slot = batch.slot;
    if (startSlot < 0) startSlot = slot;

    // Pace watcher: if round trips lag far behind the guardrail's needs,
    // switch to the looser scavenger thresholds — but only until the quota
    // is safely met, then hand control back to the selective mode.
    if (!scavenger && slot - startSlot >= P.scavengeAfterSlots && roundTrips.size < P.scavengeRoundTrips) {
      scavenger = true;
      console.error(`slot ${slot}: scavenger mode on, round trips so far ${roundTrips.size}`);
    }
    if (scavenger && roundTrips.size >= 22) {
      scavenger = false;
      console.error(`slot ${slot}: scavenger mode off, quota met at ${roundTrips.size}`);
    }

    const traded = new Set<Pubkey>();
    ingest(batch.events, slot, traded);
    ingestFills(state, batch.fills, slot);

    const orders: OrderInput[] = [];
    planExits(state, slot, orders);
    planEntries(state, slot, traded, orders);

    // Occasional housekeeping so quiet mints do not accumulate forever.
    if (batch.seq % 4000 === 3999) {
      for (const [mint, t] of tracks) {
        if (t.lastTradeSlot >= 0 && t.lastTradeSlot < slot - 30000 && !state.positions.has(mint)) {
          tracks.delete(mint);
        }
      }
    }
    return orders;
  },
  onDone(state) {
    console.error(
      `done: round trips ${roundTrips.size}, cash ${state.cash.toString()}, scavenger ${scavenger}`,
    );
    const byReason = new Map<string, { n: number; pnl: number; wins: number }>();
    const byBucket = new Map<string, { n: number; pnl: number; wins: number }>();
    for (const c of closedEpisodes) {
      const r = byReason.get(c.reason) ?? { n: 0, pnl: 0, wins: 0 };
      r.n += 1;
      r.pnl += c.pnl;
      if (c.pnl > 0) r.wins += 1;
      byReason.set(c.reason, r);
      const m = c.signal === null ? -1 : c.signal.momMid;
      const bucket = c.signal === null ? 'nosig' : c.signal.scav ? 'scav' : m < 0.08 ? 'mid<8%' : m < 0.15 ? 'mid8-15%' : m < 0.3 ? 'mid15-30%' : 'mid>30%';
      const b = byBucket.get(bucket) ?? { n: 0, pnl: 0, wins: 0 };
      b.n += 1;
      b.pnl += c.pnl;
      if (c.pnl > 0) b.wins += 1;
      byBucket.set(bucket, b);
    }
    for (const [k, v] of byReason) {
      console.error(`exit ${k}: n=${v.n} pnl=${(v.pnl / SOL).toFixed(4)} SOL win=${(v.wins / v.n).toFixed(2)}`);
    }
    for (const [k, v] of byBucket) {
      console.error(`bucket ${k}: n=${v.n} pnl=${(v.pnl / SOL).toFixed(4)} SOL win=${(v.wins / v.n).toFixed(2)}`);
    }
  },
});
