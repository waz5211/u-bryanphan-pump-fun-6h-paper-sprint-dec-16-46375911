// Deterministic pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Protocol: read hello, then batch messages (each carrying events, marks,
// fills and the account for a slot) on stdin; answer every batch with one
// reply line holding orders. No clock, no randomness, no environment reads:
// every decision is a pure function of the batches seen so far.
//
// Strategy sketch:
//  - Track every curve's reserves, price history and recent trade flow
//    (buy/sell volume, distinct buyers, largest single buy, creator sells).
//  - Two selective entry modes: near-graduation curves (real reserve at
//    least ~50 SOL) still attracting broad buy flow, and dip-buys on
//    established curves that fell hard over ~600 slots while buy flow is
//    returning. Mid-life momentum chasing is avoided on purpose.
//  - Size up to the 1%-of-reserve order cap on those signals, shrink size
//    after equity drawdown, and stop opening new trades if equity falls
//    hard, so no single coin can sink the 10 SOL bankroll.
//  - Exit on take-profit, a trailing stop once well in profit, a hard
//    stop-loss, flow reversal, staleness, or a maximum holding time.
//  - Guardrail: at least 20 distinct coins need a >=0.01 SOL round trip.
//    If the count of such coins lags the elapsed share of a ~6h window
//    (~54k slots), entry filters relax in stages and small fallback buys on
//    the most liquid active coins top the count up.

const SOL = 1_000_000_000;
const MIN_ROUND_TRIP = 10_000_000; // 0.01 SOL in lamports
const WINDOW_SLOTS = 54_000; // roughly six hours of Solana slots

interface FlowTick {
  slot: number;
  buy: number; // lamports, 0 for a sell
  sell: number; // lamports, 0 for a buy
  user: string;
  creatorSell: boolean;
}

interface PriceTick {
  slot: number;
  price: number; // virtual quote per virtual token, scaled arbitrarily
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string | null;
  complete: boolean;
  trades: number;
  lastTradeSlot: number;
  virtQuote: number;
  virtToken: number;
  realQuote: number;
  price: number;
  flow: FlowTick[];
  prices: PriceTick[];
  entries: number;
  cooldownUntil: number;
}

interface HoldingMeta {
  sinceSlot: number;
  peakRatio: number;
}

interface Pending {
  mint: string;
  side: string;
  slot: number;
}

const coins = new Map<string, Coin>();
const holdings = new Map<string, HoldingMeta>();
const pending = new Map<string, Pending>();
const pendingKeys = new Set<string>();
const roundTripMints = new Set<string>();

let maxPositions = 5;
let maxOrderBps = 100;
let maxOrdersPerBatch = 16;
let capital = 10 * SOL;
let cash = capital;
let positions = new Map<string, { tokens: number; tokensRaw: string; cost: number }>();
let firstSlot = -1;
let lastBuySlot = -1000;
let orderSeq = 0;
let peakEquity = capital;

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = {
      mint,
      createdSlot: null,
      creator: null,
      complete: false,
      trades: 0,
      lastTradeSlot: slot,
      virtQuote: 0,
      virtToken: 0,
      realQuote: 0,
      price: 0,
      flow: [],
      prices: [],
      entries: 0,
      cooldownUntil: 0,
    };
    coins.set(mint, c);
  }
  return c;
}

function refreshPrice(c: Coin, slot: number): void {
  if (c.virtToken > 0 && c.virtQuote > 0) {
    c.price = c.virtQuote / c.virtToken;
    const last = c.prices[c.prices.length - 1];
    if (!last || slot - last.slot >= 8) {
      c.prices.push({ slot, price: c.price });
    } else {
      last.price = c.price;
      last.slot = slot;
    }
    while (c.prices.length > 2 && c.prices[0].slot < slot - 1600) c.prices.shift();
  }
}

function priceAgo(c: Coin, slot: number, ago: number): number {
  const target = slot - ago;
  let best = 0;
  for (const p of c.prices) {
    if (p.slot <= target) best = p.price;
    else break;
  }
  if (best === 0 && c.prices.length > 0 && c.prices[0].slot <= target + ago / 2) {
    best = c.prices[0].price;
  }
  return best;
}

interface FlowStats {
  buyVol: number;
  sellVol: number;
  buyCount: number;
  sellCount: number;
  buyers: number;
  largestBuy: number;
  creatorSold: boolean;
}

