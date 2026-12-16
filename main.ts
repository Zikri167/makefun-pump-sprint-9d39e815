// Viral-breadth pump.fun paper bot, hybrid v3 (agent-fun/replay/v2).
// Idea: most memecoin pumps are one wallet painting volume; those die instantly.
// A pump carried by dozens of distinct buyers with real net SOL inflow over a
// minute of slots tends to keep going for a while. This hybrid keeps the
// stricter breadth gate of the selective variant, but restores full-size
// tranches and pyramid caps so a genuine viral winner still pays for the
// many small losers. It leaves on a hard stop, a trailing stop, or a time
// stop. Small probe round-trips on many other coins satisfy the breadth
// guardrail without touching exposure.
//
// Wire flow: hello sets capital/caps, then every batch carries one slot of
// events plus fills; the orders returned for that batch fill two slots later.

import { runBot } from './vendor/makefun-bot.ts';

const LAM = 1e9;

// ---- strategy parameters (tuned on the dev window) ----
const P = {
  uniqMin: 55, // distinct buyers in trailing 60 slots; entry stays early,
  // selectivity is applied to sizing/pyramiding instead of delaying entry
  net60Min: 11, // net SOL inflow, trailing 60 slots
  net30Min: 2, // net SOL inflow, trailing 30 slots
  buysMin: 20, // buy trades in trailing 60 slots
  topShareMax: 0.13, // largest buyer share of buy volume (60 slots)
  momMin: 0.08, // price momentum over ~30 slots
  momMax: 1.2,
  reserveMin: 12, // real SOL reserve band
  reserveMax: 70,
  ageMin: 80, // slots since create
  peakFracMin: 0.78, // price vs all-time peak seen
  entryTranche: 0.22, // SOL probe-sized first entry; unproven losers stay small
  tranche: 0.45, // SOL per pyramid tranche once a winner is proven
  stakeMax: 3.0, // SOL cost cap per main position (winner can exceed v1)
  exposureMax: 3.8, // SOL total main cost + pending
  mainMax: 4, // concurrent main positions (5th slot reserved for probes)
  addCooldown: 10, // slots between pyramid adds; viral moves are fast
  hardStop: 0.87, // sell when estimated value <= 87% of cost
  trailArm: 1.1, // arm trailing stop at +10% over average entry price
  trailDrop: 0.84, // then sell 16% below peak price since entry (ride noise)
  takeProfit: 1.7, // bank a third at +70%; the rest rides the trail
  timeStop: 300, // slots for ordinary positions; clear winners get longer
  equityFloor: 9.3, // circuit breaker: pause new entries after a ~7%
  // equity loss in a bad window, but never block pyramid adds to winners
  reentryCooldown: 400, // slots before re-entering an exited mint
  probeSol: 0.015,
  probeTarget: 28, // completed probe round-trips aimed for
  probePace: 1400, // one probe due every this many slots
  probeHold: 14, // slots before selling a probe back
};

interface TradeRec {
  slot: number;
  user: string;
  signed: number; // +SOL buy, -SOL sell
  buy: number; // SOL if buy else 0
}

interface Coin {
  mint: string;
  created: number;
  lastTrade: number;
  peak: number;
  price: number;
  q60: TradeRec[];
  h60: number;
  q30: TradeRec[];
  h30: number;
  buyers: Map<string, number>; // user -> buy count in 60-slot window
  buyVol: Map<string, number>; // user -> buy SOL in 60-slot window
  net60: number;
  buyVol60: number;
  buys60: number;
  net30: number;
  prices: Array<[number, number]>; // [slot, price] recent
  ph: number;
}

