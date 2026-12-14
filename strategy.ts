// Launch sniper for pump.fun bonding curves.
//
// The bot greets the harness hello, then answers every batch with orders
// for that slot. It watches each mint from its CreateEvent, judges demand
// in the first few slots, buys small tranches while the creator stays in,
// and leaves on profit, loss, age, or a creator sale. Tiny probes keep
// the round-trip guardrail fed when main entries run thin.
//
// Everything here is a pure function of the batches seen so far. Prices
// come from curve reserves, sizes from the harness caps, and ties break
// on mint text, so two executions emit identical orders.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';
import { EXITS, FILTER, LAMPORTS, TIMING } from './params.ts';

type Mint = string;

// What the bot remembers about one curve it is watching or holding.
interface Watch {
  mint: Mint;
  creator: string;
  bornSlot: number;
  seedBuy: bigint; // creator buys landing in the create slot
  creatorGone: boolean; // creator sold at least once
  crowd: Set<string>; // buyers other than the creator
  bought: bigint; // buy volume from every wallet, lamports
  soldByOthers: bigint; // sell volume excluding the creator, lamports
  fills: number; // our filled buys on this mint
  firstFillSlot: number; // slot of our first filled buy, -1 while flat
  lastFillSlot: number; // slot of our latest filled buy
  lastFillPrice: number; // SOL per raw token unit on that fill
  lastAskSlot: number; // slot we last sent a buy, for spacing
  probe: boolean; // opened as a guardrail probe rather than a main entry
  counted: boolean; // already banked as a finished round trip
}

function freshWatch(mint: Mint, creator: string, bornSlot: number): Watch {
  return {
    mint,
    creator,
    bornSlot,
    seedBuy: 0n,
    creatorGone: false,
    crowd: new Set<string>(),
    bought: 0n,
    soldByOthers: 0n,
    fills: 0,
    firstFillSlot: -1,
    lastFillSlot: -1,
    lastFillPrice: 0,
    lastAskSlot: -1000,
    probe: false,
    counted: false,
  };
}

// Spot price in SOL per raw token unit from virtual reserves. Zero when
// the curve has no usable reserves yet.
function spotPrice(state: BotState, mint: Mint): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const tokens = Number(curve.virtual_token_reserves);
  if (!(tokens > 0)) return 0;
  return Number(curve.virtual_quote_reserves) / tokens;
}

// Mark value of the held tokens at spot, in lamports as a float. Curve
// impact on the way out is ignored here; exit thresholds carry slack.
function markLamports(state: BotState, mint: Mint): number {
  const held = state.positions.get(mint);
  if (!held) return 0;
  return Number(held.token_amount) * spotPrice(state, mint);
}

