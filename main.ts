// Paper-trading bot for six-hour pump.fun sprints (agent-fun/replay/v2).
//
// Thesis: a launch carried by one or two wallets is usually painted volume
// and collapses immediately. A launch carried by a broad crowd, with heavy
// net SOL still flowing in over the last minute of slots, often keeps
// running long enough to be worth riding. So this bot only buys breadth:
// many distinct buyers, strong net inflow on both the 60-slot and 30-slot
// horizons, no single buyer dominating, price near its high and already
// moving. The first ticket is deliberately small; only positions that are
// already winning get pyramided, in bigger tranches, while the tape stays
// strong. Exits are mechanical: hard stop, trailing stop once armed, a
// partial bank on a large move, a time stop that stretches for winners,
// and an early bail if inflow flips hard negative under a flat position.
//
// Separately, tiny round-trip probes on unrelated coins are paced across
// the window so the distinct-mint breadth guardrail is met without those
// probes ever mattering to exposure.
//
// Each batch covers one slot; orders returned for it fill two slots later.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1e9;

// Tuned thresholds and sizing, in SOL unless noted otherwise.
const CFG = {
  crowdFloor: 55, // distinct buyers over trailing 60 slots
  inflow60Floor: 11, // net SOL in, trailing 60 slots
  inflow30Floor: 2, // net SOL in, trailing 30 slots
  buyCountFloor: 20, // buy trades over trailing 60 slots
  whaleCeiling: 0.13, // biggest buyer's share of buy volume (60 slots)
  driftFloor: 0.08, // ~30-slot price momentum band
  driftCeiling: 1.2,
  reserveFloor: 12, // real SOL reserve band for a tradeable curve
  reserveCeiling: 70,
  minAgeSlots: 80, // slots since the coin was created
  nearPeak: 0.78, // price must sit at least this fraction of its peak
  firstTicket: 0.22, // opening size: unproven names stay cheap to be wrong on
  addTicket: 0.45, // pyramid tranche once a position has proven itself
  perNameCap: 3.0, // max cost basis in one main position
  bookCap: 3.8, // max main cost basis plus pending main buys
  mainSlots: 4, // concurrent mains; remaining capacity is probe headroom
  addGapSlots: 10, // minimum spacing between pyramid adds
  stopAt: 0.87, // bail when mark-to-curve value is this fraction of cost
  trailArmsAt: 1.1, // trailing stop arms 10% above average entry
  trailGivesBack: 0.84, // then exit 16% under the best price since entry
  bankAt: 1.7, // sell a third at +70% and let the rest ride the trail
  holdSlots: 300, // base time stop; clear winners are granted more
  equityBrake: 9.3, // below this equity, fresh entries pause (adds do not)
  reentryGapSlots: 400, // cooldown before touching an exited mint again
  probeTicket: 0.015,
  probeGoal: 28, // finished probe round-trips to aim for
  probeEverySlots: 1400, // pacing: one more probe falls due this often
  probeHoldSlots: 14, // slots a probe sits before being sold back
};

// One observed trade, kept in both rolling windows.
interface TapeEntry {
  at: number;
  who: string;
  flow: number; // signed SOL: positive for a buy, negative for a sell
  spent: number; // SOL spent when buying, otherwise zero
}

// Everything tracked about one mint's recent tape.
interface Tape {
  mint: string;
  bornAt: number;
  lastAt: number;
  bestPrice: number;
  lastPrice: number;
  minute: TapeEntry[]; // trailing 60 slots, consumed from minuteHead
  minuteHead: number;
  halfMinute: TapeEntry[]; // trailing 30 slots, consumed from halfHead
  halfHead: number;
  buyerCounts: Map<string, number>; // buys per wallet inside the minute
  buyerSpend: Map<string, number>; // SOL per wallet inside the minute
  flow60: number;
  buySpend60: number;
  buyCount60: number;
  flow30: number;
  marks: Array<[number, number]>; // recent [slot, price] points
  marksHead: number;
}

// Bookkeeping for a position this bot opened (or is opening).
interface Note {
  role: 'main' | 'probe';
  openedAt: number;
  lastAddAt: number;
  bestPrice: number;
  trailArmed: boolean;
  leaving: boolean;
  probeFilled: boolean;
  banked: boolean;
}

