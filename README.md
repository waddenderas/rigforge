# RIGFORGE — Salvage & Rig Industry Console

A web app for EVE Online industrialists. It:

1. **Reads your character's hangars** through EVE SSO + ESI (including salvage inside containers and ships), grouped by station / structure.
2. **Extracts every rig manufacturing input**: T1 and T2 salvage, R.A.M. tools and Miniature Electronics. That is 45 material types, derived from the Static Data Export rather than hard-coded.
3. **Finds every Tech 1 and Tech 2 rig you can build** (642 blueprints, all sizes) and the maximum number of runs your **salvage** supports, using CCP's material formula with blueprint ME and structure bonuses. Other inputs (R.A.M. tools, Miniature Electronics) never limit runs. They are used from stock first and the rest is costed as a purchase.
4. **Prices each job at Jita, Amarr, Dodixie, Rens and Hek** with live ESI order books: salvage, purchased inputs, job installation cost (live system cost index, facility tax, SCC surcharge), sales tax and broker fees.
5. **Checks each hub region's 30-day sales history** and caps every recommendation at what the market can realistically absorb.
6. **Lists the jobs with expected profit, margin and sale likelihood per hub**, marks the best hub, and builds a **build plan** that splits the shared salvage between rigs and lists the extra non-salvage inputs to buy.
7. **Sell desk:** finds the finished rigs already in your hangars, prices them at every hub *now*, recommends where to sell each one, and shows the gain or loss against selling in Jita. Prices move while jobs are running, so the hub chosen at build time may no longer be best.

No backend is needed. It is plain HTML/CSS/JS with no build step, so any static host works.

---

## Quick start (local)

```powershell
powershell -ExecutionPolicy Bypass -File tools\serve.ps1
```

Open <http://localhost:8080/>. **Demo** and **Paste** modes work immediately. Logging in with a character needs the one-time ESI registration below.

## Registering the ESI application (once per deployment)

1. Go to <https://developers.eveonline.com/applications> → **Create new application**.
2. Connection type: **Authentication & API Access**.
3. Scopes:
   - `esi-assets.read_assets.v1`: hangar contents
   - `esi-characters.read_blueprints.v1`: owned blueprints and their ME
   - `esi-universe.read_structures.v1`: citadel names for asset locations
4. Callback URL: the exact URL the app is served from, including the trailing slash, e.g.
   `http://localhost:8080/` or `https://yourname.github.io/rigforge/`
5. Copy the **Client ID** into `js/config.js` (`CLIENT_ID`), or set it without editing code by uncommenting the
   `window.RIGFORGE_CONFIG = { clientId: '…' }` line in `index.html`.

The app uses the **PKCE** flow, so there is **no secret key** and the Client ID is safe to publish.
An application allows one callback URL, so register one application per deployment (e.g. one for localhost and one for production).

## Hosting & sharing

Upload the folder as-is to any static host:

| Host | How |
|---|---|
| **GitHub Pages** | Push the folder to a repo → Settings → Pages → deploy from branch. Callback: `https://<user>.github.io/<repo>/` |
| **Netlify / Cloudflare Pages** | Drag-and-drop the folder (no build command, publish dir = root). |
| **Any web server** | Serve the files over HTTPS. |

Everyone you share the URL with logs in with their own character. Tokens are stored only in **their** browser
(`localStorage`). Nothing goes through your server: the browser talks directly to `login.eveonline.com` and `esi.evetech.net`.

## How the numbers are calculated