function smaller(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function makeSniper() {
  const watches = new Map<Mint, Watch>();
  let bankedTrips = 0; // round trips finished: bought, held, fully sold

  function watchFor(mint: Mint, creator: string, bornSlot: number): Watch {
    let w = watches.get(mint);
    if (!w) {
      w = freshWatch(mint, creator, bornSlot);
      watches.set(mint, w);
    }
    return w;
  }

  // Fold one batch of chain events into the watch table.
  function ingest(batch: Batch): void {
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        watchFor(ev.mint, ev.creator || ev.user, ev.slot);
      } else if (ev.event === 'TradeEvent') {
        const w = watchFor(ev.mint, ev.creator, ev.slot);
        const amount = BigInt(ev.quote_amount || ev.sol_amount);
        if (ev.is_buy) {
          w.bought += amount;
          if (ev.user === w.creator) {
            if (ev.slot === w.bornSlot) w.seedBuy += amount;
          } else {
            w.crowd.add(ev.user);
          }
        } else if (ev.user === w.creator) {
          w.creatorGone = true;
        } else {
          w.soldByOthers += amount;
        }
      }
    }
  }

  // Learn from fills: which buys landed, at what price, and which round
  // trips just closed.
  function learn(state: BotState, batch: Batch): void {
    for (const fill of batch.fills) {
      const w = watches.get(fill.mint);
      if (!w || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        const tokens = Number(fill.token_amount);
        w.fills += 1;
        if (w.firstFillSlot < 0) w.firstFillSlot = fill.slot;
        w.lastFillSlot = fill.slot;
        if (tokens > 0) w.lastFillPrice = Number(fill.quote_lamports) / tokens;
      } else if (!state.positions.has(fill.mint) && w.fills > 0 && !w.counted) {
        w.counted = true;
        bankedTrips += 1;
      }
    }
  }

  // The demand gate for a main entry, judged inside the launch window.
  function demandHolds(state: BotState, w: Watch, slot: number): boolean {
    const age = slot - w.bornSlot;
    if (age < TIMING.firstEntryAge || age > TIMING.lastEntryAge) return false;
    if (w.creatorGone) return false;
    if (w.crowd.size < FILTER.outsideBuyersNeeded) return false;
    if (w.seedBuy < LAMPORTS.creatorSeedLow) return false;
    if (w.seedBuy > LAMPORTS.creatorSeedHigh) return false;
    const curve = state.curves.get(w.mint);
    if (!curve || curve.complete) return false;
    if (curve.real_quote_reserves < LAMPORTS.reserveFloor) return false;
    if (w.bought <= 0n) return false;
    // Other wallets may sell at most 30% of what buyers put in.
    if (w.soldByOthers * 10_000n > w.bought * BigInt(FILTER.sellShareCapBps)) return false;
    return true;
  }

  // Mints with an order still in flight, split by side.
  function inFlight(state: BotState): { buying: Set<Mint>; selling: Set<Mint> } {
    const buying = new Set<Mint>();
    const selling = new Set<Mint>();
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy') buying.add(p.order.mint);
      else selling.add(p.order.mint);
    }
    return { buying, selling };
  }

  // True when this held mint should be sold in full right now.
  function exitDue(state: BotState, w: Watch, slot: number): boolean {
    if (w.creatorGone) return true;
    const held = state.positions.get(w.mint);
    if (!held || w.firstFillSlot < 0) return false;
    const holdLimit = w.probe ? TIMING.probeHold : TIMING.longestHold;
    if (slot - w.firstFillSlot >= holdLimit) return true;
    const cost = Number(held.cost_lamports);
    if (!(cost > 0)) return false;
    const gainBps = ((markLamports(state, w.mint) - cost) / cost) * 10_000;
    if (gainBps >= EXITS.profitBps) return true;
    if (gainBps <= -EXITS.lossBps) return true;
    return false;
  }

  function sellAll(state: BotState, mint: Mint): OrderInput | null {
    const held = state.positions.get(mint);
    if (!held || held.token_amount <= 0n) return null;
    const curve = state.curves.get(mint);
    if (curve && curve.complete) return null; // harness closes these itself
    return {
      side: 'sell',
      mint,
      token_amount: held.token_amount,
      max_slippage_bps: EXITS.sellSlipBps,
    };
  }

  // One buy sized against the harness cap and the cash on hand. The
  // slippage bound doubles as the latency guard: a price that ran more
  // than 15% while the order travelled is refused by the harness.
  function buySized(state: BotState, mint: Mint, aim: bigint, room: bigint): OrderInput | null {
    const cap = state.maxBuyLamports(mint);
    if (cap <= 0n) return null;
    const spend = smaller(smaller(aim, cap), room);
    if (spend <= 0n) return null;
    return { side: 'buy', mint, quote_lamports: spend, max_slippage_bps: EXITS.buySlipBps };
  }

  // Pick a probe mint: young, liquid, creator still in, never traded by
  // us. Deepest reserves win; mint text breaks ties deterministically.
  function probePick(state: BotState, slot: number, busy: Set<Mint>): Watch | null {
    let best: Watch | null = null;
    let bestDepth = -1n;
    for (const w of watches.values()) {
      if (w.fills > 0 || w.creatorGone || busy.has(w.mint)) continue;
      const age = slot - w.bornSlot;
      if (age < TIMING.firstEntryAge || age > TIMING.probeLastAge) continue;
      const curve = state.curves.get(w.mint);
      if (!curve || curve.complete) continue;
      if (curve.real_quote_reserves < LAMPORTS.probeReserveFloor) continue;
      if (state.maxBuyLamports(w.mint) < LAMPORTS.probeSpend) continue;
      const depth = curve.real_quote_reserves;
      if (depth > bestDepth || (depth === bestDepth && best !== null && w.mint < best.mint)) {
        best = w;
        bestDepth = depth;
      }
    }
    return best;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    ingest(batch);
    learn(state, batch);
    const slot = batch.slot;
    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const flight = inFlight(state);
    let room = state.freeCashLamports() - LAMPORTS.cashCushion;
    let committed = state.committedPositionCount();
    const maxOpen = state.hello.caps.max_open_positions;

    // Exits first: freeing a slot matters more than opening a new one.
    for (const mint of state.positions.keys()) {
      if (orders.length >= cap) break;
      if (flight.selling.has(mint)) continue;
      const w = watches.get(mint);
      if (!w || !exitDue(state, w, slot)) continue;
      const order = sellAll(state, mint);
      if (order) orders.push(order);
    }

    // Follow-up tranches on mints already held: price must hold at
    // least 85% of the last fill and the creator must still be in.
    for (const mint of state.positions.keys()) {
      if (orders.length >= cap || room <= 0n) break;
      if (flight.buying.has(mint) || flight.selling.has(mint)) continue;
      const w = watches.get(mint);
      if (!w || w.probe || w.creatorGone) continue;
      if (w.fills >= FILTER.buysPerMintCap) continue;
      if (slot - w.lastAskSlot < TIMING.addSpacing) continue;
      if (slot - w.lastFillSlot < TIMING.addSpacing) continue;
      if (w.lastFillPrice <= 0) continue;
      if (spotPrice(state, mint) * 10_000 < w.lastFillPrice * FILTER.addFloorBps) continue;
      const order = buySized(state, mint, LAMPORTS.trancheAim, room);
      if (!order || order.side !== 'buy') continue;
      if (BigInt(order.quote_lamports) < LAMPORTS.smallestMainBuy) continue;
      orders.push(order);
      room -= BigInt(order.quote_lamports);
      w.lastAskSlot = slot;
    }

    // Fresh main entries inside the launch window, deepest first.
    const hopefuls: Watch[] = [];
    for (const w of watches.values()) {
      if (w.fills > 0 || flight.buying.has(w.mint)) continue;
      if (state.positions.has(w.mint)) continue;
      if (demandHolds(state, w, slot)) hopefuls.push(w);
    }
    hopefuls.sort((a, b) => {
      const da = state.curves.get(a.mint)?.real_quote_reserves ?? 0n;
      const db = state.curves.get(b.mint)?.real_quote_reserves ?? 0n;
      if (da !== db) return da > db ? -1 : 1;
      return a.mint < b.mint ? -1 : 1;
    });
    for (const w of hopefuls) {
      if (orders.length >= cap || room <= 0n) break;
      if (committed >= maxOpen) break;
      const order = buySized(state, w.mint, LAMPORTS.trancheAim, room);
      if (!order || order.side !== 'buy') continue;
      if (BigInt(order.quote_lamports) < LAMPORTS.smallestMainBuy) continue;
      orders.push(order);
      room -= BigInt(order.quote_lamports);
      committed += 1;
      w.lastAskSlot = slot;
    }

    // Guardrail probes: keep banking round trips until the goal is met.
    // In-flight and held mints count toward the goal because their exits
    // are already scheduled by the rules above.
    let liveProbes = 0;
    for (const w of watches.values()) {
      if (w.probe && !w.counted && (state.positions.has(w.mint) || flight.buying.has(w.mint))) {
        liveProbes += 1;
      }
    }
    const busy = new Set<Mint>([...flight.buying, ...state.positions.keys()]);
    while (
      orders.length < cap &&
      room > 0n &&
      committed < maxOpen &&
      liveProbes < FILTER.probesAtOnce &&
      bankedTrips + committed < FILTER.roundTripGoal
    ) {
      const pick = probePick(state, slot, busy);
      if (!pick) break;
      const order = buySized(state, pick.mint, LAMPORTS.probeSpend, room);
      if (!order || order.side !== 'buy') break;
      orders.push(order);
      room -= BigInt(order.quote_lamports);
      committed += 1;
      liveProbes += 1;
      pick.probe = true;
      pick.lastAskSlot = slot;
      busy.add(pick.mint);
    }

    // Forget stale watches so the table stays small over six hours.
    for (const [mint, w] of watches) {
      if (slot - w.bornSlot <= TIMING.forgetAfter) continue;
      if (state.positions.has(mint) || flight.buying.has(mint) || flight.selling.has(mint)) continue;
      watches.delete(mint);
    }

    return orders;
  }

  return { onBatch };
}