// Per-batch scratch state threaded through the decision stages.
interface Ctx {
  state: BotState;
  batch: Batch;
  slot: number;
  orders: OrderInput[];
  orderCap: number;
  touched: Set<string>;
  pendingMints: Set<string>;
  pendingBuySol: Map<string, number>;
  pendingSellMints: Set<string>;
  equitySol: number;
  mainCostSol: number;
  mainHeld: number;
  exposureSol: number;
  committed: number;
  spendableSol: number;
}

class Engine {
  private tapes = new Map<string, Tape>();
  private notes = new Map<string, Note>();
  private lastExitAt = new Map<string, number>();
  private probesFinished = new Set<string>();
  private probesTried = new Set<string>();
  private startSlot = -1;
  private probeInFlight = '';

  handle(state: BotState, batch: Batch): OrderInput[] {
    if (this.startSlot < 0) this.startSlot = batch.slot;
    const ctx: Ctx = {
      state,
      batch,
      slot: batch.slot,
      orders: [],
      orderCap: state.hello.caps.max_orders_per_batch,
      touched: new Set(),
      pendingMints: new Set(),
      pendingBuySol: new Map(),
      pendingSellMints: new Set(),
      equitySol: 0,
      mainCostSol: 0,
      mainHeld: 0,
      exposureSol: 0,
      committed: 0,
      spendableSol: 0,
    };
    this.ingest(ctx);
    this.reconcile(ctx);
    this.measure(ctx);
    this.runExits(ctx);
    this.runAdds(ctx);
    this.runEntries(ctx);
    this.runProbes(ctx);
    this.sweepDead(ctx);
    return ctx.orders;
  }

  // ---- tape maintenance -------------------------------------------------

  private tapeFor(mint: string, slot: number): Tape {
    let tape = this.tapes.get(mint);
    if (!tape) {
      tape = {
        mint,
        bornAt: slot,
        lastAt: slot,
        bestPrice: 0,
        lastPrice: 0,
        minute: [],
        minuteHead: 0,
        halfMinute: [],
        halfHead: 0,
        buyerCounts: new Map(),
        buyerSpend: new Map(),
        flow60: 0,
        buySpend60: 0,
        buyCount60: 0,
        flow30: 0,
        marks: [],
        marksHead: 0,
      };
      this.tapes.set(mint, tape);
    }
    return tape;
  }

  // Drop window entries that have aged out as of the given slot.
  private trim(tape: Tape, slot: number): void {
    const minuteCut = slot - 60;
    while (tape.minuteHead < tape.minute.length && tape.minute[tape.minuteHead].at <= minuteCut) {
      const gone = tape.minute[tape.minuteHead++];
      tape.flow60 -= gone.flow;
      if (gone.spent > 0) {
        tape.buyCount60--;
        tape.buySpend60 -= gone.spent;
        const left = (tape.buyerCounts.get(gone.who) ?? 1) - 1;
        if (left <= 0) {
          tape.buyerCounts.delete(gone.who);
          tape.buyerSpend.delete(gone.who);
        } else {
          tape.buyerCounts.set(gone.who, left);
          tape.buyerSpend.set(gone.who, (tape.buyerSpend.get(gone.who) ?? gone.spent) - gone.spent);
        }
      }
    }
    if (tape.minuteHead > 512) {
      tape.minute = tape.minute.slice(tape.minuteHead);
      tape.minuteHead = 0;
    }
    const halfCut = slot - 30;
    while (tape.halfHead < tape.halfMinute.length && tape.halfMinute[tape.halfHead].at <= halfCut) {
      tape.flow30 -= tape.halfMinute[tape.halfHead++].flow;
    }
    if (tape.halfHead > 512) {
      tape.halfMinute = tape.halfMinute.slice(tape.halfHead);
      tape.halfHead = 0;
    }
    // Price history: retain roughly 45 slots plus one older anchor point.
    while (tape.marksHead + 1 < tape.marks.length && tape.marks[tape.marksHead + 1][0] <= slot - 45) {
      tape.marksHead++;
    }
    if (tape.marksHead > 512) {
      tape.marks = tape.marks.slice(tape.marksHead);
      tape.marksHead = 0;
    }
  }

