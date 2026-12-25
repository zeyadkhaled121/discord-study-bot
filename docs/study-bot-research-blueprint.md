# $0/Month Discord Study Bot — Unified Engineering & Product Blueprint

**Document Status:** Implementation-Ready Blueprint (Synthesized across 5 Research Tracks)  
**Target Scale:** 1–5 study servers (~50–500 students initially), with a clear scale-out path to 5,000+ students / 100+ guilds  
**Budget Policy:** Strictly **$0/month forever, zero credit card required** (no trials, no CC-gated "Always Free" tiers)  
**External Claims Verification Date:** `2026-12-25`

---

## 1. Executive Recommendation

### 1.1 Chosen Primary Stack (No Credit Card Required, $0 Forever — Zero Trial Transition)
| Layer | Selection | Key Verified Quotas & Role (`2026-12-25`) | Official Source |
| :--- | :--- | :--- | :--- |
| **Runtime & Bot Library** | **TypeScript + Node.js 22 LTS + `discord.js` v14** *(stay on v14; v15 is still pre-release/dev)* | `--max-old-space-size=256` (or `180`), minimal `makeCache` + `sweepers`, non-privileged intents only (`Guilds` + `GuildVoiceStates`) → **~55–95 MB peak RSS** (well inside 512 MB cap) | [discord.js](https://discord.js.org/), [npm](https://www.npmjs.com/package/discord.js) |
| **Always-On Hosting** | **Render (Free Web Service)** | **No CC, zero 30-day trial switch**; **512 MB RAM**, **0.1 CPU**, **750 free instance hrs/mo** workspace-wide (1 bot 24/7 = 720–744 hrs). Spins down after **15m of no *inbound* HTTP traffic** | [Render Free](https://render.com/docs/free) |
| **Keep-Alive Pinger** | **UptimeRobot** *(primary)* + **cron-job.org** *(optional staggered backup)* | **No CC**; pings `GET /health` bound to `0.0.0.0:${PORT \|\| 10000}` every **5 min** to reset Render's 15m inbound idle timer (**zero DB queries** inside `/health`) | [UptimeRobot](https://uptimerobot.com/pricing/), [cron-job.org](https://cron-job.org/en/) |
| **Primary Database** | **Turso (Starter / LibSQL)** *(strongly preferred over Neon)* | **No CC**; **5 GB** storage, **500M rows read/mo**, **10M rows written/mo**, 100 DBs; **never sleeps** (zero CU-hour cap or 7-day auto-pause) | [Turso Pricing](https://turso.tech/pricing) |
| **Visuals & Charts** | **Discord Embeds + Unicode Bars** (Phase 1–2) + **QuickChart `POST /chart`** (Phase 3) | **0 MB local RAM**; QuickChart Community **$0/mo** = **10,000 images/mo**, 60–120 req/min IP limit | [QuickChart Pricing](https://quickchart.io/pricing/) |
| **Observability & Uptime** | **Axiom** + **UptimeRobot** + **Healthchecks.io** | All **No CC**: Axiom **500 GB/mo** ingest & 30d retention; UptimeRobot **50 monitors @ 5m**; Healthchecks.io **20 checks** w/ Discord webhook | [Axiom](https://axiom.co/pricing), [UptimeRobot](https://uptimerobot.com/pricing/), [Healthchecks.io](https://healthchecks.io/pricing/) |

#### Render Free `750 hrs/mo` & `512 MB` Budget Math (Verified `2026-12-25`)
- **Instance Hours:** A 31-day calendar month is **`744 hours`**, leaving **`6 hours`** of margin under Render's **750 hrs/mo workspace-wide pool** ([Render Free](https://render.com/docs/free)). **Hard Rule:** Host **strictly 1 Free Web Service** inside this Render workspace (zero extra test/staging web services) so deploy overlaps never exhaust the 750-hour cap on Day 30–31.
- **Memory Headroom:** With `--max-old-space-size=256` (or `180`), `makeCache`/`sweepers`, and QuickChart offloading (`0 MB` local rendering RAM), peak RSS stays at **~55–95 MB** — using **<20%** of Render's **512 MB** ceiling with zero OOM restarts.
- **Keep-Alive Redundancy:** Render Free spins down after **15 minutes** without inbound HTTP requests (~1m cold start). Running **UptimeRobot** (`5m` interval) plus an optional staggered **cron-job.org** job (`5m` interval offset by ~2.5m) guarantees a single external pinger hiccup will not sleep the Gateway.
- **Database Backup Option:** **Neon PostgreSQL (Free, No CC)** (`1 GB/project`, `100 CU-hrs/mo`, scales to zero after 5m idle — [Neon Pricing](https://neon.com/pricing)) works *only* if `/health` performs **zero DB queries** and timers stay in RAM. **Turso Starter** is strictly safer because it has no CU-hour cap.

---

### 1.2 Backup Stack (No Credit Card Required, $0 Forever — Fallback if Render Shared IP Hits `429`)
| Layer | Selection | Key Verified Quotas & Caveats (`2026-12-25`) | Official Source |
| :--- | :--- | :--- | :--- |
| **Backup Host** | **Railway (Free Plan)** | **$5/mo recurring usage credit** (starts with a 30-day $5 trial, then requires one-time switch to the ongoing Free Plan; No CC); max 1 vCPU, **0.5 GB RAM**, 100 GB egress, 0.5 GB volume ($10/GB-mo RAM + $20/vCPU-mo CPU → **~$1.00–$1.50/mo** at ~55–95 MB RSS). Sleeps only after 5–10m of *outbound* inactivity (kept awake natively by Discord's 41.25s Gateway heartbeats) | [Railway Plans](https://docs.railway.com/reference/pricing/plans) |
| **Database** | **Turso (Starter / LibSQL)** | Same primary database — zero migration needed if switching hosts between Render and Railway | [Turso](https://turso.tech/pricing) |

- **Emergency Host Fallback (Low-SLA):** **Wispbyte** (`512 MB RAM`, No CC, 24/7, requires panel login once every 14 days; strict 1-bot/1-account limit, noisy-neighbor outages — [wispbyte.com](https://wispbyte.com)) + Turso Starter. Use only if both Render and Railway change free-tier rules.

---

### 1.3 Architecture & Trade-Offs (Always-On Gateway vs. Serverless HTTP + Scaling Path)

1. **Why Always-On Gateway Wins Over Pure Serverless HTTP (`Cloudflare Workers` / `Vercel`):**
   - **VC Auto-Tracking Requires Gateway:** Per Discord Developer Docs ([Gateway Events](https://discord.com/developers/docs/events/gateway-events)), `VOICE_STATE_UPDATE` is strictly a Gateway WebSocket dispatch (`op: 0` via `GUILD_VOICE_STATES`). Pure HTTP Interactions endpoints only receive slash commands, buttons, modals, and select menus.
   - **Cloudflare Workers + Durable Objects (DO) Outbound WS Trap:** While Cloudflare Workers Free + SQLite DOs (No CC: `100k req/day`, `13,000 GB-s/day`, `5 GB` SQLite — [Workers Pricing](https://developers.cloudflare.com/workers/platform/pricing/), [DO Pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)) support exact-second DO Alarms for Pomodoro timers, Cloudflare's WebSocket Hibernation API (`state.acceptWebSocket()`) works **only for inbound server WebSockets**. An outbound Discord Gateway client pins a 128 MB DO continuously (`0.125 GB × 86,400s = 10,800 GB-s/day` = **83% of the entire account quota** for one bot), while hitting Workers' **10 ms CPU cap** on large `GUILD_CREATE` payloads.
   - **Single-Container Simplicity:** One lean Always-On container handles Gateway events, sub-second in-memory Pomodoro timers, and HTTP `/health` cleanly with zero cross-platform state splitting.
2. **Product & Cost Trade-Offs Stated Candidly:**
   - **No VC Audio Chimes in Phase 1–2:** Skipping `@discordjs/voice` + `ffmpeg` + Opus encoding sacrifices audible bells inside voice channels in exchange for **10× lower RAM, zero native codec crashes, and guaranteed $0/mo stability**.
   - **15m Spin-Down & Shared Outbound IP Nuance on Render:** Render Free requires inbound HTTP pings every `<15m` (solved by UptimeRobot + optional staggered cron-job.org) and strictly **1 free web service per workspace** (`744h <= 750h/mo`). Additionally, Render Free uses shared regional outbound NAT IPs; if a noisy neighbor triggers Cloudflare Error `1015` against Discord, mitigate via graceful `Retry-After` backoff, switching Render region, or failing over to Railway Free with zero DB migration.
3. **Clear Scaling Path (50–500 Students / 1–5 Guilds → 5,000+ Students / 100+ Guilds):**
   - **Stage 1 (Current Target: 1–5 Guilds, 50–500 Students):** Single Render Free Web Service (`discord.js` v14, ~55–95 MB RSS, `/health` kept alive via UptimeRobot) + Turso Starter (`~100 MB/yr` storage, `<5%` of 10M writes/mo).
   - **Stage 2 (10–50 Guilds, 500–3,000 Students):** Swap `discord.js` for **`oceanic.js`** (~40–70 MB RSS) or **Go (`discordgo`) / Rust (`twilight`)** (~20–40 MB RSS) for faster cold recovery and lower CPU on Render's `0.1 CPU` slice (or move to Railway Free / low-cost dedicated VPS if shared-IP `429`s occur); batch VC session writes.
   - **Stage 3 (100+ Guilds, 5,000+ Students):** Move to **Hybrid Split Architecture**: (a) lean Go/Rust Gateway shard listener ingesting `VOICE_STATE_UPDATE` only, and (b) **Cloudflare Workers** handling stateless HTTP Slash Commands + **Durable Object Alarms** handling distributed Pomodoro end notifications + **Turso** (or PostgreSQL migration if complex analytics demand joins/materialized views). Note: staying below `2,500` guilds avoids mandatory Discord sharding, and avoiding privileged intents (`GUILD_MEMBERS`, `GUILD_PRESENCES`, `MESSAGE_CONTENT`) removes the 100-guild privileged-intent approval bottleneck ([Discord Gateway](https://discord.com/developers/docs/events/gateway)).

---

## 2. Comparison Matrices

*All external limits, pricing policies, and API constraints below were verified on **`2026-12-25`**.*

### 2.1 Hosting Providers

#### Category 1: No Credit Card Required ($0 Always Free)
| Provider | Verified Free Quotas (`2026-12-25`) | Sleep / Spin-Down Policy | 24/7 Discord Gateway & Pomodoro Verdict | Official Source URL |
| :--- | :--- | :--- | :--- | :--- |
| **Render (Free Web Services)** *(Chosen Primary Host)* | **512 MB RAM**, **0.1 CPU**, **750 hrs/mo** shared workspace-wide *(zero 30d trial switch; Free Postgres expires in 30d)* | Spins down after **15m no *inbound* HTTP/WS** (~1m cold start) | **Selected Primary.** Expose `/health` on `$PORT` (default `10000`), ping every 5m via UptimeRobot (+ optional cron-job.org); max 1 service/workspace (744h < 750h) | [render.com/docs/free](https://render.com/docs/free) |
| **Railway (Free Plan)** *(Backup Host)* | **$5/mo recurring credit** (after 30d $5 trial + one-time Free Plan switch); 1 project, 3 services, 1 vCPU, **0.5 GB RAM**, 100 GB egress ($10/GB-mo RAM + $20/vCPU-mo CPU) | Sleeps after **5–10m *outbound* inactivity** | **Strong Backup.** 41.25s Gateway heartbeats keep it awake 24/7 natively; lean ~80 MB RSS costs ~$1.00–$1.50/mo | [docs.railway.com/reference/pricing/plans](https://docs.railway.com/reference/pricing/plans) |
| **Wispbyte** *(Emergency Fallback)* | **512 MB RAM**, 1 GB disk, 90s CPU burst then low average cap | **24/7**, no sleep; **manual panel login every 14 days** | **Emergency only.** Zero SLA, noisy-neighbor outages, strict 1-bot/1-account rule | [wispbyte.com](https://wispbyte.com) |
| **Back4App Containers** | **256 MB RAM**, 0.25 shared CPU, 100 GB/mo transfer (US only) | No documented idle timer, strict background guardrails | **Tight RAM.** 256 MB risks Node.js OOM without Go/Rust | [back4app.com/pricing](https://back4app.com/pricing) |
| **Cloudflare Workers + DO** | Workers: **100k req/day**, **10ms CPU**, 128 MB RAM; DO: **100k req/day**, **13,000 GB-s/day**, 5 GB SQLite; 3 Crons (min 1m) | Scale-to-zero; DO hibernates *inbound* WS only | **Unsuitable for Gateway WS** (outbound WS burns 10,800 GB-s/day, 10ms CPU cap). Great for Phase 3+ HTTP hybrid | [workers/pricing](https://developers.cloudflare.com/workers/platform/pricing/), [durable-objects/pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) |
| **Deno Deploy** | **1M req/mo**, **10h CPU/mo**, **150 GiB-hr memory**, 20 GiB egress, 10 crons | Scales to zero after ~20–30s; random isolate eviction (`SIGINT` + 5s) | **Unsuitable.** Isolate evictions drop WS; 150 GiB-hr cap is tight for 24/7 pinning | [deno.com/deploy/pricing](https://deno.com/deploy/pricing) |
| **Bot-Hosting.net** | **256 MB RAM**, 0.25 vCPU, 512 MB disk | **24/7**, manual panel renewal **every 4 days** | **Rejected.** 4-day manual renewal causes frequent outages | [bot-hosting.net](https://bot-hosting.net) |
| **Pella.app** | **100 MB RAM**, 0.1 CPU, 5 GB disk | Manual panel management | **Rejected.** 100 MB RAM insufficient for Node.js/Python bots | [pella.app](https://pella.app) |
| **Zeabur (Free)** | $0/mo hobby tier | **Auto-sleeps on idle** (24/7 requires $5/mo Dev) | **Rejected.** Sleeps and drops Gateway/timers | [zeabur.com/pricing](https://zeabur.com/pricing) |
| **Leapcell (Hobby)** | 100k invocations/mo, 2 GB egress | Serverless HTTP only (15m max); Persistent WS is **$7–$14+/mo** | **Rejected.** Drops persistent WS on free tier | [leapcell.io/pricing](https://leapcell.io/pricing) |
| **Vercel (Hobby) & Netlify (Free)** | Vercel: 1M inv, **cron max 1/day**; Netlify: **300 credits/mo** cap | Serverless HTTP only; no persistent WS | **Rejected.** No Gateway WS; cron limits break Pomodoros | [vercel.com/pricing](https://vercel.com/pricing), [netlify.com/pricing](https://netlify.com/pricing) |
| **GitHub Actions** | Unmetered (public) / 2,000 min/mo (private); min cron 5m; disables after 60d idle | Batch runner (6h max), heavy queuing delays | **Rejected.** Cannot run 24/7 WS or timely notifications | [GitHub Actions Billing](https://docs.github.com/en/billing/managing-billing-for-github-actions/about-billing-for-github-actions) |
| **Alwaysdata & Serv00** | Alwaysdata: 1 GB storage (non-profit); Serv00: free shell/Node/Python | Alwaysdata bans 24/7 daemons; Serv00 kills spiking processes | **Rejected.** Unreliable / policy-prohibited for 24/7 bots | [alwaysdata.com](https://alwaysdata.com/en/pricing), [serv00.com](https://serv00.com) |
| **PythonAnywhere (Free)** | 100 CPU-sec/day, 1 daily task, **API whitelist only** | No Always-On tasks | **Rejected.** Discord domains blocked by outbound whitelist | [pythonanywhere.com/pricing](https://www.pythonanywhere.com/pricing/) |

#### Category 2: Credit Card Required for Verification — STRICTLY EXCLUDED
| Provider | Exclusion Reason & Verified Policy (`2026-12-25`) | Official Source URL |
| :--- | :--- | :--- |
| **Oracle Cloud Always Free** | Requires valid non-prepaid/non-virtual CC for verification (2 ARM A1 OCPUs / 12 GB RAM for new accounts) | [oracle.com/cloud/free](https://www.oracle.com/cloud/free/) |
| **Google Cloud Always Free** | Requires CC; 1 `e2-micro` + 2M Cloud Run reqs, **no hard billing cutoff** on egress/disk overages | [cloud.google.com/free](https://cloud.google.com/free) |
| **Microsoft Azure Free** | Standard free account requires CC *(Azure for Students is academic-email-gated, not general $0)* | [azure.microsoft.com/free-services](https://azure.microsoft.com/en-us/pricing/free-services) |
| **Northflank (Sandbox)** | Requires CC for identity verification (2 always-on services, 1 DB) | [northflank.com/pricing](https://northflank.com/pricing) |
| **Fly.io (Free Plan)** | Requires CC to unlock $5/mo recurring allowance; No-CC is only a 7-day $1 trial | [fly.io/docs/about/pricing](https://fly.io/docs/about/pricing) |
| **Koyeb (Free / Legacy)** | Requires CC ($29 pre-auth hold) unless bypassed; scales to zero after 1h; shifting to $29/mo Pro | [koyeb.com/pricing](https://koyeb.com/pricing) |

#### Category 3: Deprecated / Dead / Trial-Only / Paid-Only — STRICTLY EXCLUDED
| Provider | Status & Verified Policy (`2026-12-25`) | Official Source URL |
| :--- | :--- | :--- |
| **Glitch** | **DEAD:** Discontinued web app hosting on **July 8, 2025** (redirects only through end of 2026) | [glitch.com](https://glitch.com) |
| **Heroku** | **FREE TIER DISCONTINUED:** Paid Eco ($5/mo, sleeps) & Basic ($7/mo); Student credits require CC | [heroku.com/pricing](https://www.heroku.com/pricing) |
| **Replit** | **PAID / TRIAL-ONLY:** Always-on Reserved VMs ~$15/mo + CC; free Starter lacks 24/7 execution | [replit.com/pricing](https://replit.com/pricing) |
| **Hugging Face Spaces (Docker)** | **PAID-GATED:** Hosting Docker Spaces requires **PRO ($9/mo)** or Org subscription | [huggingface.co/pricing](https://huggingface.co/pricing) |
| **AWS Free Tier (Free Plan)** | **6-MONTH TRIAL:** New No-CC Free Plan ($200 credits) **expires after 6 months**, forcing Paid upgrade | [aws.amazon.com/free](https://aws.amazon.com/free/) |
| **Render Free PostgreSQL** | **30-DAY EXPIRY:** Deleted after 14-day grace period unless upgraded | [render.com/docs/free](https://render.com/docs/free) |

#### Gateway vs. Serverless HTTP Interactions Feasibility Matrix (`2026-12-25`)
| Capability | Always-On Gateway Container | Pure Serverless HTTP + Cron | Cloudflare Workers + DO Alarms |
| :--- | :--- | :--- | :--- |
| **Slash Commands / Buttons / Modals** | Native (`wss://gateway.discord.gg`) | Native (HTTP Interactions endpoint) | Native (HTTP Interactions endpoint) |
| **Exact-Second Pomodoro Notifications** | Native (`TimerManager` in RAM + DB recovery) | **Fails** (CF 1m min cron; Vercel 1/day) | Native (`DO storage.setAlarm()`) |
| **VC Auto-Tracking (`VOICE_STATE_UPDATE`)** | **Native** (`GUILD_VOICE_STATES`) | **Impossible** (HTTP receives zero VC events) | **Broken on Free** (outbound WS pins 10,800 GB-s/d) |
| **v1 Operational Complexity** | **Low** (1 container + 1 DB) | N/A (cannot satisfy VC requirement) | **High** (needs external Gateway forwarder) |

---

### 2.2 Databases & Caches

#### Category 1: No Credit Card Required ($0 Always Free, Verified `2026-12-25`)
| Provider | Storage & Monthly/Daily Quotas | Sleep / Auto-Pause & Connection Limits | Bot Compatibility Verdict | Official Source URL |
| :--- | :--- | :--- | :--- | :--- |
| **Turso (Starter / LibSQL)** *(Recommended #1)* | **5 GB** storage, **500M rows read/mo**, **10M rows written/mo**, 100 DBs | **Never sleeps**; no CU-hour cap; no 7d pause; HTTP/LibSQL (no TCP pool limit) | **Best overall.** 500 students ≈ 10k–30k writes/day (<10% of cap), ~45+ yrs storage | [turso.tech/pricing](https://turso.tech/pricing) |
| **TiDB Cloud Starter** | **5 GiB row + 5 GiB columnar**/instance, **50M RUs/mo**/instance | Scales to zero on idle; no 7d hard pause; MySQL (+ PG preview) | **Strong SQL alternative** if MySQL compatibility is preferred | [tidbcloud.com/pricing](https://tidbcloud.com/pricing) |
| **Neon PostgreSQL** *(Backup Option)* | **1 GB**/project (20 GB total), **100 CU-hrs/mo**/project (up to 2 CU) | Scales to zero after **5m idle** (~1–2s wake); PgBouncer pooler | **Caution:** Polling every <5m burns 186 CU-hrs/mo. Safe *only* with zero `/health` DB queries | [neon.com/pricing](https://neon.com/pricing) |
| **Cloudflare D1** | **500 MB/DB** (5 GB total), **5M reads/day**, **100k writes/day** | Native to Workers (no sleep); hard 00:00 UTC daily reset | Best for Cloudflare Workers; slower external HTTP access vs Turso | [developers.cloudflare.com/d1/platform/pricing](https://developers.cloudflare.com/d1/platform/pricing) |
| **Supabase (Free)** | **500 MB** DB, 5 GB egress/mo, 2 projects, no auto-backups | **Auto-pauses after 7 days of inactivity** (manual resume) | **Risky over school breaks** unless pinged once every 4 days | [supabase.com/pricing](https://supabase.com/pricing) |
| **MongoDB Atlas (M0)** | **512 MB** (data + indexes), **500 connections**/node | Auto-pauses after **30 days** of zero connections | Viable NoSQL option, though relational SQL fits leaderboards/tasks better | [mongodb.com/pricing](https://www.mongodb.com/pricing) |
| **Upstash Redis** | **250 MB**, **500,000 cmds/mo**, 10 GB bandwidth | Always available (REST / TLS) | **Never poll** (500k/mo = 11.5/min); optional low-frequency cache only | [upstash.com/pricing](https://upstash.com/pricing) |
| **Aiven (Free PG / Valkey)** | **1 CPU, 1 GB RAM, 1 GB disk** VM | Powers off after extended inactivity; **`max_connections = 20`** | Fragile connection limit without PgBouncer | [aiven.io/pricing](https://aiven.io/pricing) |

#### Category 3: Discontinued Free Database Tiers — STRICTLY EXCLUDED
- **CockroachDB Serverless Basic:** Discontinued; replaced by 30-day / $400 trial ([cockroachlabs.com/pricing](https://www.cockroachlabs.com/pricing), verified `2026-12-25`).
- **PlanetScale Hobby Free Tier:** Discontinued; paid plans only ([planetscale.com/pricing](https://planetscale.com/pricing), verified `2026-12-25`).
- **Render Free PostgreSQL:** 30-day expiry ([render.com/docs/free](https://render.com/docs/free), verified `2026-12-25`).

---

### 2.3 Bot Libraries & Runtimes (Verified `2026-12-25`)
| Runtime / Library | Baseline RSS | Peak RSS (5 Guilds, 500 Users, Minimal Intents) | Cold Start | Type Safety & DX | Key Limits & Production Notes | Official Source URL |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Node.js 22 LTS / TS: `discord.js` v14** *(Recommended #1)* | ~30–50 MB | **~55–95 MB** *(with `makeCache` + `sweepers`)* | ~0.5–1.5s | **Strong** (`discord-api-types`) | Use **v14** (v15 is dev/pre-release). Untuned caches/privileged intents spike >150–300 MB | [discord.js.org](https://discord.js.org/), [npmjs.com/package/discord.js](https://www.npmjs.com/package/discord.js) |
| **Node.js / TS: `oceanic.js`** | ~25–40 MB | ~40–70 MB | ~0.4–1.0s | **Strong** (native TS) | Leaner caches than `discord.js`; smaller guide/ecosystem footprint | [github.com/OceanicJS/Oceanic](https://github.com/OceanicJS/Oceanic) |
| **Python 3.12+: `discord.py` v2.x** | ~35–50 MB | ~50–85 MB | ~0.5–1.5s | Moderate | Avoid `matplotlib` (120–300+ MB OOM risk unless `Agg` + `OPENBLAS_NUM_THREADS=1`) | [pypi.org/project/discord.py](https://pypi.org/project/discord.py/) |
| **Go: `bwmarrin/discordgo`** | ~15–25 MB | ~20–40 MB | <50ms | Good | Ultra-low RAM for 256 MB hosts; *(Note: `disgord` archived 2024-07-11 — avoid)* | [pkg.go.dev/github.com/bwmarrin/discordgo](https://pkg.go.dev/github.com/bwmarrin/discordgo) |
| **Rust: `serenity` + `poise` / `twilight`** | ~10–30 MB | ~15–70 MB | <100ms | **Strictest** | Minimal footprint for 100+ guild scale; slower iteration & compile times | [crates.io/crates/serenity](https://crates.io/crates/serenity), [twilight.rs](https://twilight.rs/) |

---

### 2.4 Visual Generation & Free Uptime / Logging Tools (Verified `2026-12-25`)
| Tool / Approach | Category | Verified Free Limits & Footprint (No CC) | Production Role | Official Source URL |
| :--- | :--- | :--- | :--- | :--- |
| **Discord Embeds + Unicode Bars** | Visuals (Phase 1–2) | **0 MB RAM**, `<1 ms` latency, unlimited | Default live Pomodoro cards, stats, leaderboards | [Discord Embeds](https://discord.com/developers/docs/resources/message#embed-object) |
| **QuickChart (`POST /chart`)** | Visuals (Phase 3) | **0 MB local RAM**, **10,000 images/mo**, ~60–120 req/min IP limit, 200k-char JSON `POST` | Weekly/monthly charts uploaded as PNG attachments (5–15m TTL cache) | [quickchart.io/pricing](https://quickchart.io/pricing/), [docs](https://quickchart.io/documentation/) |
| **Satori + `@resvg/resvg-js`** | Visuals (Alt) | ~30–80 MB RSS spike *(only with `loadSystemFonts: false` + 1-at-a-time queue)* | Optional custom profile cards if self-hosted on 512 MB | [resvg-js](https://github.com/yisibl/resvg-js), [satori](https://www.npmjs.com/package/satori) |
| **Puppeteer / Playwright** | Visuals (Rejected) | **150–400+ MB RAM** per instance | **STRICTLY REJECTED** — triggers Linux OOM killer on 256–512 MB | — |
| **UptimeRobot** | Uptime Monitor | **50 monitors**, **5-min interval**, 1 status page, 3-mo logs | Primary HTTP monitor on `GET /health` | [uptimerobot.com/pricing](https://uptimerobot.com/pricing/) |
| **Better Stack (Uptime / Logs)** | Uptime / Logs | Uptime: **10 monitors @ 3m**, 10 heartbeats; Logs: **3 GB/mo**, **3-day** retention | Optional faster 3m uptime alternative; short log retention | [betterstack.com/pricing](https://betterstack.com/pricing) |
| **Healthchecks.io** | Heartbeat / Dead-Man | **20 checks**, 100 logs/job, **native Discord webhook alerts** | Bot pings every 15m; alerts if Gateway/loop freezes silently | [healthchecks.io/pricing](https://healthchecks.io/pricing/) |
| **cron-job.org** | Scheduled HTTP | Unlimited fair-use jobs, **1-min min interval**, 30s timeout | Scheduled HTTP triggers (e.g., Sunday weekly digest) | [cron-job.org/en](https://cron-job.org/en/) |
| **Axiom** | Centralized Logs | **500 GB/mo ingest**, **25 GB** storage, **30-day retention**, Discord notifier | **Primary log sink** (bounded async JSON batching) | [axiom.co/pricing](https://axiom.co/pricing) |
| **Grafana Cloud** | Logs / Metrics | **50 GB/mo logs**, 10k metrics, **14-day retention**, hard non-billing cap | Alternative if Prometheus metrics dashboards are desired | [grafana.com/pricing](https://grafana.com/pricing/) |

---

## 3. Feature & Gamification Spec (Phases 1, 2, 3)

### 3.1 Competitive Synthesis: High-Retention vs. Bloat
Research across top Discord study bots (**LionBot** [[lionbot.org](https://lionbot.org/)], **Pomo** [[top.gg/bot/pomo](https://top.gg/bot/pomo)], **Pomomo** [[top.gg/bot/pomomo](https://top.gg/bot/pomomo)], **PomoBotto** [[github](https://github.com/ellyxir/pomodoro_bot)], **PomoBot** [[github](https://github.com/Intery/PomoBot)], **StudyGarden** [[top.gg/bot/studygarden](https://top.gg/bot/studygarden)], **Study Together** [[studytogether.com](https://studytogether.com/)], and **Habitica patterns** [[github](https://github.com/elliottpalermo/habitica-discord-bot)]) shows:
- **Keep:** Zero-friction solo & co-working timers, live `<t:UNIX:R>` body-doubling cards with 1-line goals, forgiving daily streaks (with freezes), lightweight ephemeral to-do lists, and concrete weekly stats.
- **Cut (Bloat):** Virtual pets/economies (*LionGotchi*, shops), aggressive mid-session "Are you still there?" popups (<120m), mandatory VC coupling, punitive RPG party HP damage, and heavy VC TTS/audio chimes.

### 3.2 Unified Product & Anti-AFK Rules (Canonical Parameters)
| Parameter | Canonical Value | Rationale |
| :--- | :--- | :--- |
| **Work Block Input Bounds** | **`10–120 min`** (default `25m`) | Supports quick sprints (`10m`) up to ultradian blocks (`90–120m`) without 24h runaway timers |
| **Break & Cycle Bounds** | Short break: **`1–30 min`** (default `5m`); Long break: **`5–60 min`** (default `15m`); Cycles: **`1–8`** (default `4`) | Covers `25/5`, `50/10`, `90/20`, and custom modals cleanly |
| **Minimum Valid Session (XP/Stats)** | **`>= 10 min`** | Discards accidental start/stop micro-spam `< 10m` |
| **Full-Cycle & Co-Working Bonus** | **`>= 20 min`** uninterrupted work block | Earns `+15 XP` cycle bonus (+ `+10 XP` if `>= 1` co-working peer) |
| **Daily Streak Credit Threshold** | **`>= 25 min/day`** in user's local IANA timezone (`02:00` local spillover grace) | Prevents 1-minute streak gaming while protecting late-night crammers |
| **Streak Freeze Mechanics** | Start with **`1`**, earn **`+1`** per **7-day** consecutive streak, **max bank `2`** | Auto-consumed at day rollover if `< 25m` studied; prevents exam-week rage-quits |
| **Active To-Do Tasks Cap** | Max **`20` open tasks** per user (title `1–200` chars) | Fits cleanly inside Discord's **25-option Select Menu** limit |
| **VC Auto-Tracking Rules** | `self_mute` **allowed**; `self_deaf \|\| deaf` **pauses/closes** tracking; `guild.afk_channel_id` & `GUILD_STAGE_VOICE` (type `13`) **excluded**; **>120m** passive stay sends idle check-in (10m response window); **never double-count** VC + active Pomodoro | Allows quiet library/muted studying while blocking AFK overnight farming |

### 3.3 Exact Gamification Formulas & Achievement Tiers
1. **XP Formula:**
   $$\text{Session XP} = \text{round}\!\Big(\big(\text{valid\_minutes} \times 1\big) \times \text{CapMultiplier}\Big) + \mathbb{I}_{[\text{block} \ge 20\text{m}]}\!\cdot 15 + \mathbb{I}_{[\text{block} \ge 20\text{m} \land \text{coworking}]}\!\cdot 10$$
   - **Daily XP Soft Cap (`CapMultiplier` evaluated per user local day):**
     - `0–360 min/day` (0–6h): **`100%` XP**
     - `361–600 min/day` (6–10h): **`50%` XP**
     - `> 600 min/day` (>10h): **`0%` XP** *(minutes still log to personal analytics with a gentle rest reminder)*
2. **Quadratic Level Curve:**
   $$\text{XP}_{\text{total}}(L) = 25L^2 + 75L \qquad \Delta\text{XP}(L \to L+1) = 50L + 100$$
   - Pacing (~75 XP/hr avg): **Lv 1** = `100 XP` (~1.3h, Day-1 win) → **Lv 3** = `450 XP` (~6h) → **Lv 5** = `1,000 XP` (~13h) → **Lv 10** = `3,250 XP` (~43h) → **Lv 20** = `11,500 XP` (~153h) → **Lv 30** = `24,750 XP` (~330h).
3. **16 Seeded Achievements (4 Pillars × 4 Tiers):**
   - **Consistency (`consistency`):** `streak_3` (*Spark*, 3d, +25 XP), `streak_7` (*Habit Builder*, 7d, +75 XP), `streak_30` (*Unbreakable*, 30d, +300 XP), `streak_100` (*Centurion*, 100d, +1,000 XP).
   - **Milestones (`milestones`):** `hours_10` (*First Steps*, 600m, +50 XP), `hours_50` (*Scholar*, 3,000m, +150 XP), `hours_250` (*Deep Scholar*, 15,000m, +500 XP), `hours_1000` (*Grandmaster*, 60,000m, +1,500 XP).
   - **Group Study (`group_study`):** `cowork_1` (*Study Buddy*, 1 block, +25 XP), `cowork_10` (*Squad Regular*, 10 blocks, +100 XP), `cowork_50` (*Accountability Pillar*, 50 blocks, +250 XP), `cowork_200` (*Hall Anchor*, 200 blocks, +600 XP).
   - **Deep Work (`deep_work`):** `deep_50_1` (*Locked In*, 1× `>=50m` block, +30 XP), `deep_50_5` (*Flow State*, 5× `>=50m` blocks, +100 XP), `deep_90_1` (*Ultradian*, 1× `>=90m` block, +75 XP), `deep_50_25` (*Monk Mode*, 25× `>=50m` blocks, +350 XP).

### 3.4 Modern Discord UX Architecture (Verified `2026-12-25`)
Verified against Discord Developer Docs ([Interactions](https://discord.com/developers/docs/interactions/receiving-and-responding), [Application Commands](https://discord.com/developers/docs/interactions/application-commands), [Components Reference](https://discord.com/developers/docs/components/reference), [Using Components](https://discord.com/developers/docs/components/using-message-components)):
- **3-Second ACK & Deferrals:** Every interaction must ACK within **3s** (`deferReply()` / Callback Type `5` for any DB/chart command; `showModal()` Type `9` must be returned immediately without deferring).
- **Ephemeral-First (`flags: 64`):** `/todo`, `/settings`, `/stats`, `/profile`, errors, and solo timer confirmations default to **ephemeral** (never spamming `#general`). Public messages are reserved for group `/pomodoro` lobbies (so peers click **Join**; non-ephemeral since ephemeral messages aren't persisted across restarts), opt-in `#study-wins`, and `#weekly-recap`.
- **Component Budgets:** Max **5 Action Rows**/message (5 Buttons or 1 Select Menu/row; Select Menus max **25 options**; Modals max **5 text inputs**).

### 3.5 Phased Feature Roadmap

#### Phase 1: Core MVP (Ship First — High Reliability, $0/mo Foundation)
- **Area 1 — Pomodoro & Focus Timers:** `/pomodoro start|join|stop|status` (Solo ephemeral or Group lobby card; `mode` = `'solo'` or `'group'`), presets (`25/5`, `50/10`, `90/20`) + Custom Modal (`10–120m` work, `1–30m` break, `1–8` cycles, optional 1-line goal), `[Join] [Pause/Resume] [Leave] [Stop]` buttons, live `<t:UNIX:R>` + `<t:UNIX:t>` timestamps, reliable session-end DM or channel ping (with `50007` closed-DM fallback). Both `/pomodoro start` and `/pomodoro join` enforce at-most-one active Pomodoro per user across solo and group sessions; `/pomodoro join` rejects `mode = 'solo'`, and `/pomodoro stop`/`pause` validate `host_user_id` (or guild admin override).
- **Area 1 — Basic VC Auto-Tracking:** Admin `/setup` to set `#study-sessions`, `#study-wins`, and tracked `GUILD_VOICE` channel IDs; `self_mute` allowed, `self_deaf || deaf` pauses/closes, `afk_channel_id` & Stage channels excluded, zero double-counting with active Pomodoros, `< 10m` discarded.
- **Area 3 — Minimal To-Do:** `/todo view|add|clear` (ephemeral, cap `20` open tasks, Select Menu toggle to complete, Add Modal).
- **Area 4 — Essential Stats & Settings:** `/stats` (Today / 7d / All-Time via Discord Embeds + Unicode bars `██████░░░░ 60%`) and `/settings` (IANA timezone autocomplete, DM/channel/silent alerts).

#### Phase 2: Gamification & Motivation (Retention Engine)
- **Area 2 — XP, Levels, Streaks & Freezes:** Full XP formula (`1/min` + `+15` cycle + `+10` co-work, `0–360/361–600/>600m` soft cap), `25L² + 75L` curve, timezone-aware `>= 25m` streak + `02:00` grace, starting/earnable freezes (cap `2`), quiet ephemeral unlocks + opt-in `#study-wins` celebration (every 5 levels, 7/30/100d streaks, badge unlocks).
- **Area 2 — Leaderboards:** `/leaderboard` (Daily / Weekly / All-Time; per-guild default, sorted by Focus Hours or XP, plain-text cached usernames inside embeds).
- **Area 1/3 — Anti-AFK & Contextual Motivation:** `>120m` passive VC stay idle check-in button (10m response window), contextual start/end/comeback nudges (zero random chat spam), optional 1/day local-time study reminder DM (skipped if already studied today).

#### Phase 3: Analytics & Social (Polish & Scale)
- **Area 4 — Visual Charts & Heatmaps:** `/stats period:weekly` and `/profile` PNG cards via **`POST https://quickchart.io/chart`** (`0 MB` local RAM, 5–15m TTL cache, 1 render/60s/user cooldown) + optional Sunday `#weekly-recap` server digest.
- **Area 4 — Focus Tags:** Subject tags (`#math`, `#cs`, `#reading`) on `/pomodoro` and `/stats` breakdown.
- **Area 3 — Study Buddies & Accountability:** `/buddy request|remove` 1:1 opt-in session-start/goal notifications + optional **"Post Goal to `#daily-goals`"** button from `/todo`.
- **Area 2 — Opt-In Cross-Guild Leaderboard:** Global ranking view in `/leaderboard` for students explicitly opted in via `/settings`.

---

## 4. System & DB Architecture

### 4.1 Canonical Turso (LibSQL / SQLite) DDL — All 8 Entities
**Design Rules:**
- **Snowflakes as `TEXT`:** Discord IDs (18–20 digits) overflow JS `Number` (`2^53 - 1`) and SQLite signed `INTEGER` (`2^63 - 1`); `TEXT` prevents precision/JSON bugs.
- **Timestamps:** Strict ISO-8601 UTC `TEXT` (`YYYY-MM-DDTHH:MM:SS.sssZ`, lexicographically sortable); streak calendar dates as `TEXT` (`YYYY-MM-DD`).
- **Booleans & JSON:** `INTEGER` with `CHECK (col IN (0, 1))`; JSON arrays validated with `CHECK (json_valid(col))`.
- **Concurrency:** `RETURNING *` / `RETURNING session_id` (supported in SQLite 3.35+ / LibSQL) + partial unique indexes (`>= 3.8.0`).

```sql
PRAGMA foreign_keys = ON;

-- 1. USERS
CREATE TABLE users (
    user_id                   TEXT PRIMARY KEY,
    username                  TEXT NOT NULL DEFAULT 'Student',
    display_name              TEXT NOT NULL DEFAULT 'Student',
    timezone                  TEXT NOT NULL DEFAULT 'UTC',
    total_xp                  INTEGER NOT NULL DEFAULT 0 CHECK (total_xp >= 0),
    level                     INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
    total_focus_minutes       INTEGER NOT NULL DEFAULT 0 CHECK (total_focus_minutes >= 0),
    total_sessions            INTEGER NOT NULL DEFAULT 0 CHECK (total_sessions >= 0),
    daily_goal_minutes        INTEGER NOT NULL DEFAULT 60 CHECK (daily_goal_minutes BETWEEN 10 AND 720),
    notification_mode         TEXT NOT NULL DEFAULT 'dm' CHECK (notification_mode IN ('dm', 'channel', 'silent')),
    public_wins               INTEGER NOT NULL DEFAULT 1 CHECK (public_wins IN (0, 1)),
    global_leaderboard_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (global_leaderboard_opt_in IN (0, 1)),
    reminder_hour_local       INTEGER CHECK (reminder_hour_local IS NULL OR reminder_hour_local BETWEEN 0 AND 23),
    created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_users_leaderboard_xp ON users (total_xp DESC, user_id);
CREATE INDEX idx_users_leaderboard_minutes ON users (total_focus_minutes DESC, user_id);

-- 2. GUILD SETTINGS
CREATE TABLE guild_settings (
    guild_id                 TEXT PRIMARY KEY,
    pomodoro_channel_id      TEXT,
    wins_channel_id          TEXT,
    weekly_recap_channel_id  TEXT,
    log_channel_id           TEXT,
    study_vc_channel_ids     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(study_vc_channel_ids)),
    default_work_min         INTEGER NOT NULL DEFAULT 25 CHECK (default_work_min BETWEEN 10 AND 120),
    default_short_break_min  INTEGER NOT NULL DEFAULT 5  CHECK (default_short_break_min BETWEEN 1 AND 30),
    default_long_break_min   INTEGER NOT NULL DEFAULT 15 CHECK (default_long_break_min BETWEEN 5 AND 60),
    cycles_before_long_break INTEGER NOT NULL DEFAULT 4  CHECK (cycles_before_long_break BETWEEN 1 AND 8),
    xp_per_minute            INTEGER NOT NULL DEFAULT 1  CHECK (xp_per_minute BETWEEN 0 AND 10),
    allow_vc_tracking        INTEGER NOT NULL DEFAULT 1  CHECK (allow_vc_tracking IN (0, 1)),
    pause_on_deafen          INTEGER NOT NULL DEFAULT 1  CHECK (pause_on_deafen IN (0, 1)),
    leaderboard_public       INTEGER NOT NULL DEFAULT 1  CHECK (leaderboard_public IN (0, 1)),
    created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 3. ACTIVE POMODOROS (Persistent Timer State)
CREATE TABLE active_pomodoros (
    pomodoro_id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id            TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL,
    message_id          TEXT,
    host_user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    mode                TEXT NOT NULL DEFAULT 'solo' CHECK (mode IN ('solo', 'group')),
    session_goal        TEXT CHECK (session_goal IS NULL OR length(session_goal) <= 120),
    phase               TEXT NOT NULL CHECK (phase IN ('work', 'short_break', 'long_break')),
    status              TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'paused', 'completed', 'cancelled', 'expired_stale')),
    cycle_number        INTEGER NOT NULL DEFAULT 1 CHECK (cycle_number >= 1),
    total_cycles        INTEGER NOT NULL DEFAULT 4 CHECK (total_cycles BETWEEN 1 AND 8),
    work_minutes        INTEGER NOT NULL CHECK (work_minutes BETWEEN 10 AND 120),
    short_break_minutes INTEGER NOT NULL CHECK (short_break_minutes BETWEEN 1 AND 30),
    long_break_minutes  INTEGER NOT NULL CHECK (long_break_minutes BETWEEN 5 AND 60),
    started_at          TEXT NOT NULL,
    ends_at             TEXT NOT NULL,
    remaining_seconds   INTEGER CHECK (remaining_seconds IS NULL OR remaining_seconds >= 0),
    participants        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(participants)),
    version             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX uq_active_group_pomo_per_channel
    ON active_pomodoros (channel_id)
    WHERE mode = 'group' AND status IN ('running', 'paused');

CREATE UNIQUE INDEX uq_active_solo_pomo_per_host
    ON active_pomodoros (host_user_id)
    WHERE mode = 'solo' AND status IN ('running', 'paused');

CREATE INDEX idx_active_pomo_recovery
    ON active_pomodoros (ends_at ASC)
    WHERE status = 'running';

CREATE INDEX idx_active_pomo_guild_status
    ON active_pomodoros (guild_id, status);

-- 4. STUDY SESSIONS (Immutable Ledger + Open VC Sessions)
CREATE TABLE study_sessions (
    session_id       INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id          TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    guild_id         TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
    source_type      TEXT NOT NULL CHECK (source_type IN ('pomodoro', 'voice', 'manual')),
    pomodoro_id      INTEGER REFERENCES active_pomodoros(pomodoro_id) ON DELETE SET NULL,
    channel_id       TEXT,
    tag              TEXT CHECK (tag IS NULL OR length(tag) <= 32),
    is_coworking     INTEGER NOT NULL DEFAULT 0 CHECK (is_coworking IN (0, 1)),
    started_at       TEXT NOT NULL,
    ended_at         TEXT,
    local_date       TEXT, -- 'YYYY-MM-DD' in user timezone (with 02:00 grace)
    duration_minutes INTEGER NOT NULL DEFAULT 0 CHECK (duration_minutes >= 0),
    xp_earned        INTEGER NOT NULL DEFAULT 0 CHECK (xp_earned >= 0),
    status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'completed', 'cancelled', 'recovered_stale')),
    idempotency_key  TEXT UNIQUE, -- e.g. 'pomo:42:c1:123456789'
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX uq_open_vc_session
    ON study_sessions (user_id, guild_id)
    WHERE source_type = 'voice' AND ended_at IS NULL;

CREATE INDEX idx_sessions_guild_completed
    ON study_sessions (guild_id, ended_at DESC, user_id)
    WHERE status = 'completed';

CREATE INDEX idx_sessions_user_history
    ON study_sessions (user_id, started_at DESC);

CREATE INDEX idx_sessions_user_local_date
    ON study_sessions (user_id, local_date, status);

CREATE INDEX idx_sessions_open_sweep
    ON study_sessions (started_at ASC)
    WHERE ended_at IS NULL;

-- 5. TASKS (Per-User Study To-Do List; max 20 open tasks enforced in app/DB)
CREATE TABLE tasks (
    task_id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id             TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    guild_id            TEXT REFERENCES guild_settings(guild_id) ON DELETE SET NULL,
    title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    is_completed        INTEGER NOT NULL DEFAULT 0 CHECK (is_completed IN (0, 1)),
    estimated_pomodoros INTEGER NOT NULL DEFAULT 1 CHECK (estimated_pomodoros BETWEEN 1 AND 20),
    completed_pomodoros INTEGER NOT NULL DEFAULT 0 CHECK (completed_pomodoros >= 0),
    due_at              TEXT,
    completed_at        TEXT,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_tasks_user_active
    ON tasks (user_id, is_completed, created_at DESC);

-- 6. ACHIEVEMENTS (Static Seeded Catalog — 16 Badges across 4 Pillars)
CREATE TABLE achievements (
    achievement_id  TEXT PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    description     TEXT NOT NULL,
    category        TEXT NOT NULL CHECK (category IN ('consistency', 'milestones', 'group_study', 'deep_work')),
    threshold_value INTEGER NOT NULL CHECK (threshold_value > 0),
    xp_reward       INTEGER NOT NULL DEFAULT 0 CHECK (xp_reward >= 0),
    badge_emoji     TEXT NOT NULL DEFAULT '🏆',
    is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

-- 7. USER ACHIEVEMENTS (Unlocked Badges)
CREATE TABLE user_achievements (
    user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    achievement_id TEXT NOT NULL REFERENCES achievements(achievement_id) ON DELETE CASCADE,
    unlocked_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    progress_value INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, achievement_id)
);

CREATE INDEX idx_user_achievements_recent
    ON user_achievements (user_id, unlocked_at DESC);

-- 8. STREAKS (Per-User Daily Study Streak; max 2 freeze tokens)
CREATE TABLE streaks (
    user_id               TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    current_streak        INTEGER NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
    longest_streak        INTEGER NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
    last_study_date       TEXT, -- 'YYYY-MM-DD' in users.timezone
    freeze_tokens         INTEGER NOT NULL DEFAULT 1 CHECK (freeze_tokens BETWEEN 0 AND 2),
    last_freeze_used_date TEXT,
    updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX idx_streaks_leaderboard
    ON streaks (current_streak DESC, longest_streak DESC, user_id);

-- SEED DATA: 16 Achievements (4 Pillars x 4 Tiers)
INSERT OR IGNORE INTO achievements (achievement_id, name, description, category, threshold_value, xp_reward, badge_emoji) VALUES
    ('streak_3',    'Spark',                 'Maintain a 3-day study streak',                   'consistency', 3,     25,   '🔥'),
    ('streak_7',    'Habit Builder',         'Maintain a 7-day study streak',                   'consistency', 7,     75,   '🔥'),
    ('streak_30',   'Unbreakable',           'Maintain a 30-day study streak',                  'consistency', 30,    300,  '⚡'),
    ('streak_100',  'Centurion',             'Maintain a 100-day study streak',                 'consistency', 100,   1000, '👑'),
    ('hours_10',    'First Steps',           'Log 10 total hours (600 minutes) of study',       'milestones',  600,   50,   '📘'),
    ('hours_50',    'Scholar',               'Log 50 total hours (3,000 minutes) of study',     'milestones',  3000,  150,  '📚'),
    ('hours_250',   'Deep Scholar',          'Log 250 total hours (15,000 minutes) of study',   'milestones',  15000, 500,  '🎓'),
    ('hours_1000',  'Grandmaster',           'Log 1,000 total hours (60,000 minutes) of study', 'milestones',  60000, 1500, '🏛️'),
    ('cowork_1',    'Study Buddy',           'Complete 1 co-working block (>=20m)',             'group_study', 1,     25,   '🤝'),
    ('cowork_10',   'Squad Regular',         'Complete 10 co-working blocks (>=20m)',           'group_study', 10,    100,  '👥'),
    ('cowork_50',   'Accountability Pillar', 'Complete 50 co-working blocks (>=20m)',           'group_study', 50,    250,  '🛡️'),
    ('cowork_200',  'Hall Anchor',           'Complete 200 co-working blocks (>=20m)',          'group_study', 200,   600,  '🌟'),
    ('deep_50_1',   'Locked In',             'Complete 1 uninterrupted >=50m work block',       'deep_work',   1,     30,   '🧠'),
    ('deep_50_5',   'Flow State',            'Complete 5 uninterrupted >=50m work blocks',      'deep_work',   5,     100,  '🌊'),
    ('deep_90_1',   'Ultradian',             'Complete 1 uninterrupted >=90m work block',       'deep_work',   1,     75,   '⏳'),
    ('deep_50_25',  'Monk Mode',             'Complete 25 uninterrupted >=50m work blocks',     'deep_work',   25,    350,  '🧘');
```

#### Foreign-Key Auto-Upsert Precondition (Zero `/setup` Failure)
Because `active_pomodoros`, `study_sessions`, and `tasks` hold foreign keys to `guild_settings(guild_id)` and `users(user_id)`, repositories **must** execute `INSERT OR IGNORE INTO guild_settings (guild_id) VALUES (?)` alongside `INSERT OR IGNORE INTO users (user_id, username, display_name) VALUES (?, ?, ?)` whenever `/pomodoro start`, `/todo`, or `VOICE_STATE_UPDATE` fires in a guild before an admin runs `/setup`.

#### PostgreSQL Migration Notes (Backup Neon / Future Scale)
If migrating to PostgreSQL (e.g., Neon Free backup or future dedicated PG):
- Map `INTEGER PRIMARY KEY AUTOINCREMENT` → `BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY`
- Map UTC `TEXT` → `TIMESTAMPTZ` (and `last_study_date` → `DATE`)
- Map `INTEGER CHECK (col IN (0, 1))` → `BOOLEAN` (`TRUE`/`FALSE`)
- Map JSON `TEXT` → `JSONB` (add `CREATE INDEX idx_pomo_participants ON active_pomodoros USING GIN (participants) WHERE status IN ('running','paused')` if scaling to 10k+ concurrent timers; both `uq_active_group_pomo_per_channel` and `uq_active_solo_pomo_per_host` partial indexes translate directly to PG)
- Replace `BEGIN IMMEDIATE` with `SELECT ... FOR UPDATE` or optimistic `WHERE version = $2`
- Configure PG pool strictly: `max: 3` (to `5`), `idleTimeoutMillis: 10_000`, `connectionTimeoutMillis: 10_000` (absorbs 1–2s Neon cold starts without burning 100 CU-hrs/mo).

#### One-Year Storage Footprint (500 Active Students, ~250k Sessions/Year)
- `study_sessions` (250,000 rows × ~350–400 B): **~88–100 MB**
- `tasks` (20,000 rows × ~250 B): **~5.0 MB**
- `user_achievements` (4,000 rows × ~120 B): **~0.5 MB**
- `active_pomodoros` (~1,000 active/7d pruned × ~350 B): **~0.35 MB**
- `users` + `streaks` + `guild_settings` + `achievements` (~1,030 rows): **~0.2 MB**
- **Total 1-Year Footprint:** **`~94–106 MB`** — consuming **`~2%` of Turso Starter's 5 GB cap** (~45+ years of headroom) and **`~11%` of Neon's 1 GB cap**.

---

### 4.2 Crash / Restart Timer Recovery & Concurrency

#### 1. Boot Re-Hydration Flow (in `READY` Handler)
Query `SELECT * FROM active_pomodoros WHERE status = 'running' ORDER BY ends_at ASC`:
- **Future (`ends_at > now`):** Register directly in the in-memory `TimerManager` map and call `scheduleNextWake()`.
- **Overdue (`ends_at <= now`, `overdueMs = now - ends_at`) — 3 Deterministic Tiers:**
  1. **Tier 1 (`0 <= overdueMs <= 15 min`):** Atomically mark `completed` (`WHERE status = 'running'`). If `phase = 'work'` and `work_minutes >= 10`, insert `study_sessions` with `idempotency_key` for all participants, award XP/streaks (evaluated at `started_at` in user TZ), and notify channel (`"⚠️ Brief restart recovered — Focus block complete! Ready for your break?"`).
  2. **Tier 2 (`15 min < overdueMs <= 2 hours`):** If `phase = 'work'`, credit the single running `work` block (capped at `work_minutes`), mark `active_pomodoros.status = 'completed'`, do **not** auto-advance subsequent cycles, and post a clean channel notice. If `phase IN ('short_break', 'long_break')`, mark `active_pomodoros.status = 'completed'`, award `0` focus minutes/XP, and do **not** auto-start the next cycle.
  3. **Tier 3 (`overdueMs > 2 hours`):** Atomically mark `active_pomodoros.status = 'expired_stale'`, award **zero** streak increment (prevents corrupting streaks across multi-day outages), and post a polite reset notice.

#### 2. Single Clamped `setTimeout` Scheduler (`<= 6 hours`)
Node.js `setTimeout` overflows 32-bit signed ints above `2,147,483,647 ms` (~24.8 days), firing in 1 ms. Instead:
- Store all running timers in `Map<number, ActiveTimer>` in RAM (zero DB polling while idle!).
- Maintain **one** global `nextWakeHandle: NodeJS.Timeout | null`.
- `scheduleNextWake()` computes `delay = Math.max(0, Math.min(minEndsAtMs - Date.now(), 21_600_000))` (**clamped at 6 hours**), clears any prior handle, and sets a single `setTimeout`.
- `onWake()` collects timers with `endsAtMs <= Date.now() + 250`, removes them from the map behind an in-flight `Set<number>` guard, executes completion transactions, and re-schedules.

#### 3. Atomic Transitions & Optimistic Concurrency
- **Expiry vs. Manual `/pomodoro stop` Race:** Both execute `UPDATE active_pomodoros SET status = ... WHERE pomodoro_id = ? AND status = 'running' RETURNING *`. Only **one** caller gets `1` row back; the loser gets `0` rows and aborts.
- **Double-XP Prevention:** Every credit insert uses `idempotency_key = 'pomo:' || pomodoro_id || ':c' || cycle_number || ':' || user_id` with `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING session_id`. XP and streaks only increment when a row is actually returned.
- **Concurrent Join/Leave Clicks & Solo/Group Guardrails:** Use `UPDATE active_pomodoros SET participants = ?, version = version + 1 WHERE pomodoro_id = ? AND version = ?` (retrying up to 3× on 0 rows). Both `/pomodoro start` and `/pomodoro join` enforce at-most-one active (`running`/`paused`) Pomodoro per user across solo and group sessions (`uq_active_solo_pomo_per_host` enforces solo DB-side; group `participants` membership is checked inside the `BEGIN IMMEDIATE` transaction before inserting/joining). `/pomodoro join` rejects `mode = 'solo'` timers, and `/pomodoro stop`/`pause` validate `host_user_id` (or guild admin override).

---

### 4.3 VC `READY` / `GUILD_CREATE` Reconciliation & `VoiceState` Edge Cases
1. **Gateway Intents (Zero Privileged Intents):** Enable **only** `GatewayIntentBits.Guilds` (`1 << 0`) and `GatewayIntentBits.GuildVoiceStates` (`1 << 7`). No `GuildMembers`, `GuildPresences`, or `MessageContent` — avoiding the 100-guild verification gate (Close Code `4014`, [Discord Gateway](https://discord.com/developers/docs/events/gateway)) and bulk member cache RAM bloat.
2. **2-Sweep Boot Reconciliation (on `GUILD_CREATE`):**
   - **Sweep 1 (Close Orphaned Open DB VC Sessions):** Query `study_sessions WHERE source_type = 'voice' AND guild_id = ? AND ended_at IS NULL`. Look up `guild.voiceStates.cache.get(user_id)`:
     - Still in an eligible tracked VC (and not deafened if `pause_on_deafen = 1`): keep open (cap runaway sessions `> 16h`).
     - Absent / in `afk_channel_id` / deafened: if downtime `<= 15m`, close at `now` and credit if `>= 10m`; if downtime `> 15m`, mark `recovered_stale` capped conservatively (`<= 30m` or `0 XP`) so downtime never farms phantom hours.
   - **Sweep 2 (Adopt Active VC Members):** Iterate `guild.voiceStates.cache` for tracked `GUILD_VOICE` (type `2`) channels (`!member.user.bot`, `channelId !== guild.afkChannelId`, `!(selfDeaf || serverDeaf)`). Ensure `INSERT OR IGNORE INTO guild_settings (guild_id)` and `users` run first, then insert open session via `ON CONFLICT DO NOTHING` backed by `uq_open_vc_session`.
3. **Runtime `VOICE_STATE_UPDATE` Edge Cases ([Voice Resource Docs](https://discord.com/developers/docs/resources/voice)):**
   - **Join / Leave / Switch:** Open on join to tracked VC; close on leave or move to untracked/`afk_channel_id`; ignore `GUILD_STAGE_VOICE` (type `13`) and `suppress: true`.
   - **Mute vs. Deafen:** `self_mute` is **allowed**; transitioning `self_deaf || deaf` from `false -> true` closes/pauses the active VC segment; `true -> false` starts a new segment.
   - **No Double-Counting:** When a user is in an active Pomodoro (`running`), VC auto-tracking skips accruing parallel `voice` minutes.
   - **`RESUMED` vs `GUILD_DELETE`:** On `RESUMED`, process replayed events idempotently; on `GUILD_DELETE` with `unavailable === true` (Discord outage), preserve `guild_settings` and reconcile upon recovery.
   - **Usernames Without `GUILD_MEMBERS`:** Upsert `username`/`display_name` from `interaction.member`/`interaction.user` and `VOICE_STATE_UPDATE.member`; display plain-text cached names in leaderboard embeds (because `<@user_id>` inside embeds shows `@unknown-user` when uncached on the viewer's client!).

---

### 4.4 Discord Rate-Limit Mitigation Strategy (Verified `2026-12-25`)
Per [Discord Rate Limits](https://discord.com/developers/docs/topics/rate-limits), [Gateway](https://discord.com/developers/docs/events/gateway), and [Interactions](https://discord.com/developers/docs/interactions/receiving-and-responding):
- **Global & Bucket Quotas:** **50 REST req/s** global; dynamic per-route buckets (`X-RateLimit-*` headers — never hardcode); **10,000 invalid requests (`401`/`403`/`429`) per 10 min** per IP (Cloudflare ban risk; `429` counts toward the 10k cap!); **120 Gateway send events / 60s**; Error **`20022`** on announcement channels (never run timers in `GUILD_ANNOUNCEMENT`).
- **Mitigations:**
  1. **Zero-Tick `<t:UNIX:R>` Countdowns:** Convert end timestamp to **seconds** (`Math.floor(endMs / 1000)`). A 25m Pomodoro uses **2 REST calls total** (start + end) instead of 150 polling `PATCH` edits.
  2. **1.5s Embed Edit Debouncing & Cooldowns:** Coalesce rapid `Join`/`Leave` button clicks per `pomodoro_id` inside a **1,500 ms** debounce window; enforce per-user sliding-window limits (`Join/Leave`: 1/2s; `/pomodoro start`: 1/30s; `/todo add`: 5/60s).
  3. **15-Minute Interaction Token Workaround:** Since Pomodoro blocks (`10–120m`) outlive Discord's 15m interaction token, persist `{ channel_id, message_id }` and send post-15m completions/edits via **Bot-Authenticated REST** (`POST /channels/{id}/messages`, `PATCH /channels/{id}/messages/{msg_id}`), never `interaction.followUp()`.
  4. **Closed-DM Fallback (`50007`):** Wrap `POST /users/@me/channels` → `POST /channels/{dm}/messages` in `try/catch`; on Discord Error `50007` (*Cannot send messages to this user*), automatically fall back to a concise ping in `pomodoro_channel_id` and mark user's fallback notice.

---

### 4.5 Security, Permissions, Health Endpoints & Token Rotation
- **Least-Privilege Permissions (`274877991936`):** `View Channel` (`1024`) + `Send Messages` (`2048`) + `Embed Links` (`16384`) + `Read Message History` (`65536`) + `Send Messages in Threads` (`274877906944`) = **`274877991936`** (`0x4000014C00`). Zero `Administrator`, `Manage Roles`, `Manage Guild`, or `Mention Everyone`. *(If VC audio chimes were ever added later, adding `Connect` `1048576` + `Speak` `2097152` yields `274881137664`, omitted here for Phase 1–2.)*
- **Ping-Injection & Input Safety:** Set `allowed_mentions: { parse: [] }` globally (only whitelisting `{ users: [...] }` explicitly on session-end pings); strip `@everyone`/`@here`/`<@&...>` from task titles and session goals; re-validate all bounds server-side.
- **Health Endpoints (`0.0.0.0:${PORT || 10000}`):**
  - `GET /health` *(Public, **zero DB queries**)*: Checks in-memory Discord Gateway state + `consecutiveDbFailures < 3` + `uptimeSeconds` + `activeTimersCount`. Returns `200 OK`, or `503` if Gateway is disconnected `> 60s` or `consecutiveDbFailures >= 3`.
  - `GET /health/deep` *(Bearer-protected via `HEALTH_SECRET`)*: Runs `SELECT 1` on Turso/DB on demand for manual checks.
- **Observability:** Single-line structured JSON (`pino`) to `stdout` (redacting tokens/headers) + bounded async batch shipper (`WARN`/`ERROR`/recovery events, drops oldest on overflow) to **Axiom** + **UptimeRobot** (5m `/health` keep-alive + uptime) + optional staggered **cron-job.org** (5m backup keep-alive) + **Healthchecks.io** (15m outbound heartbeat from bot loop).
- **Secrets & Token Rotation Runbook:**
  1. Schedule low-traffic window (e.g., 04:00 local time); `.env` strictly gitignored (`.env.example` empty keys only).
  2. Discord Developer Portal → Bot → **Reset Token** (invalidates old token immediately).
  3. Update `DISCORD_TOKEN` in Render (or Railway backup) encrypted Environment Variables and trigger deploy (~30–60s; boot recovery restores all `active_pomodoros` & VC sessions).
  4. Verify `GET /health` returns `200 OK` (`"gateway": "ready"`) and run `/pomodoro status`.
  5. Rotate `TURSO_AUTH_TOKEN`, `AXIOM_TOKEN`, and `HEALTH_SECRET` every 90 days.

---

## 5. Project Folder Structure & Setup Checklist

### 5.1 Phase-1-Ready TypeScript Folder Layout
*(Blueprint specification only — zero source files created during research phase.)*

```text
pomodoro-study-bot/
├── .env.example                 # Empty keys: DISCORD_TOKEN, DISCORD_CLIENT_ID, TURSO_DATABASE_URL, TURSO_AUTH_TOKEN, AXIOM_TOKEN, HEALTH_SECRET, PORT
├── .gitignore                   # .env, .env.*, dist/, node_modules/, *.db, *.sqlite
├── Dockerfile                   # Multi-stage node:22-alpine (~100 MB image), non-root user
├── package.json                 # "start": "node --max-old-space-size=256 dist/index.js"
├── tsconfig.json                # Strict TS ("strict": true, "target": "ES2022", "module": "NodeNext")
├── docs/
│   └── study-bot-research-blueprint.md
├── src/
│   ├── index.ts                 # Boot sequence: env validation -> DB init -> HTTP /health -> Discord login
│   ├── config/
│   │   ├── env.ts               # Zod-validated env config
│   │   └── constants.ts         # Bounds (10-120m, 20 tasks, 1.5s debounce, 6h max timeout), XP/level math, 16 badges
│   ├── db/
│   │   ├── client.ts            # @libsql/client HTTP connection + 3-attempt exponential backoff + failure counter
│   │   ├── schema.sql           # Canonical 8-table Turso/LibSQL DDL + 16 seeded achievements
│   │   └── repositories/
│   │       ├── userRepo.ts
│   │       ├── guildRepo.ts     # Includes ensureGuildSettings(guildId) (INSERT OR IGNORE) before FK writes
│   │       ├── pomodoroRepo.ts  # Atomic UPDATE ... RETURNING *, optimistic version updates, solo/group checks
│   │       ├── sessionRepo.ts   # Idempotent inserts, open VC sweep, stats queries
│   │       ├── taskRepo.ts      # 20-open-task cap enforcement
│   │       └── streakRepo.ts    # Phase 2 freeze/timezone rollover logic
│   ├── discord/
│   │   ├── client.ts            # Minimal Intents (Guilds, GuildVoiceStates) + makeCache + sweepers
│   │   ├── deployCommands.ts    # Idempotent global/guild slash command registration script
│   │   ├── commands/            # /pomodoro, /todo, /stats, /settings, /setup (+ Phase 2: /leaderboard, Phase 3: /profile, /buddy)
│   │   ├── components/          # Button/Select/Modal handlers (Join, Leave, Pause, Stop, CustomModal, TodoSelect)
│   │   └── events/
│   │       ├── ready.ts         # Pomodoro boot recovery + 2-sweep VC reconciliation
│   │       ├── voiceStateUpdate.ts # Join/Leave/Switch, self_deaf pause, afk_channel_id & Stage exclusion
│   │       └── interactionCreate.ts # 3s ACK guard, routing, per-user rate limiter
│   ├── services/
│   │   ├── timerManager.ts      # Single clamped <= 6h setTimeout over Map<number, ActiveTimer>
│   │   ├── notificationService.ts # Bot-REST post-15m pings, 50007 DM fallback, 1.5s embed edit debouncer
│   │   ├── rateLimiter.ts       # Sliding-window per-user cooldown Map (pruned every 10m)
│   │   └── chartService.ts      # Phase 3: QuickChart POST /chart + 5-15m TTL cache
│   ├── health/
│   │   ├── server.ts            # Fastify/node:http on 0.0.0.0:$PORT (/health + bearer /health/deep)
│   │   └── heartbeat.ts         # 15m outbound ping to Healthchecks.io
│   └── logging/
│       └── logger.ts            # Pino JSON stdout + redacted fields + bounded Axiom batch shipper
└── tests/
    ├── unit/                    # XP/level curve, streak TZ + 02:00 grace, rate limiter, overdue tier logic
    └── integration/             # In-memory LibSQL (:memory:) atomic recovery & idempotency tests
```

### 5.2 Step-by-Step Setup & Provisioning Checklist (No CC Required)

1. **Discord App Registration:**
   - Go to Discord Developer Portal → **New Application** → **Bot** → disable *Public Bot* (if private to 1–5 servers initially) or keep enabled with zero privileged intents.
   - Under **Privileged Gateway Intents**, leave `PRESENCE`, `SERVER MEMBERS`, and `MESSAGE CONTENT` **ALL OFF**.
   - Copy **Application ID** (`DISCORD_CLIENT_ID`) and reset/copy **Bot Token** (`DISCORD_TOKEN`).
   - Under **OAuth2 → URL Generator**: check `bot` and `applications.commands`; enter Permissions Integer **`274877991936`**; invite bot to test server.
2. **Turso CLI Setup & Schema Provisioning (No CC):**
   - Install Turso CLI → `turso auth signup` (GitHub login, zero CC).
   - Create DB: `turso db create study-bot` → copy URL (`turso db show study-bot --url`) → create token (`turso db tokens create study-bot`).
   - Apply `src/db/schema.sql` (8 canonical tables + 16 seeded `achievements` rows) via `turso db shell study-bot < src/db/schema.sql`.
3. **Render Free Web Service Deployment (No CC, Zero Trial Transition):**
   - Sign in to Render via GitHub (No CC) → **New + → Web Service** → connect your GitHub repository.
   - Configure Service Settings:
     - **Instance Type:** **Free** (`512 MB RAM`, `0.1 CPU`, `750 hrs/mo` workspace pool).
     - **Runtime:** `Docker` (using multi-stage `Dockerfile`) or `Node` (`Build Command`: `npm ci && npm run build`, `Start Command`: `npm start`).
     - **Region:** Pick a region near your students (or less crowded region like Frankfurt / Ohio if you ever see shared-IP Discord `429`s).
     - **Health Check Path:** `/health` (ensure HTTP server binds `0.0.0.0` and `process.env.PORT || 10000`, Render's default port).
   - Add encrypted Environment Variables: `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN`, `AXIOM_TOKEN`, `HEALTH_SECRET`, `NODE_OPTIONS=--max-old-space-size=256`.
   - **Hard Workspace Rule:** Keep **strictly 1 Free Web Service** in this Render workspace so `744 hrs/mo` stays safely under the `750 hrs/mo` workspace-wide limit.
   - Run slash command registration once (`npm run deploy:commands`) and confirm bot shows Online.
4. **Keep-Alive & Observability Setup — UptimeRobot + cron-job.org + Healthchecks.io + Axiom (All No CC):**
   - **Axiom:** Create free account → create `study-bot-logs` dataset → generate API ingest token (`AXIOM_TOKEN`) → configure Discord Webhook monitor for `level == "error"` alerts.
   - **UptimeRobot (Primary Keep-Alive):** Add HTTP(S) monitor pointing to `https://<your-render-service>.onrender.com/health` at **5-minute** interval (prevents Render's 15m idle spin-down); add Discord webhook alert contact.
   - **cron-job.org (Optional Redundant Keep-Alive):** Add a second `GET https://<your-render-service>.onrender.com/health` job every **5 minutes** staggered ~2.5m from UptimeRobot so a single pinger blip never causes a cold spin-down.
   - **Healthchecks.io:** Create check (Period `15 min`, Grace `5 min`) → set `HEALTHCHECK_PING_URL` env var → attach Discord integration.
5. **Phase 1 End-to-End Smoke Test:**
   - Hit `GET /health` → verify `200 OK`, `"gateway": "ready"`, and confirm Turso reads/writes remain `0` during idle `/health` checks.
   - Run `/setup` in test guild to bind `#study-sessions` and a test `#study-vc`.
   - Run `/pomodoro start` (10m test or short test flag in dev) → verify `<t:UNIX:R>` ticks live, second user clicks `Join`, and `1.5s` debounce emits 1 `PATCH`.
   - **Kill & Restart Test:** Trigger **Manual Deploy → Restart** in Render mid-Pomodoro → verify `READY` boot recovery re-hydrates timer and completes at `ends_at` without duplicate XP.
   - **VC & DM Edge Tests:** Join `#study-vc` (verify open session row), toggle self-deafen (verify segment closes), move to server AFK channel (verify closed), test user with DMs disabled (verify `50007` fallback ping in `#study-sessions`), and test `/todo add` + `/stats`.

---

## 6. Risk Register (Top Failure Points & Concrete Mitigations)

| # | Failure Point | Likelihood / Severity | Root Cause | Concrete Mitigation |
| :---: | :--- | :---: | :--- | :--- |
| **1** | **Render 15m Spin-Down or 750-Hr Workspace Exhaustion** | Medium / **Critical** | 15m of zero inbound HTTP sleeps Render Free (~1m cold start, dropping Gateway/VC events); adding a 2nd free web service splits the 750h workspace pool (killing both mid-month) | Enforce **strictly 1 Free Web Service per Render workspace** (744h < 750h); ping `GET /health` (zero DB queries) every 5m via **UptimeRobot** + optional staggered **cron-job.org**; alert immediately via **Healthchecks.io** 15m dead-man check |
| **2** | **Render Shared Outbound IP Rate Limits (`429` / Cloudflare `1015`)** | Medium / **High** | Free Render Web Services share regional NAT outbound IPs with other apps; a noisy neighbor spamming Discord can temporarily trigger Cloudflare `1015` IP rate limits | Respect `Retry-After` with exponential backoff and zero invalid-request bursts; use `<t:UNIX:R>` (zero countdown edits) + `1.5s` embed debouncing; if persistent, switch Render region or fail over to **Railway Free Plan** (zero DB migration on Turso) |
| **3** | **Timer Loss, Drift, or Double-XP on Crash / Restart** | Medium / **High** | Pure in-memory timers vanish on container restarts/deploys; `setTimeout` >24.8d overflows; concurrent expiry vs `/pomodoro stop` awards duplicate XP; `>15m` interaction tokens expire | Persist `ends_at` (UTC) in `active_pomodoros`; single clamped `setTimeout` (`<= 6h`); 3-tier overdue boot recovery; atomic `UPDATE ... WHERE status='running' RETURNING *` + `study_sessions.idempotency_key` (`UNIQUE`); send post-15m pings via Bot REST |
| **4** | **Memory OOM (>512 MB) or Neon 100 CU-Hr Burn (if Using Neon)** | Low–Med / **High** | Untuned `discord.js` caches, privileged intents, or local Puppeteer/Chromium exceed 512 MB RAM; if Neon is used instead of Turso, any DB query inside 5m `/health` pings burns 186 CU-hrs/mo (>100 cap) | Enforce `--max-old-space-size=256`, `makeCache`/`sweepers`, zero privileged intents (`~55–95 MB` RSS), offload charts to QuickChart (`0 MB`), and use **Turso Starter** (zero CU-hr cap); keep `/health` 100% DB-free |
| **5** | **Silent Gateway Freeze, VC Phantom Hours, or Overnight AFK Farming** | High / **Medium** | WebSocket silently stalls without process exit; bot downtime leaves open VC rows forever; students idle overnight in `#study-vc` | Pair UptimeRobot (`/health` returns `503` if WS disconnected `>60s`) with **Healthchecks.io** 15m outbound heartbeat; run 2-sweep `GUILD_CREATE` VC reconciliation on boot; pause VC on `self_deaf \|\| deaf`, exclude `afk_channel_id` & Stage channels, require `>120m` idle check-in, and apply daily XP soft cap (`100%/50%/0%`) |
| **6** | **Ping Injection (`@everyone`), Closed DMs (`50007`), or Secret Leakage** | Low / **Medium** | Unsanitized task/goal titles inject `@everyone`; strict DM alerts crash on `50007`; leaked `DISCORD_TOKEN` compromises all guilds | Set `allowed_mentions: { parse: [] }` globally; wrap DMs in `try/catch` for `50007` channel fallback; `.gitignore` `.env`, store secrets in Render encrypted env, and follow the 5-step Token Rotation Runbook |
