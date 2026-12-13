import { HUBS, DEFAULT_SETTINGS, CALLBACK_URL, SCOPES, SUPPORT } from './config.js';
import * as auth from './auth.js';
import * as esi from './esi.js';
import { findJobs, priceAll, buildPlan, isOutlier, usable, summarizeHistory, histKey, appraiseHolding, sizeMatches, migrateSize, RIG_SIZES, liveSavedJob } from './engine.js';

// ── helpers ─────────────────────────────────────────────────────────────────
const $ = (s, r = document) => r.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const icon = (id, size = 32) => `https://images.evetech.net/types/${id}/icon?size=${size}`;
const portrait = (id) => `https://images.evetech.net/characters/${id}/portrait?size=64`;
const num = (v) => (v == null ? '—' : Math.round(v).toLocaleString('en-US'));
const pct = (v) => (v == null || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(1)}%`);
const iskFull = (v) => (v == null ? '—' : v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
function isk(v) {
  if (v == null || !Number.isFinite(v)) return '—';
  const a = Math.abs(v), s = v < 0 ? '−' : '';
  if (a >= 1e12) return `${s}${(a / 1e12).toFixed(2)}T`;
  if (a >= 1e9) return `${s}${(a / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `${s}${(a / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `${s}${(a / 1e3).toFixed(1)}K`;
  return `${s}${a.toFixed(0)}`;
}
// Anonymous usage counts via GoatCounter (no cookies). Does nothing if the
// script is blocked, and GoatCounter itself ignores localhost.
function track(name, tries = 0) {
  const gc = window.goatcounter;
  if (gc && typeof gc.count === 'function') {
    try { gc.count({ path: name, title: name, event: true }); } catch { /* ignore */ }
    return;
  }
  if (tries < 10) setTimeout(() => track(name, tries + 1), 500);
}
const sign = (v) => (v == null ? '' : v >= 0 ? 'pos' : 'neg');
const MARKET_TTL = 5 * 60_000;
const store = {
  get(k, d) { try { const v = localStorage.getItem(`rigforge.${k}`); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(`rigforge.${k}`, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

// ── state ───────────────────────────────────────────────────────────────────
const state = {
  data: null,
  matNames: new Map(),       // lower-case name → typeId
  source: store.get('source', null),   // esi | paste | demo
  session: null,
  locations: [],             // [{id, name, mats:{}, units}]
  location: store.get('location', null),
  syncedAt: null,
  stock: {},
  blueprints: null,          // {bpTypeId: {me, te, bpo, runs}}
  pasteText: store.get('paste', ''),
  pasteReport: null,
  settings: { ...DEFAULT_SETTINGS, ...store.get('settings', {}) },
  market: {}, marketTs: {},
  prices: null, pricesTs: 0,   // { adjusted, reference } from /markets/prices
  history: {},                 // "region:type" → 30-day summary | null (unavailable)
  holdings: [],                // finished rigs held: [{t, qty, locId, locName}]
  appraisals: [],              // [{h, rig, a}] – sell-desk pricing for holdings
  planSnapshot: store.get('planSnapshot', {}),   // rigId → {hub, price, ts} saved with the build plan
  savedPlans: store.get('savedPlans', []),       // full saved build plans (newest first), with built/sold ticks
  savedLive: {},                                 // planId → [live result per job]
  selectedPlan: null,
  rigById: new Map(), rigNames: new Map(),
  system: null, systemFor: null, liveIndex: null,
  jobs: [], plans: {},
  view: 'jobs',
  sort: { key: 'best', dir: -1 },
  sellSort: { key: 'value', dir: -1 },
  open: new Set(), detailHub: {},
  busy: null,
};
const S = state.settings;
// One-time migration: the old single-choice size dropdown ('all' | 'Capital' | '!Capital') → list of sizes.
if ('size' in S) {
  if (!store.get('settings', {}).sizes) S.sizes = migrateSize(S.size);
  delete S.size;
  store.set('settings', S);
}
if (!Array.isArray(S.sizes) || !S.sizes.length) S.sizes = [...RIG_SIZES];
const activeHubs = () => HUBS.filter((h) => S.hubs.includes(h.id));
/** Hubs priced on the Sell desk: the active ones, plus Jita for the reference delta. */
const sellHubs = () => HUBS.filter((h) => S.hubs.includes(h.id) || h.id === 'jita');
const refHub = () => activeHubs().find((h) => h.id === 'jita') || activeHubs()[0] || HUBS[0];
const costIndex = () => (S.costIndexOverride !== '' && S.costIndexOverride != null && !Number.isNaN(parseFloat(S.costIndexOverride))
  ? parseFloat(S.costIndexOverride) / 100 : (state.liveIndex ?? 0));
const matName = (id) => state.data.materials[id]?.name || `Type ${id}`;
const isSalvage = (id) => !!state.data.materials[id]?.salvage;
const env = () => ({
  hubs: activeHubs(), market: state.market, prices: state.prices || { adjusted: {}, reference: {} },
  history: state.history, costIndex: costIndex(), settings: S, stock: state.stock,
});

// History changes once a day (at downtime), so it is kept in localStorage until ESI's Expires time.
const historyCache = {
  load() {
    const raw = store.get('history', {});
    const now = Date.now();
    for (const [k, v] of Object.entries(raw)) if (v.exp > now) state.history[k] = v.sum;
  },
  save(k, sum, exp) {
    const raw = store.get('history', {});
    const now = Date.now();
    for (const key of Object.keys(raw)) if (raw[key].exp <= now) delete raw[key];
    raw[k] = { sum, exp };
    store.set('history', raw);
  },
};

// ── UI feedback ─────────────────────────────────────────────────────────────
function toast(msg, err = false) {
  const el = document.createElement('div');
  el.className = `toast${err ? ' err' : ''}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), err ? 7000 : 3500);
}
function setProgress(done, total, label) {
  const p = $('#progress');
  if (total == null) { p.hidden = true; return; }
  p.hidden = false;
  p.querySelector('i').style.width = total ? `${(done / total) * 100}%` : '100%';
  p.querySelector('span').textContent = total ? `${label} · ${done}/${total}` : label;
}

// ── stockpile sources ───────────────────────────────────────────────────────
async function loadCharacter() {
  state.session = auth.getSession();
  if (!state.session) return;
  state.busy = 'Downloading hangar manifest';
  setProgress(0, 0, 'Downloading hangar manifest');
  renderAll();
  try {
    const token = await auth.getToken();
    const id = state.session.characterId;
    const [assets, bps] = await Promise.all([
      esi.getAssets(id, token),
      esi.getBlueprints(id, token).catch(() => null),
    ]);

    // Resolve every item to its root location (station / structure / space), through containers & ships.
    const byItem = new Map(assets.map((a) => [a.item_id, a]));
    const rootOf = (a) => { let cur = a; for (let i = 0; i < 25 && byItem.has(cur.location_id); i++) cur = byItem.get(cur.location_id); return cur.location_id; };
    const locs = new Map();
    const rigHold = new Map();   // "loc:type" → {t, qty, locId}
    for (const a of assets) {
      if (state.rigById.has(a.type_id)) {
        // Rigs fitted to a ship (RigSlot0-2) can't be sold. Everything else (hangar, containers, cargo) can.
        if (/^RigSlot/i.test(a.location_flag || '')) continue;
        const root = rootOf(a);
        const k = `${root}:${a.type_id}`;
        if (!rigHold.has(k)) rigHold.set(k, { t: a.type_id, qty: 0, locId: root });
        rigHold.get(k).qty += a.quantity;
        continue;
      }
      if (!state.data.materials[a.type_id]) continue;
      const root = rootOf(a);
      if (!locs.has(root)) locs.set(root, { id: root, name: null, mats: {}, units: 0 });
      const L = locs.get(root);
      L.mats[a.type_id] = (L.mats[a.type_id] || 0) + a.quantity;
      L.units += a.quantity;
    }

    // Names (for salvage locations and rig locations)
    const ids = [...new Set([...locs.keys(), ...[...rigHold.values()].map((h) => h.locId)])];
    const npc = ids.filter((i) => (i >= 60_000_000 && i < 64_000_000) || (i >= 30_000_000 && i < 33_000_000));
    const names = npc.length ? await esi.getNames(npc) : {};
    const locName = {};
    await Promise.all(ids.map(async (i) => {
      if (names[i]) locName[i] = i < 60_000_000 ? `In space · ${names[i]}` : names[i];
      else if (i > 1e12) locName[i] = (await esi.getStructureName(i, token)) || `Structure ${i}`;
      else if (i === 2004) locName[i] = 'Asset Safety';
      else locName[i] = `Location ${i}`;
    }));
    for (const L of locs.values()) L.name = locName[L.id];
    state.holdings = [...rigHold.values()].map((h) => ({ ...h, locName: locName[h.locId] }));
    state.locations = [...locs.values()].sort((a, b) => b.units - a.units);
    if (!state.locations.some((l) => String(l.id) === String(state.location)) && state.location !== 'all') {
      state.location = state.locations[0]?.id ?? 'all';
    }

    // Blueprints: best ME per blueprint type
    if (bps) {
      state.blueprints = {};
      for (const b of bps) {
        const cur = state.blueprints[b.type_id] || { me: -1, te: 0, bpo: false, runs: 0, count: 0 };
        if (b.material_efficiency > cur.me) { cur.me = b.material_efficiency; cur.te = b.time_efficiency; }
        if (b.quantity === -1) cur.bpo = true; else cur.runs += Math.max(0, b.runs);
        cur.count++;
        state.blueprints[b.type_id] = cur;
      }
    } else state.blueprints = null;

    state.syncedAt = new Date();
    applyLocation();
  } catch (e) {
    console.error(e);
    toast(`Hangar sync failed: ${e.message}`, true);
    state.session = auth.getSession();
  } finally {
    state.busy = null;
    setProgress();
    renderAll();
  }
}

function applyLocation() {
  if (state.location === 'all') {
    const all = {};
    for (const L of state.locations) for (const [t, q] of Object.entries(L.mats)) all[t] = (all[t] || 0) + q;
    state.stock = all;
  } else {
    const L = state.locations.find((l) => String(l.id) === String(state.location));
    state.stock = L ? { ...L.mats } : {};
  }
  recompute();
}