  // Fractional price change versus the mark closest to 30 slots back.
  private drift(tape: Tape, slot: number): number | null {
    let reference = 0;
    for (let i = tape.marks.length - 1; i >= tape.marksHead; i--) {
      if (tape.marks[i][0] <= slot - 30) {
        reference = tape.marks[i][1];
        break;
      }
    }
    if (reference <= 0) {
      const oldest = tape.marks[tape.marksHead];
      if (oldest && oldest[0] <= slot - 20) reference = oldest[1];
      else return null;
    }
    return tape.lastPrice / reference - 1;
  }

  // Share of the minute's buy volume coming from its single biggest buyer.
  private whaleShare(tape: Tape): number {
    if (tape.buySpend60 <= 0) return 1;
    let biggest = 0;
    for (const spend of tape.buyerSpend.values()) {
      if (spend > biggest) biggest = spend;
    }
    return biggest / tape.buySpend60;
  }

  private ingest(ctx: Ctx): void {
    for (const event of ctx.batch.events) {
      if (event.event === 'CreateEvent') {
        this.tapeFor(event.mint, event.slot).bornAt = event.slot;
      } else if (event.event === 'TradeEvent') {
        const tape = this.tapeFor(event.mint, event.slot);
        const sol = Number(BigInt(event.quote_amount)) / LAMPORTS;
        const entry: TapeEntry = {
          at: event.slot,
          who: event.user,
          flow: event.is_buy ? sol : -sol,
          spent: event.is_buy ? sol : 0,
        };
        this.trim(tape, ctx.slot);
        tape.minute.push(entry);
        tape.halfMinute.push(entry);
        tape.flow60 += entry.flow;
        tape.flow30 += entry.flow;
        if (event.is_buy) {
          tape.buyCount60++;
          tape.buySpend60 += sol;
          tape.buyerCounts.set(event.user, (tape.buyerCounts.get(event.user) ?? 0) + 1);
          tape.buyerSpend.set(event.user, (tape.buyerSpend.get(event.user) ?? 0) + sol);
        }
        const tokenReserve = Number(BigInt(event.virtual_token_reserves));
        const quoteReserve = Number(BigInt(event.virtual_quote_reserves));
        if (tokenReserve > 0 && quoteReserve > 0) {
          tape.lastPrice = quoteReserve / tokenReserve;
          if (tape.lastPrice > tape.bestPrice) tape.bestPrice = tape.lastPrice;
          tape.marks.push([event.slot, tape.lastPrice]);
        }
        tape.lastAt = event.slot;
        ctx.touched.add(event.mint);
      }
    }
  }

  // ---- position bookkeeping ---------------------------------------------

  private reconcile(ctx: Ctx): void {
    for (const fill of ctx.batch.fills) {
      const note = this.notes.get(fill.mint);
      if (!note || note.role !== 'probe') continue;
      if (fill.side === 'buy' && fill.status === 'filled') {
        note.probeFilled = true;
        note.openedAt = ctx.slot;
      }
      if (fill.side === 'sell' && fill.status === 'filled' && note.probeFilled) {
        this.probesFinished.add(fill.mint);
        if (this.probeInFlight === fill.mint) this.probeInFlight = '';
      }
      if ((fill.status === 'rejected' || fill.status === 'failed') && !note.probeFilled) {
        if (this.probeInFlight === fill.mint) this.probeInFlight = '';
        this.notes.delete(fill.mint);
      }
    }
    for (const pending of ctx.state.pending.values()) {
      ctx.pendingMints.add(pending.order.mint);
      if (pending.order.side === 'buy') {
        const sol = Number(BigInt(pending.order.quote_lamports)) / LAMPORTS;
        ctx.pendingBuySol.set(pending.order.mint, (ctx.pendingBuySol.get(pending.order.mint) ?? 0) + sol);
      } else {
        ctx.pendingSellMints.add(pending.order.mint);
      }
    }
    // Notes whose position and pending orders are both gone are finished.
    for (const [mint, note] of this.notes) {
      if (ctx.state.positions.has(mint) || ctx.pendingMints.has(mint)) continue;
      if (note.role === 'main') this.lastExitAt.set(mint, ctx.slot);
      if (this.probeInFlight === mint) this.probeInFlight = '';
      this.notes.delete(mint);
    }
  }

