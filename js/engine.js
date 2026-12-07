// Manufacturing math: material requirements, max runs, job cost, margins, sale likelihood, build plan.
//
// env (shared pricing context) = {
//   hubs, market: {hubId: {typeId: book}}, prices: {adjusted, reference},
//   history: {"region:type": summary | null}, costIndex, settings, stock
// }

/** Combined material multiplier from blueprint ME and facility/rig bonus. */
export const matMultiplier = (me, facilityBonusPct) => (1 - me / 100) * (1 - facilityBonusPct / 100);

/** CCP formula: max(runs, ceil(round(base × runs × multiplier, 2))). */
export function qtyFor(base, runs, mult) {
  if (runs <= 0) return 0;
  return Math.max(runs, Math.ceil(Math.round(base * runs * mult * 100) / 100));
}

/**
 * Largest number of runs the stock supports. Only SALVAGE inputs constrain runs;
 * other inputs (R.A.M., Miniature Electronics) are bought as needed.
 */
export function maxRuns(rig, stock, mult, cap = Infinity) {
  const salvage = rig.mats.filter((m) => m.s);
  if (!salvage.length) return 0;
  let hi = cap;
  for (const m of salvage) {
    const have = stock[m.t] || 0;
    if (have <= 0) return 0;
    hi = Math.min(hi, Math.floor(have / Math.max(m.q * mult, 1e-9)));
  }
  const ok = (r) => salvage.every((m) => qtyFor(m.q, r, mult) <= (stock[m.t] || 0));
  let lo = 0;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (ok(mid)) lo = mid; else hi = mid - 1;
  }
  return lo;
}

export const RIG_SIZES = ['Small', 'Medium', 'Large', 'Capital'];

/** Size filter: the list of sizes switched on. Missing/empty list = every size. */
export function sizeMatches(sizes, size) {
  return !Array.isArray(sizes) || !sizes.length || sizes.includes(size);
}

/** Convert the old single-choice setting ('all' | 'Capital' | '!Capital') to a list of sizes. */
export function migrateSize(old) {
  if (!old || old === 'all') return [...RIG_SIZES];
  if (old.startsWith('!')) return RIG_SIZES.filter((s) => s !== old.slice(1));
  return RIG_SIZES.includes(old) ? [old] : [...RIG_SIZES];
}

/** Build the list of craftable jobs (independent of each other) from the salvage stockpile. */
export function findJobs(data, stock, settings, blueprints) {
  const jobs = [];
  for (const rig of data.rigs) {
    if (settings.tech !== 'all' && String(rig.tech) !== String(settings.tech)) continue;
    if (!sizeMatches(settings.sizes, rig.size)) continue;
    const owned = blueprints ? blueprints[rig.bp] : null;
    if (settings.ownedOnly && blueprints && !owned) continue;
    const me = settings.useOwnedBp && owned ? owned.me : (rig.tech === 2 ? settings.meT2 : settings.meT1);
    const mult = matMultiplier(me, settings.structMatBonus);
    const runs = maxRuns(rig, stock, mult);
    if (runs < 1) continue;
    jobs.push({ rig, runs, me, mult, owned });
  }
  return jobs;
}

/** True when a price is implausibly far above a reference price (troll / stale listings). */
export const isOutlier = (price, ref, factor) => !!(factor > 0 && ref > 0 && price != null && price > ref * factor);

/** Value of a material you already hold, under the chosen valuation mode. */
function holdValue(book, mode, ref, factor) {
  if (mode === 'zero') return { v: 0, est: false };
  let r;
  if (!book) r = { v: ref || 0, est: true };
  else if (mode === 'buy') r = book.buy != null ? { v: book.buy, est: false } : { v: book.sell ?? ref ?? 0, est: true };
  else r = book.sell != null ? { v: book.sell, est: false } : { v: book.buy ?? ref ?? 0, est: true };
  if (isOutlier(r.v, ref, factor)) r = { v: ref, est: true };
  return r;
}

/** Cost to acquire a material at the hub (buying from sell orders). */
function acquireCost(book, ref, factor) {
  let r = book && book.sell != null ? { v: book.sell, est: false } : { v: ref || 0, est: true };
  if (isOutlier(r.v, ref, factor)) r = { v: ref, est: true };
  return r;
}

