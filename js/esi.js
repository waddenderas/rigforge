// ESI (EVE Swagger Interface) client – public + authenticated endpoints.
// ESI is called without a version prefix and pinned to a compatibility date.
// CCP keeps at least a year of backward compatibility for a given date, so a
// change on their side won't quietly alter the data this app reads. To adopt
// newer API behaviour, move the date forward and test the app (Demo mode and a
// character login) before publishing.
const ESI = 'https://esi.evetech.net';
export const COMPAT_DATE = '2026-11-30';
const withCompat = (url) => `${url}${url.includes('?') ? '&' : '?'}compatibility_date=${COMPAT_DATE}`;

// ── concurrency limiter ─────────────────────────────────────────────────────
class Limiter {
  constructor(n) { this.n = n; this.active = 0; this.queue = []; }
  run(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject });
      this._next();
    });
  }
  _next() {
    while (this.active < this.n && this.queue.length) {
      const { fn, resolve, reject } = this.queue.shift();
      this.active++;
      fn().then(resolve, reject).finally(() => { this.active--; this._next(); });
    }
  }
}
const limiter = new Limiter(12);
const historyLimiter = new Limiter(6);   // history endpoint is heavier – be gentle
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── response cache (respects ESI Expires header, min 60s) ───────────────────
const cache = new Map();
export function clearCache(prefix = '') {
  for (const k of cache.keys()) if (k.includes(prefix)) cache.delete(k);
}

export class EsiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function request(url, { token, method = 'GET', body, noCache, queue = limiter } = {}) {
  const key = `${method} ${url} ${body ? JSON.stringify(body) : ''} ${token ? 'auth' : ''}`;
  const hit = !noCache && cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;

  const value = await queue.run(async () => {
    for (let attempt = 0; ; attempt++) {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      if (body) headers['Content-Type'] = 'application/json';
      let res;
      try {
        res = await fetch(withCompat(url), { method, headers, body: body ? JSON.stringify(body) : undefined });
      } catch (e) {
        if (attempt < 3) { await sleep(800 * (attempt + 1)); continue; }
        throw new EsiError(0, `Network error contacting ESI (${e.message})`);
      }
      if (res.ok) {
        const data = res.status === 204 ? null : await res.json();
        const pages = parseInt(res.headers.get('X-Pages') || '0', 10) || null;
        const exp = Date.parse(res.headers.get('Expires') || '') || 0;
        return { data, pages, expires: Math.max(exp, Date.now() + 60_000) };
      }
      const retryable = [420, 429, 500, 502, 503, 504].includes(res.status);
      if (retryable && attempt < 4) {
        const ra = parseFloat(res.headers.get('Retry-After') || '') || 0;
        await sleep(Math.max(ra * 1000, 1000 * 2 ** attempt));
        continue;
      }
      let msg = res.statusText;
      try { msg = (await res.json()).error || msg; } catch { /* ignore */ }
      throw new EsiError(res.status, `ESI ${res.status}: ${msg}`);
    }
  });
  cache.set(key, { value, expires: value.expires });
  return value;
}

const get = async (path, opts) => (await request(ESI + path, opts)).data;

// Fetch every page of a paged endpoint.
async function getPaged(path, opts = {}) {
  const sep = path.includes('?') ? '&' : '?';
  const first = await request(`${ESI}${path}${sep}page=1`, opts);
  let out = first.data || [];
  if (first.pages && first.pages > 1) {
    const rest = await Promise.all(
      Array.from({ length: first.pages - 1 }, (_, i) => request(`${ESI}${path}${sep}page=${i + 2}`, opts)));
    for (const r of rest) out = out.concat(r.data || []);
  } else if (!first.pages && out.length >= 1000) {
    // X-Pages not exposed – walk until a short / missing page
    for (let p = 2; ; p++) {
      let r;
      try { r = await request(`${ESI}${path}${sep}page=${p}`, opts); } catch (e) { if (e.status === 404) break; throw e; }
      out = out.concat(r.data || []);
      if (!r.data || r.data.length < 1000) break;
    }
  }
  return out;
}

// ── public endpoints ────────────────────────────────────────────────────────
export const getStatus = () => get('/status/', { noCache: true });

/** CCP-wide prices: `adjusted` drives job-cost EIV, `reference` (average traded price) is a sanity baseline. */
export async function getGlobalPrices() {
  const rows = await get('/markets/prices/');
  const adjusted = {}, reference = {};
  for (const r of rows) {
    adjusted[r.type_id] = r.adjusted_price ?? r.average_price ?? 0;
    reference[r.type_id] = r.average_price || r.adjusted_price || 0;
  }
  return { adjusted, reference };
}

export async function resolveSystem(name) {
  const res = await get('/universe/ids/', { method: 'POST', body: [name] });
  const sys = res && res.systems && res.systems[0];
  return sys || null;
}

export async function getManufacturingIndex(systemId) {
  const rows = await get('/industry/systems/');
  const row = rows.find((r) => r.solar_system_id === systemId);
  if (!row) return 0;
  const ci = row.cost_indices.find((c) => c.activity === 'manufacturing');
  return ci ? ci.cost_index : 0;
}

export async function getNames(ids) {
  const out = {};
  const list = [...new Set(ids)];
  for (let i = 0; i < list.length; i += 1000) {
    const chunk = list.slice(i, i + 1000);
    try {
      const rows = await get('/universe/names/', { method: 'POST', body: chunk });
      for (const r of rows) out[r.id] = r.name;
    } catch {
      // one bad id fails the whole batch – fall back to one by one
      await Promise.all(chunk.map(async (id) => {
        try { const [r] = await get('/universe/names/', { method: 'POST', body: [id] }); out[id] = r.name; } catch { /* unknown */ }
      }));
    }
  }
  return out;
}

/** Order book summary for a type at a hub station. */
export async function getHubBook(hub, typeId) {
  const orders = await getPaged(`/markets/${hub.region}/orders/?order_type=all&type_id=${typeId}`);
  let sell = Infinity, buy = 0, sellVol = 0, buyVol = 0, sellOrders = 0, buyOrders = 0;
  for (const o of orders) {
    if (o.location_id !== hub.station) continue;
    if (o.is_buy_order) { buyOrders++; buyVol += o.volume_remain; if (o.price > buy) buy = o.price; }
    else { sellOrders++; sellVol += o.volume_remain; if (o.price < sell) sell = o.price; }
  }
  return {
    sell: sell === Infinity ? null : sell, buy: buy || null,
    sellVol, buyVol, sellOrders, buyOrders,
  };
}

/** Daily regional market history for a type. ESI refreshes it once a day at downtime. */
export async function getHistory(regionId, typeId) {
  const r = await request(`${ESI}/markets/${regionId}/history/?type_id=${typeId}`, { queue: historyLimiter });
  return { rows: r.data || [], expires: r.expires };
}

// ── authenticated endpoints ─────────────────────────────────────────────────
export const getAssets = (charId, token) => getPaged(`/characters/${charId}/assets/`, { token, noCache: true });
export const getBlueprints = (charId, token) => getPaged(`/characters/${charId}/blueprints/`, { token, noCache: true });
export async function getStructureName(id, token) {
  try { return (await get(`/universe/structures/${id}/`, { token })).name; } catch { return null; }
}