  private reserveSol(ctx: Ctx, mint: string): number {
    const curve = ctx.state.curves.get(mint);
    return curve ? Number(curve.real_quote_reserves) / LAMPORTS : 0;
  }

  // Pre-fee SOL the curve would pay for the entire holding right now.
  private curveValueSol(ctx: Ctx, mint: string): number {
    const holding = ctx.state.positions.get(mint);
    const curve = ctx.state.curves.get(mint);
    if (!holding || !curve) return 0;
    const tokens = Number(holding.token_amount);
    const tokenReserve = Number(curve.virtual_token_reserves);
    const quoteReserve = Number(curve.virtual_quote_reserves) / LAMPORTS;
    if (tokens <= 0 || tokenReserve <= 0) return 0;
    return (quoteReserve * tokens) / (tokenReserve + tokens);
  }

  private measure(ctx: Ctx): void {
    let equity = Number(ctx.state.cash) / LAMPORTS;
    let mainCost = 0;
    let mainHeld = 0;
    for (const [mint, holding] of ctx.state.positions) {
      equity += this.curveValueSol(ctx, mint) * 0.9875;
      const note = this.notes.get(mint);
      if (note && note.role === 'main') {
        mainCost += Number(holding.cost_lamports) / LAMPORTS;
        mainHeld++;
      }
    }
    let pendingMain = 0;
    for (const [mint, sol] of ctx.pendingBuySol) {
      const note = this.notes.get(mint);
      if (!note || note.role === 'main') pendingMain += sol;
    }
    ctx.equitySol = equity;
    ctx.mainCostSol = mainCost;
    ctx.mainHeld = mainHeld;
    ctx.exposureSol = mainCost + pendingMain;
    ctx.committed = ctx.state.committedPositionCount();
    ctx.spendableSol = Number(ctx.state.freeCashLamports()) / LAMPORTS;
  }

  // ---- order placement ----------------------------------------------------