/** Summarise ESI market history rows (regional, daily) over the last `days` days. */
export function summarizeHistory(rows, days = 30) {
  const now = Date.now();
  const cut = now - days * 86_400_000;
  const cut7 = now - 7 * 86_400_000;
  let vol = 0, val = 0, vol7 = 0, traded = 0;
  for (const r of rows || []) {
    const t = Date.parse(`${r.date}T12:00:00Z`);
    if (t < cut) continue;
    vol += r.volume; val += r.average * r.volume; traded++;
    if (t >= cut7) vol7 += r.volume;
  }
  return {
    avgDaily: vol / days,
    avgDaily7: vol7 / 7,
    avgPrice: vol ? val / vol : null,
    daysTraded: traded,
    days,
  };
}

export const histKey = (hub, typeId) => `${hub.region}:${typeId}`;

/** Price one job at one hub for a given number of runs. */
export function priceJob(job, runs, hub, env) {
  const { market, prices, history, costIndex, settings, stock } = env;
  const books = market[hub.id] || {};
  const { adjusted = {}, reference = {} } = prices || {};
  const X = settings.outlierX;
  const { rig, mult } = job;
  let salvageCost = 0, inputCost = 0, buyCost = 0, eiv = 0, estimated = false;

  const mats = rig.mats.map((m) => {
    const total = qtyFor(m.q, runs, mult);
    eiv += m.q * runs * (adjusted[m.t] || 0);
    const hold = holdValue(books[m.t], settings.matValuation, reference[m.t], X);
    if (m.s) {
      if (hold.est) estimated = true;
      salvageCost += total * hold.v;
      return { t: m.t, s: true, base: m.q, total, fromStock: total, buy: 0, unit: hold.v, cost: total * hold.v, est: hold.est };
    }
    const have = Math.max(0, (stock && stock[m.t]) || 0);
    const fromStock = Math.min(have, total);
    const buy = total - fromStock;
    const acq = acquireCost(books[m.t], reference[m.t], X);
    if ((buy && acq.est) || (fromStock && hold.est)) estimated = true;
    const cost = fromStock * hold.v + buy * acq.v;
    inputCost += cost; buyCost += buy * acq.v;
    return { t: m.t, s: false, base: m.q, total, fromStock, buy, unit: acq.v, holdUnit: hold.v, cost, est: acq.est };
  });
  const matCost = salvageCost + inputCost;

  const jobRate = costIndex * (1 - settings.structCostBonus / 100) + settings.facilityTax / 100 + settings.scc / 100;
  const jobCost = eiv * jobRate;

  const book = books[rig.id];
  const hist = history ? history[histKey(hub, rig.id)] : undefined;  // undefined = not loaded, null = unavailable
  const price = book ? (settings.sellMode === 'buy' ? book.buy : book.sell) : null;
  const units = runs * rig.qty;
  const base = { runs, units, price, mats, matCost, salvageCost, inputCost, buyCost, jobCost, eiv, estimated, book, hist };
  if (price == null) return { ...base, noMarket: true };

  const feeRate = (settings.salesTax + (settings.sellMode === 'sell' ? settings.brokerFee : 0)) / 100;
  const gross = units * price;
  const fees = gross * feeRate;
  const profit = gross - fees - matCost - jobCost;

  const ref = reference[rig.id] || null;
  const outlier = isOutlier(price, ref, X) || isOutlier(price, hist?.avgPrice, X);

  // Sale likelihood: can the region absorb this many units in the sell window at our share of trade?
  let sellable = Infinity, likelihood = null, daysToSell = null;
  if (settings.liquidityCheck && hist) {
    const share = Math.max(0.01, settings.marketShare / 100);
    sellable = hist.avgDaily * share * settings.sellWindow;
    likelihood = units > 0 ? Math.min(1, sellable / units) : 0;
    daysToSell = hist.avgDaily > 0 ? units / (hist.avgDaily * share) : Infinity;
  }
  const sellableRuns = Number.isFinite(sellable) ? Math.floor(sellable / rig.qty) : Infinity;

  return {
    ...base, gross, fees, profit, noMarket: false,
    perRun: profit / runs, margin: gross > 0 ? profit / gross : 0,
    roi: matCost + jobCost > 0 ? profit / (matCost + jobCost) : null,
    ref, outlier, sellable, sellableRuns, likelihood, daysToSell,
    liqKnown: !settings.liquidityCheck || hist !== undefined,
  };
}

/** A hub result that can be trusted for ranking / planning. */
export const usable = (r) => !!r && !r.noMarket && !r.outlier;

