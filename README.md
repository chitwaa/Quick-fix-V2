# QuickFix

On-demand skilled workers, Yango-style. Customers request a plumber, electrician, carpenter, painter or welder. Every verified technician within 5 km is notified, the first to accept gets the job, and the customer watches them arrive live with distance and ETA. **Money sits in the technician's QuickFix wallet, and QuickFix keeps a commission on every job.**

## What's in the box

| Flow | Where |
| --- | --- |
| Logo splash, then sign in as Customer or Technician with phone number + demo code | `public/index.html`, `public/login.html` |
| Customer: pick service, drag pin, request, live tracking, chat, call, pay from QuickFix balance, rate; Profile tab with deposits and withdrawals | `public/customer.html` |
| Technician: register + upload documents, verification, go online, job offers, drive to customer, chat, wallet | `public/onboarding.html`, `public/worker.html` |
| Admin: commission earned, money held in wallets, approve/reject technicians, view documents, change commission %, manage admins | `public/admin.html` |
| API (TypeScript serverless function) | `api/index.ts` -> `server/` |
| Frontend logic (TypeScript, bundled by esbuild) | `src/client/` |

### How the money works
- **Customers pay from a QuickFix balance.** They **deposit** money (simulated mobile-money top-up, K10 to K10,000 at a time) from the Profile tab and can **withdraw** what is left. Paying a job takes the amount from that balance; if it is short, the Pay button turns into "Top up K…".
- **Customers pay QuickFix, never the technician.** There is no cash option: the money moves from the customer's balance to the platform, and QuickFix keeps its commission (default **15%**, editable in the admin dashboard) before crediting the technician's wallet. The commission is recorded on every payment (`commission_amount`, `worker_payout_amount`).
- The technician's share stays in their in-app wallet until they **withdraw** it (Earnings tab, minimum K10, to MTN MoMo / Airtel Money / Zamtel Kwacha).
- All deposits and withdrawals are **simulated**: balances change and are logged, but no real money moves.
- **Price:** negotiated and locked before the technician travels (see "How a job works"); the customer pays exactly the agreed price.
- **Admins can withdraw QuickFix's own earnings** (the commission): the dashboard shows what is available (commission earned less what has already been taken out), with a withdrawal log. Simulated like the others.
- Admin dashboard shows total commission earned, gross job value, money held for customers and technicians, and money withdrawn.

### Sessions
Sessions end after **30 minutes without activity** (`SESSION_IDLE_MIN`). The app renews the session while the person is really using it, and also signs them out after **15 minutes of not touching it**, with a 60-second "Still there?" warning first. Technicians who are online or on a job, and customers with a live request, are exempt, so nobody is signed out mid-job. Admins are never exempt. Tokens issued under the old 30-day policy stop working, so everyone signs in once after this deploy.

