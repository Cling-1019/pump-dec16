// Fresh-launch momentum bot for the pump.fun 6H replay.
//
// Idea: most new curves die immediately, so we never buy a launch blind.
// We only join in the first few slots, and only after other people have
// already shown up: the creator has put in a meaningful but not enormous
// stake, at least one outsider has bought, and the creator has not sold.
// Tickets are tiny (0.05 SOL), exits are mechanical, and nothing here
// reads the clock or a random source, so replays are byte-identical.

import {
  runBot,
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const TICKET = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
const MIN_TICKET = LAMPORTS_PER_SOL / 50n; // 0.02 SOL floor if the size cap bites

// Entry window and demand evidence.
const MAX_ENTRY_AGE_SLOTS = 5;
const CREATOR_STAKE_MIN = LAMPORTS_PER_SOL / 2n; // 0.5 SOL of skin in the game
const CREATOR_STAKE_MAX = LAMPORTS_PER_SOL * 5n; // beyond this the price is already gone
const OUTSIDER_BUY_MIN = LAMPORTS_PER_SOL / 10n; // 0.1 SOL from non-creators
const REAL_RESERVE_MAX = LAMPORTS_PER_SOL * 20n; // still early on the curve

// Risk controls.
const MAX_CONCURRENT = 8;
const MAX_BUYS_PER_BATCH = 3;
const HARD_STOP_SLOTS = 150; // out by slot count no matter what
const STAGNANT_SLOTS = 60; // dead money gets recycled sooner
const STOP_LOSS_BPS = 7_000n; // sell all at or below 70% of cost
const BUY_SLIPPAGE_BPS = 750;
const PROFIT_SLIPPAGE_BPS = 600;
const EXIT_SLIPPAGE_BPS = 1_200; // urgency beats price on a forced exit

// Take-profit ladder: [multiple of cost in bps, fraction of remaining to sell in bps]
const LADDER: ReadonlyArray<readonly [bigint, bigint]> = [
  [16_000n, 5_000n], // 1.6x -> sell half
  [25_000n, 5_000n], // 2.5x -> sell half of what is left
  [40_000n, 10_000n], // 4.0x -> sell everything
];

interface Watch {
  createdSlot: number;
  creator: string;
  creatorBought: bigint;
  creatorSold: boolean;
  outsiders: Set<string>;
  outsiderBought: bigint;
  attempted: boolean;
}

interface Held {
  firstSeenSlot: number;
  ladderStep: number;
  peakValueBps: bigint;
}

const watching = new Map<string, Watch>();
const held = new Map<string, Held>();

function quoteOf(solAmount: string, quoteAmount: string): bigint {
  const quote = BigInt(quoteAmount);
  return quote > 0n ? quote : BigInt(solAmount);
}

/** Rough gross SOL proceeds of selling `tokens` into the curve (before fees). */
function estimateValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || tokens <= 0n) return 0n;
  const vq = curve.virtual_quote_reserves;
  const vt = curve.virtual_token_reserves;
  if (vq <= 0n || vt <= 0n) return 0n;
  return (vq * tokens) / (vt + tokens);
}

function observe(batch: Batch): void {
  for (const event of batch.events) {
    if (event.event === 'CreateEvent') {
      if (!watching.has(event.mint)) {
        watching.set(event.mint, {
          createdSlot: event.slot,
          creator: event.creator,
          creatorBought: 0n,
          creatorSold: false,
          outsiders: new Set(),
          outsiderBought: 0n,
          attempted: false,
        });
      }
    } else if (event.event === 'TradeEvent') {
      const watch = watching.get(event.mint);
      if (!watch) continue; // no create seen: not a fresh launch we can judge
      const amount = quoteOf(event.sol_amount, event.quote_amount);
      if (event.user === watch.creator) {
        if (event.is_buy) watch.creatorBought += amount;
        else watch.creatorSold = true;
      } else if (event.is_buy) {
        watch.outsiders.add(event.user);
        watch.outsiderBought += amount;
      }
    }
  }
}

function pendingSides(state: BotState): Map<string, Set<string>> {
  const byMint = new Map<string, Set<string>>();
  for (const pending of state.pending.values()) {
    let sides = byMint.get(pending.order.mint);
    if (!sides) {
      sides = new Set();
      byMint.set(pending.order.mint, sides);
    }
    sides.add(pending.order.side);
  }
  return byMint;
}

