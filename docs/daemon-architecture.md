# Daemon Wallet Architecture

Daemon Wallet is a fork of Arkade Wallet that adds client-verified [SatsPath](https://github.com/satspath/satspath-sdk/blob/main/docs/SDK_QUICKSTART.md) alias discovery, payment routing, registration, and management on Bitcoin mainnet (with test-network support where available for direct payments and SatsPath resolution).

## Quick Links

- [Daemon Endpoints Reference](./daemon-endpoints.md) — HTTP contracts, headers, rate limits, auth proofs, and error codes.
- [SatsPath Alias Payments & Pilot Guide](./satspath.md) — user flows, recipient checks, wallet identity QR, and Papel UI.
- [BIP-353 & On-Chain Owner Authority](./bip353.md) — xpub descriptors, BIP-322 proofs, BOLT12 offers, and Esplora rotation.
- [Lightning Delegation & Split Arkade DNS](./lightning-delegation.md) — Alias v2 passkeys, Blink delegation, and Phoenix compatibility.
- [Production Deployment & 5-Zone Cutover](../server/deploy/README.md) — CI/CD, VPS atomic deploys, release probe, and DNS cutover runbook.
- [Standalone Architecture Diagram (`daemon-wallet-architecture.mmd`)](./daemon-wallet-architecture.mmd) — editable system overview in Mermaid.

> **Source verification boundary:** This document reflects what is directly verified in `satspath/daemon-wallet`. The production Cloudflare Worker base code resides in the private `satspath/daemon-wallet-worker` repository (pinned via `WALLET_WORKER_SOURCE`), and `satspath-bridge` / `dns/gateway.py` ship separately. Private internals not visible in this repository's source, patches, or tests are called out explicitly in [Repository Boundary: Public vs. Private Worker](#repository-boundary-public-vs-private-worker).

---

## The Three Workers (Disambiguation)

Daemon Wallet involves **three completely separate "workers"**. They execute in different runtimes, have different trust boundaries, and communicate only through narrow, explicit interfaces.

| Worker | Runtime & Location | Primary Responsibilities | Key Material Held | Network & Communication |
| --- | --- | --- | --- | --- |
| **Cloudflare Edge Worker** (`satspath-daemon-host`) | Cloudflare Workers edge (private base repo + public patches in `server/aliases/` and `server/deploy/`) | Serves UI assets (via VPS origin proxy with `env.ASSETS` fallback), injects CSP from bundled `_headers`, runs alias APIs (v1, v2, BIP-353), Durable Objects, DNS relay, hosted Lightning invoice attestation, DNS publication, and Nostr publication. | Per-alias Nostr profile keys (`nostr-key` in `AliasRoutes`), encrypted BIP-353 descriptors (`BIP353_KEY`), Worker secrets (`FOUNDERS_CODE`, DNS tokens, `ORIGIN_KEY`). **Never holds user wallet spending keys.** | Public HTTPS (`daemon.satspath.com`, `satspath.com`), VPS origin (`daemon-origin.satspath.com`), DoH, `arkade.money` / `blink.sv` / public HTTPS LUD-16 providers, Esplora, Nostr relays, authoritative DNS service binding (`DNS_AUTHORITY`). |
| **Browser Arkade Service Worker** (`src/wallet-service-worker.ts` → `/wallet-service-worker.mjs`) | Browser Service Worker scope (built separately via `pnpm build:worker`; unhashed filename) | Hosts `@arkade-os/sdk` `ServiceWorkerWallet` `MessageBus`, `WalletMessageHandler`, IndexedDB repositories (wallet, contract, intent), and `ElectrumOnchainProvider`. Signs Arkade/on-chain transactions and executes sends/settlements. **Zero offline fetch caching** (fetch handlers are commented out). | Unlocked wallet `identity` passed from the main thread to sign Arkade and transaction intents. | `operatorUrl` (`arkd`), `executorUrl`, `ElectrumWS`. **Never calls the Cloudflare Alias Worker.** |
| **Browser Isolated SatsPath WASM Verifier** (`src/satspathVerifier.worker.ts` → `/satspath-compiler.js`) | Browser Web Worker with `Content-Security-Policy: default-src 'none'; script-src 'wasm-unsafe-eval'` | Dual-mode single-shot worker: (1) pure WASM compiler (`satspath-wasm-compiler-v1`) returning a compiled `WebAssembly.Module` for main-thread instantiation; (2) isolated verifier (`satspath-verifier-v1`) running SHA-256-pinned `@satspath/wasm` for `prepare`, `profile`, `verifiedProfileBytes`, and `alias`. Required on WebKit/iOS where document CSP blocks precompiled WASM instantiation on the main thread. | **None.** Processes only public DNS/operator/profile inputs. | **Zero direct network access** (`default-src 'none'`). Receives transferred bytes and allowlisted packet-relay replies strictly via `postMessage` from the main thread. |

```mermaid
flowchart LR
  subgraph EdgeRT["Cloudflare Edge Runtime"]
    CFW["Cloudflare Edge Worker (satspath-daemon-host)"]
  end
  subgraph BrowserRT["Browser Runtime (daemon.satspath.com)"]
    MT["Main Thread (React PWA + SwapClient)"]
    ASW["Arkade Service Worker (/wallet-service-worker.mjs)"]
    WASM["SatsPath WASM Worker (/satspath-compiler.js)"]
  end
  CFW -->|"HTML, JS, WASM + CSP headers"| MT
  MT <-->|"HTTPS alias APIs and DNS relay"| CFW
  MT <-->|"MessageChannel / MessageBus (no alias calls)"| ASW
  MT <-->|"postMessage + allowlisted packet relay"| WASM
  ASW -->|"arkd, Executor, ElectrumWS"| NET["Arkade & Bitcoin Networks"]
```

---

## High-Level System Architecture

```mermaid
flowchart TB
  subgraph Device["Device (Browser PWA · Daemon Wallet)"]
    UI["React PWA (create, restore, unlock, Send, Receive)"]
    SWAP["SwapClient (@arkade-os/swap v2, page-side)"]
    ASW["Arkade Service Worker (local signing, zero offline cache)"]
    IDB[("IndexedDB (wallet, contracts, intents)")]
    LS[("localStorage (TOFU/owner pins, alias v2 session)")]
    VERIFY["Isolated SatsPath WASM Worker (SHA-256 pinned, default-src none)"]
    ROUTER["PaymentRouter (concurrent quote comparison, 60s cap)"]
    UI --> ASW
    ASW <--> IDB
    UI <--> LS
    UI --> SWAP
    SWAP --> ASW
    UI -->|"Pay with SatsPath"| VERIFY
    VERIFY --> ROUTER
    ROUTER -->|"Revalidate & sign locally"| ASW
  end

  subgraph Edge["Cloudflare Edge"]
    CFW["Worker: satspath-daemon-host (UI proxy, CSP, APIs)"]
    RL["Rate Limiters (TRANSFER_LIMIT, ALIAS_V2_LIMIT, DAEMON_LIMIT, RECEIVER_LIMIT)"]
    DO1[("DO: AliasRoutes (v1 registry, nostr-key, publication, directories)")]
    DO2[("DO: AliasV2 (single SQLite registry, passkeys, nonces, audit)")]
    DO3[("DO: AliasBip353 (per-alias SQLite, encrypted descriptors, alarms)")]
    PROBE["Probe Worker: daemon-release-check (WALLET binding)"]
    CFW --> RL
    CFW --> DO1
    CFW --> DO2
    CFW --> DO3
    PROBE -.->|"403 cf-mitigated challenge only"| CFW
  end

  subgraph Origin["Private VPS Origin (daemon-origin.satspath.com)"]
    CADDY["Caddy (X-Origin-Key gate: /_wallet, /_previous/assets)"]
    CUR[("Current release (/srv/daemon-wallet/current)")]
    PREV[("Previous release (/srv/daemon-wallet/previous)")]
    BRIDGE["satspath-bridge (health :9738, separate private release)"]
    LEGACY["4 legacy satspathd instances"]
    AUTH["authority.py (TSIG RFC 2136 + DNSSEC checks)"]
    CADDY --> CUR
    CADDY --> PREV
    BRIDGE --- LEGACY
  end

  subgraph Public["Public Identity & Discovery"]
    DNS["5-Zone DNSSEC (user._bitcoin-payment + btc + ark.satspath.com / daemon.ark.satspath.com)"]
    DOH["DoH Providers (Google GET, Cloudflare POST)"]
    NOSTR["Nostr Relays (kind 0, kind 30078)"]
    NIP05["NIP-05 (/.well-known/nostr.json)"]
    DNS --> DOH
  end

  subgraph Payment["Payment Networks & Providers"]
    ARKD["Operator arkd & Executor"]
    BTC["Bitcoin Network (boarding, exits)"]
    ELEC["ElectrumWS"]
    SOLVERS["Lightning Swap Solvers (Nostr rendezvous)"]
    LNPROV["Arkade Money / Blink / Public HTTPS LUD-16 (BOLT11 / LNURL)"]
    ESPLORA["Esplora APIs (mempool.space, blockstream.info)"]
  end

  CADDY -->|"Static assets (no-store origin)"| CFW
  CFW -->|"Assets + bundled _headers CSP"| UI
  UI <-->|"v1, v2, BIP-353, DNS relay, well-known"| CFW
  DO1 -->|"Cloudflare API (default)"| DNS
  DO1 -.->|"DNS_AUTHORITY (authoritative)"| AUTH
  DO3 -.->|"DNS_AUTHORITY (owner)"| AUTH
  AUTH -->|"TSIG TCP UPDATE + NSEC/DS checks"| DNS
  DO1 -->|"Kind 0 & 30078 (30d TTL, 7d renewal)"| NOSTR
  CFW --> NIP05
  DOH -->|"Dual DNSSEC proofs"| VERIFY
  NOSTR -->|"Signed profile events"| VERIFY
  DO1 <-->|"Invoice attestation & binding"| LNPROV
  CFW -->|"LUD-16 / Blink delegation probes (no socket IP pin)"| LNPROV
  DO3 -->|"Gap-limit scan & rotation"| ESPLORA
  ASW <--> ARKD
  ASW <--> ELEC
  ELEC <--> BTC
  SWAP <--> SOLVERS
  ARKD <--> BTC
```

---

## How Daemon Communicates with the Cloudflare Worker

The React PWA (main thread) is the **only** browser component that calls `satspath-daemon-host`. Request dispatch on `daemon.satspath.com` evaluates well-known profile lookups first, stops root `satspath.com` requests from entering alias APIs, and routes remaining paths in the order below:

```mermaid
flowchart LR
  subgraph Client["Browser Main Thread (daemon.satspath.com)"]
    APP["React PWA"]
    DNSR["fetchWithDnsRelay (1.6s DoH timeout, 30s relay)"]
  end

  subgraph Edge["Cloudflare Worker (satspath-daemon-host)"]
    WK["Well-Known: /.well-known/satspath/:name, lnurlp/:name, nostr.json"]
    B353["BIP-353 API: /api/aliases/v2/bip353/*"]
    V2["Alias v2 API: /api/aliases/v2/*"]
    V1["Alias v1 API: /invoice, /transfer, /rails, /dns, /register, /founders, /published, /claim"]
    ASSETS["walletAsset() Asset Proxy (GET/HEAD allowlist)"]
    FALLBACK["Bundled env.ASSETS (CSP template + outage fallback)"]
    HEALTH["Health: /api/satspath/health (checked publicly & loopback)"]
  end

  subgraph VPS["Private VPS (daemon-origin.satspath.com)"]
    CAD["Caddy: /_wallet/* & /_previous/assets/* (X-Origin-Key)"]
    BR["satspath-bridge (127.0.0.1:9738)"]
  end

  subgraph CI["CI Release Verification"]
    PUB["verify-release.mjs (public URL first)"]
    PRB["daemon-release-check (WALLET service binding)"]
  end

  APP --> WK
  APP --> B353
  APP --> V2
  APP --> V1
  DNSR -->|"POST /api/aliases/dns (up to 256B)"| V1
  APP -->|"UI HTML, JS, CSS, WASM"| ASSETS
  ASSETS -->|"X-Origin-Key, query stripped, 10s timeout"| CAD
  CAD -->|"404 on /assets/* retries /_previous/assets/*"| ASSETS
  ASSETS -->|"Missing key, non-200, or timeout"| FALLBACK
  ASSETS -->|"HEAD CSP: /satspath-compiler.js vs /index.html"| FALLBACK
  APP -.-> HEALTH
  BR -.-> HEALTH
  PUB -->|"Public check"| HEALTH
  PUB -->|"Only on 403 + cf-mitigated: challenge"| PRB
  PRB -->|"WALLET binding: /release.json, /, /satspath-compiler.js"| ASSETS
  PRB -->|"WALLET binding: /invoice, /rails"| V1
  PRB -->|"WALLET binding: POST /api/aliases/v2/challenge"| V2
```

### API Groups & Dispatch Summary

| Route Group | Hosts | Summary |
| --- | --- | --- |
| `/.well-known/satspath/:name`, `/.well-known/lnurlp/:name`, `/.well-known/nostr.json` | `satspath.com`, `daemon.satspath.com` | Public signed profile (`sp-profile-hash`), LUD-16/LUD-06 Lightning Address (with `?method=ark` and `transferAmounts` when both Lightning and Ark rails are active), and NIP-05 identity lookup. Root `satspath.com` serves well-known routes and stops before all `/api/aliases/*` routes. |
| `/api/aliases/v2/bip353/*` | `daemon.satspath.com` | Dispatched first among alias APIs (`BIP353_PREFIX`). Routes: `status`, `boarding`, `register`, `activate`, `disable`, `offer`, `history`. Controlled by `BIP353` (`off` \| `on` \| `withdraw`). |
| `/api/aliases/v2/*` | `daemon.satspath.com` | Dispatched next. Passkey-backed registry (`available`, `alias/:alias`, `lightning`, `challenge`, `register`, `login`, `update`). v1 records take precedence where wired. |
| `/api/aliases/*` (v1) | `daemon.satspath.com` | `POST /invoice` (hosted Lightning attestation), `POST /transfer` (dual-wallet ownership transfer), `GET/POST /rails` (rail toggles & Blink address), `POST /dns` (strict DoH relay), `POST /register` (public pilot `@daemon.satspath.com`), `POST /founders` (Basic Auth `@satspath.com`), `GET /published` (paginated digest directory), and non-pilot fallback `POST /claim` (handler in private Worker repo). |
| `/api/satspath/health` | `daemon.satspath.com` & VPS loopback `127.0.0.1:9738` | Returns `{ ok: true, network: "mainnet" }`. Served by `satspath-bridge` (separate private release) and verified by both `receive.py` and CI `release-checks.mjs`. |

### Asset Proxy, CSP Injection & Release Probe

1. **VPS Caddy Proxy (`server/deploy/wallet-assets.mjs`, `wallet.caddy`):** `wallet-assets.patch` replaces two `env.ASSETS.fetch` calls with `walletAsset(req, env)`. It accepts only `GET`/`HEAD` requests matching an allowlisted file regex under `/`, `/assets/`, `/fonts/`, or `/brand/` (rejecting `/api/*`, `.map`, `..`, and deeper subdirectories). It strips query strings, drops all caller headers (cookies, `Authorization`, `If-None-Match`), adds `X-Origin-Key`, and fetches `https://daemon-origin.satspath.com/_wallet<path>` (`redirect: 'manual'`, `cache: 'no-store'`, 10 s timeout). On `404` under `/assets/*`, it retries `/_previous/assets/*` so open tabs do not break across deploys.
2. **Bundled CSP & Fallback:** Origin security/cookie headers are ignored. The Worker issues a `HEAD` request to bundled `env.ASSETS` for `/satspath-compiler.js` (when serving that exact path) or `/index.html` (all other paths) and copies only `content-security-policy`, `x-frame-options`, `x-content-type-options`, and `referrer-policy`. It sets `cache-control: public, max-age=31536000, immutable` for `/assets/*` and `no-cache, no-transform` for everything else (including `/release.json`, generated on VPS by `receive.py`). If `ORIGIN_KEY` is unset, status is not `200`, the CSP template lacks `content-security-policy`, or the origin times out, the Worker falls back to bundled `env.ASSETS`.
3. **Release Verification Probe (`daemon-release-check`):** CI runs `verify-release.mjs` against the public URL first. **Only** HTTP `403` with `cf-mitigated: challenge` (Bot Fight Mode) triggers the fallback to `https://daemon-release-check.marck23x.workers.dev` via `POST /(worker|wallet)/<40-hex-sha>` using `timingSafeEqual` Bearer `RELEASE_CHECK_TOKEN`. The probe calls `satspath-daemon-host` over its `WALLET` service binding (never returning app bodies, only `204` + `x-verified-revision` or `503`). It checks worker challenge/invoice headers, `/release.json`, entry SHA-256, `/rails`, `/invoice`, `/` CSP, `/satspath-compiler.js` CSP, and `/api/satspath/health` — but does **not** verify public DNS, TLS, WAF rules, or mutating alias/BIP-353 flows.

### Worker ↔ Browser Service Worker Boundary

The **Cloudflare Edge Worker** and the **Browser Arkade Service Worker** never talk directly to each other:

- `src/wallet-service-worker.ts`, `src/lib/electrum.ts`, and the `ServiceWorkerWallet.setup` block in `src/providers/wallet.tsx` contain zero references to `/api/aliases`, `daemon.satspath.com`, or `satspath.com`.
- The only intersection is indirect: the Cloudflare Edge Worker delivers the static unhashed file `/wallet-service-worker.mjs` with `no-cache, no-transform` when the browser registers or updates the Service Worker.
- All alias API calls, DNS relays, Nostr lookups, and hosted Lightning invoice requests originate from the **main thread** (or, for allowlisted packet relays, are fetched by the main thread on behalf of the isolated WASM verifier).

---

## Browser Runtime & Cryptographic Trust Boundary

```mermaid
flowchart TB
  subgraph Main["Main Thread (Document CSP: no unsafe-eval, no wasm-unsafe-eval, inline script sha256-pinned)"]
    REACT["React PWA (screens, sheets, review UI)"]
    SWAP["SwapClient (@arkade-os/swap v2, Web Lock + swapDriverChannel)"]
    EXEC["RestExecutorProvider (executorUrl)"]
    ELMAIN["electrumProvider (page-side ElectrumWS)"]
    RELAY["Packet Relay (fetchWithDnsRelay + arkade.computer/v1/info prefetch)"]
    TRUST["recipientTrust.ts (navigator.locks)"]
    HKDF["ownerIdentity.ts (in-memory HKDF-SHA256 signer)"]
    LS[("localStorage: satspath.recipient.v1.*, satspath.owner.v1.*, satspath.aliasSession.v1")]
    REACT --> SWAP
    SWAP --> EXEC
    SWAP --> ELMAIN
    REACT --> RELAY
    REACT --> TRUST
    TRUST <--> LS
    REACT --> HKDF
  end

  subgraph ASWBox["Arkade Service Worker (/wallet-service-worker.mjs)"]
    MB["MessageBus + WalletMessageHandler (PING/PONG, SKIP_WAITING)"]
    SIGN["Wallet Identity & Signing"]
    ELSW["ElectrumOnchainProvider (cached ElectrumWS)"]
    IDB[("IndexedDB: wallet, contract, intent repos")]
    MB --> SIGN
    MB --> ELSW
    MB <--> IDB
  end

  subgraph WasmBox["Isolated SatsPath WASM Worker (/satspath-compiler.js)"]
    CSP["CSP: default-src none; script-src wasm-unsafe-eval"]
    MODE1["Mode 1: satspath-wasm-compiler (compile only, close)"]
    MODE2["Mode 2: satspath-verifier-v1 (SHA-256 verify, then initSync)"]
    OPS["Ops: prepare, profile, verifiedProfileBytes, alias"]
    ALLOW["Allowlist: arkade.computer/v1/info, dns.google, cloudflare-dns.com"]
    CSP --- MODE1
    CSP --- MODE2
    MODE2 --> OPS
    OPS --> ALLOW
  end

  REACT <-->|"ServiceWorkerWallet proxy"| MB
  SWAP -->|"Arkade ops"| MB
  REACT -->|"Transferred .wasm bytes (8B-8MiB)"| MODE1
  MODE1 -->|"Compiled WebAssembly.Module (non-WebKit)"| REACT
  REACT -->|"operation + input + bytes (25s timeout)"| MODE2
  ALLOW <-->|"Max 1 in-flight packet (up to 256B), blocked for profile ops"| RELAY
  SIGN -->|"arkd / Executor"| ARKD["arkd & Executor"]
  ELSW -->|"BTC chain"| BTC["ElectrumWS"]
  SWAP -->|"Nostr rendezvous"| SOLV["Solvers"]
```

### CSP Isolation, SHA-256 Pinning & WebKit / iOS

- **Document vs. Worker CSP:** `public/_headers`, `nginx-security-headers.conf`, and `wallet-assets.mjs` pin the inline theme `<script>` in `index.html` by SHA-256 hash and omit both `'unsafe-eval'` and `'wasm-unsafe-eval'` from the main document (checked by `pnpm csp:check` and `scripts/test-satspath.mjs`). Only exact path `/satspath-compiler.js` receives `Content-Security-Policy: default-src 'none'; script-src 'wasm-unsafe-eval'`. Note: the main document retains `style-src 'self' 'unsafe-inline'` and omits `connect-src`.
- **Single Packaged Worker Script:** `plugins/satspath-verifier.ts` bundles `src/satspathVerifier.worker.ts` together with `public/satspath-compiler.js` into `dist/satspath-compiler.js`, switching behavior on `self.name === 'satspath-verifier-v1'`. At build time it hashes `@satspath/wasm/signed-profile/satspath_wasm_bg.wasm` into `__VERIFIER_SHA256__`; at runtime the verifier rejects any byte mismatch via `crypto.subtle.digest('SHA-256', bytes)` before calling `initSync`.
- **Packet Relay Allowlist:** Because `default-src 'none'` blocks all network I/O inside the worker, the build rewrites the SDK's `arg0.fetch(arg1)` to `globalThis.dnsPacket(arg1)`. Only one packet may be in flight (`<= 256` bytes), and only `GET https://arkade.computer/v1/info`, `GET https://dns.google/dns-query?dns=...`, or `POST https://cloudflare-dns.com/dns-query` are allowed. The parent **rejects all packet relays** for `'profile'` and `'verifiedProfileBytes'` operations, and prefetches `/v1/info` only for `operation === 'prepare'` on `rail === 'ark'`.
- **WebKit / iOS Behavior:** WebKit enforces the document CSP even when instantiating a precompiled `WebAssembly.Module` on the main thread. Accordingly, `src/lib/satspathProfile.ts` skips `initSatsPathWasm` and invokes `isolatedVerification` directly when `isIOS() && isTrustedHostedOrigin()` (and on `https://daemon.satspath.com` for display lookups). `satspath.ts` and `nostrAlias.ts` fall back to the isolated worker on `WebAssembly.CompileError`.

### Where Keys & Pins Live

| Key / Secret / Pin | Where It Lives | Leaves Device? | Notes |
| --- | --- | --- | --- |
| **Wallet spending keys / mnemonic / `identity`** | Browser runtime & IndexedDB (`@arkade-os/sdk` repositories); passed to Arkade Service Worker for signing | **No** (except optional user-enabled encrypted Nostr backup) | Never sent to Cloudflare Worker, VPS, or SatsPath WASM worker. |
| **Owner identity key (`satspath-id:1:`)** | In-memory only; derived via HKDF-SHA256 from wallet secret (`SatsPath/Owner/v1` + `SatsPath/Owner/NIP78/v1`) | **No** | Zeroized on lock, reset, or wallet replacement. Only the signed public proof appears in the QR. |
| **Per-alias Nostr profile key (`nostr-key`)** | Cloudflare `AliasRoutes` DO (service-managed) | Server-side only | Independent of spending keys. Signs kind `0` & kind `30078` profile events. |
| **BIP-353 xpub / boarding descriptor** | Cloudflare `AliasBip353` DO, encrypted with AES-256-GCM (`BIP353_KEY`, 12-byte IV, AAD = alias) | Stored encrypted on Cloudflare | Rotating `BIP353_KEY` does not auto-re-encrypt existing descriptors. |
| **Alias v2 passkey & local session** | Passkey public key + metadata in `AliasV2` DO; session in `localStorage['satspath.aliasSession.v1']` | Private key stays in authenticator | Session stores descriptor locally without sending it to the Worker. |
| **TOFU directory pins** | `localStorage['satspath.recipient.v1.<sha256>']` (per origin across wallets, Web Lock protected) | **No** | Records directory identity, latest sequence, and event ID on signing; blocks identity changes or sequence rollbacks. |
| **Owner identity pins (`owner-preview` only)** | `localStorage['satspath.owner.v1.<sha256>']` (keyed by network + paying wallet pubkey + alias) | **No** | Compiled off in default production builds. Immutable pubkey + monotonic `created` even after 90d expiry. |
| **Local key expectations (`Public keys`)** | Browser local storage (scoped per alias, wallet, network) | **No** | Local check only until published & verified; `detectAliasKeys` never infers `lightningReceiverPubkey`. |

---

## Core End-to-End Flows

### 1. Alias Registration, Split DNSSEC Publication & Automatic Nostr Publication

Mainnet pilot wallets register `@daemon.satspath.com` publicly via `/api/aliases/register` or `@satspath.com` via `/api/aliases/founders` (Basic Auth with Founders code). Both require Arkade, Bitcoin boarding, and Arkade Money LNURL routes (plus optional mutually exclusive reusable `bolt12` or external public HTTPS LUD-16 `lightningAddress` validated via `externalPayment`; Blink (`@blink.sv`) is the only supported external Lightning provider for v2 Lightning delegation, `/api/aliases/rails` external Lightning updates, and hosted `POST /api/aliases/invoice` attestation — eligible native Arkade aliases without an external `lightningAddress`, with `rails.ark` off and `rails.lightning` on, are also supported by `/api/aliases/invoice` via Arkade Money LNURL).

```mermaid
sequenceDiagram
  autonumber
  actor User as User
  participant PWA as React PWA (Main Thread)
  participant ASW as Arkade Service Worker
  participant CFW as Worker (satspath-daemon-host)
  participant DO as DO: AliasRoutes
  participant DNS as DNS Publisher (Cloudflare API or authority.py)
  participant Nostr as Nostr Relays

  User->>PWA: Draft name & domain, confirm routes (optional Founders code)
  PWA->>ASW: Read Arkade & boarding addresses + active LNURL
  ASW-->>PWA: ark1, bc1p, LNURL1 (no spending keys leave SW)
  PWA->>CFW: POST /api/aliases/register (or /founders with Basic Auth)
  CFW->>DO: Check protected names, rails, provider binding, reserve slot
  DO-->>CFW: Reserved (schedules 1s alarm)
  CFW->>DNS: Publish TXT (standard or split ark.satspath.com / daemon.ark.satspath.com + btc.domain)
  Note over CFW,DNS: With DNS_PUBLISHER=authoritative, authority.py uses TSIG TCP RFC 2136 + DNSSEC/NSEC checks across 5 zones
  DNS-->>CFW: Publication receipt
  CFW-->>PWA: 2xx registered (alias, routes, published=true)
  Note over DO,Nostr: Alarm runs with per-alias nostr-key (30d TTL, renewed at 7d left or revision drift)
  DO->>Nostr: Publish kind 0 (nip05, optional lud16) & kind 30078 (satspath-profile:alias)
  Note over CFW,Nostr: NIP-05 (/.well-known/nostr.json) suppressed if row.rails revision differs from job.revision
```

### 2. Send via SatsPath (`Pay with SatsPath`)

Nothing is fetched while typing. When the user presses **Find lowest-fee route** (or **Compare routes & request invoice** with explicit Lightning consent), `selectSatspathRoute` (Stage 1) vetoes disabled rails, resolves DNSSEC proofs, and quotes eligible rails concurrently. Direct DNSSEC on-chain and Arkade routes succeed without fetching `GET /.well-known/satspath/:name`; well-known profile discovery (`discoverSatspathProfile`) is conditional and fetched lazily only for Lightning routes or on-chain signed-profile fallback (`src/lib/satspathAuto.ts`), requesting `/api/aliases/invoice` if Lightning is eligible and consented. Distinct from that conditional Stage 1 fetch, Stage 2 (`verifyRecipient`) runs fresh NIP-05, kind `30078`, destination-binding, and stored local origin-pin checks before showing the review screen (capped at 60 seconds) — so a stored identity mismatch stops payment before review and signing, though route selection may already have requested a hosted invoice. Verification and pin checks run again before signing locally.

```mermaid
sequenceDiagram
  autonumber
  actor User as User
  participant PWA as React PWA (SatspathSheet + satspathAuto.ts)
  participant CFW as Worker (satspath-daemon-host)
  participant DoH as Google & Cloudflare DoH
  participant Nostr as NIP-05 & Nostr Relays
  participant WASM as Isolated WASM Verifier
  participant ASW as Arkade Service Worker

  User->>PWA: Enter alias + amount (or Max), give LN consent if eligible
  Note over PWA,ASW: Stage 1 - selectSatspathRoute (veto, DNSSEC proofs, conditional profile, optional invoice, quotes)
  opt Hosted alias on eligible network
    PWA->>CFW: GET /api/aliases/rails?alias=... (3s budget, aborts if pending)
    CFW-->>PWA: Active rails veto flags & revision
  end
  PWA->>DoH: Dual DoH TXT queries (Google GET + Cloudflare POST, 1.6s timeout)
  DoH-->>PWA: DNSSEC answers (fallback: 30s POST /api/aliases/dns)
  Note over PWA,CFW: Direct DNSSEC Arkade and on-chain routes succeed without fetching the well-known profile (eligible rails resolve concurrently)
  opt Lightning route or on-chain signed-profile fallback (lazy discoverSatspathProfile)
    PWA->>CFW: GET /.well-known/satspath/:name (sp-profile-hash match, max 8 KiB)
    CFW-->>PWA: Canonical signed payment profile
  end
  PWA->>WASM: Verify DNSSEC proofs (and signed profile if fetched), Ark/BTC bindings
  WASM-->>PWA: Verified destinations (no spending keys)
  opt Lightning eligible & consented (hosted alias)
    PWA->>CFW: POST /api/aliases/invoice (profileHash, amountSats, challenge)
    CFW-->>PWA: Attested BOLT11 (60s-100s TTL, exact sats, Blink metadata hash when Blink)
  end
  PWA->>ASW: Quote Arkade (zero-fee), On-chain & Lightning concurrently
  ASW-->>PWA: RouteQuotes
  Note over PWA,WASM: chooseLowestFeePreview breaks ties ark, lightning, onchain (Max retries up to 4x)
  Note over PWA,Nostr: Stage 2 - verifyRecipient (review, 20s timeout) - distinct from Stage 1 conditional profile fetch
  PWA->>Nostr: Fresh NIP-05 + kind 30078 signed card
  Nostr-->>PWA: Author identity & event
  PWA->>PWA: Check destination bindings & stored local origin-pin (plus owner pin in owner-preview)
  Note over PWA,User: Identity mismatch stops payment before review & signing (hosted invoice may already be requested)
  PWA-->>User: Show review screen (recipient, fee, total, identity, capped at 60s)
  User->>PWA: Confirm payment
  PWA->>DoH: Fresh revalidation via verifyRecipient (NIP-05, kind 30078, DNSSEC, profile, bindings, expiry)
  PWA->>PWA: Check/update TOFU pin (and owner pin in owner-preview) under Web Lock
  PWA->>ASW: Sign & execute payment locally
  ASW-->>PWA: Payment submitted
```

### 3. Receive Verification & Wallet Identity QR (`satspath-id:1:`)

To list incoming aliases without disclosing wallet addresses to the Worker, the client downloads the paginated directory of SHA-256 digests and matches its own Arkade address locally. On Bitcoin mainnet, **Wallet Identity QR** (`satspath-id:1:`) is **issuance-only** in production; strict payer enforcement exists only in the compile-time `owner-preview` Vite mode.

```mermaid
sequenceDiagram
  autonumber
  actor Owner as Alias Owner (Recipient)
  participant PWA as React PWA (Receive / OwnerContact)
  participant CFW as Worker (satspath-daemon-host)
  participant DoH as Google & Cloudflare DoH
  participant Nostr as Nostr Relays
  participant HKDF as In-Memory HKDF-SHA256 Signer
  actor Payer as Payer (owner-preview only)

  Owner->>PWA: Open Home or Receive
  PWA->>CFW: GET /api/aliases/published?after=... (credentials omit, max 512 entries)
  CFW-->>PWA: Directory entries: alias + sha256(arkAddress) digest
  PWA->>PWA: Match sha256(own arkAddress) locally (no address uploaded)
  PWA->>DoH: Verify matching alias via dual DoH (1,000-sat ref, 30s retry if pending)
  DoH-->>PWA: DNSSEC TXT matches current Arkade address
  opt Receive alias QR (satspath:alias)
    PWA->>CFW: GET /api/aliases/rails (before & after profile verification)
    PWA->>Nostr: Verify kind 30078 & local key pins (60s refresh)
  end
  opt Wallet Identity QR (satspath-id:1:, issuance-only in prod)
    Note over PWA,HKDF: Auto-prepared in memory for 15 eligible aliases (trujasx@satspath.com excluded)
    PWA->>DoH: Verify published static Ark & BTC records match wallet addresses
    PWA->>HKDF: Derive author key from wallet secret, sign NIP-78 kind 30078 (90d TTL)
    HKDF-->>PWA: satspath-id:1:alias:ts:b64url (max 512 chars), never uploaded
    PWA-->>Owner: Display identity QR (lock/reset clears signer)
  end
  opt Strict payer mode (MODE === owner-preview only, prod rejects scanned QR)
    Owner-->>Payer: Share identity QR directly + last 8 hex chars out-of-band
    Payer->>Payer: Block Lightning, require DNSSEC Ark/BTC + last-8-hex confirm + immutable owner pin
  end
```

---

## What Daemon Does vs. What Daemon Does NOT Do

### Table 1: Custody, Privacy, Security & Verification Boundaries

| Area | What Daemon DOES | What Daemon DOES NOT Do |
| --- | --- | --- |
| **Custody & keys** | Keeps wallet spending keys, mnemonics, and HKDF owner identity keys strictly on the device; signs Arkade/on-chain txs in the Arkade Service Worker. | Does **not** upload wallet spending keys, mnemonics, or `satspath-id:1:` private keys to the Cloudflare Worker, VPS, or WASM verifier. |
| **Reverse alias lookup** | Downloads `/api/aliases/published` digests (`credentials: 'omit'`) and matches `sha256(arkAddress)` locally. | Does **not** send the user's Arkade address to the Worker to discover aliases. Also hides aliases if directory exceeds 512 entries client-side. |
| **Alias resolution privacy** | Omits payment amount, cookies, and referrer on DoH queries; stops fetching while typing. | Does **not** hide the alias name from Google/Cloudflare DoH, `/api/aliases/dns`, `daemon.satspath.com`, Nostr relays, or external LNURL providers. |
| **CSP & WASM isolation** | Pins the inline theme script by SHA-256; restricts `'wasm-unsafe-eval'` solely to `/satspath-compiler.js` (`default-src 'none'`); pins WASM binary SHA-256 at build time; tests that main-thread `WebAssembly.compile` fails. | Does **not** omit `style-src 'unsafe-inline'` or define `connect-src` on the main document; does **not** prevent WebKit from enforcing document CSP on precompiled modules (hence direct isolated-worker use on iOS). |
| **WASM packet relay** | Allows max 1 in-flight packet (`<= 256` bytes) to 3 exact allowlisted endpoints; blocks all relays for `profile` / `verifiedProfileBytes`. | Does **not** verify remote TLS certificates inside the WASM worker (trusts parent-relayed bytes while SDK verifies DNSSEC/signatures/pins). |
| **Browser Service Worker** | Runs `ServiceWorkerWallet` `MessageBus`, IndexedDB repos, `ElectrumWS`, zombie-SW `PING` check, and safe `SKIP_WAITING` takeover. | Does **not** cache offline HTTP fetches (commented out), run `@arkade-os/swap` (runs page-side), or contact the Cloudflare Alias Worker. |
| **VPS asset proxy & deploys** | Proxies allowlisted static files with `X-Origin-Key`, retries `/_previous/assets/*` on `404`, falls back to `env.ASSETS`, enforces bundled `_headers` CSP, and performs locked, immutable, guarded-rollback deploys via `receive.py`. | Does **not** forward query strings, cookies, `Authorization`, or `.map` files to origin; does **not** trust origin `Set-Cookie`/CSP; does **not** install server code, touch daemon DBs, or roll back Worker migrations during VPS rollback. |
| **Release probe** | Falls back to `daemon-release-check` via `WALLET` service binding exclusively on `403` + `cf-mitigated: challenge` with `timingSafeEqual` Bearer auth. | Does **not** test public DNS, TLS, WAF, mutating alias flows, BIP-353 routes, or HTTP delivery of `wallet-service-worker.mjs`/`.wasm` when using the probe. |
| **Hosted Lightning (`/api/aliases/invoice`)** | Attests provider-issued mainnet BOLT11 matching `profileHash`, exact sats, Blink `h === sha256(metadata)`, low-S payee, and `60s..100s` TTL; re-checks DO state post-I/O. | Does **not** sign payer-supplied invoices, active-Ark aliases, BOLT12 offers, non-Blink external addresses, root `satspath.com` requests, or CORS `*`. |
| **DNS relay (`/api/aliases/dns`)** | Restricts queries to 13 exact DS/DNSKEY zones plus hosted TXT regex, `<= 256` B, clean OPT `DO=1`, `redirect: 'manual'`, 4 s timeout. | Does **not** act as an open resolver, rate-limit inside `dns.mjs`, or replace client-side DNSSEC validation & dual-DoH agreement. |
| **Alias v2 & Lightning delegation** | Uses single SQLite `AliasV2` DO transactions, WebAuthn UV+UP, single-use nonces, monotonic `signCount`, and Blink-only probing outside the DO tx; enforces v1 precedence. | Does **not** publish DNS records or Nostr profiles on v2 register/update; does **not** accept providers other than `blink.sv` or new raw `lnurl`; does **not** prove Blink account ownership; does **not** socket-IP-pin Worker `fetch()` (DoH preflight only; Node `pinned-fetch.mjs` pins IP). |
| **BIP-353 owner authority** | Verifies single-key BIP-322 (`wpkh`, `tr` key path, `sh-wpkh` full, `pkh`), encrypts descriptors with AES-256-GCM (AAD = alias), rotates on Esplora confirmations, withdraws BOLT12 offers 2 h pre-expiry, self-validates DNSSEC via WASM, and fails closed on `authoritative` DNS. | Does **not** prove BOLT12 offer ownership, node reachability, or onion messaging; does **not** verify multisig/script-path Taproot/arbitrary P2SH BIP-322 proofs; does **not** withdraw DNS records when `BIP353=off` (only `withdraw` does); does **not** re-encrypt descriptors on `BIP353_KEY` rotation. |
| **Wallet Identity QR (`satspath-id:1:`)** | Signs unpublished 90d NIP-78 proofs locally (15 eligible aliases prepared in memory; `trujasx@satspath.com` excluded). | Does **not** enforce owner pins in production builds (issuance-only); does **not** bind Lightning invoices to `satspath-id:1:`. |

### Table 2: Feature & Rollout Status Matrix

| Feature / Flag | Status | Verified Behavior / Gate |
| --- | --- | --- |
| **Alias v1 pilot (`/register`, `/founders`, `/rails`, `/transfer`, `/invoice`, `/dns`, `/published`)** | **Live in Production** | Active on `https://daemon.satspath.com`. Root `satspath.com` serves well-known routes only. |
| **VPS asset proxy + `daemon-release-check` probe** | **Live in Production** | Wired by `wallet-assets.patch`, `wallet.caddy`, `receive.py`, `ci.yml`. |
| **Isolated WASM verifier (`/satspath-compiler.js`)** | **Live in Production** | Always enabled in Vite build; used directly on iOS/WebKit and on `WebAssembly.CompileError` elsewhere. |
| **Wallet Identity QR (`satspath-id:1:`) issuance** | **Live in Production** | Issuance-only on Bitcoin mainnet; 15 eligible aliases in `src/lib/ownerMigration.json` (`trujasx@satspath.com` excluded). |
| **Alias v2 passkeys (`WALLET_ALIAS_V2` / `VITE_ALIAS_V2`)** | **Feature-Flagged / Staged** | `WALLET_ALIAS_V2` defaults unset (`false`); setting `true` sets `VITE_ALIAS_V2=true` (enables UI on `https://daemon.satspath.com`) and triggers Worker deploy (`WALLET_DEPLOY_WORKER=true` deploys API ahead of UI). Ark route remains disabled in v2 UI (`coming soon`). |
| **BIP-353 owner authority (`BIP353` / `VITE_BIP353`)** | **Feature-Flagged / Staged** | Default `off` (503 on HTTP, alarms no-op). `on` deploys Worker and sets `VITE_BIP353=true`; `withdraw` deploys Worker with UI off and reconciles records to delete. Note `Home.tsx` mounts `<Bip353Panel>` unconditionally (hides if `status` fails). |
| **Lightning delegation (`LIGHTNING_DELEGATION`)** | **Feature-Flagged / Staged** | Off in Worker unless `'on'` **and** `checkHost` is wired. `v2-worker.patch` does **not** wire `payAliasV2`, `takenInV2`, or `checkHost` into the private Worker (manual steps documented in `./lightning-delegation.md`). |
| **Split Arkade DNS (`ARK_DNS_SPLIT`)** | **Feature-Flagged / Staged** | Unset (off) by default; accepts `'on'` or CSV alias list on Cloudflare publisher. Throws `'unavailable'` on authoritative publisher when set to `'on'` (must use inventoried split aliases). |
| **5-Zone Authoritative DNS (`DNS_PUBLISHER`, `DNS_AUTHORITY`)** | **Feature-Flagged / Staged** | Cutover sequence in `../server/deploy/README.md`: `cloudflare` (default) vs `authoritative` via `DNS_AUTHORITY` service binding + `authority.py`. Fails closed if misconfigured. |
| **Unified DNS (`DNS_UNIFIED`)** | **Feature-Flagged / Staged** | Documented as `DNS_UNIFIED=staging` in `../server/deploy/README.md`; runtime switch lives in private `satspath/daemon-wallet-worker`. `unified.mjs` supports `bitcoin:[bc1p][?lno=...&ark=...]`, forbidden on Cloudflare publisher. |
| **Strict Payer Identity Mode (`owner-preview`)** | **Preview-Only** | Compile-time `import.meta.env.MODE === 'owner-preview'`; cannot be enabled by URL, QR, or browser storage. Blocks Lightning and requires `satspath-id:1:` + manual last-8-hex confirmation. |
| **Vite Alias Mock (`plugins/vite-plugin-alias-mock.ts`)** | **Local Dev Only** | `apply: 'serve'` in-memory store (`localhost`). No DNSSEC WASM, no real DNS/Nostr, no rate limit, no v1 ownership checks, real mainnet Blink/Esplora probes, and **`LIGHTNING_DELEGATION` defaults ON** (opposite of Worker). |
| **Docker image (`Dockerfile`, `docker-publish.yml`)** | **Limited / Manual Only** | Manual `workflow_dispatch` only. Runs non-root Nginx and substitutes `__VITE_*__` placeholders at startup — **does not** expose `VITE_ALIAS_V2` or `VITE_BIP353` build args and skips `pnpm csp:check`. |
| **Pages Basic Auth (`functions/_middleware.ts`)** | **Pages-Only (Not Production Path)** | Optional `timingSafeEqual` Basic Auth for Cloudflare Pages previews. Production `daemon.satspath.com` runs behind `satspath-daemon-host` + VPS Caddy, not Pages. |
| **Non-Blink external LN providers (v2 Lightning delegation, `/api/aliases/rails` external Lightning updates, and hosted `/api/aliases/invoice` attestation), raw new `lnurl`, multisig/script-path BIP-322, `satspath-id:` Lightning binding, offline SW fetch caching, `ARK_DNS_SPLIT=on` with authoritative DNS, `unifiedDns`/`splitDns` on Cloudflare DNS** | **Not Supported** | Rejected or disabled by design across client and server checks. Blink (`@blink.sv`) is the only supported external Lightning provider for hosted `POST /api/aliases/invoice` attestation; eligible native Arkade aliases without an external `lightningAddress` (with `rails.ark` off and `rails.lightning` on) are also supported by `/api/aliases/invoice` via Arkade Money LNURL. v1 registration (`/api/aliases/register`, `/api/aliases/founders`) and v1 `/.well-known/lnurlp/:name` support general public HTTPS LUD-16 providers via `externalPayment`. |

---

## Repository Boundary: Public vs. Private Worker

| Component | Lives in `satspath/daemon-wallet` (Public, Verified Here) | Lives in `satspath/daemon-wallet-worker` / Private Server Releases (Not in Workspace) |
| --- | --- | --- |
| **Frontend & Browser Workers** | React PWA (`src/`), `src/wallet-service-worker.ts`, `src/satspathVerifier.worker.ts`, `public/satspath-compiler.js`, `public/_headers`, `plugins/*`, `scripts/test-satspath.mjs`. | — |
| **Edge Worker Source & Config** | Patches applied onto private source (`server/aliases/*.patch`, `server/deploy/wallet-assets.patch`); standalone modules copied alongside (`server/aliases/`: `v2.mjs`, `v2-worker.mjs`, `lightning.mjs`, `bip353*.mjs`, `dns.mjs`, `transfer.mjs`, `hosted-lightning.mjs`, `authoritative.mjs`, `unified.mjs`, `replace.mjs`; and `server/deploy/wallet-assets.mjs`); CI-built `bip353-bundle/`. | Base `wrangler.toml`, `index.mjs`, `worker.mjs`, `routes.mjs`, `founders.mjs`, `nostr.mjs`, `publish.mjs`, `relay.mjs`, `identity.test.mjs`, earlier patches through `wallet-assets.patch`, packaged fallback `ASSETS`, existing `AliasRoutes` DO/migrations, encrypted secrets (`FOUNDERS_CODE`, `BIP353_KEY`, DNS tokens, `ORIGIN_KEY`). |
| **Specific Edge Internals** | Public patch hunks & tests. | `POST /api/aliases/claim` handler, `/.well-known/nostr.json` HTTP wrapper, `DAEMON_LIMIT` & `RECEIVER_LIMIT` configs, `MAX_CLAIM_BYTES`, directory total-capacity limit (`507`), `DNS_UNIFIED` runtime switch, `takenInV2` / `payAliasV2` / `checkHost` call sites, `rails/v3` `publicKeys` server validation & `satspath_public_keys` kind-0 writer, `slot` / `isProtectedName` / `checkProviderBinding` base bodies. |
| **VPS Origin & DNS Authority** | `server/deploy/wallet.caddy`, `receive.py`, `deploy.sh`, `deploy-worker.sh`, `release-probe.mjs`, `release-checks.mjs`, `verify-release.mjs`, `wrangler.probe.toml`, and `server/aliases/authority.py`. | `satspath-bridge` (including `GET /api/satspath/health` on `:9738`), 4 legacy `satspathd` instances, `dns/gateway.py`, live `/etc/daemon-wallet/headers`, `/private/authority.json`, TSIG keys, and DNSSEC pins. |