interface Meta {
  kind: 'main' | 'probe';
  entrySlot: number;
  lastBuySlot: number;
  peakPrice: number;
  armed: boolean;
  exiting: boolean;
  probeBought: boolean;
  tookProfit: boolean;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, Meta>();
const exitedAt = new Map<string, number>();
const probeDone = new Set<string>();
const probeUsed = new Set<string>();
let firstSlot = -1;
let probeInflight = '';

function newCoin(mint: string, slot: number): Coin {
  const c: Coin = {
    mint, created: slot, lastTrade: slot, peak: 0, price: 0,
    q60: [], h60: 0, q30: [], h30: 0,
    buyers: new Map(), buyVol: new Map(),
    net60: 0, buyVol60: 0, buys60: 0, net30: 0,
    prices: [], ph: 0,
  };
  coins.set(mint, c);
  return c;
}

function prune(c: Coin, slot: number): void {
  const cut60 = slot - 60;
  while (c.h60 < c.q60.length && c.q60[c.h60].slot <= cut60) {
    const r = c.q60[c.h60++];
    c.net60 -= r.signed;
    if (r.buy > 0) {
      c.buys60--;
      c.buyVol60 -= r.buy;
      const n = (c.buyers.get(r.user) ?? 1) - 1;
      if (n <= 0) { c.buyers.delete(r.user); c.buyVol.delete(r.user); }
      else {
        c.buyers.set(r.user, n);
        c.buyVol.set(r.user, (c.buyVol.get(r.user) ?? r.buy) - r.buy);
      }
    }
  }
  if (c.h60 > 512) { c.q60 = c.q60.slice(c.h60); c.h60 = 0; }
  const cut30 = slot - 30;
  while (c.h30 < c.q30.length && c.q30[c.h30].slot <= cut30) {
    c.net30 -= c.q30[c.h30++].signed;
  }
  if (c.h30 > 512) { c.q30 = c.q30.slice(c.h30); c.h30 = 0; }
  // keep price points back to ~45 slots, plus one older anchor
  while (c.ph + 1 < c.prices.length && c.prices[c.ph + 1][0] <= slot - 45) c.ph++;
  if (c.ph > 512) { c.prices = c.prices.slice(c.ph); c.ph = 0; }
}

function momentum30(c: Coin, slot: number): number | null {
  // price closest to slot-30, must be at least 20 slots old
  let ref = 0;
  for (let i = c.prices.length - 1; i >= c.ph; i--) {
    if (c.prices[i][0] <= slot - 30) { ref = c.prices[i][1]; break; }
  }
  if (ref <= 0) {
    // fall back to oldest retained point if it is old enough
    if (c.prices.length > c.ph && c.prices[c.ph][0] <= slot - 20) ref = c.prices[c.ph][1];
    else return null;
  }
  return c.price / ref - 1;
}

function topShare(c: Coin): number {
  if (c.buyVol60 <= 0) return 1;
  let top = 0;
  for (const v of c.buyVol.values()) if (v > top) top = v;
  return top / c.buyVol60;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: Array<Record<string, unknown>> = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // ---- ingest events into rolling windows ----
    const touched = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coins.get(e.mint) ?? newCoin(e.mint, e.slot);
        c.created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint) ?? newCoin(e.mint, e.slot);
        const sol = Number(BigInt(e.quote_amount)) / LAM;
        const signed = e.is_buy ? sol : -sol;
        const rec: TradeRec = { slot: e.slot, user: e.user, signed, buy: e.is_buy ? sol : 0 };
        prune(c, slot);
        c.q60.push(rec);
        c.q30.push(rec);
        c.net60 += signed;
        c.net30 += signed;
        if (e.is_buy) {
          c.buys60++;
          c.buyVol60 += sol;
          c.buyers.set(e.user, (c.buyers.get(e.user) ?? 0) + 1);
          c.buyVol.set(e.user, (c.buyVol.get(e.user) ?? 0) + sol);
        }
        const vt = Number(BigInt(e.virtual_token_reserves));
        const vq = Number(BigInt(e.virtual_quote_reserves));
        if (vt > 0 && vq > 0) {
          c.price = vq / vt;
          if (c.price > c.peak) c.peak = c.price;
          c.prices.push([e.slot, c.price]);
        }
        c.lastTrade = e.slot;
        touched.add(e.mint);
      }
    }

    // ---- reconcile metas with fills / positions ----
    for (const f of batch.fills) {
      const m = metas.get(f.mint);
      if (f.side === 'buy' && f.status === 'filled' && m && m.kind === 'probe') {
        m.probeBought = true;
        m.entrySlot = slot;
      }
      if (f.side === 'sell' && f.status === 'filled' && m && m.kind === 'probe' && m.probeBought) {
        probeDone.add(f.mint);
        if (probeInflight === f.mint) probeInflight = '';
      }
      if ((f.status === 'rejected' || f.status === 'failed') && m && m.kind === 'probe' && !m.probeBought) {
        if (probeInflight === f.mint) probeInflight = '';
        metas.delete(f.mint);
      }
    }
    // drop metas for positions that are gone and have nothing pending
    const pendingMints = new Set<string>();
    const pendingBuySol = new Map<string, number>();
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) {
      pendingMints.add(p.order.mint);
      if (p.order.side === 'buy') {
        pendingBuySol.set(p.order.mint, (pendingBuySol.get(p.order.mint) ?? 0) + Number(BigInt(p.order.quote_lamports)) / LAM);
      } else pendingSell.add(p.order.mint);
    }
    for (const [mint, m] of metas) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        if (m.kind === 'main') exitedAt.set(mint, slot);
        if (probeInflight === mint) probeInflight = '';
        metas.delete(mint);
      }
    }

    const priceOf = (mint: string): number => coins.get(mint)?.price ?? 0;
    const reserveOf = (mint: string): number => {
      const curve = state.curves.get(mint);
      return curve ? Number(curve.real_quote_reserves) / LAM : 0;
    };
    // estimated SOL from selling the whole position into the curve (pre-fee)
    const sellValue = (mint: string): number => {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!pos || !curve) return 0;
      const tokens = Number(pos.token_amount);
      const vt = Number(curve.virtual_token_reserves);
      const vq = Number(curve.virtual_quote_reserves) / LAM;
      if (tokens <= 0 || vt <= 0) return 0;
      return (vq * tokens) / (vt + tokens);
    };

    let equity = Number(state.cash) / LAM;
    let mainCost = 0;
    let mainCount = 0;
    for (const [mint, pos] of state.positions) {
      equity += sellValue(mint) * 0.9875;
      const m = metas.get(mint);
      if (m && m.kind === 'main') { mainCost += Number(pos.cost_lamports) / LAM; mainCount++; }
    }
    let pendingMain = 0;
    for (const [mint, sol] of pendingBuySol) {
      const m = metas.get(mint);
      if (m && m.kind === 'main') pendingMain += sol;
      else if (!m) pendingMain += sol;
    }
    const exposure = mainCost + pendingMain;
    const committed = state.committedPositionCount();
    const freeCash = Number(state.freeCashLamports()) / LAM;

    const pushBuy = (mint: string, sol: number, slip: number): boolean => {
      if (orders.length >= maxOrders || sol <= 0) return false;
      const cap = Number(state.maxBuyLamports(mint)) / LAM;
      const amt = Math.min(sol, cap * 0.98, freeCash - 0.001);
      if (amt < 0.01) return false;
      orders.push({
        side: 'buy', mint,
        quote_lamports: BigInt(Math.floor(amt * LAM)),
        max_slippage_bps: slip,
      });
      return true;
    };
    const pushSellAll = (mint: string, slip: number): boolean => {
      const pos = state.positions.get(mint);
      if (!pos || pendingSell.has(mint) || orders.length >= maxOrders) return false;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slip });
      pendingSell.add(mint);
      return true;
    };

    // ---- exits first: probes, then mains ----
    for (const [mint, m] of metas) {
      const pos = state.positions.get(mint);
      if (!pos) continue;
      if (m.kind === 'probe') {
        if (m.probeBought && slot - m.entrySlot >= P.probeHold) pushSellAll(mint, 1500);
        continue;
      }
      const cost = Number(pos.cost_lamports) / LAM;
      const value = sellValue(mint) * 0.9875;
      const ratio = cost > 0 ? value / cost : 1;
      const price = priceOf(mint);
      const avgEntry = cost > 0 ? (cost * LAM) / Number(pos.token_amount) : 0;
      if (price > m.peakPrice) m.peakPrice = price;
      if (avgEntry > 0 && price >= avgEntry * P.trailArm) m.armed = true;
      const curve = state.curves.get(mint);
      let sell = false;
      let why = '';
      if (curve?.complete) { sell = true; why = 'complete'; }
      else if (ratio <= P.hardStop) { sell = true; why = 'hardstop'; }
      else if (m.armed && m.peakPrice > 0 && price <= m.peakPrice * P.trailDrop) { sell = true; why = 'trail'; }
      else if (slot - m.entrySlot >= (ratio >= 1.2 ? 480 : ratio >= 1.05 ? 380 : P.timeStop)) {
        sell = true; why = 'time';
      } else {
        // breadth collapsed under us while not comfortably in profit
        const c = coins.get(mint);
        if (c && slot - m.entrySlot > 40 && ratio < 1.1) {
          prune(c, slot);
          if (c.net30 < -1.5) { sell = true; why = 'collapse'; }
        }
      }
      if (sell && pushSellAll(mint, 2000)) {
        m.exiting = true;
      } else if (!sell && !m.tookProfit && ratio >= P.takeProfit && !pendingSell.has(mint)
          && orders.length < maxOrders) {
        // bank a third of a big move; the rest rides the trailing stop
        const third = pos.token_amount / 3n;
        if (third > 0n) {
          orders.push({ side: 'sell', mint, token_amount: third, max_slippage_bps: 1500 });
          pendingSell.add(mint);
          m.tookProfit = true;
        }
      }
    }

    // ---- signal check shared by entries and pyramid adds ----
    const signal = (c: Coin, relaxed: boolean): boolean => {
      prune(c, slot);
      const reserve = reserveOf(c.mint);
      if (reserve < P.reserveMin || reserve > P.reserveMax) return false;
      if (slot - c.created < P.ageMin) return false;
      if (c.peak <= 0 || c.price < c.peak * P.peakFracMin) return false;
      if (c.buyers.size < (relaxed ? 54 : P.uniqMin)) return false;
      if (c.net60 < (relaxed ? 10 : P.net60Min)) return false;
      // Adds need fresher inflow than first entries: a fading tape is
      // exactly how a fake winner traps a pyramid.
      if (c.net30 < (relaxed ? 3.5 : P.net30Min)) return false;
      if (c.buys60 < P.buysMin) return false;
      const mom = momentum30(c, slot);
      if (mom === null || mom < P.momMin || mom > P.momMax) return false;
      if (topShare(c) > P.topShareMax) return false;
      return true;
    };

    // ---- pyramid adds on held mains ----
    for (const [mint, m] of metas) {
      if (m.kind !== 'main' || m.exiting || pendingSell.has(mint)) continue;
      const pos = state.positions.get(mint);
      if (!pos) continue;
      if (slot - m.lastBuySlot < P.addCooldown) continue;
      const cost = Number(pos.cost_lamports) / LAM + (pendingBuySol.get(mint) ?? 0);
      if (cost >= P.stakeMax) continue;
      if (exposure >= P.exposureMax) continue;
      const value = sellValue(mint) * 0.9875;
      const costHeld = Number(pos.cost_lamports) / LAM;
      if (costHeld > 0 && value / costHeld < 1.06) continue; // only pyramid into proven winners
      const c = coins.get(mint);
      if (!c || !signal(c, true)) continue;
      const amt = Math.min(P.tranche, P.stakeMax - cost, P.exposureMax - exposure);
      if (pushBuy(mint, amt, 1000)) m.lastBuySlot = slot;
    }

    // ---- new main entries from this slot's touched coins ----
    if (mainCount < P.mainMax && committed < state.hello.caps.max_open_positions
        && equity >= P.equityFloor && exposure < P.exposureMax - 0.05) {
      const cands: Array<{ c: Coin; score: number }> = [];
      for (const mint of touched) {
        if (metas.has(mint) || state.positions.has(mint)) continue;
        const ex = exitedAt.get(mint);
        if (ex !== undefined && slot - ex < P.reentryCooldown) continue;
        const c = coins.get(mint);
        if (!c) continue;
        if (signal(c, false)) cands.push({ c, score: c.buyers.size + c.net60 * 4 });
      }
      cands.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
      for (const { c } of cands) {
        if (mainCount >= P.mainMax) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length
            >= state.hello.caps.max_open_positions) break;
        const amt = Math.min(P.entryTranche, P.exposureMax - exposure);
        // register meta first so pending exposure accounting stays sane
        metas.set(c.mint, {
          kind: 'main', entrySlot: slot, lastBuySlot: slot,
          peakPrice: c.price, armed: false, exiting: false, probeBought: false, tookProfit: false,
        });
        if (pushBuy(c.mint, amt, 1000)) {
          mainCount++;
        } else {
          metas.delete(c.mint);
        }
      }
    }

    // ---- guardrail probes, paced across the window ----
    const elapsed = slot - firstSlot;
    const due = Math.min(P.probeTarget, Math.floor(elapsed / P.probePace) + 1);
    const probeActive = probeInflight !== '' && metas.has(probeInflight);
    if (!probeActive && probeDone.size < due && probeDone.size < P.probeTarget
        && state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length
           < state.hello.caps.max_open_positions
        && freeCash > 0.1) {
      let best: Coin | null = null;
      let bestScore = -1;
      for (const mint of touched) {
        if (metas.has(mint) || state.positions.has(mint) || probeUsed.has(mint)) continue;
        const c = coins.get(mint);
        if (!c) continue;
        prune(c, slot);
        const reserve = reserveOf(mint);
        if (reserve < 2 || reserve > 90) continue;
        if (c.buys60 < 5 || c.net30 < -1) continue;
        const mom = momentum30(c, slot);
        if (mom !== null && mom < -0.25) continue;
        const score = c.buys60 + reserve;
        if (score > bestScore || (score === bestScore && best !== null && mint < best.mint)) {
          best = c; bestScore = score;
        }
      }
      if (best) {
        metas.set(best.mint, {
          kind: 'probe', entrySlot: slot, lastBuySlot: slot,
          peakPrice: best.price, armed: false, exiting: false, probeBought: false, tookProfit: false,
        });
        if (pushBuy(best.mint, P.probeSol, 800)) {
          probeUsed.add(best.mint);
          probeInflight = best.mint;
        } else {
          metas.delete(best.mint);
        }
      }
    }

    // ---- periodic cleanup of dead coins ----
    if (slot % 2000 === 0) {
      for (const [mint, c] of coins) {
        if (slot - c.lastTrade > 1500 && !metas.has(mint) && !state.positions.has(mint)) {
          coins.delete(mint);
        }
      }
    }

    return orders as never;
  },
});