### Technician verification
- **Uploads are validated:** only real JPG, PNG, WebP, GIF or PDF files are accepted (as base64 data); anything else, including SVG, HTML or text with quotes or tags, is refused, because these files are shown in the admin's browser.
- **Admin review screen:** applicants are listed with their photo and a filter (Needs review / Verified / Rejected / All). Selecting one shows everything they submitted (personal details, trades, experience, rates, biography, previous work, next of kin) with **every uploaded document displayed inline** (click one to enlarge it, with previous/next), automatic checks (required documents, NRC format, age, next of kin), and Approve / Reject (with quick reasons the technician sees).
- Registration collects NRC, certificates, proof of address, a **profile photo** and **next of kin** (name, relationship and a phone number different from the technician's). Admins see the next of kin next to each application.
- The profile photo uploaded at registration is the picture customers see on the technician card when a job is accepted, and the technician's own avatar. Technicians can change it from the Profile tab.

### How a job works
1. **Request.** The customer picks a service. Their location is the **device's real location** (it can't be dragged, so the technician comes to where the phone is). The customer's map shows the **online, free technicians** around them, live.
2. **First to accept wins.** The request goes to every eligible technician within **5 km** (`MATCH_RADIUS_KM`) at once (verified, online with a fresh location, free, has the trade, hasn't declined). Whoever taps **Accept** first gets the job; saves are compare-and-set, so simultaneous taps still produce exactly one winner. If nobody accepts within 60 seconds, or everyone declines, the customer sees "No technician available".
3. **Agree a price (nobody travels yet).** The service's starting price is the **minimum**. The customer and technician chat about the problem, then either side proposes a price (the minimum up to 3x it) and the other accepts or counters. **A customer can only agree a price their available balance covers** (if it falls short, the Agree button becomes "Top up K… to agree"), and agreeing sets that amount aside straight away, so the technician knows the money is there before they travel. Once someone accepts, the price is **agreed and locked**: neither side can change it, not on the road, not while working, not at completion. A technician who can't agree can let the job go (until a price is agreed), and it goes back out to the other technicians.
   If a negotiation goes nowhere for 20 minutes (`NEGOTIATION_MIN`), the job goes back out to the other technicians. Letting a job go clears everything agreed with that technician. Money agreed for a job in progress stays set aside and can't be withdrawn until the job is paid.
4. **Travel.** The moment the price is agreed (by whichever side says yes last) the technician **sets off automatically**: turn-by-turn navigation and voice start on their phone, and the customer sees them move on the map with distance and ETA. Arrival is auto-detected within 60 m. Then `arrived -> in_progress -> completed -> paid`.
5. **Everything goes through QuickFix.** Phone numbers are never shown to the other side (no call buttons) and phone numbers, emails and messaging-app names typed into chat are masked, so deals can't move off the platform. Customers pay from their QuickFix balance, technicians are paid from the wallet.

### Real people only (no simulation)
Everything is live: real accounts, real technicians, real phone GPS.
- **Sign-in:** open the app (logo splash), pick Customer or Technician, enter your phone number. A new number is asked for a name, then both new and returning numbers enter the verification code, which is **always `123456`** for now (no SMS gateway yet). The phone number is tied to the account, so signing in with it always returns the same account. Change the code with `DEMO_OTP`.
- **Matching:** see "How a job works" above.
- **Chat:** once a technician accepts, both people get a message button (in-app chat, polled every 2 s).
- **Pre-verified technician:** set `SEED_WORKER_PHONE` and optionally `SEED_WORKER_NAME`; that person is created as a verified welder and signs in with the phone number and the demo code. Other technicians register with documents and an admin approves them.
- **Admin:** signs in with an **email address and password only** at `/login.html?role=admin`. Set `ADMIN_EMAIL` (one or several, comma-separated) and `ADMIN_PASSWORD` (10+ characters); the account is created for you and changing the password variable rotates it. Five wrong attempts lock it for 15 minutes. Any admin can add more admins from the dashboard (name, email, password), and remove admins that were added there. Admins set up through `ADMIN_EMAIL` can only be changed in the server settings.

### Installable app (PWA)
QuickFix installs to the home screen like a native app (Android/Chrome shows an install card, iOS Safari shows "Share, then Add to Home Screen" instructions).
- `public/manifest.webmanifest` defines the app, icons and two home-screen shortcuts (Book a technician, Technician app). The installed app opens `/launch`, which sends signed-in users straight to their dashboard.
- `public/sw.js` precaches the app shell and serves it network-first with a 3 s timeout, so pages load fast on weak connections and still open offline (with `offline.html` as the fallback). **API calls are never cached**, so jobs, locations and wallet balances are always live. Map tiles are cached (bounded), so revisited areas still render.
- An offline banner appears when the connection drops and confirms when it returns.
- Service workers need HTTPS, which Vercel provides (`localhost` also works). After changing the precache list in `sw.js`, bump `VERSION` so old caches are cleared.
- Icons are generated by `npm run icons` (`scripts/make-icons.mjs`) and committed.

### Location (`src/client/locate.ts`)
Phones and browsers hold location back in several ways, so the app handles each one:
- **One shared GPS watch per page**, so the browser is asked once instead of on every screen.
- **Slow GPS indoors** falls back to a quick network fix, then to the last position the phone reported in the past 20 minutes (with a note that it is the last known spot). A permission prompt left unanswered times out instead of hanging the page.
- **Blocked location** (Chrome blocks a site after its prompt is dismissed a few times; Safari after "Don't Allow") shows step-by-step instructions for that browser (iPhone Safari, iPhone Chrome, Android Chrome, installed app, desktop), with Try again. The app recovers by itself as soon as location is allowed in the settings, and restarts the GPS watch when it comes back from a locked screen (iOS can stop it silently).
- **Approximate location** (Android 12+ / iOS "Precise: Off") triggers a hint to turn on Precise Location.
- A technician's position is only ever sent from a real fix: no fix, no heartbeat.
- Location only works on `https://` (or `localhost`); the app says so if opened over plain http.

### Voice navigation (technician app)
When a technician taps **Accept job**, a female voice says "Welcome to Quick Fix", summarises the job, and then gives turn-by-turn road directions to the customer, Yango-style ("In 300 metres, turn right onto Manchinchi Road", "You have arrived at your destination"). A dark banner at the top of the map shows the next turn, its distance and the street name, and the route is drawn along real roads. Payment is announced too ("Job paid. 127 kwacha 50 ngwee has been added to your wallet").
- Speech uses the browser's built-in speech synthesis, so it needs no API key and works in the installed PWA. It picks a female English voice when the device has one (Google UK English Female, Microsoft Aria/Zira, Apple Samantha/Karen, and so on). The exact voice depends on the phone or laptop.
- Directions come from the public OSRM demo server (OpenStreetMap road data, no key). It is fair-use only, so for a real launch self-host OSRM or use a keyed provider (OpenRouteService, Mapbox) by changing `OSRM` in `src/client/nav.ts`. If routing is unreachable the app says so and falls back to the straight line on the map.
- Browsers only allow speech after a tap, and the Accept tap provides that. If the app is reopened mid-job the speaker button turns to "off"; tap it to re-enable.
- The speaker button in the top bar turns voice guidance on or off (remembered on the device).
- The position comes from the technician's phone GPS, and going off-route triggers "Recalculating".

## Run locally

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # end-to-end API test (accounts -> match -> negotiate -> track -> pay -> commission) + storage-design tests
npm run typecheck
```
Locally, data is stored in `.data/` (git-ignored): `db.json` plus `rows.json`. Delete the folder to reset.

To try everything locally, run with `ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=some-long-password SEED_WORKER_PHONE=0977123456`, then sign in at `/login.html?role=admin`.

## Deploy to Vercel (free)

1. Push this repo to GitHub, then **Vercel -> Add New Project -> import it**. Framework preset: *Other*. `vercel.json` already sets the build command (`npm run build`) and output directory (`public`).
2. **Add storage (Supabase, recommended):** create a free project at supabase.com, open *SQL Editor -> New query*, paste [`supabase/schema.sql`](supabase/schema.sql) and run it (creates one locked-down `qf_kv` table). Then in Vercel add `SUPABASE_URL` (Project Settings -> API, e.g. `https://xxxx.supabase.co`) and `SUPABASE_SERVICE_ROLE_KEY` (the `service_role` / secret key, **server-side only, never expose it in the browser**). (Optional, recommended once there is real traffic: the last statement in that file adds an index that makes chat/ledger/history reads fast.) **Without Supabase configured, the API falls back to in-memory storage that resets on cold starts** (fine for a quick look, not for a demo you care about).
3. **Set env vars** (Project -> Settings -> Environment Variables):
   - `SESSION_SECRET` - any long random string (signs login tokens). **Required.**
   - `ADMIN_EMAIL` and `ADMIN_PASSWORD` - the admin account (email + password sign-in).
   - `SEED_WORKER_PHONE`, `SEED_WORKER_NAME` - the pre-verified welder (see above).
   - Optional: `COMMISSION_RATE` (default `0.15`), `DRIVE_SPEED_KMH` (ETA estimate, default 25).
4. Deploy. Visit `/api/health` to confirm `"store":"supabase"` (if the database is unreachable it returns HTTP 500 with the reason).

### Notes / limits to know about
- **No websockets on Vercel functions**, so live tracking uses 2-3 s polling. This is plenty for a demo. Supabase's free tier has no per-request cap, but free projects pause after a week of inactivity (resume from the dashboard).
- **How data is stored.** A small **hot document** (one row, saved with compare-and-set so simultaneous requests can never overwrite each other and money moves atomically) holds accounts, technician profiles, settings, running totals and the jobs that are still open. Everything that grows without bound has its own rows in the same `qf_kv` table: chat (`msg:<job>:<time>`), wallet and balance history (`led:<owner>:<time>:<id>`), finished jobs (`job:<id>` plus a per-person index `uj:<person>:<time>:<job>`), live technician positions (`presence:<technician>`) and uploaded documents (`doc:<id>`). Finished jobs leave the hot document 15 minutes after they end (`ARCHIVE_AFTER_MIN`) but stay readable, listed in history and rate-able. Because the hot document is proportional to the number of accounts and open jobs, **not** to how long the platform has been running, chatting, paying or tracking doesn't make requests slower.
- **Why it stays fast.** Technician heartbeats (the most frequent request) skip the hot document entirely and write one tiny row; the hot document is only re-downloaded when its version has changed (a cheap version probe otherwise); the admin dashboard reads running totals instead of scanning payments. Measured in the storage test: after 26 paid jobs, 120 chat messages and 40 heartbeats the hot document is about 7 KB, and 40 heartbeats cause zero writes to it.
- **Where this stops.** The hot document still grows with the number of *accounts* (about 0.3 KB per customer, 1 KB per technician), and `advanceAll` scans open jobs on each request. That is comfortable for thousands of accounts. Beyond that, move users/workers/jobs into real Postgres tables (the model in [`Schema.dbml`](Schema.dbml) maps onto them: paste it into [dbdiagram.io](https://dbdiagram.io/d) to see the ERD); the rest of the layout above (ledger, chat, archive, presence) already matches that shape.
- **Upgrading an old database.** The first request after deploying this version migrates a database in the previous single-document format (version 2): payments, wallet history, chat, finished jobs and positions move to their own rows and running totals are rebuilt, with nothing lost (covered by a test). Don't roll back to an older build after that.
- **Phone numbers are not really verified.** Everyone uses the same demo code, so anyone who knows a number can sign in to it. Before a wide launch, generate a random code per request and send it by SMS (Twilio / Africa's Talking), then check it in `POST /api/auth/register` and `POST /api/auth/login`.
- **Real money is not moved.** Payment and withdrawal are both simulated. Wire in MTN MoMo / Airtel Money / Lenco etc. for collection at `POST /api/jobs/:id/pay` and for payouts at `POST /api/worker/withdraw`.
- Map tiles come from OpenStreetMap's public tile server (desaturated with a CSS filter so the UI stands out). If those tiles can't be reached (some networks and antivirus web filters block them), the map switches to Esri's street map, then OSM France (`TILES` in `src/client/map.ts`). Street names come from Nominatim, with BigDataCloud as a backup. Fine for a project, but use a tile provider with an API key if traffic grows.
- Verification documents are downscaled in the browser and stored as data URLs in separate `doc:<id>` rows. Use object storage (e.g. Vercel Blob/S3) for production.
- Only an admin can view uploaded documents.

## Project layout

```
api/index.ts             Vercel function entry, adapts the request to server/app.ts
server/                 API: routes (app.ts), matching + job state machine + payments (engine.ts), storage (store.ts)
shared/types.ts         Types shared by the API and the browser code
src/client/             TypeScript for each page (bundled to public/js by esbuild)
public/                 Static HTML/CSS (styles.css = design tokens + base, app.css = app shell), icons.svg = icon sprite
scripts/                dev server, esbuild bundler, icon generator, tests: end-to-end (`npm test`), storage design + migration (`npm test`), and the same scenario against a mock Supabase with latency (`npm run test:supabase`)
supabase/schema.sql     one-time table setup for the Supabase backend
Schema.dbml             the data model as an ERD (DBML: paste into dbdiagram.io)
```
