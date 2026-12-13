// ─────────────────────────────────────────────────────────────────────────────
//  RIGFORGE configuration
//
//  1. Register an application at https://developers.eveonline.com/applications
//       • Connection type:  Authentication & API Access
//       • Scopes:           see SCOPES below
//       • Callback URL:     the exact URL this app is served from, e.g.
//                           https://yourname.github.io/rigforge/   or   http://localhost:8080/
//  2. Paste the Client ID below.  No secret key is needed – the app uses the
//     PKCE flow, so it is safe to host it publicly as static files.
//
//  You can also override these at deploy time without editing this file by
//  defining window.RIGFORGE_CONFIG = { clientId: '...', callbackUrl: '...' }
//  in a <script> placed before the app module in index.html.
// ─────────────────────────────────────────────────────────────────────────────

const override = (typeof window !== 'undefined' && window.RIGFORGE_CONFIG) || {};

export const CLIENT_ID = override.clientId || 'a9be6a63a7e54fcda33042b575fb0cb9';

// Defaults to the page the app is served from (without index.html / query / hash).
export const CALLBACK_URL = override.callbackUrl ||
  (location.origin + location.pathname.replace(/index\.html$/i, ''));

// Ways visitors can support RIGFORGE. The tip button stays hidden while
// tipUrl is empty, so the panel shows just the Creator Code until a tip page exists.
export const SUPPORT = {
  creatorCode: override.creatorCode || 'WADD',
  creatorImage: 'assets/creator-code.png',   // set to '' to show the code as text instead
  storeUrl: 'https://store.eveonline.com/',
  tipUrl: override.tipUrl || 'https://ko-fi.com/waddenderas',
  tipLabel: override.tipLabel || 'Leave a tip on Ko-fi',
  // Discord invite for feedback, bug reports and feature requests ('' hides it)
  discordUrl: override.discordUrl || 'https://discord.gg/2MRzXEt7uf',
};

export const SCOPES = [
  'esi-assets.read_assets.v1',          // read hangar contents
  'esi-characters.read_blueprints.v1',  // detect owned blueprints + their ME
  'esi-universe.read_structures.v1',    // resolve citadel names for asset locations
];

export const HUBS = [
  { id: 'jita',    name: 'Jita',    region: 10000002, station: 60003760, label: 'Jita IV-4 CNAP' },
  { id: 'amarr',   name: 'Amarr',   region: 10000043, station: 60008494, label: 'Amarr VIII EFA' },
  { id: 'dodixie', name: 'Dodixie', region: 10000032, station: 60011866, label: 'Dodixie IX-20 FNAP' },
  { id: 'rens',    name: 'Rens',    region: 10000030, station: 60004588, label: 'Rens VI-8 BTT' },
  { id: 'hek',     name: 'Hek',     region: 10000042, station: 60005686, label: 'Hek VIII-12 BCF' },
];

export const DEFAULT_SETTINGS = {
  matValuation: 'sell',    // sell | buy | zero   – how hangar materials are valued
  sellMode: 'sell',        // sell (list a sell order) | buy (dump into buy orders)
  salesTax: 3.375,         // % (Accounting V)
  brokerFee: 1.5,          // % (Broker Relations V, no standings)
  system: 'Jita',          // manufacturing solar system (for cost index)
  costIndexOverride: '',   // % – leave blank to use live index
  facilityTax: 0.25,       // % (NPC station)
  scc: 4.0,                // % SCC surcharge
  structMatBonus: 0,       // % material reduction from structure + rigs
  structCostBonus: 0,      // % job-cost reduction from structure
  outlierX: 3,             // flag hub prices > N × global / 30-day average as outliers (0 = off)
  liquidityCheck: true,    // cap recommended runs by regional sales history
  sellWindow: 14,          // days you're willing to wait to sell the output
  marketShare: 25,         // % of the region's daily sales you expect to capture
  meT1: 10,                // assumed ME for T1 blueprints you don't own
  meT2: 2,                 // assumed ME for T2 blueprints you don't own (invented BPC)
  useOwnedBp: true,        // use ME from blueprints found on the character
  ownedOnly: false,        // only list rigs whose blueprint the character owns
  tech: 'all',             // all | 1 | 2
  sizes: ['Small', 'Medium', 'Large', 'Capital'],   // rig sizes switched on (any combination, at least one)
  hubs: ['jita', 'amarr', 'dodixie', 'rens', 'hek'],
  planHub: 'best',         // best | <hub id>
  metric: 'profit',        // profit | margin | perRun
};
