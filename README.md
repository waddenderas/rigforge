# RIGFORGE

**Salvage and rig industry console for EVE Online.**

### ▶ Use it here: https://waddenderas.github.io/rigforge/

Nothing to install. It runs in your browser.

---

## What it does

You tell RIGFORGE what salvage you have. It then works out which rigs you can build with it, what each job would cost and earn at the five main trade hubs, and how many of each rig the market will actually buy.

- **Reads your hangars** (including salvage inside containers and ships) once you log in with your character.
- **Finds every T1 and T2 rig you can build** from that salvage, at every size, and how many runs your salvage supports.
- **Prices each job at Jita, Amarr, Dodixie, Rens and Hek** with live market data: materials, job installation cost, sales tax and broker fees.
- **Checks 30 days of sales history** so it doesn't recommend building 40 rigs that sell 2 a week.
- **Builds a plan** that shares your salvage between the most profitable rigs and gives you a shopping list for the other inputs that you can paste straight into EVE's multibuy window.
- **Sell desk:** finds finished rigs already in your hangars and tells you which hub to sell each one at today.

## Three ways to use it

| Mode | What you do | Logs in? |
|---|---|---|
| **ESI link** | Log in with your EVE character. RIGFORGE reads your hangars and blueprints. | Yes |
| **Paste** | In game, open your hangar in list view, select all (Ctrl+A), copy (Ctrl+C) and paste it in. | No |
| **Demo** | Loads a sample haul so you can see how it works. | No |

Market prices work in every mode.

## Is it safe to log in?

RIGFORGE asks EVE for read-only access to three things:

- your assets (to find salvage and finished rigs)
- your blueprints (to use their real ME)
- structure names (to show where your items are)

It can't move, sell or change anything.

Your login token is stored only in your own browser. RIGFORGE has no server: your browser talks directly to CCP's login and ESI servers, and nothing about your character is sent to me or anyone else. Clicking **Log out** removes the token. You can also revoke access at any time on the [EVE third-party apps page](https://community.eveonline.com/support/third-party-applications/).

All the code is in this repository if you'd like to check it.

## Privacy

- **No cookies and no accounts.** Your settings, saved plans and login token are kept in your browser's local storage, on your own device.
- **Visit counts.** The site uses [GoatCounter](https://www.goatcounter.com/) to count visits and a few anonymous events (a character login, Demo mode used, a pasted list analysed). It does not use cookies or record who you are. Character names, assets and the login code are never sent to it.
- **Fonts and images** load from Google Fonts and CCP's image server.

## Problems and suggestions

Found a bug, or a number that looks wrong? Please open an issue on the **Issues** tab of this repository. A screenshot and the rig or hub involved help a lot.

---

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
| Build plan | Greedy: take the rig with the highest profit per run, build as many runs as salvage allows **capped at its sellable runs**, remove the salvage and in-stock inputs it uses, repeat. With **Best hub per rig**, each job's hub is re-chosen for the runs actually allocated. The plan footer lists every non-salvage input still to buy. **Save plan** stores the whole plan on the **Saved plans** tab. **Copy build list** copies the jobs as tab-separated text that pastes into a spreadsheet. **Copy shopping list** copies the inputs to buy, ready for EVE's multibuy window |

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

## Known limitations

- Prices come from the hub station's order book. Sales history is only published per **region**, so volume includes trades outside the hub station (in practice the hub dominates its region).
- The sale model assumes steady demand and a fixed share. It doesn't simulate undercutting or price drops when you list a large batch.
- History is fetched only for hub/rig pairs that are profitable, so the first load after downtime takes longer (roughly 20 s for a large stockpile).
- Build time is shown but not used to rank jobs (no ISK/hour).
- Invention (making T2 BPCs) is out of scope. T2 jobs assume you already hold the BPC.

---

## For developers

RIGFORGE is plain HTML, CSS and JavaScript with no build step and no backend, so any static host works.

### Run it locally

```powershell
powershell -ExecutionPolicy Bypass -File tools\serve.ps1
```

Open <http://localhost:8080/>. **Demo** and **Paste** modes work straight away. Logging in with a character needs an ESI application whose callback is the localhost address (see below).

### Register an ESI application (once per deployment)

1. Go to <https://developers.eveonline.com/applications> and choose **Create new application**.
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

### Hosting your own copy

Upload the folder as it is to any static host:

| Host | How |
|---|---|
| **GitHub Pages** | Push the folder to a repo, then Settings → Pages → deploy from branch. Callback: `https://<user>.github.io/<repo>/` |
| **Netlify / Cloudflare Pages** | Drag and drop the folder (no build command, publish dir = root). |
| **Any web server** | Serve the files over HTTPS. |

If you host your own copy, remove or replace the GoatCounter script in `index.html`, otherwise your visits are counted on this site's dashboard.

### ESI compatibility date

ESI calls go to unversioned routes with a `compatibility_date` parameter, set by `COMPAT_DATE` in `js/esi.js`. CCP keeps at least a year of backward compatibility for a given date. To pick up newer ESI behaviour, move the date forward, test Demo mode and a character login, then publish.

### Saved plans

**Save plan** on the Build plan tab stores the full plan (every job, its runs, hub, prices, costs and profit) in the browser, up to 30 plans. Saving is blocked while market data is still loading, so a plan always reflects final prices. The **Saved plans** tab lists each plan as a card (date, hub mode, saved → live profit, built/sold progress). Selecting one shows:

| Column | What it shows |
|---|---|
| Built / Sold | Tick boxes per job, kept with the plan. Ticking **Built** locks that job's salvage, input and job costs at the prices of that moment, because you've paid them. Ticking **Sold** locks the sale price, which is editable so you can enter what you actually got. Sold also marks the job built, and unticking Built clears Sold |
| Sell at | The saved hub. For plans saved with **Best hub per rig**, unsold jobs re-pick their hub live from the active hubs, weighing net proceeds by sale likelihood. A changed hub shows as **saved → new, best hub moved**. Plans saved for a single hub stay on that hub |
| Unit price / Costs | Saved value → live value, with the % change |
| Profit now / Δ profit | Live profit with today's order books, taxes, fees and job-cost parameters (locks applied), and the difference from the saved plan |
| Margin | Saved → live margin, with the change in percentage points |

The summary strip totals saved vs live profit, the overall delta and margin shift, and realised profit on sold jobs against what was planned for them. **Delete this plan** removes the selected plan after a confirmation. The Sell desk's *Since plan* column keeps working as before.

## Updating static data after an EVE patch

```powershell
powershell -ExecutionPolicy Bypass -File tools\build-data.ps1
```

This downloads the SDE CSV conversion from fuzzwork.co.uk and regenerates `data/rigs.json`.

### Project layout

```
index.html          app shell
css/style.css       theme
js/config.js        Client ID, scopes, trade hubs, default parameters
js/auth.js          EVE SSO v2 (PKCE)
js/esi.js           ESI client: paging, caching, retries, concurrency limit, compatibility date
js/engine.js        manufacturing math, pricing, build-plan allocation
js/app.js           UI and data flow
data/rigs.json      generated rig blueprints + materials
tools/build-data.ps1  regenerates data/rigs.json from the SDE
tools/serve.ps1       local dev server
```

---

EVE Online and the EVE logo are the registered trademarks of CCP hf. All rights are reserved worldwide.
RIGFORGE is a third-party tool and is not affiliated with or endorsed by CCP hf.