| Item | Formula / source |
|---|---|
| Materials per job | `max(runs, ceil(round(base × runs × (1 − ME/100) × (1 − structureBonus/100), 2)))` |
| Max runs | Largest run count where every **salvage** requirement ≤ stock (binary search). Non-salvage inputs don't limit runs |
| Salvage value | Hub lowest sell (default), hub highest buy, or zero. Choose in **Parameters → Market** |
| Other inputs | R.A.M. / Miniature Electronics: units in stock are valued like salvage, and the shortfall is bought at the hub's lowest sell |
| Sales history | `GET /markets/{region}/history` for the hub's region, last 30 days. Cached in the browser until the next downtime |
| Sellable units | `avg units sold per day × your share of sales × sell window` (defaults 25% and 14 days, under **Parameters → Sale likelihood**) |
| Sale likelihood | `min(1, sellable ÷ units produced)`. Days to sell = `units ÷ (daily volume × share)` |
| Recommended runs | `min(salvage runs, floor(sellable ÷ output per run))`. "Expected profit" and the best hub use this run count |
| Job cost | `EIV × (systemCostIndex × (1 − structureCostBonus) + facilityTax + SCC)`, where EIV = Σ base qty × CCP adjusted price |
| Revenue | Units × hub lowest sell (or highest buy) − sales tax − broker fee (broker only when listing sell orders) |
| Margin | Profit ÷ gross sales |
| Outlier guard | Hub prices above *N ×* CCP's global average traded price or the region's 30-day average (default 3×) are flagged ⚠ and left out of "best hub" and the plan. These are troll or stale single listings, common for rigs. |
| Build plan | Greedy: take the rig with the highest profit per run, build as many runs as salvage allows **capped at its sellable runs**, remove the salvage and in-stock inputs it uses, repeat. The plan footer lists every non-salvage input still to buy. **Copy build list** also outputs it in EVE multibuy format |

Defaults assume Accounting V / Broker Relations V, an NPC station in Jita, ME 10 for T1 and ME 2 for invented T2 BPCs.
Everything can be changed under **Parameters**. If you are logged in and own a blueprint, its real ME is used.

## Sell desk

| Item | How it works |
|---|---|
| Rigs found | Every rig type in your assets (hangars, containers, ship cargo), grouped by location. Rigs fitted to ships (`RigSlot0-2`) are skipped because they can't be sold. Paste mode picks up rig lines from the pasted list too |
| Hub prices | Live lowest sell (or highest buy, per **Sell finished rigs via**) at each active hub station. Jita is always priced, even if switched off, because it is the reference |
| Recommended hub | The hub with the highest **expected net proceeds**: net price after tax and broker × units the region can absorb in your sell window (when the sale-likelihood check is on). Outlier listings are never recommended |
| Δ vs Jita | Recommended hub price − Jita price, per unit and as %, plus the net total difference for the whole stack |
| Since plan | **Save plan** or **Copy build list** on the Build plan tab saves each rig's planned hub and price (kept 60 days, in the browser). The Sell desk then shows the planned price vs today's price at that hub, and flags **Moved → hub** when a different hub is now better |

Hauling cost and travel time aren't included. The **Location** column and a *here* tag on the hub where the stack already sits help you judge whether moving it is worth it.

## Updating static data after an EVE patch

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-data.ps1
```

This downloads the SDE CSV conversion from fuzzwork.co.uk and regenerates `data/rigs.json`.

## Project layout

```
index.html          app shell
css/style.css       theme
js/config.js        Client ID, scopes, trade hubs, default parameters
js/auth.js          EVE SSO v2 (PKCE)
js/esi.js           ESI client: paging, caching, retries, concurrency limit
js/engine.js        manufacturing math, pricing, build-plan allocation
js/app.js           UI and data flow
data/rigs.json      generated rig blueprints + materials
tools/build-data.ps1  regenerates data/rigs.json from the SDE
tools/serve.ps1       local dev server
```

## Known limitations

- Prices come from the hub station's order book. Sales history is only published per **region**, so volume includes trades outside the hub station (in practice the hub dominates its region).
- The sale model assumes steady demand and a fixed share. It doesn't simulate undercutting or price drops when you list a large batch.
- History is fetched only for hub/rig pairs that are profitable, so the first load after downtime takes longer (roughly 20 s for a large stockpile).
- Build time is shown but not used to rank jobs (no ISK/hour).
- Invention (making T2 BPCs) is out of scope. T2 jobs assume you already hold the BPC.

---

EVE Online and the EVE logo are the registered trademarks of CCP hf. All rights are reserved worldwide.
RIGFORGE is a third-party tool and is not affiliated with or endorsed by CCP hf.
