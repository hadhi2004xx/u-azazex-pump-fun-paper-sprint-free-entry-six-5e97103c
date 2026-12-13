// Laddered Flow Harvest: a deterministic pump.fun paper-trading bot for
// agent-fun/replay/v2. It speaks the protocol itself over stdin/stdout, uses
// no randomness, no clock, no environment and no network, so two runs on the
// same data emit byte-identical replies.
//
// Idea, in one paragraph: most fresh curves die, and a 2.5 percent round trip
// fee makes churn a slow bleed, so this bot only buys coins that already show
// broad, one-sided demand (many distinct buyers, buy volume dominating, price
// rising over a few hundred slots, real reserve in a middle band). The per
// batch size cap (1 percent of real reserve) is treated as a ladder: while
// the signal holds it adds one capped slice per batch until the position
// reaches a target share of equity. Exits are mechanical: tiered harvests on
// the way up, a trailing stop off the peak mark, a hard stop, a time stop,
// and a flow-reversal exit when sells suddenly dominate. Breadth is paced so
// the 20 coin guardrail is met by design, and new entries pause when equity
// drawdown gets deep.

const LAMPORTS = 1_000_000_000;

// ---- measured parameters (fractions are unitless, slots are chain slots) ----
const P = {
  // entry signal
  minReserveSol: 1.2, // early: the ladder needs time to build before the move
  maxReserveSol: 20, // above this most of the curve move is already gone
  minTrades: 14,
  minBuyers: 8,
  minBuyShare: 0.62, // buy volume / total volume since create
  momentumSlots: 320, // lookback for the price comparison
  minMomentum: 1.08, // price now / price then
  maxMomentum: 3.4, // hotter than this is usually the top, not the start
  maxAgeSlots: 9000, // stale coins rarely restart inside one window
  // sizing
  targetShare: 0.26, // target position cost as a share of equity
  minTargetSol: 0.3,
  maxTargetSol: 5.0,
  addPriceBand: 0.86, // stop adding if price fell this far under first fill mark
  // exits, as value/cost ratios
  harvest: [
    { at: 1.8, sell: 0.35 },
    { at: 3.0, sell: 0.4 },
    { at: 5.0, sell: 0.5 },
  ] as readonly { at: number; sell: number }[],
  trailArm: 1.55, // trailing stop arms once peak ratio reaches this
  trailKeep: 0.7, // exit when ratio falls to this share of the peak ratio
  hardStop: 0.6,
  timeStopSlots: 9500, // exit a position held this long unless it is working
  timeStopKeep: 1.18,
  maxHoldSlots: 22000,
  graduationReserveSol: 76, // near completion: bank most of it
  graduationSell: 0.65,
  // risk and breadth
  drawdownPause: 0.3, // pause new entries at this equity drawdown
  breadthTarget: 36, // distinct coins to have bought, guardrail is 20
  breadthStartSlots: 26000, // elapsed slots where relaxed entries begin
  relaxedStakeSol: 0.06,
  // breadth sleeve: one reserved slot cycling small quick round trips so the
  // 20 coin guardrail is met even when core winners occupy the other slots
  // for most of a short final window
  sleeveStakeSol: 0.12,
  sleeveTakeRatio: 1.32,
  sleeveStopRatio: 0.76,
  sleeveMaxHoldSlots: 3200,
  buySlippageBps: 900,
  sellSlippageBps: 1400,
};

interface CurveStat {
  mint: string;
  createdSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyVol: number; // SOL
  sellVol: number; // SOL
  buyers: Set<string>;
  price: number; // virtual quote per virtual token, scaled
  reserveSol: number;
  complete: boolean;
  history: { slot: number; price: number }[]; // sparse, one point per batch touch
  recentSides: boolean[]; // last trade directions, true = buy
}

interface PositionStat {
  mint: string;
  firstBuySlot: number;
  spentSol: number; // filled buy cost attributed to tokens still held, approx
  boughtSol: number; // total filled buy cost ever
  peakRatio: number;
  harvestsDone: number;
  graduationDone: boolean;
  entryPrice: number;
  pendingBuySol: number;
  pendingSell: boolean;
  exited: boolean;
  sleeve: boolean;
}

