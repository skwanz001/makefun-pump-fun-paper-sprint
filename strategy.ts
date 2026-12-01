// Survivor bot for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis, from the dev window's own data (1222 coins, 24h): buying fresh pump.fun coins is
// structurally negative-sum — the median coin loses ~half its value and only ~3% ever
// complete the curve (14.7x from create). The rare coins that DO run share one signature:
// hundreds of slots in, many distinct wallets are still buying, net SOL is still flowing in,
// and the price has already climbed a lot from its window start. So this bot buys ONLY on
// that long-window signal:
//
//   Entry (one 0.05 SOL bite per coin, never re-entered): a coin 200-600 slots old whose
//   last 200 slots show >= 15 distinct buyers, >= 8 SOL net inflow, >= 20% up, price near
//   its window high, accelerating inflow, creator never sold.
//   Exits: stop -20%, take-profit +100% with a half-position bank at +50% (the rest rides
//   with a wide trailing stop, up to 3000 slots, so a completion at 14.7x is not sold at the
//   first +50%). The creator selling, or a single sell of >= 0.5 SOL, ends the position at
//   once. No pyramiding, no averaging down.
//
//   Guardrail probes: the competition needs round trips of >= 0.01 SOL on at least 20
//   distinct coins, and the entry signal alone finds ~39 coins in 24h (~10 in a 6h window).
//   When the distinct-coin count lags the pace (25 coins over 6h of block time), the bot
//   opens tiny 0.01 SOL probe round trips — buy and sell as soon as the buy lands — on old
//   coins (past the 600-slot entry window, so they can never be signal entries) with enough
//   real SOL for the size cap. A probe costs ~0.0005 SOL in fees; ten of them cost less
//   than one bad signal trade, and they keep the run qualified.
//
// Deterministic by construction: no clock, no randomness, no I/O. Iteration is only over
// insertion-ordered maps fed by the batch stream, so the two graded executions agree.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Entry lookback window in slots. */
  window: number;
  /** Net buy SOL (buys minus sells) over the window. */
  minNetSol: number;
  /** Buy trades in the window. */
  minBuys: number;
  /** Distinct buying wallets in the window. */
  minBuyers: number;
  /** Price now over price at the window start, minus 1: lower bound. */
  minUp: number;
  /** ...and upper bound: skip coins that already ran too far inside one window. */
  maxUp: number;
  /** Newer-half net inflow must be at least this multiple of the older half's. */
  accel: number;
  /** Price now at least this share of the window's high. */
  nearHigh: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since CreateEvent before an entry is allowed / after which it is too late. */
  minAge: number;
  maxAge: number;
  /** SOL per position (one buy only). */
  stakeSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Exit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** ...then exit on a fall of this fraction from the best value. */
  trail: number;
  /** Exit after holding this many slots regardless. */
  maxHold: number;
  /** Exit when a single recorded sell of at least this many SOL hits while held. */
  bigSellSol: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit when no trade has hit the coin for this many slots. */
  staleSlots: number;
  /** Partial take-profit: sell this share once worth cost * (1 + partialAt). */
  partialAt: number;
  partialShare: number;
  /** After the partial, the trailing stop widens to this and the hold limit extends to this. */
  trailRide: number;
  maxHoldRide: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  cooldown: number;
  /** Most entries per coin over the run (1 = one bite, never re-enter). */
  maxEntries: number;
  /** Most new entries per reply (keeps one hot batch from eating all the cash). */
  maxEntriesPerBatch: number;
  /** Most SOL at cost across all positions at once (a drawdown guard). */
  maxExposureSol: number;
  /** Guardrail pacing: the run should end with at least this many distinct coins traded. */
  targetCoins: number;
  /** Block-time seconds the pace is measured over. */
  paceSecs: number;
  /** Probe round-trip size (SOL) and most probes open at once. */
  probeSol: number;
  maxProbes: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 200,
  minNetSol: 8.0,
  minBuys: 10,
  minBuyers: 15,
  minUp: 0.2,
  maxUp: 3.0,
  accel: 0.5,
  nearHigh: 0.9,
  minRqSol: 1,
  maxRqSol: 85,
  minAge: 200,
  maxAge: 600,
  stakeSol: 0.05,
  minBuySol: 0.01,
  buySlipBps: 1000,
  stopLoss: 0.2,
  takeProfit: 1.0,
  trailArm: 0.3,
  trail: 0.2,
  maxHold: 3000,
  bigSellSol: 0.5,
  exitOnDevSell: true,
  staleSlots: 100000,
  partialAt: 0.5,
  partialShare: 0.5,
  trailRide: 0.25,
  maxHoldRide: 6000,
  cooldown: 300,
  maxEntries: 1,
  maxEntriesPerBatch: 3,
  maxExposureSol: 0.5,
  targetCoins: 25,
  paceSecs: 21600,
  probeSol: 0.01,
  maxProbes: 2,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
  lastTradeSlot: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  devSoldAtOpen: boolean;
  tookPartial: boolean;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Partial take-profit sells in flight, by mint: their client_id. */
  const partialPending = new Map<Pubkey, string>();
  /** Probe round trips in flight, by mint (false = buying, true = selling). */
  const probes = new Map<Pubkey, boolean>();
  const probed = new Set<Pubkey>();
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, 120) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, devSold: false, lastTradeSlot: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Entry signal on a curve's tape at slot `now`. */
  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge || now - t.created > p.maxAge) return false;
    if (t.devSold) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    const net = buySol - sellSol;
    if (net < p.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minUp || up > p.maxUp) return false;
    if (last < high * p.nearHigh) return false;
    // Note: when the older half's net is negative, this check passes on any positive
    // newer-half flow — the sweep showed that is better than requiring both halves
    // positive (first-half dumps that bounce back are among the runners).
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const bigSell = new Set<Pubkey>();
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) myCoins.add(f.mint);
        // A partial take-profit that filled: only now does the rest start riding. Reset
        // the peak to the post-partial value (zero, rebuilt from the next marks) and shrink
        // the invested size, so the trailing stop is measured against the half that is left.
        // A rejected/failed partial just drops out of the map and may be retried.
        const pcid = partialPending.get(f.mint);
        if (pcid !== undefined && pcid === f.client_id) {
          partialPending.delete(f.mint);
          if (f.status === 'filled') {
            const h = held.get(f.mint);
            if (h !== undefined) {
              h.tookPartial = true;
              h.peakValue = 0;
              h.invested *= 1 - p.partialShare;
            }
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves) });
          t.lastTradeSlot = e.slot;
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
        } else {
          // CompleteEvent: the replay closes the position itself; the tape is done.
          tapes.delete(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint);
        if (t === undefined) continue; // completed in this same batch: tape already deleted
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first: whole position, first trigger wins.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS + 2 * tx;
        if (value > h.peakValue) h.peakValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        // Partial take-profit: bank half at +partialAt, let the rest ride to completion.
        // tookPartial flips only when the fill lands (see the fills loop above), so a
        // rejected or failed partial is retried instead of silently giving up the ride.
        if (!exit && !h.tookPartial && !partialPending.has(mint) && value >= cost * (1 + p.partialAt)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (!sellPending && orders.length < cap) {
            const part = BigInt(Math.floor(tokens * p.partialShare));
            if (part > 0n && part < pos.token_amount) {
              const cid = state.client_id();
              orders.push({ side: 'sell', mint, token_amount: part, max_slippage_bps: 10_000, client_id: cid });
              partialPending.set(mint, cid);
              continue;
            }
          }
        }
        const trail = h.tookPartial ? p.trailRide : p.trail;
        const holdLimit = h.tookPartial ? p.maxHoldRide : p.maxHold;
        if (!exit && value <= cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value >= cost * (1 + p.takeProfit)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - trail)) exit = true;
        if (!exit && now - h.opened > holdLimit) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold && !h.devSoldAtOpen) exit = true;
        if (!exit && bigSell.has(mint)) exit = true;
        if (!exit && now - t.lastTradeSlot > p.staleSlots) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const [mint, selling] of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        if (!selling) probes.set(mint, true);
      }

      // Entries: one small bite per coin, only while the signal holds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let exposure = 0;
      for (const [, h] of held) exposure += h.invested;
      let entered = 0;
      for (const mint of traded) {
        if (orders.length >= cap || entered >= p.maxEntriesPerBatch) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        if (held.has(mint)) continue;
        const t = tapes.get(mint)!;
        if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
        if (slotsLeft <= 0) break;
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        if (!entrySignal(t, now, rqSol)) continue;
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, p.stakeSol, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(amount * LAMPORTS)), max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, devSoldAtOpen: t.devSold, tookPartial: false });
        t.entries++;
        slotsLeft--;
        entered++;
      }

      // Guardrail pacing: open a probe when the distinct-coin count lags the pace.
      // Probes only touch coins past the entry window, so they never steal a signal entry.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        if (myCoins.size < Math.ceil(p.targetCoins * pace)) {
          const minRq = (p.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || probed.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            const t = tapes.get(mint)!;
            if (t.created === null || now - t.created <= p.maxAge) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.set(mint, false);
            probed.add(mint);
            free -= p.probeSol + tx;
            slotsLeft--;
          }
        }
      }
      return orders;
    },
  };
}