function flowStats(c: Coin, slot: number, window: number): FlowStats {
  const st: FlowStats = {
    buyVol: 0, sellVol: 0, buyCount: 0, sellCount: 0,
    buyers: 0, largestBuy: 0, creatorSold: false,
  };
  const seen = new Set<string>();
  for (const f of c.flow) {
    if (f.slot < slot - window) continue;
    if (f.buy > 0) {
      st.buyVol += f.buy;
      st.buyCount += 1;
      if (f.buy > st.largestBuy) st.largestBuy = f.buy;
      if (!seen.has(f.user)) { seen.add(f.user); st.buyers += 1; }
    } else {
      st.sellVol += f.sell;
      st.sellCount += 1;
      if (f.creatorSell) st.creatorSold = true;
    }
  }
  return st;
}

// Approximate lamports received for selling `tokens` into the curve now,
// after the ~1.25% curve fees and the per-transaction fee.
function sellValue(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.virtToken <= 0 || c.virtQuote <= 0) return 0;
  const gross = c.virtQuote - (c.virtQuote * c.virtToken) / (c.virtToken + tokens);
  return Math.max(0, gross * 0.9875 - 105_000);
}

function equity(): number {
  let total = cash;
  for (const [mint, pos] of positions) {
    const c = coins.get(mint);
    if (c) total += sellValue(c, pos.tokens);
    else total += pos.cost;
  }
  return total;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === 'buy') mints.add(p.mint);
  return mints.size;
}

function freeCash(): number {
  let free = cash;
  for (const p of pending.values()) free -= 105_000;
  return free;
}

interface Candidate {
  coin: Coin;
  score: number;
  size: number;
}

function evaluate(c: Coin, slot: number, urgency: number, sizeFactor: number): Candidate | null {
  if (c.complete || positions.has(c.mint)) return null;
  if (pendingKeys.has(c.mint + ':buy') || pendingKeys.has(c.mint + ':sell')) return null;
  if (slot < c.cooldownUntil) return null;
  if (c.entries >= 1) return null;
  const realSol = c.realQuote / SOL;
  const maxBuy = (c.realQuote * maxOrderBps) / 10_000;
  if (maxBuy < MIN_ROUND_TRIP * 1.2) return null;

  const flow = flowStats(c, slot, 700);
  const recent = flowStats(c, slot, 180);
  const oldPrice = priceAgo(c, slot, 600);
  const midPrice = priceAgo(c, slot, 180);
  if (oldPrice <= 0 || c.price <= 0) return null;
  const momentum = c.price / oldPrice - 1;
  const shortMove = midPrice > 0 ? c.price / midPrice - 1 : 0;
  const age = c.createdSlot === null ? 9999 : slot - c.createdSlot;

  // Two entry modes, plus a loose fallback when guardrail urgency is high.
  //  - "graduation": a large real reserve (visibility, room to size up, and
  //    a curve close to completing) with continuing broad buy flow.
  //  - "dip": an established curve down hard over ~600 slots with buy flow
  //    returning over the last ~180 slots.
  // Mid-life momentum chasing is deliberately excluded: by then the bot is
  // mostly providing exit liquidity to earlier holders.
  if (realSol > 95 || age < 25) return null;
  if (shortMove < -0.04) return null;
  if (recent.sellVol > recent.buyVol * 1.6 && recent.sellVol > 0.2 * SOL) return null;
  if (flow.creatorSold && urgency < 2) return null;

  let mode = '';
  if (urgency >= 2) {
    if (realSol < 1.0 || c.trades < 4) return null;
    if (flow.buyVol < 0.15 * SOL || flow.buyers < 2) return null;
    if (flow.sellVol > flow.buyVol * 0.9) return null;
    if (momentum < -0.05 || momentum > 0.9) return null;
    mode = 'fallback';
  } else if (realSol >= 50 && momentum > 0.05) {
    // Near-graduation: a very large reserve still attracting broad flow.
    if (flow.buyVol < 3 * SOL || flow.buyers < 12) return null;
    if (flow.sellVol > flow.buyVol * 0.3) return null;
    if (flow.largestBuy > flow.buyVol * 0.4) return null;
    if (momentum > 0.5 || shortMove < 0.02) return null;
    mode = 'graduation';
  } else if (realSol >= 12) {
    // Dip-buy: an established curve that has fallen hard over ~600 slots
    // but where buy flow has returned in the last ~180 slots.
    if (flow.buyVol < 1 * SOL || flow.buyers < 8) return null;
    if (flow.sellVol > flow.buyVol * 1.1) return null;
    if (flow.largestBuy > flow.buyVol * 0.45) return null;
    if (momentum < -0.55 || momentum > -0.2) return null;
    if (shortMove < 0.04) return null;
    if (recent.buyVol <= recent.sellVol * 1.2) return null;
    mode = 'dip';
  } else {
    return null;
  }

  const netFlow = (flow.buyVol - flow.sellVol) / SOL;
  const freshBonus = roundTripMints.has(c.mint) ? 0 : 0.35;
  const modeBonus = mode === 'graduation' ? 0.8 : mode === 'dip' ? 0.4 : 0;
  const score =
    Math.min(momentum, 1) * 1.4 +
    Math.min(netFlow, 4) * 0.3 +
    Math.min(flow.buyers, 20) * 0.03 +
    modeBonus +
    freshBonus +
    Math.max(-0.2, Math.min(shortMove, 0.3));

  const targetSol = mode === 'graduation' ? 2.0 : mode === 'dip' ? 1.2 : 0.013;
  const target = targetSol * SOL * sizeFactor;
  const size = Math.floor(Math.min(target, maxBuy * 0.98));
  if (size < MIN_ROUND_TRIP * 1.2) return null;
  return { coin: c, score, size };
}