interface Order {
  side: 'buy' | 'sell';
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

const curves = new Map<string, CurveStat>();
const positions = new Map<string, PositionStat>();
const boughtMints = new Set<string>();
let cashLamports = 0n;
let heldTokens = new Map<string, bigint>();
let heldCost = new Map<string, bigint>();
let maxOpen = 5;
let maxOrders = 16;
let capBps = 100;
let txFeeLamports = 105_000n;
let firstSlot = -1;
let orderSeq = 0;
let peakEquitySol = 0;

function num(v: unknown): number {
  const n = typeof v === 'string' ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

function big(v: unknown): bigint {
  try {
    return typeof v === 'string' || typeof v === 'number' ? BigInt(v) : 0n;
  } catch {
    return 0n;
  }
}

function spotPrice(vq: unknown, vt: unknown): number {
  const q = num(vq);
  const t = num(vt);
  if (q <= 0 || t <= 0) return 0;
  return q / t;
}

function curveOf(mint: string, slot: number): CurveStat {
  let c = curves.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: slot,
      trades: 0,
      buys: 0,
      sells: 0,
      buyVol: 0,
      sellVol: 0,
      buyers: new Set<string>(),
      price: 0,
      reserveSol: 0,
      complete: false,
      history: [],
      recentSides: [],
    };
    curves.set(mint, c);
  }
  return c;
}

function applyEvent(e: Record<string, unknown>, slot: number): void {
  const mint = typeof e.mint === 'string' ? e.mint : '';
  if (mint === '') return;
  const c = curveOf(mint, slot);
  if (e.event === 'CreateEvent') {
    c.createdSlot = slot;
    c.price = spotPrice(e.virtual_quote_reserves, e.virtual_token_reserves);
    c.reserveSol = 0;
    return;
  }
  if (e.event === 'CompleteEvent') {
    c.complete = true;
    return;
  }
  if (e.event !== 'TradeEvent') return;
  c.trades += 1;
  const vol = num(e.quote_amount) / LAMPORTS;
  if (e.is_buy === true) {
    c.buys += 1;
    c.buyVol += vol;
    if (typeof e.user === 'string' && c.buyers.size < 400) c.buyers.add(e.user);
    c.recentSides.push(true);
  } else {
    c.sells += 1;
    c.sellVol += vol;
    c.recentSides.push(false);
  }
  if (c.recentSides.length > 14) c.recentSides.shift();
  const p = spotPrice(e.virtual_quote_reserves, e.virtual_token_reserves);
  if (p > 0) c.price = p;
  c.reserveSol = num(e.real_quote_reserves) / LAMPORTS;
  const last = c.history[c.history.length - 1];
  if (last === undefined || slot - last.slot >= 40) {
    c.history.push({ slot, price: c.price });
    if (c.history.length > 260) c.history.shift();
  } else {
    last.price = c.price;
  }
}

function applyFill(f: Record<string, unknown>): void {
  const mint = typeof f.mint === 'string' ? f.mint : '';
  const pos = positions.get(mint);
  if (pos === undefined) return;
  if (f.side === 'buy') {
    pos.pendingBuySol = 0;
    if (f.status === 'filled') {
      const spent = num(f.quote_lamports) / LAMPORTS;
      pos.spentSol += spent;
      pos.boughtSol += spent;
      boughtMints.add(mint);
      const c = curves.get(mint);
      if (pos.entryPrice === 0 && c !== undefined) pos.entryPrice = c.price;
    }
  } else if (f.side === 'sell') {
    pos.pendingSell = false;
  }
}

function equitySol(): number {
  let eq = Number(cashLamports) / LAMPORTS;
  for (const [mint, tokens] of heldTokens) {
    const c = curves.get(mint);
    if (c === undefined || c.price <= 0 || tokens <= 0n) continue;
    // spot value less an allowance for curve fees on the way out
    eq += (Number(tokens) * c.price * 0.975) / LAMPORTS;
  }
  return eq;
}

function valueRatio(mint: string): number {
  const tokens = heldTokens.get(mint) ?? 0n;
  const cost = heldCost.get(mint) ?? 0n;
  const c = curves.get(mint);
  if (tokens <= 0n || cost <= 0n || c === undefined || c.price <= 0) return 0;
  const value = (Number(tokens) * c.price * 0.975) / LAMPORTS;
  return value / (Number(cost) / LAMPORTS);
}

function momentum(c: CurveStat, slot: number): number {
  if (c.price <= 0 || c.history.length === 0) return 0;
  const target = slot - P.momentumSlots;
  let then = c.history[0] as { slot: number; price: number };
  for (const h of c.history) {
    if (h.slot <= target) then = h;
    else break;
  }
  if (then.price <= 0) return 0;
  return c.price / then.price;
}