/** Price every job at every hub; attach `hubs`, per-hub recommended runs (`rec`) and `best`. */
export function priceAll(jobs, env) {
  for (const job of jobs) {
    job.hubs = {};
    job.best = null;
    for (const hub of env.hubs) {
      const r = priceJob(job, job.runs, hub, env);
      // Recommended build at this hub = runs you can realistically sell.
      if (!r.noMarket) {
        const recRuns = Math.min(job.runs, r.sellableRuns);
        r.rec = recRuns >= 1 ? (recRuns === job.runs ? r : priceJob(job, recRuns, hub, env)) : null;
      }
      job.hubs[hub.id] = r;
      const score = (x) => (usable(x) && x.rec ? x.rec.profit : -Infinity);
      if (score(r) > -Infinity && (!job.best || score(r) > score(job.hubs[job.best]))) job.best = hub.id;
    }
  }
  return jobs;
}

/**
 * Live view of one job from a saved plan.
 *   sj   = saved job { rigId, runs, mult, hubId, mats:[{t,s,fromStock}], built, sold }
 *   hubs = hubs it may sell at: every active hub for a "best hub" plan, else just the saved hub
 * Costs are repriced live until the job is ticked as built (then the costs recorded at that
 * moment are used); the sale price is live until the job is ticked as sold.
 */
export function liveSavedJob(sj, rig, hubs, env) {
  const { settings } = env;
  const feeRate = (settings.salesTax + (settings.sellMode === 'sell' ? settings.brokerFee : 0)) / 100;
  const units = sj.runs * rig.qty;
  // Non-salvage inputs: keep the saved from-stock / to-buy split.
  const stock = {};
  for (const m of sj.mats || []) if (!m.s) stock[m.t] = m.fromStock;
  const e = { ...env, stock };
  const job = { rig, mult: sj.mult };

  const withLocks = (r, hubId) => {
    const costs = sj.built
      ? { salvageCost: sj.built.salvageCost, inputCost: sj.built.inputCost, jobCost: sj.built.jobCost }
      : { salvageCost: r?.salvageCost ?? sj.salvageCost, inputCost: r?.inputCost ?? sj.inputCost, jobCost: r?.jobCost ?? sj.jobCost };
    const cost = costs.salvageCost + costs.inputCost + costs.jobCost;
    if (sj.sold) {
      const gross = units * sj.sold.price;
      const fees = gross * feeRate;
      const profit = gross - fees - cost;
      return { hubId: sj.sold.hub, price: sj.sold.price, gross, fees, ...costs, cost, profit, margin: gross ? profit / gross : 0, locked: 'sold', noMarket: false };
    }
    if (!r || r.noMarket) return { hubId, ...costs, cost, noMarket: true, hist: r?.hist };
    const profit = r.gross - r.fees - cost;
    return {
      hubId, price: r.price, gross: r.gross, fees: r.fees, ...costs, cost, profit, margin: r.gross ? profit / r.gross : 0,
      likelihood: r.likelihood, daysToSell: r.daysToSell, hist: r.hist, outlier: r.outlier, noMarket: false,
      locked: sj.built ? 'built' : null,
    };
  };

  if (sj.sold) return { ...withLocks(null, sj.sold.hub), moved: sj.sold.hub !== sj.hubId };

  let best = null, fallback = null;
  for (const hub of hubs) {
    const r = withLocks(priceJob(job, sj.runs, hub, e), hub.id);
    if (hub.id === sj.hubId) fallback = r;
    if (r.noMarket || r.outlier) continue;
    // Rank by what you can expect to bank: proceeds the market can absorb, minus costs.
    const score = (r.gross - r.fees) * Math.min(1, r.likelihood ?? 1) - r.cost;
    if (!best || score > best.score) best = { ...r, score };
  }
  const out = best || fallback || withLocks(null, sj.hubId);
  return { ...out, moved: out.hubId !== sj.hubId };
}

/**
 * Appraise a finished rig you already hold: price it at each hub, pick where to sell,
 * and compare with selling in Jita.
 *   holding = { t, qty }, hubs = hubs to consider, jita = the Jita hub (always used for the delta)
 */