function exitOrders(state: BotState, batch: Batch, pending: Map<string, Set<string>>): OrderInput[] {
  const orders: OrderInput[] = [];
  // Sorted mints keep the reply deterministic regardless of map order.
  for (const mint of [...state.positions.keys()].sort()) {
    const position = state.positions.get(mint);
    if (!position || position.token_amount <= 0n) continue;
    if (pending.get(mint)?.has('sell')) continue;

    let meta = held.get(mint);
    if (!meta) {
      meta = { firstSeenSlot: batch.slot, ladderStep: 0, peakValueBps: 0n };
      held.set(mint, meta);
    }

    const age = batch.slot - meta.firstSeenSlot;
    const value = estimateValue(state, mint, position.token_amount);
    const valueBps =
      position.cost_lamports > 0n ? (value * 10_000n) / position.cost_lamports : 0n;
    if (valueBps > meta.peakValueBps) meta.peakValueBps = valueBps;

    const watch = watching.get(mint);
    const creatorDumped = watch?.creatorSold === true;
    // Trailing stop: once a position has been up 50%+, do not hand back
    // more than 35% from the peak while waiting for the next ladder rung.
    const trailedOut =
      meta.peakValueBps >= 15_000n && valueBps * 100n <= meta.peakValueBps * 65n;
    const forced =
      creatorDumped ||
      trailedOut ||
      age >= HARD_STOP_SLOTS ||
      valueBps <= STOP_LOSS_BPS ||
      (age >= STAGNANT_SLOTS && valueBps < 10_500n);

    if (forced) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: position.token_amount,
        max_slippage_bps: EXIT_SLIPPAGE_BPS,
      });
      continue;
    }

    const rung = LADDER[meta.ladderStep];
    if (rung && valueBps >= rung[0]) {
      const amount = (position.token_amount * rung[1]) / 10_000n;
      if (amount > 0n) {
        meta.ladderStep += 1;
        orders.push({
          side: 'sell',
          mint,
          token_amount: amount,
          max_slippage_bps: PROFIT_SLIPPAGE_BPS,
        });
      }
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: bigint;
  size: bigint;
}

function entryOrders(
  state: BotState,
  batch: Batch,
  pending: Map<string, Set<string>>,
  slotsLeft: number,
): OrderInput[] {
  if (slotsLeft <= 0) return [];
  const room = Math.min(
    MAX_CONCURRENT,
    state.hello.caps.max_open_positions,
  ) - state.committedPositionCount();
  if (room <= 0) return [];

  const candidates: Candidate[] = [];
  for (const [mint, watch] of watching) {
    if (watch.attempted || watch.creatorSold) continue;
    if (batch.slot - watch.createdSlot > MAX_ENTRY_AGE_SLOTS) continue;
    if (watch.creatorBought < CREATOR_STAKE_MIN) continue;
    if (watch.creatorBought > CREATOR_STAKE_MAX) continue;
    if (watch.outsiders.size < 1) continue;
    if (watch.outsiderBought < OUTSIDER_BUY_MIN) continue;
    if (state.positions.has(mint) || pending.has(mint)) continue;

    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    if (curve.real_quote_reserves > REAL_RESERVE_MAX) continue;

    const cap = state.maxBuyLamports(mint);
    const size = cap < TICKET ? cap : TICKET;
    if (size < MIN_TICKET) continue;

    // Prefer launches where outsiders, not just the creator, brought money,
    // with a small bonus per distinct outsider wallet.
    const score = watch.outsiderBought + BigInt(watch.outsiders.size) * (LAMPORTS_PER_SOL / 20n);
    candidates.push({ mint, score, size });
  }

  candidates.sort((a, b) =>
    a.score === b.score ? (a.mint < b.mint ? -1 : 1) : a.score > b.score ? -1 : 1,
  );

  const orders: OrderInput[] = [];
  let freeCash = state.freeCashLamports();
  const txFee = state.txFeeLamports();
  for (const candidate of candidates) {
    if (orders.length >= Math.min(MAX_BUYS_PER_BATCH, room, slotsLeft)) break;
    if (freeCash < candidate.size + txFee) continue;
    const watch = watching.get(candidate.mint);
    if (watch) watch.attempted = true; // one shot per launch, win or lose
    freeCash -= candidate.size + txFee;
    orders.push({
      side: 'buy',
      mint: candidate.mint,
      quote_lamports: candidate.size,
      max_slippage_bps: BUY_SLIPPAGE_BPS,
    });
  }
  return orders;
}

function prune(state: BotState, batch: Batch): void {
  for (const [mint, watch] of watching) {
    const relevant = state.positions.has(mint);
    if (!relevant && batch.slot - watch.createdSlot > MAX_ENTRY_AGE_SLOTS + 20) {
      watching.delete(mint);
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
}

await runBot({
  onBatch(state, batch) {
    observe(batch);
    const pending = pendingSides(state);
    const exits = exitOrders(state, batch, pending);
    const cap = state.hello.caps.max_orders_per_batch;
    const entries = entryOrders(state, batch, pending, cap - exits.length);
    prune(state, batch);
    return [...exits, ...entries].slice(0, cap);
  },
});
