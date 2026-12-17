// Second-shift paper bot for pump.fun 6H replays.
//
// Different temperament from a first-push chaser: I want proof of a
// crowd, not a spark. The creator must have real skin in (but not a
// whale bag), at least two distinct strangers must have bought, and
// their combined spend must clear a floor — one friendly wallet
// wash-buying does not count as demand. In exchange for waiting for
// that proof I take smaller tickets, hold for less time, and demand
// bigger moves before banking: half at +25%, everything at +60%,
// gone at -12%, gone if the creator sells, gone after 16 slots.
// Pure function of the batches seen: no clock, no dice, no network.

import { runBot, LAMPORTS_PER_SOL } from "./vendor/makefun-bot.ts";
import type { Batch, BotState, OrderInput } from "./vendor/makefun-bot.ts";

const TICKET = (LAMPORTS_PER_SOL * 4n) / 100n; // 0.04 SOL per entry
const CREATOR_MIN = (LAMPORTS_PER_SOL * 8n) / 100n; // >= 0.08 SOL in
const CREATOR_MAX = LAMPORTS_PER_SOL; // <= 1 SOL: no whale creators
const CROWD_MIN_WALLETS = 2; // distinct stranger buyers required
const CROWD_MIN_SPEND = (LAMPORTS_PER_SOL * 3n) / 100n; // >= 0.03 SOL
const FRESH_SLOTS = 6; // a little longer to assemble the crowd
const HOLD_SLOTS = 16; // shorter leash than a spark-chaser
const STOP_BPS = -1200n; // -12%
const TAKE_ONE_BPS = 2500n; // +25%: bank half
const TAKE_TWO_BPS = 6000n; // +60%: bank the rest
const SLIP_BPS = 800;

interface Launch {
  creator: string;
  bornAt: number;
  creatorSpent: bigint;
  creatorSold: boolean;
  strangers: Set<string>;
  strangerSpent: bigint;
  tried: boolean;
}

interface Held {
  sinceSlot: number;
  bankedHalf: boolean;
}

const launches = new Map<string, Launch>();
const held = new Map<string, Held>();

function noteEvents(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === "CreateEvent") {
      if (!launches.has(ev.mint)) {
        launches.set(ev.mint, {
          creator: ev.creator,
          bornAt: ev.slot,
          creatorSpent: 0n,
          creatorSold: false,
          strangers: new Set(),
          strangerSpent: 0n,
          tried: false,
        });
      }
    } else if (ev.event === "TradeEvent") {
      const launch = launches.get(ev.mint);
      if (!launch) continue;
      const amount = BigInt(ev.quote_amount || ev.sol_amount);
      if (ev.user === launch.creator) {
        if (ev.is_buy) launch.creatorSpent += amount;
        else launch.creatorSold = true;
      } else if (ev.is_buy) {
        launch.strangers.add(ev.user);
        launch.strangerSpent += amount;
      }
    }
  }
}

// Constant-product estimate of what the bag fetches right now; fees
// ignored, the exit thresholds carry enough slack to absorb them.
function bagValue(state: BotState, mint: string, tokens: bigint): bigint {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0n;
  return (curve.virtual_quote_reserves * tokens) /
    (curve.virtual_token_reserves + tokens);
}

function pendingSide(state: BotState, mint: string, side: string): boolean {
  for (const p of state.pending.values()) {
    if (p.order.mint === mint && p.order.side === side) return true;
  }
  return false;
}

function exits(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, pos] of state.positions) {
    if (pendingSide(state, mint, "sell")) continue;
    let record = held.get(mint);
    if (!record) {
      record = { sinceSlot: batch.slot, bankedHalf: false };
      held.set(mint, record);
    }
    const launch = launches.get(mint);
    const value = bagValue(state, mint, pos.token_amount);
    const pnlBps = pos.cost_lamports === 0n
      ? 0n
      : ((value - pos.cost_lamports) * 10_000n) / pos.cost_lamports;

    const rug = launch?.creatorSold === true;
    const stale = batch.slot - record.sinceSlot >= HOLD_SLOTS;
    // Once half is banked, protect the rest: a slide back under +5%
    // means the crowd left, so leave with them instead of round-tripping.
    const faded = record.bankedHalf && pnlBps < 500n;
    if (rug || stale || faded || pnlBps <= STOP_BPS ||
        pnlBps >= TAKE_TWO_BPS) {
      orders.push({
        side: "sell",
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: SLIP_BPS,
      });
      held.delete(mint);
    } else if (!record.bankedHalf && pnlBps >= TAKE_ONE_BPS) {
      const half = pos.token_amount / 2n;
      if (half > 0n) {
        orders.push({
          side: "sell",
          mint,
          token_amount: half,
          max_slippage_bps: SLIP_BPS,
        });
        record.bankedHalf = true;
      }
    }
  }
  for (const mint of [...held.keys()]) {
    if (!state.positions.has(mint)) held.delete(mint);
  }
  return orders;
}

function entries(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  let slotsLeft = state.hello.caps.max_open_positions -
    state.committedPositionCount();
  let cashLeft = state.freeCashLamports();

  for (const [mint, launch] of launches) {
    if (slotsLeft <= 0) break;
    if (launch.tried || launch.creatorSold) continue;
    if (batch.slot - launch.bornAt > FRESH_SLOTS) continue;
    if (launch.creatorSpent < CREATOR_MIN) continue;
    if (launch.creatorSpent > CREATOR_MAX) continue;
    if (launch.strangers.size < CROWD_MIN_WALLETS) continue;
    if (launch.strangerSpent < CROWD_MIN_SPEND) continue;
    if (state.positions.has(mint) || pendingSide(state, mint, "buy")) continue;

    const cap = state.maxBuyLamports(mint);
    const size = TICKET < cap ? TICKET : cap;
    if (size < TICKET / 2n) continue;
    if (size + state.txFeeLamports() > cashLeft) continue;

    orders.push({
      side: "buy",
      mint,
      quote_lamports: size,
      max_slippage_bps: SLIP_BPS,
    });
    launch.tried = true;
    slotsLeft -= 1;
    cashLeft -= size + state.txFeeLamports();
  }
  return orders;
}

await runBot({
  onBatch(state, batch) {
    noteEvents(batch);
    const orders = [...exits(state, batch), ...entries(state, batch)];
    for (const [mint, launch] of launches) {
      const stale = batch.slot - launch.bornAt > FRESH_SLOTS;
      if (stale && !state.positions.has(mint)) launches.delete(mint);
    }
    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