export function appraiseHolding(holding, hubs, jita, env) {
  const { market, prices, history, settings } = env;
  const reference = prices?.reference || {};
  const X = settings.outlierX;
  const feeRate = (settings.salesTax + (settings.sellMode === 'sell' ? settings.brokerFee : 0)) / 100;
  const share = Math.max(0.01, settings.marketShare / 100);

  const at = (hub) => {
    const book = (market[hub.id] || {})[holding.t];
    const hist = history ? history[histKey(hub, holding.t)] : undefined;
    const price = book ? (settings.sellMode === 'buy' ? book.buy : book.sell) : null;
    if (price == null) return { hub: hub.id, noMarket: true, book, hist };
    const net = price * (1 - feeRate);
    const outlier = isOutlier(price, reference[holding.t], X) || isOutlier(price, hist?.avgPrice, X);
    let sellable = Infinity, likelihood = null, daysToSell = null;
    if (settings.liquidityCheck && hist) {
      sellable = hist.avgDaily * share * settings.sellWindow;
      likelihood = Math.min(1, sellable / holding.qty);
      daysToSell = hist.avgDaily > 0 ? holding.qty / (hist.avgDaily * share) : Infinity;
    }
    // Expected proceeds: only the units the market can absorb in the sell window count.
    const expected = net * Math.min(holding.qty, sellable);
    return { hub: hub.id, price, net, total: net * holding.qty, expected, outlier, book, hist, sellable, likelihood, daysToSell, noMarket: false };
  };

  const perHub = {};
  let rec = null;
  for (const hub of hubs) {
    const r = at(hub);
    perHub[hub.id] = r;
    if (!usable(r)) continue;
    if (!rec || r.expected > rec.expected || (r.expected === rec.expected && r.net > rec.net)) rec = r;
  }
  const j = perHub[jita.id] || at(jita);
  const jitaOk = usable(j);
  const delta = rec && jitaOk ? {
    unit: rec.price - j.price,
    pct: (rec.price - j.price) / j.price,
    total: (rec.net - j.net) * holding.qty,
  } : null;
  return { perHub, rec, jita: j, jitaOk, delta, ref: reference[holding.t] || null };
}

/**
 * Greedy build plan. Salvage is shared between rigs, so allocate it to the most profitable
 * rig per run first. Runs are capped at what the market can absorb in the sell window.
 * Non-salvage inputs come from stock first; any shortfall goes on the shopping list.
 */
export function buildPlan(jobs, env, planHub) {
  const remaining = { ...env.stock };
  const hubById = Object.fromEntries(env.hubs.map((h) => [h.id, h]));
  const hubFor = (j) => (planHub === 'best' ? j.best : planHub);
  const ranked = jobs
    .filter((j) => {
      const r = j.hubs[hubFor(j)];
      return hubFor(j) && usable(r) && r.perRun > 0 && r.sellableRuns >= 1;
    })
    .sort((a, b) => b.hubs[hubFor(b)].perRun - a.hubs[hubFor(a)].perRun);

  const plan = [];
  const shopping = {};   // typeId → {qty, cost, hubs:Set}
  for (const j of ranked) {
    const salvageRuns = maxRuns(j.rig, remaining, j.mult);
    if (salvageRuns < 1) continue;
    // The job board picked its best hub for the maximum run count. The plan may allocate fewer
    // runs (salvage is shared), so with "best hub" re-pick the hub for the runs actually built.
    const candidates = planHub === 'best'
      ? Object.keys(j.hubs).filter((id) => { const r = j.hubs[id]; return hubById[id] && usable(r) && r.perRun > 0 && r.sellableRuns >= 1; })
      : [planHub];
    let pick = null;
    for (const id of candidates) {
      const cap = j.hubs[id].sellableRuns;
      const runs = Math.min(salvageRuns, cap);
      if (runs < 1) continue;
      const r = priceJob(j, runs, hubById[id], { ...env, stock: remaining });
      if (r.noMarket || r.profit <= 0) continue;
      if (!pick || r.profit > pick.res.profit) pick = { hubId: id, res: r, cap, runs };
    }
    if (!pick) continue;
    const { hubId, res, cap, runs } = pick;
    for (const m of res.mats) {
      remaining[m.t] = (remaining[m.t] || 0) - m.fromStock;
      if (m.buy > 0) {
        const s = shopping[m.t] ||= { qty: 0, cost: 0, hubs: new Set() };
        s.qty += m.buy; s.cost += m.buy * m.unit; s.hubs.add(hubId);
      }
    }
    plan.push({ job: j, hubId, res, salvageRuns, capped: runs < salvageRuns && runs === cap });
  }
  return { plan, remaining, shopping };
}