function entryScore(c: CurveStat, slot: number): number {
  // Returns 0 when the coin fails any hard filter, else a ranking score.
  if (c.complete || c.price <= 0) return 0;
  if (slot - c.createdSlot > P.maxAgeSlots) return 0;
  if (c.reserveSol < P.minReserveSol || c.reserveSol > P.maxReserveSol) return 0;
  if (c.trades < P.minTrades || c.buyers.size < P.minBuyers) return 0;
  const total = c.buyVol + c.sellVol;
  if (total <= 0) return 0;
  const buyShare = c.buyVol / total;
  if (buyShare < P.minBuyShare) return 0;
  const mom = momentum(c, slot);
  if (mom < P.minMomentum || mom > P.maxMomentum) return 0;
  const recentBuys = c.recentSides.filter((s) => s).length;
  if (c.recentSides.length >= 10 && recentBuys < 6) return 0;
  // Rank: demand breadth and one-sidedness first, momentum second.
  return c.buyers.size * buyShare + Math.min(mom, 2.5) * 8 + Math.min(c.reserveSol, 40) * 0.15;
}

function decide(slot: number): Order[] {
  const orders: Order[] = [];
  const eq = equitySol();
  if (eq > peakEquitySol) peakEquitySol = eq;
  const drawdown = peakEquitySol > 0 ? 1 - eq / peakEquitySol : 0;
  let freeCash = Number(cashLamports) / LAMPORTS;
  for (const pos of positions.values()) freeCash -= pos.pendingBuySol;
  const txSol = Number(txFeeLamports) / LAMPORTS;

  const pushBuy = (mint: string, sol: number): boolean => {
    if (orders.length >= maxOrders || sol < 0.01) return false;
    const lamports = BigInt(Math.floor(sol * LAMPORTS));
    if (lamports <= 0n) return false;
    orderSeq += 1;
    orders.push({
      side: 'buy',
      client_id: `b${orderSeq}`,
      mint,
      quote_lamports: lamports.toString(),
      max_slippage_bps: P.buySlippageBps,
    });
    freeCash -= sol + txSol;
    return true;
  };

  const pushSell = (mint: string, fraction: number): boolean => {
    const tokens = heldTokens.get(mint) ?? 0n;
    if (orders.length >= maxOrders || tokens <= 0n) return false;
    let amount = fraction >= 1 ? tokens : (tokens * BigInt(Math.round(fraction * 1000))) / 1000n;
    if (amount <= 0n) amount = tokens;
    orderSeq += 1;
    orders.push({
      side: 'sell',
      client_id: `s${orderSeq}`,
      mint,
      token_amount: amount.toString(),
      max_slippage_bps: P.sellSlippageBps,
    });
    const pos = positions.get(mint);
    if (pos !== undefined) pos.pendingSell = true;
    return true;
  };

  // ---- exits first, oldest position first for determinism ----
  const held = [...positions.values()]
    .filter((p) => !p.exited && (heldTokens.get(p.mint) ?? 0n) > 0n)
    .sort((a, b) => a.firstBuySlot - b.firstBuySlot || (a.mint < b.mint ? -1 : 1));
  for (const pos of held) {
    if (pos.pendingSell) continue;
    const c = curves.get(pos.mint);
    if (c === undefined || c.complete) continue;
    const ratio = valueRatio(pos.mint);
    if (ratio <= 0) continue;
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const heldSlots = slot - pos.firstBuySlot;
    const recentSells = c.recentSides.filter((s) => !s).length;
    let sellFraction = 0;
    if (pos.sleeve) {
      if (ratio >= P.sleeveTakeRatio || ratio <= P.sleeveStopRatio || heldSlots >= P.sleeveMaxHoldSlots) {
        sellFraction = 1;
      }
    } else if (ratio <= P.hardStop) sellFraction = 1;
    else if (pos.peakRatio >= P.trailArm && ratio <= pos.peakRatio * P.trailKeep) sellFraction = 1;
    else if (heldSlots >= P.maxHoldSlots) sellFraction = 1;
    else if (heldSlots >= P.timeStopSlots && ratio < P.timeStopKeep) sellFraction = 1;
    else if (c.recentSides.length >= 12 && recentSells >= 9 && ratio > 1.05) sellFraction = 1;
    else if (!pos.graduationDone && c.reserveSol >= P.graduationReserveSol && ratio > 1.2) {
      sellFraction = P.graduationSell;
      pos.graduationDone = true;
    } else if (pos.harvestsDone < P.harvest.length) {
      const tier = P.harvest[pos.harvestsDone] as { at: number; sell: number };
      if (ratio >= tier.at) {
        sellFraction = tier.sell;
        pos.harvestsDone += 1;
      }
    }
    if (sellFraction > 0 && pushSell(pos.mint, sellFraction)) {
      if (sellFraction >= 1) pos.exited = true;
    }
  }

  // ---- ladder adds on positions still building toward target ----
  const target = Math.min(P.maxTargetSol, Math.max(P.minTargetSol, eq * P.targetShare));
  for (const pos of held) {
    if (pos.exited || pos.sleeve || pos.pendingSell || pos.pendingBuySol > 0) continue;
    const c = curves.get(pos.mint);
    if (c === undefined || c.complete) continue;
    const committed = pos.boughtSol;
    if (committed >= target) continue;
    if (pos.entryPrice > 0 && c.price < pos.entryPrice * P.addPriceBand) continue;
    const ratio = valueRatio(pos.mint);
    if (committed > 0 && ratio > 0 && ratio < 0.8) continue;
    const capSol = (c.reserveSol * capBps) / 10000;
    const slice = Math.min(capSol * 0.98, target - committed, freeCash - txSol - 0.05);
    if (slice >= 0.01 && pushBuy(pos.mint, slice)) pos.pendingBuySol = slice;
  }

  // ---- new entries ----
  const openCount = new Set<string>([
    ...[...heldTokens.entries()].filter(([, t]) => t > 0n).map(([m]) => m),
    ...[...positions.values()].filter((p) => p.pendingBuySol > 0).map((p) => p.mint),
  ]).size;
  let slotsFree = maxOpen - openCount;
  const elapsed = firstSlot >= 0 ? slot - firstSlot : 0;
  const breadthMode = elapsed >= P.breadthStartSlots && boughtMints.size < P.breadthTarget;
  const sleeveOpen = [...positions.values()].some(
    (p) => p.sleeve && !p.exited && ((heldTokens.get(p.mint) ?? 0n) > 0n || p.pendingBuySol > 0),
  );
  const sleeveWanted = breadthMode && !sleeveOpen;
  // Reserve the last slot for the sleeve until breadth is secured.
  const coreSlotsFree = sleeveWanted ? Math.min(slotsFree, Math.max(0, maxOpen - 1 - (openCount - (sleeveOpen ? 1 : 0)))) : slotsFree;
  if (slotsFree > 0 && drawdown < P.drawdownPause && freeCash > 0.3) {
    const candidates: { c: CurveStat; score: number }[] = [];
    for (const c of curves.values()) {
      if (positions.has(c.mint) || boughtMints.has(c.mint)) continue;
      let score = entryScore(c, slot);
      if (score === 0 && breadthMode && !c.complete && c.reserveSol >= 1.2 && c.trades >= 12) {
        const total = c.buyVol + c.sellVol;
        if (total > 0 && c.buyVol / total >= 0.55) score = 1 + c.buyers.size * 0.01;
      }
      if (score > 0) candidates.push({ c, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.c.mint < b.c.mint ? -1 : 1));
    let coreAllowance = coreSlotsFree;
    for (const { c } of candidates) {
      if (coreAllowance <= 0 || orders.length >= maxOrders) break;
      const capSol = (c.reserveSol * capBps) / 10000;
      const want = breadthMode && entryScore(c, slot) === 0 ? P.relaxedStakeSol : target;
      const slice = Math.min(capSol * 0.98, want, freeCash - txSol - 0.05);
      if (slice < 0.01) continue;
      const pos: PositionStat = {
        mint: c.mint,
        firstBuySlot: slot,
        spentSol: 0,
        boughtSol: 0,
        peakRatio: 0,
        harvestsDone: 0,
        graduationDone: false,
        entryPrice: c.price,
        pendingBuySol: 0,
        pendingSell: false,
        exited: false,
        sleeve: false,
      };
      if (pushBuy(c.mint, slice)) {
        pos.pendingBuySol = slice;
        positions.set(c.mint, pos);
        slotsFree -= 1;
        coreAllowance -= 1;
      }
    }
    // Sleeve entry: best relaxed candidate, small stake, quick round trip.
    if (sleeveWanted && slotsFree > 0 && orders.length < maxOrders) {
      let best: CurveStat | null = null;
      let bestScore = 0;
      for (const c of curves.values()) {
        if (positions.has(c.mint) || boughtMints.has(c.mint) || c.complete || c.price <= 0) continue;
        if (c.reserveSol < 0.8 || c.reserveSol > 30 || c.trades < 10 || c.buyers.size < 6) continue;
        const total = c.buyVol + c.sellVol;
        if (total <= 0 || c.buyVol / total < 0.55) continue;
        if (momentum(c, slot) < 1.02) continue;
        const score = c.buyers.size + Math.min(c.reserveSol, 30) * 0.2;
        if (score > bestScore || (score === bestScore && best !== null && c.mint < best.mint)) {
          best = c;
          bestScore = score;
        }
      }
      if (best !== null) {
        const capSol = (best.reserveSol * capBps) / 10000;
        const slice = Math.min(capSol * 0.98, P.sleeveStakeSol, freeCash - txSol - 0.05);
        if (slice >= 0.01) {
          const pos: PositionStat = {
            mint: best.mint,
            firstBuySlot: slot,
            spentSol: 0,
            boughtSol: 0,
            peakRatio: 0,
            harvestsDone: 0,
            graduationDone: false,
            entryPrice: best.price,
            pendingBuySol: 0,
            pendingSell: false,
            exited: false,
            sleeve: true,
          };
          if (pushBuy(best.mint, slice)) {
            pos.pendingBuySol = slice;
            positions.set(best.mint, pos);
            slotsFree -= 1;
          }
        }
      }
    }
  }
  return orders;
}

// ---- protocol loop: NDJSON in, one reply line per batch out ----
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    if (line !== '') handleLine(line);
    nl = buffer.indexOf('\n');
  }
});
process.stdin.on('end', () => {
  const line = buffer.trim();
  if (line !== '') handleLine(line);
});