function handleBatch(batch: any): any[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;
  const elapsed = slot - firstSlot;
  const orders: any[] = [];

  for (const f of batch.fills ?? []) {
    const p = pending.get(f.client_id);
    if (p) {
      pending.delete(f.client_id);
      pendingKeys.delete(p.mint + ':' + p.side);
    }
    if (f.status === 'filled' && f.side === 'buy' && Number(f.quote_lamports) >= MIN_ROUND_TRIP) {
      roundTripMints.add(f.mint);
    }
    if (f.status === 'filled' && f.side === 'sell') {
      const c = coins.get(f.mint);
      if (c) c.cooldownUntil = slot + 1500;
      holdings.delete(f.mint);
    }
  }

  cash = Number(batch.account?.cash_lamports ?? cash);
  const nextPositions = new Map<string, { tokens: number; tokensRaw: string; cost: number }>();
  for (const p of batch.account?.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) nextPositions.set(p.mint, { tokens, tokensRaw: String(p.token_amount), cost: Number(p.cost_lamports) });
  }
  for (const mint of positions.keys()) {
    if (!nextPositions.has(mint)) holdings.delete(mint);
  }
  positions = nextPositions;
  for (const mint of positions.keys()) {
    if (!holdings.has(mint)) holdings.set(mint, { sinceSlot: slot, peakRatio: 1 });
  }

  for (const m of batch.marks ?? []) {
    const c = getCoin(m.mint, slot);
    c.virtToken = Number(m.virtual_token_reserves);
    c.virtQuote = Number(m.virtual_quote_reserves);
    c.realQuote = Number(m.real_quote_reserves);
    refreshPrice(c, slot);
  }

  const traded: Coin[] = [];
  const tradedSet = new Set<string>();
  for (const e of batch.events ?? []) {
    if (e.event === 'CreateEvent') {
      const c = getCoin(e.mint, slot);
      c.createdSlot = e.slot ?? slot;
      c.creator = e.creator ?? null;
      c.virtToken = Number(e.virtual_token_reserves);
      c.virtQuote = Number(e.virtual_quote_reserves);
      c.realQuote = 0;
      refreshPrice(c, slot);
    } else if (e.event === 'TradeEvent') {
      const c = getCoin(e.mint, slot);
      if (c.creator === null && e.creator) c.creator = e.creator;
      c.virtToken = Number(e.virtual_token_reserves);
      c.virtQuote = Number(e.virtual_quote_reserves);
      c.realQuote = Number(e.real_quote_reserves);
      c.trades += 1;
      c.lastTradeSlot = slot;
      const amount = Number(e.sol_amount);
      c.flow.push({
        slot,
        buy: e.is_buy ? amount : 0,
        sell: e.is_buy ? 0 : amount,
        user: String(e.user ?? ''),
        creatorSell: !e.is_buy && c.creator !== null && e.user === c.creator,
      });
      while (c.flow.length > 0 && c.flow[0].slot < slot - 1200) c.flow.shift();
      refreshPrice(c, slot);
      if (!tradedSet.has(c.mint)) { tradedSet.add(c.mint); traded.push(c); }
    } else if (e.event === 'CompleteEvent') {
      getCoin(e.mint, slot).complete = true;
    }
  }

  const eq = equity();
  if (eq > peakEquity) peakEquity = eq;
  const drawdown = peakEquity > 0 ? 1 - eq / peakEquity : 0;
  // Shrink after losses; a deep drawdown only permits tiny guardrail trades.
  const sizeFactor = eq < capital * 0.88 ? 0.35 : eq < capital * 0.95 ? 0.65 : 1;
  const haltMomentum = eq < capital * 0.82 || drawdown > 0.3;

  const nearEnd = elapsed > WINDOW_SLOTS - 3500 && elapsed < WINDOW_SLOTS + 500;

  // ---- exits first, so a freed slot can be reused in the same reply ----
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingKeys.has(mint + ':sell')) continue;
    const c = coins.get(mint);
    const meta = holdings.get(mint) ?? { sinceSlot: slot, peakRatio: 1 };
    const held = slot - meta.sinceSlot;
    const ratio = c && pos.cost > 0 ? sellValue(c, pos.tokens) / pos.cost : 1;
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    holdings.set(mint, meta);

    let exit = false;
    if (c?.complete) exit = false; // harness closes completed curves itself
    else if (ratio >= 1.28) exit = true; // take profit
    else if (meta.peakRatio >= 1.16 && ratio <= meta.peakRatio * 0.93) exit = true; // trailing
    else if (ratio <= 0.88 && held >= 30) exit = true; // stop loss
    else if (held >= 2500) exit = true; // time exit
    else if (c && slot - c.lastTradeSlot >= 600 && held >= 200) exit = true; // stale
    else if (nearEnd && elapsed > WINDOW_SLOTS - 1500) exit = true;
    else if (c && held >= 120 && ratio < 1.03) {
      const recent = flowStats(c, slot, 300);
      if (recent.sellVol > recent.buyVol * 1.4 && recent.sellVol > 0.15 * SOL) exit = true;
    }
    if (exit) {
      const id = 'o' + ++orderSeq;
      orders.push({
        side: 'sell', client_id: id, mint,
        token_amount: pos.tokensRaw, max_slippage_bps: 1000,
      });
      pending.set(id, { mint, side: 'sell', slot });
      pendingKeys.add(mint + ':sell');
    }
  }

  // ---- entries ----
  // Guardrail pacing: want ~24 distinct round-trip coins by 85% of window.
  const paceTarget = 24 * Math.min(1, elapsed / (WINDOW_SLOTS * 0.85));
  let urgency = 0;
  if (roundTripMints.size < paceTarget - 4) urgency = 1;
  if (roundTripMints.size < paceTarget - 9 || (elapsed > WINDOW_SLOTS * 0.6 && roundTripMints.size < 20)) urgency = 2;
  if (haltMomentum && urgency < 2) urgency = -1; // no new momentum trades

  const room = maxPositions - committedCount();
  if (room > 0 && urgency >= 0 && !nearEnd && slot - lastBuySlot >= 30 && orders.length < maxOrdersPerBatch) {
    const candidates: Candidate[] = [];
    for (const c of traded) {
      const cand = evaluate(c, slot, urgency, sizeFactor);
      if (cand) candidates.push(cand);
    }
    candidates.sort((a, b) => b.score - a.score || (a.coin.mint < b.coin.mint ? -1 : 1));
    const best = candidates[0];
    if (best && best.size + 200_000 < freeCash()) {
      const id = 'o' + ++orderSeq;
      orders.push({
        side: 'buy', client_id: id, mint: best.coin.mint,
        quote_lamports: String(best.size), max_slippage_bps: 600,
      });
      pending.set(id, { mint: best.coin.mint, side: 'buy', slot });
      pendingKeys.add(best.coin.mint + ':buy');
      best.coin.entries += 1;
      lastBuySlot = slot;
    }
  }

  return orders;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf('\n');
  while (idx >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf('\n');
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      maxPositions = msg.caps?.max_open_positions ?? maxPositions;
      maxOrderBps = msg.caps?.max_order_bps_of_real_reserve ?? maxOrderBps;
      maxOrdersPerBatch = msg.caps?.max_orders_per_batch ?? maxOrdersPerBatch;
      capital = Number(msg.capital?.lamports ?? capital);
      cash = capital;
      peakEquity = capital;
    } else if (msg.type === 'batch') {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      // Nothing to answer; the harness has flattened any open positions.
    }
  }
});