function parseQty(s) {
  const d = String(s || '').replace(/[^\d]/g, '');
  return d ? parseInt(d, 10) : NaN;
}
function parsePaste(text) {
  const stock = {}, rigs = {}, unknown = [];
  let recognised = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let name = null, qty = NaN;
    if (line.includes('\t')) {
      const parts = line.split('\t').map((p) => p.trim());
      name = parts[0];
      qty = parseQty(parts[1]);
      if (Number.isNaN(qty) && /^[\d,.'  ]+$/.test(parts[0])) { qty = parseQty(parts[0]); name = parts[1]; }
    } else {
      let m;
      if ((m = line.match(/^(.+?)\s+x\s?([\d,.'  ]+)$/i))) { name = m[1]; qty = parseQty(m[2]); }
      else if ((m = line.match(/^([\d,.'  ]+)\s*x?\s+(.+)$/i))) { name = m[2]; qty = parseQty(m[1]); }
      else if ((m = line.match(/^(.+?)\s+([\d,.'  ]+)$/))) { name = m[1]; qty = parseQty(m[2]); }
      else name = line;
    }
    if (Number.isNaN(qty)) qty = 1;
    const key = String(name).trim().toLowerCase().replace(/\s+/g, ' ');
    const id = state.matNames.get(key);
    const rigId = state.rigNames.get(key);
    if (id) { stock[id] = (stock[id] || 0) + qty; recognised++; }
    else if (rigId) { rigs[rigId] = (rigs[rigId] || 0) + qty; recognised++; }
    else unknown.push(name);
  }
  return { stock, rigs, recognised, unknown };
}

function demoRigs() {
  // a handful of finished rigs sitting in the hangar
  const pick = ['Small Remote Repair Augmentor II', 'Medium Trimark Armor Pump I', 'Small Salvage Tackle II',
    'Large Core Defense Field Extender I', 'Medium Core Defense Field Extender I', 'Small Polycarbon Engine Housing I',
    'Medium Auxiliary Nano Pump I', 'Small Anti-Kinetic Screen Reinforcer I', 'Large Trimark Armor Pump I', 'Small Targeting System Subcontroller II'];
  const qty = [6, 14, 4, 3, 20, 35, 8, 12, 2, 5];
  return pick.map((n, i) => ({ t: state.rigNames.get(n.toLowerCase()), qty: qty[i], locId: 'demo', locName: 'Demo hangar' })).filter((h) => h.t);
}

function demoStock() {
  // deterministic pseudo-random salvage haul
  let seed = 1337;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const stock = {};
  for (const [id, m] of Object.entries(state.data.materials)) {
    const t = +id;
    if (m.group === 'Salvaged Materials') {
      const t2 = t >= 25608;
      if (rnd() < (t2 ? 0.75 : 0.92)) stock[t] = Math.round(t2 ? 4 + rnd() * 55 : 30 + rnd() * 520);
    } else if (m.name.startsWith('R.A.M.')) {
      if (rnd() < 0.6) stock[t] = Math.round(3 + rnd() * 20);   // partial – the rest is bought
    }
  }
  return stock;
}

function useSource(src) {
  state.source = src;
  store.set('source', src);
  state.stock = {};
  state.holdings = [];
  state.jobs = []; state.plans = {};
  if (src === 'esi') {
    if (auth.getSession()) loadCharacter(); else renderAll();
  } else if (src === 'paste') {
    if (state.pasteText.trim()) analysePaste(); else renderAll();
  } else if (src === 'demo') {
    state.stock = demoStock();
    state.holdings = demoRigs();
    recompute();
  }
}
function analysePaste() {
  const r = parsePaste(state.pasteText);
  state.pasteReport = r;
  state.stock = r.stock;
  state.holdings = Object.entries(r.rigs).map(([t, qty]) => ({ t: +t, qty, locId: 'paste', locName: 'Pasted list' }));
  store.set('paste', state.pasteText);
  recompute();
}

// ── market & industry data ──────────────────────────────────────────────────
async function ensureIndustry() {
  if (!state.prices || Date.now() - state.pricesTs > 3_600_000) {
    state.prices = await esi.getGlobalPrices();
    state.pricesTs = Date.now();
  }
  const sys = (S.system || '').trim();
  if (state.systemFor !== sys) {
    state.systemFor = sys;
    state.system = null; state.liveIndex = null;
    if (sys) {
      const found = await esi.resolveSystem(sys).catch(() => null);
      if (found) {
        state.system = found;
        state.liveIndex = await esi.getManufacturingIndex(found.id).catch(() => null);
      } else toast(`Solar system "${sys}" not found – cost index set to 0%.`, true);
    }
  }
}

const inflight = new Map();
async function ensureMarket(typeIds, gen, hubs = activeHubs()) {
  const now = Date.now();
  const tasks = [];
  for (const hub of hubs) {
    state.market[hub.id] ||= {};
    state.marketTs[hub.id] ||= {};
    for (const t of typeIds) {
      if (t in state.market[hub.id] && now - state.marketTs[hub.id][t] < MARKET_TTL) continue;
      tasks.push([hub, t]);
    }
  }
  if (!tasks.length) return;
  let done = 0, failed = 0;
  setProgress(0, tasks.length, 'Scanning hub order books');
  await Promise.all(tasks.map(async ([hub, t]) => {
    const key = `${hub.id}:${t}`;
    if (!inflight.has(key)) {
      inflight.set(key, esi.getHubBook(hub, t)
        .then((b) => { state.market[hub.id][t] = b; state.marketTs[hub.id][t] = Date.now(); })
        .catch(() => { failed++; state.market[hub.id][t] = null; state.marketTs[hub.id][t] = Date.now() - MARKET_TTL + 30_000; })
        .finally(() => inflight.delete(key)));
    }
    await inflight.get(key);
    done++;
    if (gen === recomputeGen) setProgress(done, tasks.length, 'Scanning hub order books');
  }));
  if (failed) toast(`${failed} market lookups failed – they will be retried on the next refresh.`, true);
}

/** Fetch 30-day regional sales history for every profitable (hub, rig) job and every rig held. */
async function ensureHistory(gen) {
  if (!S.liquidityCheck) return;
  const tasks = [];
  const seen = new Set();
  const want = (hub, t) => {
    const k = histKey(hub, t);
    if (k in state.history || seen.has(k)) return;
    seen.add(k);
    tasks.push([hub, t, k]);
  };
  for (const j of state.jobs) {
    for (const hub of activeHubs()) {
      const r = j.hubs?.[hub.id];
      if (r && !r.noMarket && r.perRun > 0) want(hub, j.rig.id);
    }
  }
  for (const { p, sj } of openSavedJobs()) {
    for (const hub of savedHubsFor(p)) if ((state.market[hub.id] || {})[sj.rigId]) want(hub, sj.rigId);
  }
  for (const h of state.holdings) {
    for (const hub of sellHubs()) {
      if ((state.market[hub.id] || {})[h.t]) want(hub, h.t);
    }
  }
  if (!tasks.length) return;
  let done = 0, failed = 0;
  setProgress(0, tasks.length, 'Checking sales history');
  await Promise.all(tasks.map(async ([hub, t, k]) => {
    if (!inflight.has(k)) {
      inflight.set(k, esi.getHistory(hub.region, t)
        .then(({ rows, expires }) => { const sum = summarizeHistory(rows, 30); state.history[k] = sum; historyCache.save(k, sum, expires); })
        .catch(() => { failed++; state.history[k] = null; })
        .finally(() => inflight.delete(k)));
    }
    await inflight.get(k);
    done++;
    if (gen === recomputeGen) setProgress(done, tasks.length, 'Checking sales history');
  }));
  if (failed) toast(`${failed} sales-history lookups failed – those jobs are shown as unverified.`, true);
}

// ── main pipeline ───────────────────────────────────────────────────────────
let recomputeGen = 0;
async function recompute() {
  const gen = ++recomputeGen;
  const jobs = findJobs(state.data, state.stock, S, state.blueprints);
  state.jobs = jobs;
  renderAll();
  if (!Object.keys(state.stock).length && !state.holdings.length && !openSavedJobs().length) { state.plans = {}; state.appraisals = []; renderAll(); return; }

  try {
    setProgress(0, 0, 'Syncing industry indices');
    await ensureIndustry();
    const types = new Set(Object.keys(state.stock).map(Number));
    for (const j of jobs) { types.add(j.rig.id); for (const m of j.rig.mats) types.add(m.t); }
    await ensureMarket([...types], gen);
    // Finished rigs in the hangar: price at every hub, plus Jita for the delta even if Jita is switched off.
    if (state.holdings.length) await ensureMarket([...new Set(state.holdings.map((h) => h.t))], gen, sellHubs());
    // Saved plans: their rigs and inputs at every hub they may sell at.
    for (const [hubs, types] of savedPlanNeeds()) await ensureMarket(types, gen, hubs);
  } catch (e) {
    console.error(e);
    toast(`Market data error: ${e.message}`, true);
  }
  if (gen !== recomputeGen) return;
  await refreshPricing(gen);
}

/** Price everything, pull sales history for anything newly profitable, then price again. */
async function refreshPricing(gen = recomputeGen) {
  reprice();
  try { await ensureHistory(gen); } catch (e) { console.error(e); }
  if (gen !== recomputeGen) return;
  setProgress();
  reprice();
}

function reprice() {
  const e = env();
  priceAll(state.jobs, e);
  state.plans = {};
  for (const key of ['best', ...e.hubs.map((h) => h.id)]) state.plans[key] = buildPlan(state.jobs, e, key);
  const jita = HUBS.find((h) => h.id === 'jita');
  state.appraisals = state.holdings.map((h) => ({ h, rig: state.rigById.get(h.t), a: appraiseHolding(h, e.hubs, jita, e) }));
  state.savedLive = {};
  for (const p of state.savedPlans) {
    state.savedLive[p.id] = p.jobs.map((sj) => {
      const rig = state.rigById.get(sj.rigId);
      return rig ? liveSavedJob(sj, rig, savedHubsFor(p), e) : null;
    });
  }
  renderAll();
}

// ── rendering ───────────────────────────────────────────────────────────────
function renderAll() {
  renderPilot(); renderSource(); renderStock(); renderSettings(); renderSupport(); renderKpis(); renderToolbar(); renderView();
  $('#data-stamp').textContent = state.data ? `SDE ${state.data.generated.slice(0, 10)} · ${state.data.rigs.length} rig blueprints` : '';
}

function renderPilot() {
  const s = auth.getSession();
  $('#pilot').innerHTML = s
    ? `<div class="pilot-card"><img src="${portrait(s.characterId)}" alt=""><div><div class="pilot-name">${esc(s.characterName)}</div><div class="pilot-sub">ESI link active</div></div></div>
       <button class="btn ghost sm" data-action="logout">Disconnect</button>`
    : `<button class="sso-btn" data-action="login"><span class="eve">EVE</span>Log in with EVE Online</button>`;
}

function renderSource() {
  const tab = (id, label) => `<button class="${state.source === id ? 'on' : ''}" data-action="source" data-value="${id}">${label}</button>`;
  let body = '';
  if (state.source === 'esi') {
    const s = auth.getSession();
    if (!s) {
      body = `<div class="stack">
        <p class="hint">Link a character through <b>EVE SSO</b> to read its hangars directly. Only read-only scopes are requested: assets, blueprints and structure names.</p>
        <button class="sso-btn" data-action="login"><span class="eve">EVE</span>Log in with EVE Online</button>
      </div>`;
    } else {
      const opts = [`<option value="all"${state.location === 'all' ? ' selected' : ''}>All locations (combined)</option>`]
        .concat(state.locations.map((l) => `<option value="${l.id}"${String(l.id) === String(state.location) ? ' selected' : ''}>${esc(l.name)} · ${num(l.units)} u</option>`));
      body = `<div class="stack">
        <label class="field"><span>Hangar location</span><select class="input" id="location">${opts.join('')}</select></label>
        <div class="row"><button class="btn sm" data-action="resync" ${state.busy ? 'disabled' : ''}>⟳ Resync hangar</button>
        <span class="sync-line">${state.busy ? esc(state.busy) + '…' : state.syncedAt ? `synced ${state.syncedAt.toLocaleTimeString()}` : ''}</span></div>
        ${state.blueprints ? `<span class="sync-line">${Object.keys(state.blueprints).length} blueprint types on character</span>` : ''}
      </div>`;
    }
  } else if (state.source === 'paste') {
    const r = state.pasteReport;
    body = `<div class="stack">
      <p class="hint">In game: open your hangar in <b>list view</b>, select all (<b>Ctrl+A</b>), copy (<b>Ctrl+C</b>) and paste below. Multibuy-style lines like <b>Armor Plates x120</b> also work.</p>
      <textarea class="input" id="paste" spellcheck="false" placeholder="Armor Plates&#9;1,240&#9;Salvaged Materials&#10;Fried Interface Circuit&#9;860">${esc(state.pasteText)}</textarea>
      <div class="row"><button class="btn primary sm" data-action="analyse">Analyse stockpile</button>
      ${r ? `<span class="sync-line">${r.recognised} lines matched · ${r.unknown.length} ignored</span>` : ''}</div>
    </div>`;
  } else if (state.source === 'demo') {
    body = `<div class="stack"><p class="hint">A simulated salvage haul (T1 and T2 salvage plus R.A.M.). Use it to explore the console without linking a character. Market prices are still live.</p>
      <button class="btn gold sm" data-action="source" data-value="demo">Regenerate demo haul</button></div>`;
  } else {
    body = `<p class="hint">Choose where your stockpile comes from.</p>`;
  }
  $('#source-panel').innerHTML = `
    <div class="panel-head"><h2>Stockpile source</h2></div>
    <div class="source-tabs">${tab('esi', 'ESI link')}${tab('paste', 'Paste')}${tab('demo', 'Demo')}</div>
    <div class="panel-body">${body}</div>`;
}

function renderStock() {
  const entries = Object.entries(state.stock).filter(([, q]) => q > 0);
  const hub = refHub();
  const books = state.market[hub.id] || {};
  const groups = { 'T1 Salvage': [], 'T2 Salvage': [], 'Components': [] };
  let total = 0, units = 0;
  for (const [id, q] of entries) {
    const m = state.data.materials[id];
    const b = books[id];
    let unit = b ? (S.matValuation === 'buy' ? b.buy : b.sell) ?? b.sell ?? b.buy ?? 0 : 0;
    const ref = state.prices?.reference?.[id];
    if (isOutlier(unit, ref, S.outlierX)) unit = ref;
    total += unit * q; units += q;
    const g = m.group !== 'Salvaged Materials' ? 'Components' : (+id >= 25608 ? 'T2 Salvage' : 'T1 Salvage');
    groups[g].push({ id, m, q, unit });
  }
  const list = Object.entries(groups).filter(([, v]) => v.length).map(([g, v]) => `
    <div class="mat-group-title">${g}</div>
    ${v.sort((a, b) => a.m.name.localeCompare(b.m.name)).map((x) => `
      <div class="mat"><img src="${icon(x.id)}" alt="" loading="lazy">
        <div style="min-width:0"><div class="nm">${esc(x.m.name)}</div><div class="val">${x.unit ? isk(x.unit * x.q) + ' ISK' : '—'}</div></div>
        <div class="q">${num(x.q)}</div></div>`).join('')}`).join('');
  $('#stock-panel').innerHTML = `
    <div class="panel-head"><h2>Rig materials</h2><span class="meta">${entries.length} types</span></div>
    ${entries.length ? `<div class="panel-body tight mat-list">${list}</div>
      <div class="stock-total"><span>Value @ ${esc(hub.name)} ${S.matValuation === 'buy' ? 'buy' : 'sell'}</span><b>${isk(total)} ISK</b></div>`
      : `<div class="panel-body"><p class="hint">No rig manufacturing materials detected yet.</p></div>`}`;
}

function renderSettings() {
  const sel = (key, opts) => `<select class="input" data-setting="${key}">${opts.map(([v, l]) => `<option value="${v}"${String(S[key]) === String(v) ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
  const numIn = (key, step = 0.1, suffix = '%') => `<div class="suffix" data-suffix="${suffix}"><input class="input" type="number" step="${step}" data-setting="${key}" value="${esc(S[key])}"></div>`;
  const chk = (key, label) => `<label class="check"><input type="checkbox" data-setting="${key}"${S[key] ? ' checked' : ''}>${label}</label>`;
  const open = store.get('openGroups', ['market']);
  const grp = (id, title, inner) => `<details class="group" data-group="${id}"${open.includes(id) ? ' open' : ''}><summary>${title}</summary>${inner}</details>`;
  const idx = state.liveIndex != null ? `${(state.liveIndex * 100).toFixed(2)}%` : '—';
  $('#settings-panel').innerHTML = `
    <div class="panel-head"><h2>Parameters</h2></div>
    ${grp('market', 'Market', `<div class="fields">
      <label class="field full"><span>Value hangar materials at</span>${sel('matValuation', [['sell', 'Hub sell price (replacement)'], ['buy', 'Hub buy price (opportunity)'], ['zero', 'Zero (free salvage)']])}</label>
      <label class="field full"><span>Sell finished rigs via</span>${sel('sellMode', [['sell', 'Sell orders (list at lowest sell)'], ['buy', 'Instant sell to buy orders']])}</label>
      <label class="field"><span>Sales tax</span>${numIn('salesTax', 0.001)}</label>
      <label class="field"><span>Broker fee</span>${numIn('brokerFee', 0.01)}</label>
      <label class="field"><span>Outlier guard</span>${numIn('outlierX', 0.5, '×')}</label>
      <p class="hint" style="align-self:end;margin:0 0 6px">Ignore prices above this multiple of the global or 30-day average. 0 = off.</p>
      <div class="field full"><span>Trade hubs</span><div class="hub-chips">${HUBS.map((h) => `<button class="chip${S.hubs.includes(h.id) ? ' on' : ''}" data-action="hub" data-value="${h.id}">${h.name}</button>`).join('')}</div></div>
    </div>`)}
    ${grp('sales', 'Sale likelihood', `<div class="fields">
      <div class="field full">${chk('liquidityCheck', 'Limit recommended runs to what the market sells')}</div>
      <label class="field"><span>Sell window</span>${numIn('sellWindow', 1, 'd')}</label>
      <label class="field"><span>Your share of sales</span>${numIn('marketShare', 1)}</label>
      <p class="hint full">Uses the hub region's last 30 days of ESI sales. Sellable units = <b>avg units sold/day × your share × window</b>. Recommended runs are capped at that. Jobs with no realistic buyers are left out of the build plan.</p>
    </div>`)}
    ${grp('industry', 'Industry', `<div class="fields">
      <label class="field"><span>Build system</span><input class="input" data-setting="system" value="${esc(S.system)}" placeholder="e.g. Jita"></label>
      <div class="field"><span>Live cost index</span><div class="readout" style="padding:7px 0">${state.system ? esc(state.system.name) + ' · ' : ''}${idx}</div></div>
      <label class="field"><span>Index override</span>${numIn('costIndexOverride', 0.01)}</label>
      <label class="field"><span>Facility tax</span>${numIn('facilityTax', 0.01)}</label>
      <label class="field"><span>SCC surcharge</span>${numIn('scc', 0.1)}</label>
      <label class="field"><span>Struct. cost bonus</span>${numIn('structCostBonus', 0.1)}</label>
      <label class="field"><span>Struct. ME bonus</span>${numIn('structMatBonus', 0.1)}</label>
      <p class="hint full">Structure ME bonus combines hull and rig bonuses, e.g. Raitaru + T1 ME rig in highsec ≈ 3.0%.</p>
    </div>`)}
    ${grp('bp', 'Blueprints', `<div class="fields">
      <label class="field"><span>T1 default ME</span>${numIn('meT1', 1, '')}</label>
      <label class="field"><span>T2 default ME</span>${numIn('meT2', 1, '')}</label>
      <div class="field full">${chk('useOwnedBp', 'Use ME of blueprints owned by character')}</div>
      <div class="field full">${chk('ownedOnly', 'Only list rigs whose blueprint I own')}</div>
      <p class="hint full">Owned-blueprint options need an ESI link. T2 rig blueprints come from invention, typically ME 2.</p>
    </div>`)}`;
}

function renderSupport() {
  const code = esc(SUPPORT.creatorCode);
  $('#creator-chip').innerHTML = `<button class="creator-chip" data-action="copy-code" title="Copy my EVE Partner Creator Code"><span>Creator Code</span><b>${code}</b></button>`;
  const tip = SUPPORT.tipUrl
    ? `<a class="btn kofi block" href="${esc(SUPPORT.tipUrl)}" target="_blank" rel="noopener" data-action="tip"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M11.351 2.715c-2.7 0-4.986.025-6.83.26C2.078 3.285 0 5.154 0 8.61c0 3.506.182 6.13 1.585 8.493 1.584 2.701 4.233 4.182 7.662 4.182h.83c4.209 0 6.494-2.234 7.637-4a9.5 9.5 0 0 0 1.091-2.338C21.792 14.688 24 12.22 24 9.208v-.415c0-3.247-2.13-5.507-5.792-5.87-1.558-.156-2.65-.208-6.857-.208m0 1.947c4.208 0 5.09.052 6.571.182 2.624.311 4.13 1.584 4.13 4v.39c0 2.156-1.792 3.844-3.87 3.844h-.935l-.156.649c-.208 1.013-.597 1.818-1.039 2.546-.909 1.428-2.545 3.064-5.922 3.064h-.805c-2.571 0-4.831-.883-6.078-3.195-1.09-2-1.298-4.155-1.298-7.506 0-2.181.857-3.402 3.012-3.714 1.533-.233 3.559-.26 6.39-.26m6.547 2.287c-.416 0-.65.234-.65.546v2.935c0 .311.234.545.65.545 1.324 0 2.051-.754 2.051-2s-.727-2.026-2.052-2.026m-10.39.182c-1.818 0-3.013 1.48-3.013 3.142 0 1.533.858 2.857 1.949 3.897.727.701 1.87 1.429 2.649 1.896a1.47 1.47 0 0 0 1.507 0c.78-.467 1.922-1.195 2.623-1.896 1.117-1.039 1.974-2.364 1.974-3.897 0-1.662-1.247-3.142-3.039-3.142-1.065 0-1.792.545-2.338 1.298-.493-.753-1.246-1.298-2.312-1.298"/></svg>${esc(SUPPORT.tipLabel)}</a>`
    : '';
  $('#support-panel').innerHTML = `
    <div class="panel-head"><h2>Support RIGFORGE</h2></div>
    <div class="panel-body stack">
      <p class="hint">RIGFORGE is free to use. If it has made you some ISK and you'd like to say thanks, ${SUPPORT.tipUrl ? 'here are two ways' : "here's the easiest way"}.</p>
      <div class="creator-code${SUPPORT.creatorImage ? ' has-img' : ''}">
        ${SUPPORT.creatorImage
          ? `<button class="cc-img" data-action="copy-code" title="Click to copy"><img src="${esc(SUPPORT.creatorImage)}" alt="EVE Partner Creator Code: ${code}" width="924" height="152"></button>`
          : `<div><span class="cc-label">EVE Partner Creator Code</span><b class="cc-code">${code}</b></div>`}
        <button class="btn gold sm" data-action="copy-code">${SUPPORT.creatorImage ? 'Copy code' : 'Copy'}</button>
      </div>
      <p class="hint">Enter it at checkout in the <a href="${esc(SUPPORT.storeUrl)}" target="_blank" rel="noopener">EVE Store</a> when you buy PLEX, Omega or packs. You pay the same price and 5% goes to <b>Wadd Enderas</b>, who builds this tool.</p>
      ${tip}
    </div>
    ${SUPPORT.discordUrl ? `<div class="panel-body stack support-feedback">
      <div class="mat-group-title" style="padding:0">Feedback &amp; bug reports</div>
      <p class="hint">Found a bug, or have an idea for RIGFORGE? Come and tell me on Discord. Every report helps.</p>
      <a class="btn discord block" href="${esc(SUPPORT.discordUrl)}" target="_blank" rel="noopener" data-action="discord"><svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"/></svg>Join the Discord</a>
    </div>` : ''}`;
}

function planTotal(p) { return p ? p.plan.reduce((s, x) => s + x.res.profit, 0) : 0; }

function renderKpis() {
  const entries = Object.entries(state.stock).filter(([t, q]) => q > 0 && isSalvage(t));
  const comps = Object.entries(state.stock).filter(([t, q]) => q > 0 && !isSalvage(t)).length;
  const units = entries.reduce((s, [, q]) => s + q, 0);
  const salvageTypes = Object.keys(state.data.materials).filter(isSalvage).length;
  const t1 = state.jobs.filter((j) => j.rig.tech === 1).length;
  const t2 = state.jobs.length - t1;
  const best = state.plans.best;
  const hubs = activeHubs();
  const yields = hubs.map((h) => ({ h, v: planTotal(state.plans[h.id]) }));
  const maxY = Math.max(1, ...yields.map((y) => y.v));
  const topY = yields.reduce((a, b) => (b.v > (a?.v ?? -Infinity) ? b : a), null);
  $('#kpis').innerHTML = `
    <div class="panel kpi"><span class="label">Salvage detected</span><div class="v">${num(units)}<small>u</small></div><span class="s">${entries.length} of ${salvageTypes} salvage types${comps ? ` · ${comps} component types` : ''}</span></div>
    <div class="panel kpi cyan"><span class="label">Buildable rigs</span><div class="v">${state.jobs.length}</div><span class="s">T1 ${t1} · T2 ${t2}</span></div>
    <div class="panel kpi"><span class="label">Plan jobs</span><div class="v">${best ? best.plan.length : '—'}</div><span class="s">${best ? num(best.plan.reduce((s, x) => s + x.res.runs, 0)) + ' runs total' : 'awaiting market data'}</span></div>
    <div class="panel kpi gold"><span class="label">Plan profit</span><div class="v">${best ? isk(planTotal(best)) : '—'}<small>ISK</small></div><span class="s">${S.liquidityCheck ? `Sellable within ${S.sellWindow} days` : 'Best hub per rig'}</span></div>
    <div class="panel kpi wide"><span class="label">Plan profit if sold at a single hub</span>
      <div class="hub-yield">${yields.map((y) => `<div class="hy${y === topY && y.v > 0 ? ' top' : ''}"><span>${y.h.name}</span><div class="track"><i style="width:${Math.max(0, (y.v / maxY) * 100)}%"></i></div><b>${state.plans[y.h.id] ? isk(y.v) : '—'}</b></div>`).join('')}</div>
    </div>`;
}

function renderToolbar() {
  const seg = (key, cur, opts, action) => `<div class="seg">${opts.map(([v, l]) => `<button class="${String(cur) === String(v) ? 'on' : ''}" data-action="${action}" data-key="${key}" data-value="${v}">${l}</button>`).join('')}</div>`;
  $('#toolbar').innerHTML = `
    ${seg('view', state.view, [['jobs', 'Job board'], ['plan', 'Build plan'], ['sell', `Sell desk${state.holdings.length ? ` · ${state.holdings.length}` : ''}`], ['saved', `Saved plans${state.savedPlans.length ? ` · ${state.savedPlans.length}` : ''}`]], 'view')}
    ${state.view === 'saved' ? '' : `${seg('tech', S.tech, [['all', 'All'], ['1', 'T1'], ['2', 'T2']], 'set')}
    <div class="field"><span>Size</span><div class="seg" role="group" aria-label="Rig sizes">${RIG_SIZES.map((s) => {
      const on = S.sizes.includes(s);
      return `<button class="${on ? 'on' : ''}" data-action="size" data-value="${s}" aria-pressed="${on}" title="${on ? 'Click to exclude' : 'Click to include'} ${s} rigs">${s}</button>`;
    }).join('')}</div></div>`}
    ${state.view === 'jobs'
      ? `<label class="field"><span>Show</span><select class="input" data-setting="metric">${[['profit', 'Expected profit'], ['perRun', 'Profit / run'], ['margin', 'Margin %']].map(([v, l]) => `<option value="${v}"${S.metric === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`
      : state.view === 'plan'
        ? `<label class="field"><span>Sell at</span><select class="input" data-setting="planHub">${[['best', 'Best hub per rig'], ...activeHubs().map((h) => [h.id, h.name])].map(([v, l]) => `<option value="${v}"${S.planHub === v ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`
        : ''}
    <span class="spacer"></span>
    ${state.view === 'plan' ? '<button class="btn ghost sm" data-action="save-plan" title="Save the full plan to the Saved plans tab to track live profit and tick jobs off as built and sold">Save plan</button><button class="btn ghost sm" data-action="copy-plan" title="Copy the jobs as tab-separated text (pastes into a spreadsheet) and save the plan for the Sell desk">Copy build list</button><button class="btn ghost sm" data-action="copy-shop" title="Copy the inputs still to buy, ready to paste into EVE\'s multibuy window">Copy shopping list</button>' : ''}
    ${state.view === 'saved' && state.savedPlans.length ? '<button class="btn ghost sm" data-action="sp-delete" style="--c:var(--neg)">Delete this plan</button>' : ''}
    <button class="btn sm" data-action="refresh-market">⟳ Refresh market</button>`;
}

/** Board metric. "Expected profit" = profit on the runs you can realistically sell. */
function metricVal(r, allowOutlier = false) {
  if (!r || r.noMarket || (r.outlier && !allowOutlier)) return null;
  if (S.metric === 'margin') return r.margin;
  if (S.metric === 'perRun') return r.perRun;
  return r.rec ? r.rec.profit : null;
}
const fmtVol = (v) => (v == null ? '—' : v >= 100 ? num(v) : v >= 10 ? v.toFixed(0) : v.toFixed(1));
const liqClass = (r) => (r.likelihood == null ? '' : r.likelihood >= 0.999 ? 'good' : r.likelihood >= 0.5 ? 'fair' : 'poor');
function liqText(r) {
  if (!S.liquidityCheck) return '';
  if (r.hist === undefined) return 'checking…';
  if (r.hist === null) return 'no history';
  return `${fmtVol(r.hist.avgDaily)}/day`;
}
function liqTitle(r, j) {
  if (!S.liquidityCheck || !r.hist) return '';
  const h = r.hist;
  return `Region sold ${fmtVol(h.avgDaily)}/day over the last 30 days (traded on ${h.daysTraded} days, avg ${isk(h.avgPrice)} ISK). `
    + `At ${S.marketShare}% of sales over ${S.sellWindow} days you can expect to sell ~${fmtVol(r.sellable)} units. `
    + `Max build is ${num(r.units)} units → sale likelihood ${pct(r.likelihood)}. Recommended: ${r.rec ? num(r.rec.runs) : 0} of ${num(j.runs)} runs.`;
}
function metricFmt(r) {
  const v = metricVal(r, true);
  return S.metric === 'margin' ? pct(v) : isk(v);
}
function sortedJobs() {
  const { key, dir } = state.sort;
  const val = (j) => {
    if (key === 'name') return j.rig.name;
    if (key === 'runs') return j.runs;
    const r = key === 'best' ? j.hubs?.[j.best] : j.hubs?.[key];
    return metricVal(r) ?? -Infinity;
  };
  return [...state.jobs].sort((a, b) => {
    const va = val(a), vb = val(b);
    if (typeof va === 'string') return va.localeCompare(vb) * -dir;
    return (va - vb) * dir || a.rig.name.localeCompare(b.rig.name);
  });
}

function rigCell(j, inputsTag = false) {
  const owned = j.owned ? `<span class="tag own">${j.owned.bpo ? 'BPO' : 'BPC'} owned</span>` : '';
  const extras = inputsTag && j.rig.mats.some((m) => !m.s)
    ? `<span class="tag input" title="Also needs ${esc(j.rig.mats.filter((m) => !m.s).map((m) => matName(m.t)).join(', '))}">+ inputs</span>` : '';
  return `<div class="rig"><div class="ico${j.rig.tech === 2 ? ' t2' : ''}"><img src="${icon(j.rig.id)}" alt="" loading="lazy"></div>
    <div><div class="nm">${esc(j.rig.name)}</div><div class="sub"><span class="tag${j.rig.tech === 2 ? ' t2' : ''}">T${j.rig.tech}</span><span>${j.rig.size}</span><span>${esc(j.rig.group)}</span>${owned}${extras}</div></div></div>`;
}

function renderView() {
  const el = $('#view');
  if (state.view === 'saved') { el.innerHTML = savedView(); return; }
  if (!state.source || (!Object.keys(state.stock).length && !state.holdings.length && !state.busy)) { el.innerHTML = welcome(); return; }
  if (state.busy && !state.jobs.length && !state.holdings.length) { el.innerHTML = `<div class="empty"><h3>${esc(state.busy)}…</h3><p>Reading assets through ESI.</p></div>`; return; }
  if (state.view === 'sell') { el.innerHTML = sellView(); return; }
  if (!state.jobs.length) {
    el.innerHTML = `<div class="empty"><h3>No buildable rigs</h3><p>The stockpile doesn't cover the full material list of any rig matching the current filters. Try another hangar location, relax the size/tech filters, or add salvage.</p></div>`;
    return;
  }
  el.innerHTML = state.view === 'plan' ? planView() : jobsView();
}

function welcome() {
  return `<div class="hero"><h3>Turn salvage into <span>rigs</span></h3>
    <p>RIGFORGE scans your hangar for salvage, works out every Tech 1 and Tech 2 rig you can manufacture from it, and prices each job at Jita, Amarr, Dodixie, Rens and Hek using live ESI order books. Each hub's recent sales history is checked so it only recommends what you can realistically sell.</p>
    <div class="row"><button class="sso-btn" data-action="login"><span class="eve">EVE</span>Log in with EVE Online</button>
    <button class="btn" data-action="source" data-value="paste">Paste inventory</button>
    <button class="btn gold" data-action="source" data-value="demo">Try demo haul</button></div></div>
    <div class="welcome">
      <div class="step"><div class="n">01</div><h4>Scan</h4><p>Assets are read through ESI, including salvage inside containers and ships, and grouped by station or structure.</p></div>
      <div class="step"><div class="n">02</div><h4>Match</h4><p>${state.data.rigs.length} rig blueprints from the Static Data Export are checked against the stockpile, with ME and structure bonuses applied.</p></div>
      <div class="step"><div class="n">03</div><h4>Price</h4><p>Materials, job installation cost, taxes and broker fees are priced at each hub, so you see the margin per job and where to sell.</p></div>
    </div>`;
}

function jobsView() {
  const hubs = activeHubs();
  const th = (key, label, extra = '') => {
    const on = state.sort.key === key;
    return `<th data-action="sort" data-key="${key}" class="${on ? 'sorted' : ''}${on && state.sort.dir > 0 ? ' asc' : ''}">${label}${extra}</th>`;
  };
  const rows = sortedJobs().map((j) => {
    const open = state.open.has(j.rig.id);
    const cells = hubs.map((h) => {
      const r = j.hubs?.[h.id];
      if (!r) return `<td><div class="cell none"><span class="p">…</span></div></td>`;
      if (r.noMarket) return `<td><div class="cell none"><span class="p">No orders</span></div></td>`;
      if (r.outlier) return `<td><div class="cell outlier" title="Lowest sell ${iskFull(r.price)} ISK is over ${S.outlierX}× the global average (${iskFull(r.ref)} ISK) – likely a troll or stale listing. Excluded from best hub and build plan."><span class="p">⚠ Outlier</span><span class="m">${isk(r.price)} listed</span></div></td>`;
      const lt = liqText(r);
      const bar = S.liquidityCheck && r.likelihood != null ? `<span class="liq ${liqClass(r)}"><i style="width:${Math.max(4, r.likelihood * 100)}%"></i></span>` : '';
      if (S.metric === 'profit' && !r.rec) {
        return `<td title="${esc(liqTitle(r, j))}"><div class="cell nosale"><span class="p">Low volume</span><span class="m">${pct(r.margin)} · ${lt}</span>${bar}</div></td>`;
      }
      const second = S.metric === 'margin' ? isk(r.rec?.profit ?? r.profit) : pct(r.margin);
      const shown = S.metric === 'profit' ? r.rec.profit : r.profit;
      return `<td class="${j.best === h.id ? 'best-cell' : ''}" title="${esc(liqTitle(r, j))}"><div class="cell"><span class="p ${sign(shown)}">${metricFmt(r)}${r.estimated ? '<span class="est" title="Some material prices estimated">~</span>' : ''}</span><span class="m">${second}${lt ? ` · ${lt}` : ''}</span>${bar}</div></td>`;
    }).join('');
    const bestR = j.hubs?.[j.best];
    const rec = bestR?.rec;
    return `<tr class="job${open ? ' open' : ''}" data-action="toggle" data-value="${j.rig.id}">
      <td>${rigCell(j, true)}</td>
      <td><span class="runs">${num(j.runs)}</span></td>
      <td><span class="me">${j.me}</span></td>
      ${cells}
      <td>${rec ? `<div class="cell"><span class="best-hub">${HUBS.find((h) => h.id === j.best).name}</span><span class="m ${sign(rec.profit)}">${isk(rec.profit)}</span><span class="m">build ${num(rec.runs)}${rec.runs < j.runs ? ` of ${num(j.runs)}` : ''}</span></div>` : '<div class="cell none"><span class="p">Not recommended</span></div>'}</td>
    </tr>${open ? `<tr class="detail"><td colspan="${hubs.length + 4}">${detail(j)}</td></tr>` : ''}`;
  }).join('');
  return `<div class="table-wrap"><table class="jobs">
    <thead><tr>${th('name', 'Rig')}${th('runs', 'Salvage runs')}<th>ME</th>${hubs.map((h) => th(h.id, h.name, `<span class="hub-st">${h.label}</span>`)).join('')}${th('best', 'Best')}</tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function detail(j) {
  const hubs = activeHubs();
  const dh = state.detailHub[j.rig.id] || j.best || hubs[0].id;
  const r = j.hubs?.[dh];
  const mats = r ? r.mats : j.rig.mats.map((m) => ({ t: m.t, s: m.s, base: m.q, total: null, buy: null, unit: null, cost: null }));
  const matRow = (m) => `
    <tr><td><div class="mrow"><img src="${icon(m.t)}" alt="" loading="lazy">${esc(matName(m.t))}</div></td>
    <td>${num(m.base)}</td><td>${num(m.total)}</td><td>${num(state.stock[m.t] || 0)}</td>
    <td class="${m.buy ? 'warn' : ''}">${m.s ? '' : num(m.buy)}</td>
    <td>${m.unit != null ? iskFull(m.unit) + (m.est ? '<span class="est">~</span>' : '') : '—'}</td>
    <td>${m.cost != null ? isk(m.cost) : '—'}</td></tr>`;
  const salv = mats.filter((m) => m.s), extra = mats.filter((m) => !m.s);
  const matRows = `<tr><td colspan="7" class="sec">Salvage · sets the run count</td></tr>${salv.map(matRow).join('')}`
    + (extra.length ? `<tr><td colspan="7" class="sec">Other inputs · used from stock, the rest bought at ${esc(HUBS.find((h) => h.id === dh)?.name || '')}</td></tr>${extra.map(matRow).join('')}` : '');
  const hubTabs = `<div class="seg">${hubs.map((h) => `<button class="${dh === h.id ? 'on' : ''}" data-action="detail-hub" data-key="${j.rig.id}" data-value="${h.id}">${h.name}</button>`).join('')}</div>`;
  const line = (label, f, cls = '') => `<tr><td class="lbl">${label}</td>${hubs.map((h) => {
    const x = j.hubs?.[h.id];
    return `<td class="${cls}${j.best === h.id ? ' hl' : ''}">${x && !x.noMarket ? f(x) : x && x.noMarket && label === 'Sell price' ? 'no orders' : '—'}</td>`;
  }).join('')}</tr>`;
  const bp = j.owned ? `${j.owned.bpo ? 'BPO' : `BPC · ${num(j.owned.runs)} runs left`} · ME ${j.owned.me} / TE ${j.owned.te}` : `not owned · assumed ME ${j.me}`;
  return `<div class="detail-grid">
    <div><h3>Bill of materials · ${num(j.runs)} runs ${hubTabs}</h3>
      <table class="mini"><thead><tr><th>Material</th><th>Per run</th><th>Required</th><th>In stock</th><th>To buy</th><th>Unit</th><th>Cost</th></tr></thead>
      <tbody>${matRows}<tr class="total"><td>Total input cost</td><td></td><td></td><td></td><td></td><td></td><td>${r ? isk(r.matCost) : '—'}</td></tr></tbody></table>
      <p class="hint" style="margin:10px 0 0">Blueprint: ${bp} · output ${j.rig.qty}/run · base build time ${Math.round(j.rig.time / 60)} min/run</p>
    </div>
    <div><h3>Hub comparison</h3>
      <table class="mini"><thead><tr><th></th>${hubs.map((h) => `<th class="${j.best === h.id ? 'besth' : ''}">${h.name}</th>`).join('')}</tr></thead><tbody>
        ${line('Sell price', (x) => (x.outlier ? `<span class="warn" title="Over ${S.outlierX}× global average – excluded">⚠ ${iskFull(x.price)}</span>` : iskFull(x.price)))}
        <tr><td class="lbl">Global avg</td><td colspan="${hubs.length}" style="text-align:center;color:var(--muted)">${iskFull(state.prices?.reference?.[j.rig.id] || null)} ISK (CCP average traded price)</td></tr>
        ${line('On market', (x) => `${num(x.book?.sellVol)} <span style="color:var(--muted)">/ ${x.book?.sellOrders ?? 0}</span>`)}
        <tr><td colspan="${hubs.length + 1}" class="sec">At max salvage runs (${num(j.runs)})</td></tr>
        ${line('Gross sales', (x) => isk(x.gross))}
        ${line('Tax + broker', (x) => `−${isk(x.fees)}`)}
        ${line('Salvage', (x) => `−${isk(x.salvageCost)}`)}
        ${line('Other inputs', (x) => (x.inputCost ? `−${isk(x.inputCost)}` : '0'))}
        ${line('Job cost', (x) => `−${isk(x.jobCost)}`)}
        ${line('Profit', (x) => `<span class="${sign(x.profit)}">${isk(x.profit)}</span>`)}
        ${line('Margin', (x) => `<span class="${sign(x.profit)}">${pct(x.margin)}</span>`)}
        ${line('Profit / run', (x) => isk(x.perRun))}
        ${S.liquidityCheck ? `<tr><td colspan="${hubs.length + 1}" class="sec">Sale likelihood · region, last 30 days</td></tr>
        ${line('Sold / day', (x) => (x.hist ? `${fmtVol(x.hist.avgDaily)} <span style="color:var(--muted)">(7d ${fmtVol(x.hist.avgDaily7)})</span>` : liqText(x)))}
        ${line('30d avg price', (x) => (x.hist ? isk(x.hist.avgPrice) : '—'))}
        ${line('Days to sell all', (x) => (x.daysToSell == null ? '—' : Number.isFinite(x.daysToSell) ? x.daysToSell.toFixed(1) : '∞'))}
        ${line('Likelihood', (x) => (x.likelihood == null ? '—' : `<span class="lk ${liqClass(x)}">${pct(x.likelihood)}</span>`))}
        ${line('Recommended', (x) => (x.rec ? `${num(x.rec.runs)} runs` : '<span class="neg">none</span>'))}
        ${line('Expected profit', (x) => (x.rec ? `<span class="${sign(x.rec.profit)}">${isk(x.rec.profit)}</span>` : '—'))}` : ''}
      </tbody></table>
      <p class="hint" style="margin:10px 0 0">"On market" = units listed / sell orders at the hub station. Sales history covers the whole hub region. Job cost uses ${pct(costIndex())} system index${state.system ? ` (${esc(state.system.name)})` : ''}, ${S.facilityTax}% facility tax and ${S.scc}% SCC.</p>
    </div></div>`;
}

function planView() {
  const p = state.plans[S.planHub] || state.plans.best;
  if (!p) return `<div class="empty"><h3>Awaiting market data</h3></div>`;
  if (!p.plan.length) return `<div class="empty"><h3>No recommended jobs</h3><p>None of the buildable rigs is both profitable and selling in enough volume at the selected hub. Try a longer sell window or a larger market share under <b>Parameters → Sale likelihood</b>.</p></div>`;
  let tp = 0, tg = 0, ts = 0, ti = 0, tj = 0, tb = 0;
  const rows = p.plan.map(({ job, hubId, res, salvageRuns, capped }) => {
    tp += res.profit; tg += res.gross; ts += res.salvageCost; ti += res.inputCost; tj += res.jobCost; tb += res.buyCost;
    const extras = res.mats.filter((m) => !m.s);
    const extraLine = extras.length
      ? `<div class="inputs">${extras.map((m) => `<span class="${m.buy ? 'buy' : ''}" title="${num(m.total)} needed · ${num(m.fromStock)} from stock · ${num(m.buy)} to buy"><img src="${icon(m.t)}" alt="">${num(m.total)}× ${esc(matName(m.t))}${m.buy ? ` <b>buy ${num(m.buy)}</b>` : ' <i>in stock</i>'}</span>`).join('')}</div>` : '';
    const h = res.hist;
    const vol = S.liquidityCheck ? (h ? fmtVol(h.avgDaily) : h === null ? '?' : '…') : '—';
    const days = res.daysToSell == null ? '—' : Number.isFinite(res.daysToSell) ? `${res.daysToSell.toFixed(1)}d` : '∞';
    return `<tr><td>${rigCell(job)}${extraLine}</td>
      <td><span class="runs">${num(res.runs)}</span>${capped ? `<div class="m capnote" title="Salvage supports ${num(salvageRuns)} runs; capped to what the market can absorb">of ${num(salvageRuns)} · market cap</div>` : ''}</td>
      <td><span class="best-hub">${HUBS.find((x) => x.id === hubId).name}</span></td>
      <td class="mono">${iskFull(res.price)}</td>
      <td class="mono">${vol}</td>
      <td class="mono"><span class="lk ${liqClass(res)}">${days}</span></td>
      <td class="mono">${isk(res.salvageCost)}</td>
      <td class="mono">${res.inputCost ? isk(res.inputCost) : '—'}</td>
      <td class="mono">${isk(res.jobCost)}</td>
      <td class="mono ${sign(res.profit)}">${isk(res.profit)}</td><td class="mono ${sign(res.profit)}">${pct(res.margin)}</td></tr>`;
  }).join('');

  const shop = Object.entries(p.shopping).sort((a, b) => b[1].cost - a[1].cost);
  const shopTable = shop.length ? `<table class="mini">
      <thead><tr><th>Material</th><th>Needed</th><th>In stock</th><th>To buy</th><th>Est. cost</th><th>Buy at</th></tr></thead>
      <tbody>${shop.map(([t, s]) => {
        const needed = p.plan.reduce((n, x) => n + (x.res.mats.find((m) => m.t === +t)?.total || 0), 0);
        return `<tr><td><div class="mrow"><img src="${icon(t)}" alt="">${esc(matName(t))}</div></td><td>${num(needed)}</td><td>${num(state.stock[t] || 0)}</td>
          <td class="warn">${num(s.qty)}</td><td>${isk(s.cost)}</td><td>${[...s.hubs].map((id) => HUBS.find((x) => x.id === id).name).join(', ')}</td></tr>`;
      }).join('')}
      <tr class="total"><td>Total to buy</td><td></td><td></td><td></td><td>${isk(tb)}</td><td></td></tr></tbody></table>`
    : '<p class="hint" style="margin:0">Nothing to buy: every non-salvage input is covered by your stock.</p>';

  const left = Object.entries(p.remaining).filter(([, q]) => q > 0).sort((a, b) => b[1] - a[1]);
  return `<div class="table-wrap"><table class="jobs plan">
    <thead><tr><th>Rig · inputs</th><th>Runs</th><th>Sell at</th><th>Unit price</th><th title="Region units sold per day, 30-day average">Sold/day</th><th title="Days for your output to sell at your share of market volume">Sell-through</th><th>Salvage</th><th>Other inputs</th><th>Job cost</th><th>Profit</th><th>Margin</th></tr></thead>
    <tbody>${rows}<tr class="sum"><td><b class="label">Plan total · ${p.plan.length} jobs</b></td><td></td><td></td><td></td><td></td><td></td>
      <td class="mono">${isk(ts)}</td><td class="mono">${isk(ti)}</td><td class="mono">${isk(tj)}</td><td class="mono ${sign(tp)}"><b>${isk(tp)}</b></td><td class="mono ${sign(tp)}">${pct(tg ? tp / tg : 0)}</td></tr></tbody></table></div>
    <div class="plan-foot">
      <div class="span2"><h3 class="label" style="margin:0 0 8px">Additional non-salvage inputs to acquire</h3>${shopTable}</div>
      <div><h3 class="label" style="margin:0 0 8px">How the plan is built</h3><p class="hint" style="margin:0">Run counts come from <b>salvage only</b>. R.A.M. and Miniature Electronics are used from stock first and the rest is bought. Rigs compete for the same salvage, so the plan takes the rig with the highest profit per run first${S.liquidityCheck ? `, caps its runs at what the hub region sells in ${S.sellWindow} days at your ${S.marketShare}% share,` : ''} removes the salvage it uses, and works down the list. Only profitable${S.liquidityCheck ? ', sellable' : ''} jobs are kept.</p></div>
      <div><h3 class="label" style="margin:0 0 8px">Leftover materials</h3><div class="leftover">${left.length ? left.map(([t, q]) => `<span><img src="${icon(t)}" alt="">${esc(matName(t))} · ${num(q)}</span>`).join('') : '<span>None</span>'}</div></div>
    </div>`;
}

// ── sell desk ───────────────────────────────────────────────────────────────
/** Remember where/at what price each planned rig was meant to sell, to compare after manufacturing. */
function savePlanSnapshot(p) {
  const snap = { ...state.planSnapshot };
  const now = Date.now();
  for (const k of Object.keys(snap)) if (now - snap[k].ts > 60 * 86_400_000) delete snap[k];
  for (const { job, hubId, res } of p.plan) snap[job.rig.id] = { hub: hubId, price: res.price, runs: res.runs, ts: now };
  state.planSnapshot = snap;
  store.set('planSnapshot', snap);
}

// ── saved plans ─────────────────────────────────────────────────────────────
const MAX_SAVED_PLANS = 30;
const persistSaved = () => store.set('savedPlans', state.savedPlans);

/** Hubs a saved plan may sell at: every active hub when it was saved as "best hub per rig", else its fixed hub. */
function savedHubsFor(p) {
  if (p.planHub === 'best') return activeHubs().length ? activeHubs() : HUBS;
  return HUBS.filter((h) => h.id === p.planHub);
}
/** Jobs in saved plans that aren't sold yet (they still need live prices). */
function openSavedJobs() {
  const out = [];
  for (const p of state.savedPlans) for (const sj of p.jobs) if (!sj.sold) out.push({ p, sj });
  return out;
}
/** [[hubs, typeIds]] of market data the saved plans need. */
function savedPlanNeeds() {
  const byKey = new Map();
  for (const { p, sj } of openSavedJobs()) {
    const hubs = savedHubsFor(p);
    const k = hubs.map((h) => h.id).join(',');
    if (!byKey.has(k)) byKey.set(k, [hubs, new Set()]);
    const types = byKey.get(k)[1];
    types.add(sj.rigId);
    if (!sj.built) for (const m of sj.mats) types.add(m.t);
  }
  return [...byKey.values()].map(([hubs, types]) => [hubs, [...types]]);
}

/** Store the whole plan as it is now, so it can be tracked against live prices later. */
function saveFullPlan(p, planHub) {
  const now = Date.now();
  const jobs = p.plan.map(({ job, hubId, res }) => ({
    rigId: job.rig.id, runs: res.runs, units: res.units, me: job.me, mult: job.mult, hubId,
    price: res.price, gross: res.gross, fees: res.fees,
    salvageCost: res.salvageCost, inputCost: res.inputCost, jobCost: res.jobCost,
    profit: res.profit, margin: res.margin,
    mats: res.mats.map((m) => ({ t: m.t, s: m.s, total: m.total, fromStock: m.fromStock, buy: m.buy })),
    built: null, sold: null,
  }));
  const saved = {
    id: `p${now.toString(36)}`, savedAt: now, planHub,
    profit: jobs.reduce((a, j) => a + j.profit, 0), gross: jobs.reduce((a, j) => a + j.gross, 0),
    jobs,
  };
  state.savedPlans = [saved, ...state.savedPlans].slice(0, MAX_SAVED_PLANS);
  state.selectedPlan = saved.id;
  persistSaved();
  return saved;
}

const hubName = (id) => HUBS.find((h) => h.id === id)?.name || id;
// Values that round to zero print as 0 (no stray minus sign from floating-point noise).
const signedPct = (v) => (v == null || !Number.isFinite(v) ? '—' : Math.abs(v) < 0.0005 ? '0.0%' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)}%`);
const signedIsk = (v) => (v == null || !Number.isFinite(v) ? '—' : Math.abs(v) < 0.5 ? '±0' : `${v > 0 ? '+' : ''}${isk(v)}`);
function ago(ts) {
  const h = (Date.now() - ts) / 3_600_000;
  return h < 1 ? 'just now' : h < 24 ? `${Math.round(h)}h ago` : `${Math.round(h / 24)}d ago`;
}
function sellTitle(r, qty) {
  if (!r || r.noMarket) return '';
  let t = `Lowest ${S.sellMode === 'buy' ? 'buy' : 'sell'} ${iskFull(r.price)} ISK · net ${iskFull(r.net)} after fees.`;
  if (S.liquidityCheck && r.hist) {
    t += ` Region sold ${fmtVol(r.hist.avgDaily)}/day over 30 days (avg ${isk(r.hist.avgPrice)}). You hold ${num(qty)}: about ${fmtVol(r.sellable)} sellable in ${S.sellWindow} days at ${S.marketShare}% share → likelihood ${pct(r.likelihood)}.`;
  }
  if (r.outlier) t += ' Price is far above the average – treated as an outlier and not recommended.';
  return t;
}

function sellView() {
  const hubs = sellHubs();
  if (!state.holdings.length) {
    return `<div class="empty"><h3>No finished rigs found</h3><p>${state.source === 'paste'
      ? 'Include rigs in the pasted hangar list (e.g. <b>Small Trimark Armor Pump I&#9;12</b>) and they will be appraised here.'
      : 'No assembled rigs were found in your hangars, containers or ship cargo. Rigs fitted to ships are ignored because they cannot be sold.'}</p></div>`;
  }
  const rows0 = state.appraisals.filter(({ rig }) => rig
    && (S.tech === 'all' || String(rig.tech) === String(S.tech)) && sizeMatches(S.sizes, rig.size));
  if (!rows0.length) return '<div class="empty"><h3>No rigs match the filters</h3><p>Relax the tech / size filters to see all held rigs.</p></div>';

  let units = 0, jitaVal = 0, recVal = 0, uplift = 0, jitaBest = 0, moved = 0, planned = 0;
  for (const { h, a } of rows0) {
    units += h.qty;
    if (a.jitaOk) jitaVal += a.jita.net * h.qty;
    if (a.rec) recVal += a.rec.net * h.qty;
    if (a.delta) uplift += a.delta.total;
    if (a.rec?.hub === 'jita') jitaBest++;
    const snap = state.planSnapshot[h.t];
    if (snap) { planned++; if (a.rec && a.rec.hub !== snap.hub) moved++; }
  }

  const { key, dir } = state.sellSort;
  const val = ({ h, rig, a }) => {
    if (key === 'name') return rig.name;
    if (key === 'loc') return h.locName || '';
    if (key === 'qty') return h.qty;
    if (key === 'uplift') return a.delta ? a.delta.total : -Infinity;
    if (key === 'value') return a.rec ? a.rec.net * h.qty : -Infinity;
    const r = a.perHub[key];
    return r && !r.noMarket ? r.price : -Infinity;
  };
  const sorted = [...rows0].sort((x, y) => {
    const vx = val(x), vy = val(y);
    if (typeof vx === 'string') return vx.localeCompare(vy) * dir;
    return (vx - vy) * dir || x.rig.name.localeCompare(y.rig.name);
  });
  const th = (k, label, extra = '') => {
    const on = state.sellSort.key === k;
    return `<th data-action="sell-sort" data-key="${k}" class="${on ? 'sorted' : ''}${on && dir > 0 ? ' asc' : ''}">${label}${extra}</th>`;
  };

  const rows = sorted.map(({ h, rig, a }) => {
    const cells = hubs.map((hub) => {
      const r = a.perHub[hub.id];
      const inHub = h.locId === hub.station ? '<span class="tag here" title="These rigs are already in this hub station">here</span>' : '';
      if (!r || r.noMarket) return `<td><div class="cell none"><span class="p">No orders</span>${inHub}</div></td>`;
      if (r.outlier) return `<td title="${esc(sellTitle(r, h.qty))}"><div class="cell outlier"><span class="p">⚠ Outlier</span><span class="m">${isk(r.price)} listed</span></div></td>`;
      const vsJ = hub.id !== 'jita' && a.jitaOk ? (r.price - a.jita.price) / a.jita.price : null;
      const lt = liqText(r);
      const bar = S.liquidityCheck && r.likelihood != null ? `<span class="liq ${liqClass(r)}"><i style="width:${Math.max(4, r.likelihood * 100)}%"></i></span>` : '';
      return `<td class="${a.rec?.hub === hub.id ? 'best-cell' : ''}" title="${esc(sellTitle(r, h.qty))}"><div class="cell">
        <span class="p">${isk(r.price)}${inHub}</span>
        <span class="m">${hub.id === 'jita' ? 'reference' : `<span class="${sign(vsJ)}">${signedPct(vsJ)}</span>`}${lt ? ` · ${lt}` : ''}</span>${bar}</div></td>`;
    }).join('');

    const rec = a.rec;
    const recCell = rec
      ? `<div class="cell"><span class="best-hub">${hubName(rec.hub)}</span><span class="m">${isk(rec.net * h.qty)} net</span>${rec.daysToSell != null && Number.isFinite(rec.daysToSell) ? `<span class="m">~${rec.daysToSell < 1 ? '<1' : rec.daysToSell.toFixed(0)}d to sell</span>` : ''}</div>`
      : '<div class="cell none"><span class="p">No buyers</span></div>';

    let deltaCell;
    if (!rec) deltaCell = '<div class="cell none"><span class="p">—</span></div>';
    else if (rec.hub === 'jita') deltaCell = '<div class="cell"><span class="p muted">Jita is best</span><span class="m">±0</span></div>';
    else if (!a.jitaOk) deltaCell = `<div class="cell"><span class="p warn">No Jita price</span><span class="m">${a.jita.outlier ? 'Jita listing is an outlier' : 'no sell orders in Jita'}</span></div>`;
    else deltaCell = `<div class="cell"><span class="p ${sign(a.delta.total)}">${signedIsk(a.delta.total)}</span><span class="m">${signedIsk(a.delta.unit)}/unit · <span class="${sign(a.delta.pct)}">${signedPct(a.delta.pct)}</span></span></div>`;

    const snap = state.planSnapshot[h.t];
    let planCell = '<div class="cell none"><span class="p">—</span></div>';
    if (snap) {
      const nowAt = a.perHub[snap.hub];
      const chg = nowAt && !nowAt.noMarket && snap.price ? (nowAt.price - snap.price) / snap.price : null;
      const status = !rec ? '<span class="neg">No buyers now</span>'
        : rec.hub !== snap.hub ? `<span class="warn">Moved → ${hubName(rec.hub)}</span>` : '<span class="pos">Still best</span>';
      planCell = `<div class="cell" title="Saved with the build plan ${ago(snap.ts)}: sell ${num(snap.runs)} at ${hubName(snap.hub)} for ${iskFull(snap.price)} ISK each.">
        <span class="p sm">${status}</span>
        <span class="m">${hubName(snap.hub)} ${isk(snap.price)} → ${nowAt && !nowAt.noMarket ? isk(nowAt.price) : 'n/a'} <span class="${sign(chg)}">${signedPct(chg)}</span></span>
        <span class="m">${ago(snap.ts)}</span></div>`;
    }

    return `<tr class="job static">
      <td>${rigCell({ rig, owned: null })}</td>
      <td class="loc" title="${esc(h.locName || '')}">${esc(h.locName || '—')}</td>
      <td><span class="runs">${num(h.qty)}</span></td>
      ${cells}
      <td>${recCell}</td><td>${deltaCell}</td><td>${planCell}</td></tr>`;
  }).join('');

  const stat = (label, v, sub = '', cls = '') => `<div class="sstat ${cls}"><span class="label">${label}</span><b>${v}</b>${sub ? `<span>${sub}</span>` : ''}</div>`;
  return `<div class="sell-summary">
      ${stat('Rigs held', num(units), `${rows0.length} type/location lines`)}
      ${stat('Net if sold in Jita', `${isk(jitaVal)} ISK`, 'after tax and broker')}
      ${stat('Net at recommended hubs', `${isk(recVal)} ISK`, `${jitaBest} of ${rows0.length} best in Jita`, 'gold')}
      ${stat('Uplift vs Jita', `<span class="${sign(uplift)}">${signedIsk(uplift)} ISK</span>`, jitaVal ? signedPct(uplift / jitaVal) : '')}
      ${stat('Since saved plan', planned ? `${moved} moved` : '—', planned ? `${planned} rigs were in a saved plan` : 'Save a build plan to track drift', moved ? 'warn' : '')}
    </div>
    <div class="table-wrap"><table class="jobs sell">
    <thead><tr>${th('name', 'Rig')}${th('loc', 'Location')}${th('qty', 'Qty')}${hubs.map((hub) => th(hub.id, hub.name, `<span class="hub-st">${hub.id === 'jita' && !S.hubs.includes('jita') ? 'reference only' : hub.label}</span>`)).join('')}
      ${th('value', 'Sell at')}${th('uplift', 'Δ vs Jita')}<th title="Compared with the hub and price saved with your build plan">Since plan</th></tr></thead>
    <tbody>${rows}</tbody></table></div>
    <p class="hint sell-note">Hub prices are live order books (lowest ${S.sellMode === 'buy' ? 'buy order' : 'sell order'} at the hub station; percentages are vs Jita). The recommended hub maximises net proceeds after tax${S.sellMode === 'sell' ? ' and broker fees' : ''}${S.liquidityCheck ? `, counting only units the region can absorb in ${S.sellWindow} days` : ''}. Outlier listings are never recommended. Hauling cost and travel time are not included, so check the location before moving stock for a small uplift. Rigs fitted to ships are ignored.</p>`;
}

// ── saved plans view ────────────────────────────────────────────────────────
const signedPp = (v) => (v == null || !Number.isFinite(v) ? '—' : Math.abs(v) < 0.0005 ? '0.0 pp' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(1)} pp`);
const fmtWhen = (ts) => new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

function planLiveTotals(p) {
  const live = state.savedLive[p.id] || [];
  let profit = 0, gross = 0, unpriced = 0, built = 0, sold = 0, realised = 0, savedSold = 0;
  p.jobs.forEach((sj, i) => {
    const L = live[i];
    if (sj.built) built++;
    if (sj.sold) { sold++; realised += L?.profit ?? 0; savedSold += sj.profit; }
    if (!L || L.noMarket) { unpriced++; return; }
    profit += L.profit; gross += L.gross;
  });
  return { profit, gross, margin: gross ? profit / gross : null, unpriced, built, sold, realised, savedSold, n: p.jobs.length };
}

function savedView() {
  const plans = state.savedPlans;
  if (!plans.length) {
    return `<div class="empty"><h3>No saved plans yet</h3><p>Open the <b>Build plan</b> tab and press <b>Save plan</b>. The full plan is stored here so you can track its live profit while the jobs run, and tick each job off as it is built and sold.</p></div>`;
  }
  const sel = plans.find((p) => p.id === state.selectedPlan) || plans[0];
  const live = state.savedLive[sel.id] || [];
  const T = planLiveTotals(sel);

  const cards = plans.map((p) => {
    const t = planLiveTotals(p);
    const d = t.unpriced === t.n ? null : t.profit - p.profit;
    return `<button class="pcard${p.id === sel.id ? ' on' : ''}" data-action="sp-select" data-value="${p.id}">
      <span class="label">${fmtWhen(p.savedAt)}</span>
      <b>${p.jobs.length} jobs · ${p.planHub === 'best' ? 'Best hub' : esc(hubName(p.planHub))}</b>
      <span class="mono">${isk(p.profit)} → <span class="${sign(t.profit)}">${t.unpriced === t.n ? '…' : isk(t.profit)}</span> <span class="${sign(d)}">${signedIsk(d)}</span></span>
      <span class="prog" title="${t.built} built · ${t.sold} sold of ${t.n}"><i class="b" style="width:${(t.built / t.n) * 100}%"></i><i class="s" style="width:${(t.sold / t.n) * 100}%"></i></span>
      <span class="sub">${t.built}/${t.n} built · ${t.sold}/${t.n} sold</span></button>`;
  }).join('');

  const rows = sel.jobs.map((sj, i) => {
    const rig = state.rigById.get(sj.rigId);
    if (!rig) return '';
    const L = live[i];
    const savedCost = sj.salvageCost + sj.inputCost + sj.jobCost;
    const priced = L && !L.noMarket;
    const dProfit = priced ? L.profit - sj.profit : null;
    const dPrice = priced && sj.price ? (L.price - sj.price) / sj.price : null;
    const dMargin = priced ? L.margin - sj.margin : null;
    const lock = (what) => `<span class="lock" title="${what}">●</span>`;

    let hubCell = `<span class="best-hub">${esc(hubName(sj.hubId))}</span>`;
    if (sj.sold) hubCell = `<span class="best-hub">${esc(hubName(sj.sold.hub))}</span><div class="m">sold ${fmtWhen(sj.sold.at)}</div>`;
    else if (L?.moved) hubCell = `<span class="m" style="text-decoration:line-through">${esc(hubName(sj.hubId))}</span> <span class="best-hub warn">→ ${esc(hubName(L.hubId))}</span><div class="m">best hub moved</div>`;
    else if (sel.planHub === 'best') hubCell += '<div class="m">still best</div>';
    else hubCell += '<div class="m">fixed hub</div>';

    const priceCell = sj.sold
      ? `<input class="input sold-price" type="number" step="0.01" min="0" value="${sj.sold.price}" data-sp-price="${sel.id}:${i}" title="Price you actually sold at (per unit)">`
      : `${isk(sj.price)} → ${priced ? isk(L.price) : 'no orders'} <div class="m"><span class="${sign(dPrice)}">${signedPct(dPrice)}</span>${L?.outlier ? ' · ⚠ outlier' : ''}</div>`;

    return `<tr class="job static${sj.sold ? ' done' : sj.built ? ' built' : ''}">
      <td class="tick"><label class="check" title="Job built – locks input and job costs at today's prices"><input type="checkbox" data-action="sp-built" data-key="${sel.id}" data-value="${i}"${sj.built ? ' checked' : ''}></label></td>
      <td class="tick"><label class="check" title="Output sold – locks the sale price"><input type="checkbox" data-action="sp-sold" data-key="${sel.id}" data-value="${i}"${sj.sold ? ' checked' : ''}></label></td>
      <td>${rigCell({ rig, owned: null })}</td>
      <td><span class="runs">${num(sj.runs)}</span></td>
      <td>${hubCell}</td>
      <td class="mono">${priceCell}</td>
      <td class="mono">${isk(savedCost)} → ${isk(L?.cost)}${sj.built ? lock(`Locked when built ${fmtWhen(sj.built.at)}`) : ''}</td>
      <td class="mono">${isk(sj.profit)}</td>
      <td class="mono ${sign(L?.profit)}">${priced ? isk(L.profit) : '—'}${sj.sold ? lock('Realised') : ''}</td>
      <td class="mono"><span class="${sign(dProfit)}">${signedIsk(dProfit)}</span><div class="m">${sj.profit ? signedPct(dProfit != null ? dProfit / Math.abs(sj.profit) : null) : ''}</div></td>
      <td class="mono">${pct(sj.margin)} → <span class="${sign(L?.profit)}">${priced ? pct(L.margin) : '—'}</span><div class="m"><span class="${sign(dMargin)}">${signedPp(dMargin)}</span></div></td>
    </tr>`;
  }).join('');

  const dTotal = T.profit - sel.profit;
  const savedMargin = sel.gross ? sel.profit / sel.gross : null;
  const stat = (label, v, sub = '', cls = '') => `<div class="sstat ${cls}"><span class="label">${label}</span><b>${v}</b>${sub ? `<span>${sub}</span>` : ''}</div>`;
  return `<div class="pcards">${cards}</div>
    <div class="sell-summary">
      ${stat('Saved profit', `${isk(sel.profit)} ISK`, `${fmtWhen(sel.savedAt)} · ${sel.planHub === 'best' ? 'best hub per rig' : `sell at ${esc(hubName(sel.planHub))}`}`)}
      ${stat('Live profit', `<span class="${sign(T.profit)}">${isk(T.profit)} ISK</span>`, T.unpriced ? `${T.unpriced} job${T.unpriced > 1 ? 's' : ''} without a live price` : 'today’s prices, locks applied', 'gold')}
      ${stat('Δ vs saved', `<span class="${sign(dTotal)}">${signedIsk(dTotal)} ISK</span>`, sel.profit ? signedPct(dTotal / Math.abs(sel.profit)) : '')}
      ${stat('Margin', `${pct(savedMargin)} → ${pct(T.margin)}`, signedPp(T.margin != null && savedMargin != null ? T.margin - savedMargin : null))}
      ${stat('Progress', `${T.built}/${T.n} built · ${T.sold}/${T.n} sold`, T.sold ? `realised ${isk(T.realised)} (planned ${isk(T.savedSold)})` : 'tick jobs off as you go')}
    </div>
    <div class="table-wrap"><table class="jobs saved">
      <thead><tr><th class="tick">Built</th><th class="tick">Sold</th><th>Rig</th><th>Runs</th><th>Sell at</th><th>Unit price saved → now</th><th>Costs saved → now</th><th>Profit saved</th><th>Profit now</th><th>Δ profit</th><th>Margin saved → now</th></tr></thead>
      <tbody>${rows}</tbody></table></div>
    <p class="hint sell-note">Live profit reprices every input and output with today's order books and your current tax, fee and job-cost parameters. Ticking <b>Built</b> locks that job's input and job costs at the moment you tick it, because you've paid them. Ticking <b>Sold</b> locks the sale price, which you can edit to what you actually got. ${sel.planHub === 'best' ? 'This plan was saved with <b>Best hub per rig</b>, so each unsold job\'s hub is re-chosen live from the active hubs, weighing price against how much the market can absorb.' : `This plan sells at a fixed hub (${esc(hubName(sel.planHub))}).`} Saved plans are kept in this browser (up to ${MAX_SAVED_PLANS}).</p>`;
}

function showSetup() {
  $('#modal').innerHTML = `<div class="modal-bg" data-action="close-modal"><section class="panel modal" data-stop>
    <div class="panel-head"><h2>ESI application required</h2></div>
    <div class="panel-body">
      <p>Whoever hosts this copy of RIGFORGE must register it with CCP once. Visitors then just log in.</p>
      <ol>
        <li>Open <a href="https://developers.eveonline.com/applications" target="_blank" rel="noopener">developers.eveonline.com/applications</a> and create an application.</li>
        <li>Set the callback URL to <code>${esc(CALLBACK_URL)}</code></li>
        <li>Grant the scopes: ${SCOPES.map((s) => `<code>${s}</code>`).join(' ')}</li>
        <li>Put the Client ID in <code>js/config.js</code> (no secret key needed, the app uses PKCE).</li>
      </ol>
      <p>Until then you can use <b>Paste</b> or <b>Demo</b> mode. Market data works without logging in.</p>
      <div class="row"><button class="btn primary sm" data-action="close-modal">Understood</button></div>
    </div></section></div>`;
}

// ── events ──────────────────────────────────────────────────────────────────
const JOB_KEYS = new Set(['tech','meT1', 'meT2', 'useOwnedBp', 'ownedOnly', 'structMatBonus']);
let debounce;
function setSetting(key, value) {
  const def = DEFAULT_SETTINGS[key];
  if (typeof def === 'number') { value = parseFloat(value); if (Number.isNaN(value)) value = def; }
  S[key] = value;
  store.set('settings', S);
  clearTimeout(debounce);
  debounce = setTimeout(() => {
    if (JOB_KEYS.has(key) || key === 'system') recompute();
    else if (key === 'metric' || key === 'planHub') renderAll();
    else refreshPricing();
  }, typeof def === 'number' || key === 'system' || key === 'costIndexOverride' ? 350 : 0);
}

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-action]');
  if (!t) return;
  if (t.dataset.action === 'close-modal' && e.target.closest('[data-stop]') && !e.target.closest('button')) return;
  const { action, value, key } = t.dataset;
  switch (action) {
    case 'login':
      if (!auth.isConfigured()) { showSetup(); return; }
      store.set('source', 'esi');
      auth.login();
      break;
    case 'logout':
      auth.logout();
      state.locations = []; state.blueprints = null; state.syncedAt = null;
      if (state.source === 'esi') { state.stock = {}; state.jobs = []; state.plans = {}; }
      renderAll();
      break;
    case 'resync': esi.clearCache('/characters/'); loadCharacter(); break;
    case 'source': useSource(value); if (value === 'demo') track('demo'); break;
    case 'analyse': state.pasteText = $('#paste').value; analysePaste(); track('paste-analyse'); break;
    case 'view': state.view = value; renderAll(); break;
    case 'set': setSetting(key, value); renderToolbar(); break;
    case 'size': {
      const on = S.sizes.includes(value);
      if (on && S.sizes.length === 1) { toast('At least one rig size must stay switched on.'); return; }
      S.sizes = RIG_SIZES.filter((s) => (s === value ? !on : S.sizes.includes(s)));
      store.set('settings', S);
      recompute();
      break;
    }
    case 'hub': {
      const on = S.hubs.includes(value);
      if (on && S.hubs.length === 1) return;
      S.hubs = on ? S.hubs.filter((h) => h !== value) : HUBS.map((h) => h.id).filter((h) => h === value || S.hubs.includes(h));
      if (!S.hubs.includes(S.planHub)) S.planHub = 'best';
      store.set('settings', S);
      recompute();
      break;
    }
    case 'sort':
      if (state.sort.key === key) state.sort.dir *= -1; else state.sort = { key, dir: key === 'name' ? 1 : -1 };
      renderView();
      break;
    case 'toggle': {
      const id = +value;
      if (state.open.has(id)) state.open.delete(id); else state.open.add(id);
      renderView();
      break;
    }
    case 'detail-hub': e.stopPropagation(); state.detailHub[+key] = value; renderView(); break;
    case 'refresh-market':
      state.market = {}; state.marketTs = {}; state.prices = null; state.systemFor = null;
      esi.clearCache('/markets/'); esi.clearCache('/industry/');
      recompute();
      break;
    case 'save-plan': {
      const p = state.plans[S.planHub] || state.plans.best;
      if (!$('#progress').hidden) { toast('Market data is still loading – save the plan once it has finished, so it reflects final prices.', true); break; }
      if (!p || !p.plan.length) { toast('Nothing to save: the plan has no jobs.', true); break; }
      savePlanSnapshot(p);
      saveFullPlan(p, state.plans[S.planHub] ? S.planHub : 'best');
      reprice();
      toast(`Plan saved (${p.plan.length} jobs). Track it on the Saved plans tab.`);
      track('save-plan');
      break;
    }
    case 'copy-plan': {
      const p = state.plans[S.planHub] || state.plans.best;
      if (!p) return;
      savePlanSnapshot(p);
      const rows = p.plan.map(({ job, res, hubId }) => `${job.rig.name}\t${res.runs}\t${hubName(hubId)}\t${Math.round(res.profit)}`);
      const txt = ['Rig\tRuns\tSell at\tExpected profit (ISK)', ...rows].join('\n');
      try { await navigator.clipboard.writeText(txt); toast('Build list copied and plan saved for the Sell desk.'); } catch { toast('Clipboard unavailable – plan saved for the Sell desk.', true); }
      renderAll();
      break;
    }
    case 'copy-shop': {
      const p = state.plans[S.planHub] || state.plans.best;
      if (!p) return;
      const shop = Object.entries(p.shopping);
      if (!shop.length) { toast('Nothing to buy: your hangars cover every input for this plan.'); break; }
      const txt = shop.map(([t, s]) => `${matName(t)} ${s.qty}`).join('\n');
      try { await navigator.clipboard.writeText(txt); toast(`Shopping list copied (${shop.length} items). Paste it into the multibuy window in game.`); } catch { toast('Clipboard unavailable.', true); }
      break;
    }
    case 'copy-code':
      try { await navigator.clipboard.writeText(SUPPORT.creatorCode); toast(`Creator Code ${SUPPORT.creatorCode} copied. Paste it at checkout in the EVE Store.`); }
      catch { toast(`Creator Code: ${SUPPORT.creatorCode}`); }
      track('creator-code-copy');
      break;
    case 'tip': track('tip-click'); break;
    case 'discord': track('discord-click'); break;
    case 'sp-select': state.selectedPlan = value; renderAll(); break;
    case 'sp-delete': {
      const p = state.savedPlans.find((x) => x.id === state.selectedPlan) || state.savedPlans[0];
      if (!p) break;
      if (!confirm(`Delete the plan saved ${fmtWhen(p.savedAt)} (${p.jobs.length} jobs)? Its built/sold ticks are lost and this can't be undone.`)) break;
      state.savedPlans = state.savedPlans.filter((x) => x.id !== p.id);
      state.selectedPlan = state.savedPlans[0]?.id || null;
      delete state.savedLive[p.id];
      persistSaved(); renderAll();
      break;
    }
    case 'sp-built':
    case 'sp-sold': {
      const p = state.savedPlans.find((x) => x.id === key);
      const sj = p?.jobs[+value];
      if (!sj) break;
      const L = state.savedLive[p.id]?.[+value];
      const now = Date.now();
      const lockCosts = () => ({ salvageCost: L?.salvageCost ?? sj.salvageCost, inputCost: L?.inputCost ?? sj.inputCost, jobCost: L?.jobCost ?? sj.jobCost, at: now });
      if (action === 'sp-built') {
        if (sj.built) { sj.built = null; sj.sold = null; } else sj.built = lockCosts();
      } else if (sj.sold) {
        sj.sold = null;
      } else {
        if (!sj.built) sj.built = lockCosts();
        sj.sold = { price: L && !L.noMarket ? L.price : sj.price, hub: L && !L.noMarket ? L.hubId : sj.hubId, at: now };
      }
      persistSaved(); reprice();
      break;
    }
    case 'sell-sort':
      if (state.sellSort.key === key) state.sellSort.dir *= -1; else state.sellSort = { key, dir: key === 'name' || key === 'loc' ? 1 : -1 };
      renderView();
      break;
    case 'close-modal': $('#modal').innerHTML = ''; break;
    default: break;
  }
});

document.addEventListener('change', (e) => {
  const t = e.target;
  if (t.dataset.spPrice) {
    const [pid, idx] = t.dataset.spPrice.split(':');
    const sj = state.savedPlans.find((x) => x.id === pid)?.jobs[+idx];
    const v = parseFloat(t.value);
    if (sj?.sold && v >= 0) { sj.sold.price = v; persistSaved(); reprice(); }
    return;
  }
  if (t.id === 'location') { state.location = t.value === 'all' ? 'all' : t.value; store.set('location', state.location); applyLocation(); return; }
  if (t.dataset.setting) setSetting(t.dataset.setting, t.type === 'checkbox' ? t.checked : t.value);
});
document.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.setting && (t.type === 'number' || t.type === 'text' || t.tagName === 'INPUT') && t.type !== 'checkbox') {
    // update value silently; full re-render happens after debounce via change/reprice
    const key = t.dataset.setting;
    const def = DEFAULT_SETTINGS[key];
    S[key] = typeof def === 'number' ? (Number.isNaN(parseFloat(t.value)) ? S[key] : parseFloat(t.value)) : t.value;
    store.set('settings', S);
  }
  if (t.id === 'paste') state.pasteText = t.value;
});
document.addEventListener('toggle', (e) => {
  const d = e.target;
  if (!(d instanceof HTMLDetailsElement) || !d.dataset.group) return;
  const open = new Set(store.get('openGroups', ['market']));
  if (d.open) open.add(d.dataset.group); else open.delete(d.dataset.group);
  store.set('openGroups', [...open]);
}, true);

async function pollStatus() {
  const el = $('#tq');
  try {
    const s = await esi.getStatus();
    el.className = 'tq online';
    el.querySelector('b').textContent = `${s.players.toLocaleString('en-US')} online`;
  } catch {
    el.className = 'tq offline';
    el.querySelector('b').textContent = 'unreachable';
  }
}

// ── boot ────────────────────────────────────────────────────────────────────
async function boot() {
  state.data = await fetch('data/rigs.json').then((r) => r.json());
  for (const [id, m] of Object.entries(state.data.materials)) {
    state.matNames.set(m.name.toLowerCase(), +id);
    m.salvage = m.group === 'Salvaged Materials';
  }
  for (const rig of state.data.rigs) {
    for (const mm of rig.mats) mm.s = state.data.materials[mm.t].salvage;
    state.rigById.set(rig.id, rig);
    state.rigNames.set(rig.name.toLowerCase(), rig.id);
  }
  historyCache.load();
  pollStatus(); setInterval(pollStatus, 60_000);

  try {
    const s = await auth.handleCallback();
    if (s) { state.source = 'esi'; store.set('source', 'esi'); toast(`Linked ${s.characterName}.`); track('character-login'); }
  } catch (e) { toast(e.message, true); }

  renderAll();
  if (state.source === 'esi' && auth.getSession()) loadCharacter();
  else if (state.source === 'paste' && state.pasteText.trim()) analysePaste();
  else if (state.source === 'demo') useSource('demo');
  else if (state.savedPlans.length) recompute();
}
boot().catch((e) => { console.error(e); toast(`Failed to start: ${e.message}`, true); });