function handleLine(line: string): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return;
  }
  if (msg.type === 'hello') {
    const caps = (msg.caps ?? {}) as Record<string, unknown>;
    maxOpen = Math.max(1, Math.floor(num(caps.max_open_positions)) || 5);
    maxOrders = Math.max(1, Math.floor(num(caps.max_orders_per_batch)) || 16);
    capBps = Math.max(1, Math.floor(num(caps.max_order_bps_of_real_reserve)) || 100);
    const fees = (msg.fees ?? {}) as Record<string, unknown>;
    txFeeLamports = big(fees.base_fee_lamports) + big(fees.priority_fee_lamports);
    const capital = (msg.capital ?? {}) as Record<string, unknown>;
    cashLamports = big(capital.lamports);
    peakEquitySol = Number(cashLamports) / LAMPORTS;
    return;
  }
  if (msg.type === 'done') return;
  if (msg.type !== 'batch') return;
  const slot = Math.floor(num(msg.slot));
  if (firstSlot < 0) firstSlot = slot;
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  for (const f of fills) applyFill(f as Record<string, unknown>);
  const account = (msg.account ?? {}) as Record<string, unknown>;
  cashLamports = big(account.cash_lamports);
  heldTokens = new Map<string, bigint>();
  heldCost = new Map<string, bigint>();
  const accountPositions = Array.isArray(account.positions) ? account.positions : [];
  for (const p of accountPositions) {
    const rec = p as Record<string, unknown>;
    if (typeof rec.mint !== 'string') continue;
    const tokens = big(rec.token_amount);
    if (tokens > 0n) {
      heldTokens.set(rec.mint, tokens);
      heldCost.set(rec.mint, big(rec.cost_lamports));
    }
  }
  const marks = Array.isArray(msg.marks) ? msg.marks : [];
  for (const m of marks) {
    const rec = m as Record<string, unknown>;
    if (typeof rec.mint !== 'string') continue;
    const c = curveOf(rec.mint, slot);
    const p = spotPrice(rec.virtual_quote_reserves, rec.virtual_token_reserves);
    if (p > 0) c.price = p;
    c.reserveSol = num(rec.real_quote_reserves) / LAMPORTS;
  }
  const events = Array.isArray(msg.events) ? msg.events : [];
  for (const e of events) applyEvent(e as Record<string, unknown>, slot);
  // Prune dead curves occasionally so a long window stays light; held and
  // bought mints are always kept.
  if (curves.size > 6000) {
    for (const [mint, c] of curves) {
      if (curves.size <= 4500) break;
      if (positions.has(mint)) continue;
      if (c.complete || slot - c.createdSlot > P.maxAgeSlots + 4000) curves.delete(mint);
    }
  }
  let orders: Order[] = [];
  try {
    orders = decide(slot);
  } catch {
    orders = [];
  }
  process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
}
