import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const OPEN_SIZE = 55_000_000n;
const ADD_SIZE = 20_000_000n;
const POSITION_LIMIT = 95_000_000n;
const PROBE_SIZE = 11_000_000n;
const QUALIFYING_BUY = 10_000_000n;
const FAST = 25;
const LOOKBACK = 180;
const MIN_AGE = 480;
const MOMENTUM_FLOW = 2.0;
const SELL_SLIPPAGE = 10_000;

interface Print {
  slot: number;
  price: number;
  flow: number;
  wallet: Pubkey;
}

interface Tape {
  creator: Pubkey;
  creatorSold: boolean;
  trades: Print[];
}

type Entry = 'momentum' | 'dip' | 'probe';

interface Position {
  kind: Entry;
  opened: number;
  peak: number;
  lastBuyPrice: number;
  exiting: boolean;
  reduced: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const positions = new Map<Pubkey, Position>();
const traded = new Map<Pubkey, Tape>();
const previousEntry = new Map<Pubkey, number>();
const bought = new Map<Pubkey, bigint>();
const qualified = new Map<Pubkey, true>();
let firstTime: number | undefined;
let elapsed = 0;

function readTape(tape: Tape, slot: number, price: number) {
  const buyers = new Map<Pubkey, number>();
  let now = 0;
  let prior = 0;
  let buys = 0;
  let high = 0;
  let recentHigh = 0;
  let recentLow = price;
  let start: number | undefined;
  for (const trade of tape.trades) {
    high = Math.max(high, trade.price);
    const age = slot - trade.slot;
    if (age >= FAST) {
      start = trade.price;
      if (age < FAST * 2) prior += trade.flow;
      continue;
    }
    start ??= trade.price;
    recentHigh = Math.max(recentHigh, trade.price);
    recentLow = Math.min(recentLow, trade.price);
    now += trade.flow;
    if (trade.flow <= 0) continue;
    buys += trade.flow;
    buyers.set(trade.wallet, (buyers.get(trade.wallet) ?? 0) + trade.flow);
  }
  let largest = 0;
  for (const buy of buyers.values()) largest = Math.max(largest, buy);
  return {
    now, prior, high, recentHigh, recentLow, start: start ?? price,
    largestShare: buys > 0 ? largest / buys : 1,
    buyers: buyers.size,
  };
}

await runBot({
  onBatch(state, batch) {
    const { slot } = batch;
    const { caps, fees } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const pending = new Map<Pubkey, true>();
    for (const { order } of state.pending.values()) pending.set(order.mint, true);

    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        bought.set(fill.mint, (bought.get(fill.mint) ?? 0n) + BigInt(fill.quote_lamports));
      } else if (!state.positions.has(fill.mint)) {
        if ((bought.get(fill.mint) ?? 0n) >= QUALIFYING_BUY && BigInt(fill.quote_lamports) > 0n) {
          qualified.set(fill.mint, true);
        }
        bought.delete(fill.mint);
      } else {
        const position = positions.get(fill.mint);
        if (position) position.reduced = true;
      }
    }

    traded.clear();
    for (const event of batch.events) {
      if (event.block_time !== null) {
        firstTime ??= event.block_time;
        elapsed = Math.max(elapsed, event.block_time - firstTime);
      }
      if (event.event === 'CompleteEvent') {
        tapes.delete(event.mint);
        traded.delete(event.mint);
        continue;
      }
      if (event.event === 'CreateEvent') {
        tapes.set(event.mint, { creator: event.creator, creatorSold: false, trades: [] });
        continue;
      }
      let tape = tapes.get(event.mint);
      if (!tape) {
        tape = { creator: event.creator, creatorSold: false, trades: [] };
        tapes.set(event.mint, tape);
      }
      if (!event.is_buy && (event.user === tape.creator || event.user === event.creator)) {
        tape.creatorSold = true;
      }
      tape.trades.push({
        slot: event.slot,
        price: Number(event.virtual_quote_reserves) / Number(event.virtual_token_reserves),
        flow: Number(event.sol_amount) / SOL * (event.is_buy ? 1 : -1),
        wallet: event.user,
      });
      traded.set(event.mint, tape);
    }

    let cash = state.freeCashLamports();
    let room = caps.max_open_positions - state.committedPositionCount();
    let liveProbes = 0;
    let strategies = 0;
    const marks = new Map(batch.marks.map(mark => [mark.mint, mark]));
    for (const [mint, position] of positions) {
      const holding = state.positions.get(mint);
      if (!holding && !pending.has(mint)) {
        positions.delete(mint);
        continue;
      }
      if (position.kind === 'probe') liveProbes++;
      else strategies++;
      const curve = state.curves.get(mint);
      if (!holding || !curve || curve.complete || pending.has(mint)) continue;

      const mark = marks.get(mint);
      const reserve = mark && mark.slot >= curve.reserves_slot ? mark : curve;
      const price = Number(reserve.virtual_quote_reserves) / Number(reserve.virtual_token_reserves);
      const tokens = Number(holding.token_amount);
      const gross = Math.min(Number(reserve.real_quote_reserves),
        tokens * Number(reserve.virtual_quote_reserves) / (Number(reserve.virtual_token_reserves) + tokens));
      const value = gross * (1 - (fees.protocol_bps_fallback + fees.creator_bps_fallback) / 10_000) - Number(tx);
      const cost = Number(holding.cost_lamports);
      position.peak = Math.max(position.peak, price);
      const dip = position.kind === 'dip';
      position.exiting ||= position.kind === 'probe'
        || value < cost * (dip ? 0.86 : 0.90)
        || (position.peak > position.lastBuyPrice * 1.10 && price < position.peak * (dip ? 0.89 : 0.77))
        || slot - position.opened >= (dip ? 420 : value > cost * 1.05 ? 5000 : 1400);
      const trim = dip && !position.reduced && value >= cost * 1.17 && holding.token_amount >= 3n;
      if ((!position.exiting && !trim) || orders.length >= caps.max_orders_per_batch || cash < tx) continue;
      orders.push({
        side: 'sell', mint, max_slippage_bps: SELL_SLIPPAGE,
        token_amount: position.exiting ? holding.token_amount : holding.token_amount / 2n,
      });
      pending.set(mint, true);
      cash -= tx;
    }

    function buy(mint: Pubkey, amount: bigint, minimum: bigint): boolean {
      const cap = state.maxBuyLamports(mint);
      if (amount > cap) amount = cap;
      if (amount < minimum || cash < amount + 2n * tx || orders.length >= caps.max_orders_per_batch) return false;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: 1100 });
      cash -= amount + tx;
      pending.set(mint, true);
      return true;
    }

    // Finish most qualifying trips early enough to absorb rejected orders and quiet periods.
    const target = Math.min(22, 4 + Math.floor(elapsed / 480));
    for (const [mint, tape] of traded) {
      if (room <= 0 || liveProbes >= 2 || qualified.size + liveProbes >= target) break;
      if (qualified.has(mint) || positions.has(mint) || pending.has(mint) || tape.creatorSold) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.created_slot === null || slot - curve.created_slot < 240
          || curve.real_quote_reserves < 4_000_000_000n) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const flow = readTape(tape, slot, price);
      if (flow.buyers < 2 || flow.largestShare > 0.80) continue;
      if (!buy(mint, PROBE_SIZE, PROBE_SIZE)) continue;
      positions.set(mint, { kind: 'probe', opened: slot, peak: 0, lastBuyPrice: 0, exiting: false, reduced: false });
      room--;
      liveProbes++;
    }

    for (const [mint, tape] of traded) {
      let stale = 0;
      while (stale < tape.trades.length && tape.trades[stale].slot < slot - LOOKBACK) stale++;
      if (stale > 0) tape.trades.splice(0, stale);
      if (pending.has(mint) || tape.creatorSold) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || curve.created_slot === null || slot - curve.created_slot < MIN_AGE) continue;
      const reserve = Number(curve.real_quote_reserves) / SOL;
      if (reserve < 20 || reserve > 80) continue;
      const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
      const flow = readTape(tape, slot, price);
      if (flow.largestShare > 0.64) continue;
      const momentum = reserve >= 35 && flow.buyers >= 5 && flow.now >= MOMENTUM_FLOW
        && flow.now > flow.prior * 1.20 && price >= flow.start * 1.055
        && price >= flow.recentHigh * 0.975 && price >= flow.high * 0.94;
      const dip = flow.buyers >= 4 && flow.now >= 1.1
        && price >= flow.high * 0.55 && price <= flow.high * 0.70 && price >= flow.recentLow * 1.035;
      const position = positions.get(mint);
      if (position) {
        const holding = state.positions.get(mint);
        if (!holding || position.kind === 'probe' || position.exiting || position.reduced
            || price < position.lastBuyPrice * 1.075 || !momentum) continue;
        const remaining = POSITION_LIMIT - holding.cost_lamports - tx;
        if (buy(mint, remaining < ADD_SIZE ? remaining : ADD_SIZE, 12_000_000n)) position.lastBuyPrice = price;
        continue;
      }
      if ((!momentum && !dip) || room <= 0 || strategies >= 4
          || slot - (previousEntry.get(mint) ?? -Infinity) < 9000) continue;
      if (!buy(mint, OPEN_SIZE, 35_000_000n)) continue;
      positions.set(mint, {
        kind: dip ? 'dip' : 'momentum', opened: slot, peak: price,
        lastBuyPrice: price, exiting: false, reduced: false,
      });
      previousEntry.set(mint, slot);
      strategies++;
      room--;
    }
    return orders;
  },
});