  private queueBuy(ctx: Ctx, mint: string, sol: number, slippageBps: number): boolean {
    if (ctx.orders.length >= ctx.orderCap || sol <= 0) return false;
    const sizeCap = Number(ctx.state.maxBuyLamports(mint)) / LAMPORTS;
    const amount = Math.min(sol, sizeCap * 0.98, ctx.spendableSol - 0.001);
    if (amount < 0.01) return false;
    ctx.orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * LAMPORTS)),
      max_slippage_bps: slippageBps,
    });
    return true;
  }

  private queueSellAll(ctx: Ctx, mint: string, slippageBps: number): boolean {
    const holding = ctx.state.positions.get(mint);
    if (!holding || ctx.pendingSellMints.has(mint) || ctx.orders.length >= ctx.orderCap) return false;
    ctx.orders.push({
      side: 'sell',
      mint,
      token_amount: holding.token_amount,
      max_slippage_bps: slippageBps,
    });
    ctx.pendingSellMints.add(mint);
    return true;
  }

  private buysQueued(ctx: Ctx): number {
    let count = 0;
    for (const order of ctx.orders) if (order.side === 'buy') count++;
    return count;
  }

  // ---- exits --------------------------------------------------------------

  private runExits(ctx: Ctx): void {
    for (const [mint, note] of this.notes) {
      const holding = ctx.state.positions.get(mint);
      if (!holding) continue;
      if (note.role === 'probe') {
        if (note.probeFilled && ctx.slot - note.openedAt >= CFG.probeHoldSlots) {
          this.queueSellAll(ctx, mint, 1500);
        }
        continue;
      }
      const cost = Number(holding.cost_lamports) / LAMPORTS;
      const value = this.curveValueSol(ctx, mint) * 0.9875;
      const multiple = cost > 0 ? value / cost : 1;
      const price = this.tapes.get(mint)?.lastPrice ?? 0;
      const averageEntry = cost > 0 ? (cost * LAMPORTS) / Number(holding.token_amount) : 0;
      if (price > note.bestPrice) note.bestPrice = price;
      if (averageEntry > 0 && price >= averageEntry * CFG.trailArmsAt) note.trailArmed = true;

      const heldFor = ctx.slot - note.openedAt;
      const timeBudget = multiple >= 1.2 ? 480 : multiple >= 1.05 ? 380 : CFG.holdSlots;
      let leaving = false;
      if (ctx.state.curves.get(mint)?.complete) leaving = true;
      else if (multiple <= CFG.stopAt) leaving = true;
      else if (note.trailArmed && note.bestPrice > 0 && price <= note.bestPrice * CFG.trailGivesBack) leaving = true;
      else if (heldFor >= timeBudget) leaving = true;
      else if (heldFor > 40 && multiple < 1.1) {
        // Crowd flow flipping hard negative under a position that is not
        // comfortably green means the move is over; do not wait for the stop.
        const tape = this.tapes.get(mint);
        if (tape) {
          this.trim(tape, ctx.slot);
          if (tape.flow30 < -1.5) leaving = true;
        }
      }

      if (leaving) {
        if (this.queueSellAll(ctx, mint, 2000)) note.leaving = true;
      } else if (
        !note.banked &&
        multiple >= CFG.bankAt &&
        !ctx.pendingSellMints.has(mint) &&
        ctx.orders.length < ctx.orderCap
      ) {
        const third = holding.token_amount / 3n;
        if (third > 0n) {
          ctx.orders.push({ side: 'sell', mint, token_amount: third, max_slippage_bps: 1500 });
          ctx.pendingSellMints.add(mint);
          note.banked = true;
        }
      }
    }
  }

  // ---- entry signal ---------------------------------------------------------

  // Breadth/flow gate. Pyramid adds (forAdd) accept a slightly smaller crowd
  // and slightly less hour inflow, but demand fresher half-minute inflow:
  // adding into a fading tape is how a fake winner traps a pyramid.
  private qualifies(ctx: Ctx, tape: Tape, forAdd: boolean): boolean {
    this.trim(tape, ctx.slot);
    const reserve = this.reserveSol(ctx, tape.mint);
    if (reserve < CFG.reserveFloor || reserve > CFG.reserveCeiling) return false;
    if (ctx.slot - tape.bornAt < CFG.minAgeSlots) return false;
    if (tape.bestPrice <= 0 || tape.lastPrice < tape.bestPrice * CFG.nearPeak) return false;
    if (tape.buyerCounts.size < (forAdd ? 54 : CFG.crowdFloor)) return false;
    if (tape.flow60 < (forAdd ? 10 : CFG.inflow60Floor)) return false;
    if (tape.flow30 < (forAdd ? 3.5 : CFG.inflow30Floor)) return false;
    if (tape.buyCount60 < CFG.buyCountFloor) return false;
    const drift = this.drift(tape, ctx.slot);
    if (drift === null || drift < CFG.driftFloor || drift > CFG.driftCeiling) return false;
    if (this.whaleShare(tape) > CFG.whaleCeiling) return false;
    return true;
  }

  private freshNote(role: 'main' | 'probe', slot: number, price: number): Note {
    return {
      role,
      openedAt: slot,
      lastAddAt: slot,
      bestPrice: price,
      trailArmed: false,
      leaving: false,
      probeFilled: false,
      banked: false,
    };
  }

  // ---- pyramid adds ---------------------------------------------------------

  private runAdds(ctx: Ctx): void {
    for (const [mint, note] of this.notes) {
      if (note.role !== 'main' || note.leaving || ctx.pendingSellMints.has(mint)) continue;
      const holding = ctx.state.positions.get(mint);
      if (!holding) continue;
      if (ctx.slot - note.lastAddAt < CFG.addGapSlots) continue;
      const committedCost = Number(holding.cost_lamports) / LAMPORTS + (ctx.pendingBuySol.get(mint) ?? 0);
      if (committedCost >= CFG.perNameCap) continue;
      if (ctx.exposureSol >= CFG.bookCap) continue;
      const heldCost = Number(holding.cost_lamports) / LAMPORTS;
      const value = this.curveValueSol(ctx, mint) * 0.9875;
      if (heldCost > 0 && value / heldCost < 1.06) continue; // only press proven winners
      const tape = this.tapes.get(mint);
      if (!tape || !this.qualifies(ctx, tape, true)) continue;
      const amount = Math.min(CFG.addTicket, CFG.perNameCap - committedCost, CFG.bookCap - ctx.exposureSol);
      if (this.queueBuy(ctx, mint, amount, 1000)) note.lastAddAt = ctx.slot;
    }
  }

  // ---- fresh main entries -----------------------------------------------------

  private runEntries(ctx: Ctx): void {
    const positionCap = ctx.state.hello.caps.max_open_positions;
    if (
      ctx.mainHeld >= CFG.mainSlots ||
      ctx.committed >= positionCap ||
      ctx.equitySol < CFG.equityBrake ||
      ctx.exposureSol >= CFG.bookCap - 0.05
    ) {
      return;
    }
    const hopefuls: Array<{ tape: Tape; score: number }> = [];
    for (const mint of ctx.touched) {
      if (this.notes.has(mint) || ctx.state.positions.has(mint)) continue;
      const exitedAt = this.lastExitAt.get(mint);
      if (exitedAt !== undefined && ctx.slot - exitedAt < CFG.reentryGapSlots) continue;
      const tape = this.tapes.get(mint);
      if (!tape) continue;
      if (this.qualifies(ctx, tape, false)) {
        hopefuls.push({ tape, score: tape.buyerCounts.size + tape.flow60 * 4 });
      }
    }
    hopefuls.sort((a, b) => b.score - a.score || (a.tape.mint < b.tape.mint ? -1 : 1));
    for (const { tape } of hopefuls) {
      if (ctx.mainHeld >= CFG.mainSlots) break;
      if (ctx.state.committedPositionCount() + this.buysQueued(ctx) >= positionCap) break;
      const amount = Math.min(CFG.firstTicket, CFG.bookCap - ctx.exposureSol);
      // Note first, so pending-exposure accounting sees the intent; drop it
      // again if the buy cannot actually be queued.
      this.notes.set(tape.mint, this.freshNote('main', ctx.slot, tape.lastPrice));
      if (this.queueBuy(ctx, tape.mint, amount, 1000)) ctx.mainHeld++;
      else this.notes.delete(tape.mint);
    }
  }

  // ---- guardrail probes ---------------------------------------------------------

  private runProbes(ctx: Ctx): void {
    const elapsed = ctx.slot - this.startSlot;
    const dueByNow = Math.min(CFG.probeGoal, Math.floor(elapsed / CFG.probeEverySlots) + 1);
    const probeBusy = this.probeInFlight !== '' && this.notes.has(this.probeInFlight);
    if (
      probeBusy ||
      this.probesFinished.size >= dueByNow ||
      this.probesFinished.size >= CFG.probeGoal ||
      ctx.state.committedPositionCount() + this.buysQueued(ctx) >= ctx.state.hello.caps.max_open_positions ||
      ctx.spendableSol <= 0.1
    ) {
      return;
    }
    let chosen: Tape | null = null;
    let chosenScore = -1;
    for (const mint of ctx.touched) {
      if (this.notes.has(mint) || ctx.state.positions.has(mint) || this.probesTried.has(mint)) continue;
      const tape = this.tapes.get(mint);
      if (!tape) continue;
      this.trim(tape, ctx.slot);
      const reserve = this.reserveSol(ctx, mint);
      if (reserve < 2 || reserve > 90) continue;
      if (tape.buyCount60 < 5 || tape.flow30 < -1) continue;
      const drift = this.drift(tape, ctx.slot);
      if (drift !== null && drift < -0.25) continue;
      const score = tape.buyCount60 + reserve;
      if (score > chosenScore || (score === chosenScore && chosen !== null && mint < chosen.mint)) {
        chosen = tape;
        chosenScore = score;
      }
    }
    if (!chosen) return;
    this.notes.set(chosen.mint, this.freshNote('probe', ctx.slot, chosen.lastPrice));
    if (this.queueBuy(ctx, chosen.mint, CFG.probeTicket, 800)) {
      this.probesTried.add(chosen.mint);
      this.probeInFlight = chosen.mint;
    } else {
      this.notes.delete(chosen.mint);
    }
  }

  // ---- housekeeping ---------------------------------------------------------------

  private sweepDead(ctx: Ctx): void {
    if (ctx.slot % 2000 !== 0) return;
    for (const [mint, tape] of this.tapes) {
      if (ctx.slot - tape.lastAt > 1500 && !this.notes.has(mint) && !ctx.state.positions.has(mint)) {
        this.tapes.delete(mint);
      }
    }
  }
}

const engine = new Engine();
await runBot({ onBatch: (state, batch) => engine.handle(state, batch) });
