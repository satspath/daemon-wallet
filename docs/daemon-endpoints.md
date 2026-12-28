# Daemon Wallet Endpoints & Edge Routing Reference

This document is the API and edge-routing reference for the Cloudflare Worker (`satspath-daemon-host`), Durable Objects, public `.well-known/*` discovery endpoints, VPS origin asset proxy, release verification probe, and local development mock backing Arkade OS / Daemon Wallet.

> **Repository visibility note:** The wallet frontend, patch files, and alias/deploy modules documented here live in this public repository (`satspath/daemon-wallet`). The base Cloudflare Worker source (`index.mjs`, `worker.mjs`, `routes.mjs`, `founders.mjs`, `nostr.mjs`, `publish.mjs`, `relay.mjs`, base `wrangler.toml`, and packaged fallback `ASSETS`) lives in the **private** `satspath/daemon-wallet-worker` repository, pinned at deploy time via `WALLET_WORKER_SOURCE`. The VPS health service (`satspath-bridge` on `127.0.0.1:9738`) is also a separate private release. Every detail that resides outside this repository is explicitly marked as **private**.

## Related Documentation

- [Daemon Wallet Architecture](./daemon-architecture.md) — system boundaries, the three workers, key custody, and trust model
- [SatsPath Design & Protocol](./satspath.md) — SatsPath profiles, DNSSEC, Nostr publication, and Wallet Identity QR (`satspath-id:1:`)
- [BIP-353 Receiving](./bip353.md) — descriptors, BIP-322 ownership proofs, Esplora rotation, and DNS cutover runbook
- [Lightning Delegation](./lightning-delegation.md) — LUD-06 / LUD-16 delegation, Blink validation, and manual Worker integration steps
- [VPS Static Asset Deployment](../server/deploy/README.md) — Caddy origin, SSH receiver, `daemon-release-check` probe, and rollout flags

---

## Request Dispatch & Host Gating

The Cloudflare Edge Worker (`satspath-daemon-host`) serves both `satspath.com` (`root`, Founders domain) and `daemon.satspath.com` (Daemon domain). Every API endpoint under `/api/aliases/*` is gated to `daemon.satspath.com`; `satspath.com` terminates with `404 Not found` after public discovery lookups.

### Routing Order (`v2-worker.patch`)

The diagram below shows the exact dispatch order created by applying `server/aliases/worker.patch`, `rails.patch`, `hosted-lightning.patch`, `v2-worker.patch`, and `server/deploy/wallet-assets.patch` onto the private Worker source.

```mermaid
flowchart LR
  Req["Incoming HTTPS Request"] --> Host{"Request Host"}
  Host -->|"satspath.com (root)"| WKRoot["Well-Known Discovery"]
  Host -->|"daemon.satspath.com"| WKDaemon["Well-Known Discovery"]

  subgraph Discovery["Both Hosts: Public Discovery"]
    WKRoot --> ProfileRoot["GET /.well-known/satspath/:name"]
    WKRoot --> RootGate{"Other Path?"}
    RootGate -->|"/.well-known/lnurlp/:name"| LnurlRoot["LUD-16 / ?method=ark (v1 routes.mjs)"]
    RootGate -->|"/.well-known/nostr.json"| NostrRoot["NIP-05 (private HTTP wrapper)"]
    RootGate -->|"All other paths"| R404["404 Not found"]
  end

  subgraph Daemon["daemon.satspath.com Dispatch Order"]
    WKDaemon --> D0["0. /.well-known/lnurlp/:name & /.well-known/nostr.json (ahead of root 404 in private worker.mjs)"]
    D0 --> D1["1. GET /.well-known/satspath/:name"]
    D1 --> D2["2. /api/aliases/v2/bip353/* -> handleBip353Request"]
    D2 --> D3["3. /api/aliases/v2/* -> handleAliasV2"]
    D3 --> D4["4. /api/aliases/invoice -> handleHostedInvoice"]
    D4 --> D5["5. /api/aliases/transfer -> transfer"]
    D5 --> D6["6. /api/aliases/rails -> handleRails"]
    D6 --> D7["7. /api/aliases/dns, /register, /founders, /published, /claim (base worker.mjs)"]
    D7 --> D8["8. /api/satspath/health -> satspath-bridge (private)"]
    D8 --> D9["9. Static UI -> walletAsset (VPS Caddy or env.ASSETS)"]
  end
```

> The release patch wires both LNURL hosts, provider validation, V1 reservations and transfer checks. See [Lightning delegation](./lightning-delegation.md).

### Master Endpoint Summary Table

| Method | Path | Host(s) | Auth | Rate Limit | Backing Store / Service | Rollout Status | Repo Visibility |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `POST` | `/api/aliases/register` | `daemon.satspath.com` | Public pilot (mainnet operator, Ark + BTC + LNURL) | `DAEMON_LIMIT` (config private) | `AliasRoutes` DO + DNS + Nostr | Active (v1 pilot) | Client + patch hunks public; `founderClaim` handler private |
| `POST` | `/api/aliases/founders` | `daemon.satspath.com` | `Authorization: Basic base64("founder:" + code)` | `DAEMON_LIMIT` (config private) | `AliasRoutes` DO (`satspath.com`) + DNS + Nostr | Active (Founders) | Client + patch hunks public; dispatch/`FOUNDERS_CODE` check private |
| `POST` | `/api/aliases/claim` | Generic HTTPS / non-pilot | `Basic base64("tester:" + 48-hex)` or non-pilot | Private | Private | Non-pilot fallback | Client fallback public; server handler **private** |
| `GET` | `/api/aliases/published` | `daemon.satspath.com` | Public | None visible in patch | `AliasRoutes` directory slots + `PUBLIC_ORIGIN` proxy | Active | Patch hunks + client public; `publicPage()`/`507` cap private |
| `GET` | `/api/aliases/rails` | `daemon.satspath.com` | Public (`Origin` null or exact daemon origin) | None on `GET` | `AliasRoutes` DO (`railsSnapshot`) | Active | Public (`transfer.mjs`) |
| `POST` | `/api/aliases/rails` | `daemon.satspath.com` | Prior-Ark Schnorr proof (`ownership.mjs`) | `TRANSFER_LIMIT` (120/60s, ns `49175`) | `AliasRoutes` DO (`beginTransfer` + alarm) | Active | `rails/v1` & `v2` public; `rails/v3` `publicKeys` **private** |
| `POST` | `/api/aliases/transfer` | `daemon.satspath.com` | Dual-wallet Schnorr (`receive` Ark+boarding; `release` prior Ark) | `TRANSFER_LIMIT` (120/60s, ns `49175`) | `AliasRoutes` DO (`beginTransfer` + alarm) | Active | Public (`transfer.mjs`) |
| `POST` | `/api/aliases/invoice` | `daemon.satspath.com` | Public payer (exact `Origin` + `profileHash` match) | `RECEIVER_LIMIT ?? TRANSFER_LIMIT`, key `invoice:<ip>` | `AliasRoutes` DO (`hostedInvoice`) + Arkade/Blink | Active | Public (`hosted-lightning.mjs`); `RECEIVER_LIMIT` config **private** |
| `POST` | `/api/aliases/dns` | `daemon.satspath.com` | Exact `Origin` + packet allowlist | None in `dns.mjs` | Upstream DoH (`cloudflare-dns.com` / `dns.google`) | Active | Public (`dns.mjs`) |
| `GET` | `/api/aliases/v2/available` | `daemon.satspath.com` | Public | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | v1 `slot` check + `AliasV2` DO | Active on patched Worker (UI: `WALLET_ALIAS_V2`) | Public (`v2-worker.mjs`, `v2.mjs`) |
| `GET` | `/api/aliases/v2/alias/:alias` | `daemon.satspath.com` | Public | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | `AliasV2` DO (`registry`) | Active on patched Worker (UI: `WALLET_ALIAS_V2`) | Public (`v2-worker.mjs`, `v2.mjs`) |
| `GET` | `/api/aliases/v2/lightning` | `daemon.satspath.com` | Public | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | Stateless; probes approved provider (`blink.sv`) | Active on patched Worker; probe gated (`LIGHTNING_DELEGATION=on` + `checkHost`) | Public (`v2-worker.mjs`, `lightning.mjs`) |
| `POST` | `/api/aliases/v2/challenge` | `daemon.satspath.com` | Exact `Origin` | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | `AliasV2` DO (`nonce:*` + `expiry:*`) | Active on patched Worker (UI: `WALLET_ALIAS_V2`) | Public (`v2-worker.mjs`, `v2.mjs`) |
| `POST` | `/api/aliases/v2/register` | `daemon.satspath.com` | WebAuthn `create` + nonce (+ `foundersCode` for `satspath.com`) | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | v1 `slot` + Blink probe + `AliasV2` DO | Active on patched Worker (UI: `WALLET_ALIAS_V2`) | Public (`v2-worker.mjs`, `v2.mjs`) |
| `POST` | `/api/aliases/v2/wallet-access` | `daemon.satspath.com` | Wallet proof + nonce | `ALIAS_V2_LIMIT` | Live Ark owner and `wallet-access:*` | Patched Worker | `v2-worker.mjs`, `v2.mjs` |
| `POST` | `/api/aliases/v2/login` | `daemon.satspath.com` | WebAuthn `get` + nonce | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | `AliasV2` DO (`cred:*` -> `alias:*`) | Active on patched Worker (UI: `WALLET_ALIAS_V2`) | Public (`v2-worker.mjs`, `v2.mjs`) |
| `POST` | `/api/aliases/v2/update` | `daemon.satspath.com` | WebAuthn `get` + nonce + exact `revision` | `ALIAS_V2_LIMIT` (60/60s, ns `49176`) | Blink probe (new only) + `AliasV2` DO | Active on patched Worker (UI: `WALLET_ALIAS_V2`) | Public (`v2-worker.mjs`, `v2.mjs`) |
| `GET` | `/api/aliases/v2/bip353/status` | `daemon.satspath.com` | Public | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO (per alias) | Gated (`BIP353=on\|withdraw`) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `POST` | `/api/aliases/v2/bip353/boarding` | `daemon.satspath.com` | v1 Ark owner proof + boarding proof + nonce | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO + `AliasV2` nonce + DNS | Gated (`BIP353=on`) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `POST` | `/api/aliases/v2/bip353/register` | `daemon.satspath.com` | v1 Ark proof OR v2 Passkey + nonce | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO + Esplora + DNS check | Gated (`BIP353=on`) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `POST` | `/api/aliases/v2/bip353/activate` | `daemon.satspath.com` | v1/v2 owner auth + BIP-322 single-key proof | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO + Esplora + DNS publisher | Gated (`BIP353=on`) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `POST` | `/api/aliases/v2/bip353/disable` | `daemon.satspath.com` | v1/v2 owner auth | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO + DNS publisher | Gated (`BIP353=on\|withdraw`) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `POST` | `/api/aliases/v2/bip353/offer` | `daemon.satspath.com` | v1/v2 owner auth | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO + DNS publisher | `on` (add); `on\|withdraw` (`null`) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `POST` | `/api/aliases/v2/bip353/history` | `daemon.satspath.com` | v1/v2 owner auth | `ALIAS_V2_LIMIT`, key `bip353:<ip>` | `AliasBip353` DO | `on\|withdraw` (allowed during freeze) | Public (`bip353-worker.mjs`, `bip353.mjs`) |
| `GET` | `/.well-known/lnurlp/:name` | Both hosts | Public | v2: `ALIAS_V2_LIMIT`, key `pay:<ip>` (v1 private) | v1 `AliasRoutes` + provider; optional v2 `payAliasV2` | Active (v1); v2 manual wire | Patch hunks + `external.mjs` + `v2-worker.mjs` public; base `routes.mjs` **private** |
| `GET` | `/.well-known/satspath/:name` | Both hosts | Public | None in `handleSignedProfile` | `AliasRoutes` DO (`signedProfile`) | Active | Public (`hosted-lightning.mjs`) |
| `GET` | `/.well-known/nostr.json` | Both hosts | Public (`?name=<user>`) | Private | `AliasRoutes` DO (`publicIdentity`) | Active | `publicIdentity()` public; HTTP wrapper **private** |
| `GET`/`HEAD` | Static UI (`/_wallet/*`, `/_previous/assets/*`) | `daemon.satspath.com` | Edge injects `X-Origin-Key` to origin | None in `wallet-assets.mjs` | VPS Caddy + fallback `env.ASSETS` | Active | Public (`wallet-assets.mjs`, `wallet.caddy`, `receive.py`) |
| `GET` | `/api/satspath/health` | `daemon.satspath.com` & `127.0.0.1:9738` | Public / loopback | Private | `satspath-bridge` service | Active | Checked by `receive.py`/`release-checks.mjs`; handler **private** |
| `POST` | `/(worker\|wallet)/<40-hex-sha>` | `daemon-release-check.marck23x.workers.dev` | `Authorization: Bearer <RELEASE_CHECK_TOKEN>` (`timingSafeEqual`) | None | `WALLET` service binding -> `satspath-daemon-host` | Active (CI fallback only) | Public (`release-probe.mjs`, `release-checks.mjs`) |

---

## Alias v1 Endpoints (`daemon.satspath.com`)

All v1 API endpoints live behind the `if (root) return jsonErr(404, "Not found")` guard in `worker.mjs` (`server/aliases/worker.patch:345`), so they answer only on `daemon.satspath.com`. Backing state is held in the SQLite Durable Object `AliasRoutes` (`new_sqlite_classes = ["AliasRoutes"]`, wrapping `PaymentRoutes`). Storage keys inside `AliasRoutes` include `routes`, `upgrade` (carrying `baseRevision`), `transfer`, `nostr-key`, `publication`, `announced`, `'alias:' + alias`, and directory slots `#founders-directory` and `#daemon-directory`.

### `POST /api/aliases/register`

Registers a mainnet pilot alias on `daemon.satspath.com` (public registration without a Founders or tester code when `arkAddress` is provided).

- **Visibility:** Client validation (`src/lib/aliasClaim.ts`) and patch hunks (`worker.patch`, `bolt12.patch`, `hosted-lightning.patch`) are public. The `founderClaim` handler, `MAX_CLAIM_BYTES`, `DAEMON_LIMIT` config, CORS/cache headers, directory capacity limit (`507`) live in **private** `satspath/daemon-wallet-worker`.
- **Origin & transport:** Exact `https://daemon.satspath.com` (port `""` or `"443"`), `mode: 'same-origin'`, `credentials: 'same-origin'`, `redirect: 'error'`, client timeout `70_000` ms (`src/components/AliasPanel.tsx:622`).
- **Request JSON** (`readClaimJson` cap raised to `5120` bytes in `bolt12.patch:60` for `/register` and `/founders`):
  - `name`: alias label
  - `domain`: `"daemon.satspath.com"`
  - `arkAddress`: mainnet Ark address under operator `038202bebddeb1f7442803897a85eaf3ce9254d07df0172fc3725ab5f0d097779c`
  - `onchainAddress`: 62-char `bc1p...` boarding address
  - `lnurl`: `LNURL1...` decoding to `https://arkade.money/lnurl/[a-f0-9]{32}`
  - `bolt12` *(optional)*: reusable amountless mainnet offer (`expiresAt === null`)
  - `lightningAddress` *(optional)*: external Lightning Address on any public HTTPS LUD-16 provider validated by `externalAddress` / `externalPayment` (`server/aliases/external.mjs:39-68`), **not** restricted to Blink (mutually exclusive with `bolt12`)
- **Guards & rejections:** Rejects caller-supplied `rails`, `lnProfile`, `revision`, or `baseRevision` fields; rejects pending `transfer`, disabled rails, or existing `lnProfile` (`409`). Rate-limited by `DAEMON_LIMIT` (config private).
- **Expected response:** `2xx` JSON `{ status: "registered", alias, arkAddress, onchainAddress, lnurl, bolt12?, lightningAddress?, published: true }`.
- **Client error mapping:** `507` → `capacity`, `>=500` → `publication_incomplete`, `401` with `x-satspath-auth: tester` → `tester_auth_required`, plus `400`, `403`, `409`, `429`.

### `POST /api/aliases/founders`

Registers a Founders alias on `satspath.com` via the `daemon.satspath.com` endpoint.

- **Visibility:** Client code and patch hunks (`bolt12.patch:60`, `rails.patch:5-10`, `external-lightning.patch:62-71`) are public; route dispatch, `FOUNDERS_CODE` validation, limiter, and response headers are **private** in `satspath/daemon-wallet-worker`.
- **Auth:** `Authorization: Basic base64("founder:" + founderCode)` where `founderCode` matches `/^[ -~]{1,96}$/` (`src/components/AliasPanel.tsx:595` clears the password input immediately after submission).
- **Behavior:** Sets `domain: "satspath.com"`. Uses the same destination fields and `5120`-byte cap as `/register`. `rails.patch:5` allows Founders claims even when `publicRegistration` is absent, while still blocking disabled rails (`409`).

### `POST /api/aliases/claim`

**Non-pilot / tester-code fallback endpoint.** This is **not** the mainnet pilot registration endpoint.

- **Visibility:** Only client fallback logic (`src/lib/aliasClaim.ts:11,258-260,311-315`) is in this repo; the server handler is entirely in **private** `satspath/daemon-wallet-worker`.
- **When the client uses it:** Generic HTTPS origins (without `arkAddress`) or when a `testerCode` matching `/^[0-9a-f]{48}$/` is supplied via `Authorization: Basic base64("tester:" + testerCode)` (loaded from local file `daemon-wallet-tester`, `<=50` bytes). Checks `401` with header `x-satspath-auth: tester`.

### `GET /api/aliases/published`

Paginated reverse-lookup directory returning alias names and SHA-256 digests of their Ark addresses so clients can find aliases belonging to the active wallet **without uploading wallet addresses**.

- **Visibility:** Pagination dispatch and Founders page cap (`worker.patch:14-28`, `rails.patch:114-121`) plus client (`src/hooks/useReceiveAliases.ts`) are public; `publicPage()`/`nextDirectory()` internals, response headers, and total directory capacity cap are **private**.
- **Query parameter:** Optional `?after=<cursor>`:
  - `/^[a-z0-9-]{1,63}@satspath\.com$/`: proxies `PUBLIC_ORIGIN + "/api/aliases/published"` and calls `mergeDirectory(resp, env, cursor)`
  - `/^[a-z0-9-]{1,63}@daemon\.satspath\.com$/`: continues Daemon directory pagination
  - Any other value: `400 invalid_cursor`
- **Response:** `{ routes: [{ alias, digest, arkDisabled?: boolean }], after?: string }`.
- **Pagination caps & client checks:**
  - Server `mergeDirectory` caps Founders pages at **128** entries (`worker.patch:28`).
  - Client rejects pages exceeding **512** entries, duplicate aliases, non-hosted domains, non-monotonic cursors (allowing the `satspath.com` → `daemon.satspath.com` transition), or `cursor !== routes.at(-1)?.alias`.
  - Client fetches with `credentials: 'omit'`, `redirect: 'error'`, `cache: 'no-store'` and matches `sha256(arkAddress)` locally on-device.

### `GET` and `POST /api/aliases/rails`

Reads or updates active payment rails (`ark`, `onchain`, `lightning`) and (optionally) a Blink Lightning Address on a live v1 alias (`server/aliases/transfer.mjs:128-253`).

- **Headers (all responses):** `cache-control: no-store`, `x-content-type-options: nosniff` (no CORS header).
- **`GET /api/aliases/rails?alias=<alias>`:**
  - `Origin` header must be absent (`null`) or `https://daemon.satspath.com` (`403`).
  - Exactly one query parameter `alias`, passing `parseAlias` (`satspath.com` or `daemon.satspath.com`, label 1–63 lowercase alphanumeric/hyphen, excluding `chello`).
  - Calls `handle.railsSnapshot()` (which also schedules a 1 s migration alarm if the alias is eligible and missing `lnProfile`).
  - Returns `200 { alias, digest, revision, rails, pending, lightningAddress?, hasBolt12?: true }` (`lightningAddress` is omitted when `!rails.lightning`).
  - Errors: `400`, `403`, `404` (ineligible), `405`, `503`.
- **`POST /api/aliases/rails`:**
  - Exact `Origin: https://daemon.satspath.com`, exact `Content-Type: application/json`, optional digits-only `Content-Length <= 8192` (`400`).
  - Rate limit: `env.TRANSFER_LIMIT` (`namespace_id = "49175"`, **120 requests / 60 s**, key `CF-Connecting-IP || 'unknown'`, `429`).
  - Streamed UTF-8 JSON body cap: **8,192 bytes** (`readJsonLimited`).
  - Allowed keys in public `server/aliases/transfer.mjs:183`: `alias`, `revision`, `rails`, `expires`, `owner`, `lightningAddress`.
    - **Public vs. private gap (`rails/v3`):** Client code (`src/lib/aliasRails.ts:153-166,446`) also sends `publicKeys` signed under domain tag `rails/v3`. That server handler lives in **private** `satspath/daemon-wallet-worker` (tested against `../daemon-wallet-worker/edge` in `src/test/hosted/alias.spec.ts:74-79`) and is not present in public `server/aliases/transfer.mjs`.
  - Validation: `rails` must have exact 3 booleans with at least one `true`; `revision` safe integer `>= 0`; `expires` in `(now, now + 300_000]` (**5 min max**, client sends 4 min); `lightningAddress` requires `rails.lightning === true` and must be `null` or match Blink (`^[a-z0-9._+-]{1,64}@blink\.sv$`, excluding `.`/`..`).
  - Auth: `revision === version` (else `409 { error: "stale_revision", revision }`). Verifies Schnorr owner proof via `ownership.mjs` (`default`/`delegate`/`executor` handlers, values `<= 66` chars, `ark1...` or `5120...` pkScript) over SHA-256 JSON tagged `rails/v1` (no `lightningAddress` key) or `rails/v2` (with `lightningAddress` key) (`403` on failure).
  - Conflicts & provider check: Rejects if `pending` or `hasLightningAddress && prior.bolt12` (`409`). When re-enabling Lightning, changing `lightningAddress`, or using Blink, calls `checkProviderBinding(next)` and (for Blink) `blinkPayment(payment, next.lightningAddress)` (`409 conflict` or `503 provider_unavailable`).
  - Success: calls `handle.beginTransfer(next, version, expires)` → `202 { status: "accepted", alias, revision: version + 1 }`.
  - Errors: `400`, `403`, `405`, `409`, `429`, `503`.

### `POST /api/aliases/transfer`

Dual-wallet ownership transfer for an existing live v1 alias (`server/aliases/transfer.mjs:255-339`).

- **Headers & guards:** `daemon.satspath.com` only; strict `Origin: https://daemon.satspath.com`; exact `Content-Type: application/json`; **required** `Content-Length <= 8192` (`400`); rate-limited via `env.TRANSFER_LIMIT` (120/60s, ns `49175`, `429`). Note: uses `await req.json()` rather than streaming `readJsonLimited`.
- **Headers (all responses):** `cache-control: no-store`, `x-content-type-options: nosniff`.
- **Request JSON:** `{ offer: o, owner?, revision? }`, where `o` contains:
  - `alias`, `arkAddress`, `onchainAddress`, `lnurl`
  - `expires`: safe integer in `(now, now + 900_000]` (**15 min max**)
  - `receiver` (Ark proof) and `boarding` (on-chain proof)
  - Optional `bolt12` or `lightningAddress` (general public HTTPS LUD-16 via `readRoutes`/`checkProviderBinding`, not Blink-only)
- **Dual-wallet Schnorr authorization (`SatsPath/daemon.satspath.com/mainnet/transfer/v1`):**
  - Verifies `o.receiver` against `o.arkAddress` and `o.boarding` against `o.onchainAddress` with action `'receive'` (`403` on failure).
  - **Preflight mode** (no `owner` field): returns `200 { revision, previous: prior.arkAddress }`.
  - **Commit mode** (with `owner` and `revision`): requires `revision === version` and verifies `owner` against `prior.arkAddress` with action `'release'` (`403` on failure), runs `checkProviderBinding(row)`, and invokes `handle.beginTransfer(row, version, o.expires)` → `202 { status: "accepted", alias }`.
- **Ineligibility / no-op:** Returns `409` if the alias is not live/BTC-pinned/public-or-Founders, or if the new offer matches existing routes. Errors: `400`, `403`, `409`, `429`.

### `POST /api/aliases/invoice`

Hosted Lightning invoice attestation for eligible v1 aliases with Ark disabled and Lightning enabled (`server/aliases/hosted-lightning.mjs:371-573`).

- **Origin & headers:** Exact URL `https://daemon.satspath.com/api/aliases/invoice` (`404` otherwise), no query string (`400`), `POST` only (`405`, `allow: POST`), exact `Origin: https://daemon.satspath.com` (`403`). No CORS header; returns `cache-control: no-store`, `x-content-type-options: nosniff`.
- **Rate limit:** `env.RECEIVER_LIMIT ?? env.TRANSFER_LIMIT` with key `"invoice:" + (CF-Connecting-IP || "unknown")` (`429`; `503` if limiter or `PAYMENT_ROUTES` missing). `RECEIVER_LIMIT` namespace/limit config is **private**.
- **Body constraints:** `Content-Type` matches `/^application\/json(?:\s*;|$)/i` (`415`); optional digits-only `Content-Length <= 1024` (`400`/`413`); streamed `readBoundedJson` capped at **1,024 bytes** (`MAX_INVOICE_REQUEST_BYTES`).
- **Exact request keys:** `["alias", "amountSats", "challenge", "profileHash"]`:
  - `alias`: hosted alias excluding protected names (`chello`, `mutinynet-ark`, `signet-onchain`)
  - `amountSats`: safe positive integer with `amountSats * 1000` also a safe integer
  - `challenge`, `profileHash`: 64-char lowercase hex strings
- **Eligibility & attestation (`signHostedInvoice` inside `AliasRoutes` DO):**
  - Requires `isHostedLightningEligible`: live, `btcPinned`, `publicRegistration` (on `daemon.satspath.com`), valid `lnurl`, no `bolt12`, optional canonical `@blink.sv`, `rails.ark === false && rails.lightning === true`.
  - Rejects pending `transfer`/`upgrade` (`409 pending`), missing/invalid `nostr-key`, or canonical `lnProfile` mismatch against `row.revision` and `req.profileHash` (`409 stale_profile`).
  - Aggregate upstream deadline: **6,500 ms** (`UPSTREAM_TIMEOUT_MS`), `redirect: 'manual'`, `credentials: 'omit'`.
  - Calls `checkProviderBinding`:
    - **Blink (`lightningAddress` set):** validates callback host is `lnurl.blink.sv` or `blink.sv` under `/lnurlp/...`, exact `text/identifier`, and computes `sha256(metadata)`.
    - **Native Arkade:** enforces callback equals `providerUrl(lnurl) + "/callback"` and single enabled/available `lightning` option.
  - Enforces `[minSendable, maxSendable]` msat bounds (`400 amount_out_of_range`).
  - Requests invoice (`?amount=<msat>` for Blink, `?amount=<msat>&paymentOption=lightning` for Arkade) and validates `pr` via `hostedInvoiceTerms` (`src/lib/hostedInvoice.ts`): mainnet `lnbc`, exact sats, singleton tags, XOR `d`/`h` with **Blink `h === sha256(metadata)`**, low-S recovered pubkey matching `n` tag when present.
  - Clamps TTL: `expiresAt = Math.min(terms.expiresAt, now + 100)` (`INVOICE_MAX_TTL_SEC = 100`; client allows up to `120` s in `src/lib/hostedLightning.ts:13`). Rejects invoices with **`< 60` s remaining** (`INVOICE_MIN_TTL_SEC = 60`, `502 invoice_expiring`).
  - Re-verifies `rowFingerprint`, `profileHash`, `identityPubkey`, `author`, and remaining TTL inside a post-I/O DO transaction (`409 stale_profile` / `409 identity_mismatch` / `502 invoice_expiring`).
  - Signs SHA-256 of JSON `["SatsPath/daemon.satspath.com/mainnet/hosted-invoice/v1", alias, profileHash, amountSats, challenge, invoice, receiverPin, expiresAt]` using the alias `nostr-key` (128-char hex compact secp256k1).
- **Success response:** `200 { invoice, receiverPin, expiresAt, signature }`.
- **Never** signs payer-supplied invoices, aliases with `rails.ark === true`, BOLT12 offers, or non-Blink external addresses.
- **Errors:** `400`, `403`, `404`, `405`, `409`, `413`, `415`, `429`, `500`, `502`, `503`, `504`.

### `POST /api/aliases/dns`

Narrow DNS-over-HTTPS (DoH) DNSSEC packet relay fallback used by clients when direct browser DoH fails (`server/aliases/dns.mjs`, invoked by `src/lib/aliasDnsTransport.ts`).

- **Guards:** `daemon.satspath.com` only; `POST` only; exact `Origin: https://daemon.satspath.com`; exact `Content-Type: application/dns-message`; required `Content-Length <= 256` (`400` empty body on any failure). **No rate limiter exists inside `dns.mjs`.**
- **Packet constraints (`question()`):**
  - Max **256 bytes**, `QDCOUNT === 1`, `ANCOUNT + NSCOUNT === 0`, class `IN (1)`, labels matching `/^[a-z0-9_-]+$/`.
  - Allowed queries:
    - `TXT (16)` matching `/^[a-z0-9-]+\.user\._bitcoin-payment\.(?:(?:(?:ark|btc)\.)?(?:daemon\.)?|daemon\.ark\.)satspath\.com$/` (includes legacy `ark.daemon.satspath.com`).
    - `DS (43)` or `DNSKEY (48)` on **13 exact zones**: `""` (root), `com`, `satspath.com`, `ark.satspath.com`, `daemon.ark.satspath.com`, `daemon.satspath.com`, `user._bitcoin-payment.satspath.com`, `user._bitcoin-payment.btc.satspath.com`, `user._bitcoin-payment.daemon.satspath.com`, `user._bitcoin-payment.btc.daemon.satspath.com`, `user._bitcoin-payment.ark.satspath.com`, `user._bitcoin-payment.daemon.ark.satspath.com`, `user._bitcoin-payment.ark.daemon.satspath.com`.
  - Rebuilds the DNS header (`RD=1`, `AD=1`) and emits a clean OPT record (UDP payload size `1232`, `DO=1`, zero EDNS options).
- **Upstream & response:** `x-dns-provider: google` forwards to `https://dns.google/dns-query`; otherwise `https://cloudflare-dns.com/dns-query`. Uses `redirect: 'manual'` and a **4,000 ms** timeout. Returns `application/dns-message` with `cache-control: no-store`. Errors: `400`, `502`, `504`.
- **Trust note:** This is a transport fallback only; clients still perform full local DNSSEC verification and dual-provider agreement.

### Alias v1 Sequence Diagrams

#### Hosted Lightning Invoice Attestation

```mermaid
sequenceDiagram
  participant Payer as "Payer Wallet"
  participant Edge as "Worker /api/aliases/invoice"
  participant DO as "AliasRoutes DO"
  participant Prov as "Arkade / Blink LNURL"

  Payer->>Edge: POST { alias, amountSats, challenge, profileHash }
  Edge->>Edge: Check origin, JSON CT, <=1024B, RECEIVER_LIMIT (invoice:{ip})
  Edge->>DO: hostedInvoice(...)
  DO->>DO: Verify eligible (!ark && ln), no pending transfer, lnProfile hash
  DO->>Prov: Check provider binding & fetch invoice (6.5s aggregate deadline)
  Prov-->>DO: LNURL-pay + BOLT11 pr
  DO->>DO: Validate exact sats, Blink h=sha256(meta), payee pubkey, 60s..100s TTL
  DO->>DO: Re-verify rowFingerprint + identity + TTL in DO transaction
  DO->>DO: Sign compact secp256k1 attestation with nostr-key
  DO-->>Edge: { invoice, receiverPin, expiresAt, signature }
  Edge-->>Payer: 200 JSON (no-store, no CORS)
```

#### Wallet-to-Wallet Transfer

```mermaid
sequenceDiagram
  participant NewW as "Receiving Wallet"
  participant OldW as "Current Owner Wallet"
  participant Edge as "Worker /api/aliases/transfer"
  participant DO as "AliasRoutes DO"
  participant Prov as "LNURL Provider"

  NewW->>Edge: POST { offer (receiver + boarding Schnorr proofs, <=15m TTL) }
  Edge->>Edge: Check origin, Content-Length <=8192, TRANSFER_LIMIT (120/60s)
  Edge->>DO: Read prior alias record
  Edge->>Edge: Verify receive proofs (Ark + boarding)
  Edge-->>NewW: 200 { revision, previous: prior.arkAddress }
  NewW->>OldW: Share offer + revision for release approval
  OldW->>Edge: POST { offer, owner (release Schnorr proof), revision }
  Edge->>Edge: Verify release proof against prior.arkAddress & exact revision
  Edge->>Prov: checkProviderBinding(row)
  Edge->>DO: beginTransfer(row, version, offer.expires)
  DO->>DO: Persist transfer + schedule 1s alarm
  DO-->>Edge: true
  Edge-->>OldW: 202 { status: accepted, alias }
```

#### Payment Rails Update and Migration Alarm

```mermaid
sequenceDiagram
  participant Owner as "Owner Wallet"
  participant Edge as "Worker /api/aliases/rails"
  participant DO as "AliasRoutes DO"
  participant Prov as "Arkade / Blink"
  participant Pub as "DNS + Nostr Publisher"

  Owner->>Edge: GET /api/aliases/rails?alias=alice@daemon.satspath.com
  Edge->>DO: railsSnapshot()
  opt Eligible and missing lnProfile
    DO->>DO: Schedule 1s migration alarm
  end
  DO-->>Owner: 200 { alias, digest, revision, rails, pending, ... }
  Owner->>Edge: POST { alias, revision, rails, expires (<=5m), owner, lightningAddress? }
  Edge->>Edge: Check <=8192B, TRANSFER_LIMIT, Schnorr rails/v1 or v2 proof
  opt LN re-enabled, destination changed, or Blink
    Edge->>Prov: checkProviderBinding + blinkPayment
  end
  Edge->>DO: beginTransfer(next, version, expires)
  DO->>DO: Schedule 1s alarm
  Edge-->>Owner: 202 { status: accepted, alias, revision: version + 1 }
  Note over DO,Pub: Alarm tick: WASM initSync → transfer/lnProfile migration → reconcileFounder → publishDue
  DO->>Pub: Update DNS TXT + Kind 0 / Kind 30078 (30d TTL)
```

---

## Alias v2 Endpoints (`/api/aliases/v2/*`)

Alias v2 introduces passkey-controlled (WebAuthn) aliases with owner-supplied routes stored in a single SQLite Durable Object (`ALIAS_V2`, class `AliasV2`, instance `idFromName('registry')`). No spending keys are created, held, or derived.

> **UI flag vs. Worker API routes:** `WALLET_ALIAS_V2` / `VITE_ALIAS_V2` gates **only the wallet UI**, not the `/api/aliases/v2/*` Worker API routes. Per `server/aliases/v2-worker.patch:14-17`, `path.startsWith(BIP353_PREFIX)` (`/api/aliases/v2/bip353/`) dispatches **first** to `handleBip353Request` (which returns `503 bip353_disabled` when `BIP353=off` per `server/aliases/bip353-worker.mjs:48`); the remaining `/api/aliases/v2/*` routes dispatch unconditionally to `handleAliasV2` with no runtime flag check. Once the patched Worker is deployed (triggered in CI by `WALLET_DEPLOY_WORKER=true`, `BIP353=on|withdraw`, or `WALLET_ALIAS_V2=true` per `.github/workflows/ci.yml:181` and `server/deploy/README.md:19-22`), those non-BIP-353 routes remain active even if `WALLET_ALIAS_V2` is unset. Unsetting `WALLET_ALIAS_V2` disables only the UI (and skips future Worker deploys when `WALLET_DEPLOY_WORKER` and `BIP353` are also off).

### Edge Guards and Shared Headers

Enforced in `server/aliases/v2-worker.mjs:67-116`:

- **Origin & prefix:** `url.origin === "https://daemon.satspath.com"` and path starts with `/api/aliases/v2/` (else `404 not_found`).
- **Methods:** `GET` and `POST` only (`405 method_not_allowed`).
- **`POST` checks:** exact `Origin: https://daemon.satspath.com` (`403 origin`), empty query string (`400 query_not_allowed`).
- **Rate limit:** `env.ALIAS_V2_LIMIT` (`namespace_id = "49176"`, **60 requests / 60 s** per Cloudflare location), keyed by `cf-connecting-ip || "unknown"` (`429 rate_limited`).
- **`POST` body (except `challenge`):** `Content-Type` matches `/^application\/json(?:\s*;|$)/i` (`415 json_only`); streamed `readBody()` capped at **16,384 bytes** (`413 too_large`). *(Note: core `v2.mjs:505-507` uses `.startsWith("application/json")` and checks `text.length > 16_384` UTF-16 chars.)*
- **v1 precedence:** On `available` and `register`, the edge checks `isProtectedName(name) || await slot(env, name, domain).get()` before hitting `AliasV2`. Collisions return `200 { alias, available: false }` on `GET` and `409 taken` on `POST`.
- **Provider check isolation:** On `register` and `update`, Blink-only destination checks (`checkDestinations`) run at the edge **outside** the DO transaction and are passed to `AliasV2` via a fresh internal `x-lightning-checks` header (external callers cannot spoof this header because `v2-worker.mjs:109` constructs a fresh header map).
- **Security headers (`aliasJson`):** `cache-control: no-store`, `content-security-policy: default-src 'none'; frame-ancestors 'none'`, `cross-origin-resource-policy: same-origin`, `referrer-policy: no-referrer`, `x-content-type-options: nosniff`. The DO also adds `x-wallet-revision` when `env.WALLET_REVISION` is set.

### Public Alias v2 Routes

Allowed v2 domains: `daemon.satspath.com` and `satspath.com`. Label regex: `/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/`.

| Route | Method | Input / Query | Behavior & Response |
| --- | --- | --- | --- |
| `/api/aliases/v2/available` | `GET` | `?alias=<name@domain>` | Checks v1 legacy/protected names (edge) and `AliasV2` DO; `200 { alias, available }` or `400 invalid_alias`. |
| `/api/aliases/v2/alias/:alias` | `GET` | URL-encoded `:alias` | Returns `publicRecord`: `{ alias, routes, revision, updatedAt }` with `credential` and `lightning.fallback` omitted, and `lightning` omitted when `enabled === false`. `400`/`404` otherwise. |
| `/api/aliases/v2/lightning` | `GET` | `?address=<user@host>` | Stateless (no DO call). Rejects `satspath.com` and subdomains. Calls `resolveAddress` → `200 { address, minSendable, maxSendable }`, `400 provider_not_allowed`/`invalid_routes`, or `503 lightning_disabled`/`lightning_unavailable`. |
| `/api/aliases/v2/challenge` | `POST` | No body / CT check | Generates 24 random bytes (32-char base64url), 5-min TTL (`NONCE_TTL_MS`); writes `nonce:<nonce>` and `expiry:<expiresAt>:nonce:<nonce>`; returns `200 { nonce, expiresAt }`. |
| `/api/aliases/v2/register` | `POST` | `{ name, domain, routes, nonce, credential: { id, publicKey, alg }, clientDataJSON, authenticatorData, foundersCode? }` | `domain === "satspath.com"` requires `foundersCode === env.FOUNDERS_CODE` (`401 founders_code`). Verifies `webauthn.create`, UP+UV+AT flags, attested `credId` match, SPKI import, uniqueness of alias & `cred:<id>`, and newly added Lightning. Writes audit + `alias:` + `cred:` → `201 ownerRecord`. |
| `/api/aliases/v2/wallet-access` | `POST` | `{alias, operation, nonce, proof}` plus the WebAuthn registration fields for `link` | Status and link return `{linked,version,canEdit}` when linked. Wallet-signed `grant` and `revoke` bind the current version and rotate it. Unlink removes access. Login returns `{alias,walletRails,paymentGrant?}` after checking the live owner. Sign `wallet-rails:<paymentGrant>` over the rails body excluding owner and submit `owner.passkey={nonce,assertion}`. Public keys are excluded. BIP-353 uses the same grant suffix except for boarding and private history, which are excluded. A transfer to another Ark address permanently invalidates the old link, even if ownership returns. |
| `/api/aliases/v2/login` | `POST` | `{ nonce, assertion: { credentialId, clientDataJSON, authenticatorData, signature } }` | Resolves `cred:<id>` → `alias:<alias>`, verifies `webauthn.get` over payload `{}`, updates `signCount` → `200 ownerRecord`. |
| `/api/aliases/v2/update` | `POST` | `{ alias, routes, revision, nonce, assertion }` | Requires `rec.credential.id === assertion.credentialId` (`403`), `revision === rec.revision` (`409 stale_revision`), verifies `webauthn.get`, checks **only newly added** Lightning (`422`), re-checks revision, increments revision, writes audit + `alias:` → `200 ownerRecord`. |

### Internal-Only Durable Object URLs

These URLs exist solely inside `v2-worker.mjs` calling `AliasV2.fetch` and are unreachable from external HTTP requests:

- `GET https://registry.internal/lightning/<alias>` — returns `rec.routes.lightning ?? null` (`200`) or `404`. Used by `payAliasV2` and `takenInV2`.
- `POST https://registry.internal/bip353/authorize` — verifies a v2 passkey assertion for `action` starting with `bip353-`.
- `POST https://registry.internal/bip353/nonce` — spends a single-use nonce for v1 wallet-signed BIP-353 actions.
- `POST https://registry.internal/bip353/owner` — returns `{ owner: "passkey:<credId>" | null }`.

### WebAuthn, Nonces, Audit Log, and Lightning Delegation

- **WebAuthn ceremony:** RP ID `daemon.satspath.com`; allowed origins `["https://daemon.satspath.com"]`; `crossOrigin === true` rejected; flags require UP (`0x01`) + UV (`0x04`) (+ AT `0x40` on create).
- **Algorithms:** `ES256 (-7)` (P-256 ECDSA, DER-to-raw) and `RS256 (-257)` (RSASSA-PKCS1-v1_5 SHA-256).
- **Challenge digest:** `SHA-256("satspath-alias-v2\n<action>\n<nonce>\n<canonicalJson(payload)>")`.
- **Nonces:** `/^[A-Za-z0-9_-]{22,64}$/`, single-use (deleted immediately on `takeNonce`), 5-min TTL (`NONCE_TTL_MS`).
- **`signCount`:** Rejects non-zero `signCount <= cred.signCount`.
- **Route validation (`validateRoutes`):** Keys must be a non-empty subset of `onchain`, `lightning`, `ark`.
  - `onchain`: `{ addresses: 1..20 unique mainnet addresses }`.
  - `lightning`: `address` XOR `lnurl`, optional `fallback` (`!== address`), optional `enabled: false` only; refuses `/[@.]satspath\.com$/`. `checkAddedLightning` rejects any newly added `lnurl` with `provider_not_allowed` and probes only newly added `address`/`fallback` (so owners can disable an offline provider).
  - `ark`: `{ address: ark1... }` (syntax accepted server-side, but disabled as "coming soon" in the v2 UI).
- **Transaction & audit log:** All `AliasV2` operations run inside `storage.transaction()`; HTTP status `>= 500` throws to roll back partial writes. Audit entry `audit:<alias>:<8-digit-rev>` is written **before** the state mutation with `{ action, alias, revision, at, before, after }`.
- **Expiry alarm:** Deletes expired `nonce:` and `expiry:` key pairs in batches of `EXPIRY_BATCH = 64` (up to 128 keys/call; reschedules `+1 s` if full).
- **Lightning delegation kill switch:** Requires `env.LIGHTNING_DELEGATION === "on"` **and** `checkHost` wired (`v2-worker.mjs:17-20`). Approved provider map `PROVIDERS` contains **Blink (`blink.sv`) only** (`server/aliases/lightning.mjs:15`).

### Passkey Challenge and Registration/Update Flow

```mermaid
sequenceDiagram
  participant UI as "Wallet UI (Alias v2)"
  participant Edge as "Worker /api/aliases/v2/*"
  participant V1 as "v1 slot() Check"
  participant Blink as "blink.sv LNURL"
  participant DO as "AliasV2 DO (registry)"

  UI->>Edge: POST /api/aliases/v2/challenge
  Edge->>DO: Mint 24B base64url nonce (5m TTL)
  DO-->>UI: 200 { nonce, expiresAt }
  UI->>UI: WebAuthn create (register) or get (login/update)
  UI->>Edge: POST /register | /login | /update (<=16,384B)
  Edge->>Edge: Check origin, no query, ALIAS_V2_LIMIT (60/60s)
  opt register
    Edge->>V1: Check isProtectedName / v1 slot()
    V1-->>Edge: Free (else 409 taken)
  end
  opt register or update with new Lightning destination
    Edge->>Blink: Probe https://blink.sv/.well-known/lnurlp/:user (4s, no redirect)
    Blink-->>Edge: Result attached in internal x-lightning-checks header
  end
  Edge->>DO: Run in storage.transaction()
  DO->>DO: takeNonce → verify WebAuthn & signCount → write audit → put alias/cred
  DO-->>UI: 201/200 ownerRecord (no-store, x-wallet-revision)
```

---

## BIP-353 and BIP-321 Owner Authority Endpoints (`/api/aliases/v2/bip353/*`)

Owner-managed BIP-353 receiving uses one SQLite Durable Object per alias (`ALIAS_BIP353`, class `AliasBip353`, `idFromName(alias)`). It publishes a DNS TXT `bitcoin:` URI (on-chain address rotated via Esplora, optional reusable BOLT12 offer, or both) and self-validates DNSSEC using a bundled WASM SDK (`bip353-sdk/satspath_wasm.js` + `satspath_wasm_bg.wasm`, built by `scripts/build-bip353-worker.mjs`).

### Edge Guards and Rollout Modes

Enforced in `server/aliases/bip353-worker.mjs:41-108`:

- **Origin & prefix:** `https://daemon.satspath.com` and prefix `/api/aliases/v2/bip353/` (`404 not_found`).
- **Methods:** `GET` and `POST` only (`405 method_not_allowed`).
- **`POST` guards:** exact `Origin` (`403 origin`), empty query string (`400 query_not_allowed`), JSON `Content-Type` (`415 json_only`), streamed `readBody()` `<= 16,384` bytes (`413 too_large`), plain JSON object (`400 bad_json`), valid `parseAlias(body.alias)` (`400 invalid_alias`).
- **Rate limit:** `env.ALIAS_V2_LIMIT` with key `"bip353:" + (cf-connecting-ip || "unknown")` (`429 rate_limited`).
- **`BIP353` mode switch:**
  - `off` *(default)*: returns `503 bip353_disabled` on all routes (including `GET status`); alarms are no-ops. Does **not** withdraw already-published records.
  - `on`: all routes and alarms active.
  - `withdraw`: HTTP allows `status`, `disable`, `offer` with `null`, and `history`; alarms reconcile `null` to delete published records. (CI sets `VITE_BIP353=true` only when `BIP353 == "on"`, keeping UI off during `withdraw`.)

### Route Reference

> **No HTTP `tick` route:** Rotation and reconciliation run strictly inside the Durable Object `alarm()`. Any external call to `/api/aliases/v2/bip353/tick` returns `404 not_found`.

| Route | Method | Signed Payload (`challengeFor`) & Extra Body | Mode Requirement | Behavior |
| --- | --- | --- | --- | --- |
| `status` | `GET` | `?alias=<alias>` (no auth) | `on` or `withdraw` | Returns `{ alias, network, enabled, fixed, onchain_off, verification_status, current_address, bolt12, bolt12_expires_at, dns: { name, status, uri, error, ttl, verified_at } }`. |
| `boarding` | `POST` | Payload `{ alias, address, descriptor }`; extra `nonce, proof, boarding` | `on` | **v1 wallet only.** Requires live v1 row, `row.onchainAddress === address`, `(!row.rails \|\| row.rails.onchain === true)`, `descriptor === boardingDescriptor(address)` (`addr(bc1p...)#chk`), dual `verifyOwner` (`boarding` on `address` + `proof` on `row.arkAddress`). Sets `fixed: true`; refuses if target already set (`422 already_enabled`). |
| `register` | `POST` | Payload `{ alias, descriptor }`; extra auth | `on` | Descriptor `<= 500` chars, ranged, receive branch `/0/*`. Rejects foreign DNS record; scans `firstUnused`; stores `proof` (15-min TTL, max 5 attempts); returns `{ challenge, index, address, script, descriptor_hash, message, expires_at }`. |
| `activate` | `POST` | Payload `{ alias, challenge, address }`; extra `signature` (`<= 4,000` chars) + auth | `on` | Verifies BIP-322 single-key proof; rejects non-zero `lockTime`/`sequence`; deletes `proof` before publish; runs `nextUnused` from `proof.index`; assigns target, clears `onchainOff`, reconciles DNS, schedules alarm. |
| `disable` | `POST` | Payload `{ alias }`; extra auth | `on` or `withdraw` (maintenance) | Deletes pending `proof`, sets `onchainOff = true`, clears `state.target = null` via `removeTarget()` for **all** targets (including `fixed: true`), skips marking `retiredAt` in `address:` for fixed targets (`retire()`), and reconciles DNS (keeps any BOLT12 offer). |
| `offer` | `POST` | Payload `{ alias, offer: offer ?? null }`; extra auth | `null`: maintenance; non-null: `on` | `null` removes offer. Non-null validates reusable mainnet BOLT12 offer, checks URI fits `MAX_DNS_URI` (`2000`) alongside `LONGEST_ADDRESS`, and rejects foreign DNS records. |
| `history` | `POST` | Payload `{ alias }`; extra auth | `on` or `withdraw` (allowed during freeze) | Returns `{ addresses, events }` (omits `checkedAt`). |

*(Note on status mapping: `AliasBip353.fetch()` returns `422` JSON on `Bip353Error`, which `run()` in `bip353-worker.mjs:100` re-wraps so `handleBip353` restores the exact HTTP status: `dns_busy` → `409`, `dns_unavailable`/`chain_unavailable`/`bip353_disabled`/`unavailable` → `503`, `forbidden` → `403`, `not_found` → `404`, `rate_limited` → `429`, other `Bip353Error` → `422`.)*

### Dual Authorization Modes and BIP-322 Rules

- **v1 Ark wallet precedence (`bip353-worker.mjs:67-92`):** Whenever `slot(env, name, domain).get()` returns a row, **v1 wins** over v2 Passkey:
  - Requires `row.live === true && typeof row.arkAddress === "string"`.
  - Spends a single-use nonce via `AliasV2` internal `POST /bip353/nonce`.
  - Requires strict `=== true` from `verifyOwner(row.arkAddress, proof, challengeFor(action, nonce, payload))`.
- **v2 Passkey fallback:** Only when no v1 row exists; delegates to `AliasV2` internal `POST /bip353/authorize` with `action = "bip353-" + route`.
- **BIP-322 verification (`server/aliases/bip322.mjs`):**
  - Supports `wpkh`, `tr` (key-path only; `> 1` witness element → `inconclusive`), `sh-wpkh` (full only; other P2SH → `inconclusive`), and `pkh` (full or bare 65-byte BIP-137 legacy).
  - Prefixes `smp` / `ful` / `pof` (`pof` → `inconclusive`). Enforces strict DER + low-S ECDSA, compressed pubkeys for segwit v0, `SigHash.ALL` (`DEFAULT` allowed for 64-byte `tr`), minimal pushes, canonical `RawTx`, and `version` `0` or `2`.
  - `bip353.mjs` accepts only `state === "valid"` with `lockTime === 0 && sequence === 0`.
- **Proof message (`server/aliases/bip353-message.mjs`):** Single-line `" | "`-delimited string binding `domain`, `alias`, `network=bitcoin-mainnet`, `action=authorize-onchain-destination`, `descriptor-sha256`, `index`, `address`, `nonce`, and ISO `expires`.

### Descriptors, Boarding, BOLT12 Offers, and `onchain_off`

- **Supported descriptors (`server/aliases/descriptor.mjs`):** Mainnet single-key `wpkh`, `tr`, `sh(wpkh)`, `pkh`, and bare `ypub`/`zpub` (`xpub` → `descriptor_needed`; `tpub`/`upub`/`vpub` or coin-type `1'` → `unsupported_network`; `[xyztuv]prv`/WIF/12–24 word mnemonic → `private_key`; bad BIP-380 checksum → `checksum`). Multipath `<0;1>` selects receive branch `0`.
- **Encryption at rest:** Descriptors are sealed with AES-256-GCM using `BIP353_KEY` (32-byte base64), 12-byte random IV, and `additionalData = alias`. Rotating `BIP353_KEY` does **not** re-encrypt stored descriptors.
- **Fixed boarding descriptor & withdrawal checks (`bip353.mjs:341-352`, `bip353-worker.mjs:158-163`):** `addr(bc1p...)#checksum` (58-char Taproot payload); never HD-rotated.
  - **`ownerOf` mismatch (`server/aliases/bip353.mjs:341-347`):** Checks `state.target.owner` and `state.offer.owner` **independently** against the current alias owner, removing each destination only if its own stored owner differs — on-chain target via `removeTarget(state, 'owner_changed')` and BOLT12 offer via `setOffer(state, null, 'offer_owner_changed')`. For example, if a new owner publishes an offer before the alarm ticks, the old owner's target is removed with `owner_changed` while the new owner's offer stays intact. Lookup errors resolve to `undefined` (treated as unknown, not changed).
  - **`boardingMatches === false`:** Checked only for `state.target?.fixed` outside `withdraw` mode (covers `walletOwner(row) !== owner`, non-live row, boarding address change, or `rails.onchain === false`). Removes **only** the fixed boarding target (`removeTarget(state, 'boarding_changed')`), **preserving** any BOLT12 offer and reconciling an offer-only URI.
- **`onchain_off`:** Set `true` only by explicit `POST disable` (cleared by `activate`/`boarding`). Prevents `Bip353Panel` from auto-republishing the boarding address; **not** set on automatic withdrawal due to `boardingMatches === false` or `ownerOf` mismatch.
- **BOLT12 offers (`server/aliases/offer.mjs`):** `lno1...` (`<= 4,096` chars, strips `lightning:`, allows `+` line wraps, rejects mixed case), `bitcoin` chain if `chains` present, reusable (`amount`, `quantity_max`, `currency` undefined). Requires **`OFFER_MIN_LIFE_MS = 24 h`** remaining life when added and withdraws **`OFFER_MARGIN_MS = 2 h`** before expiry inside `loadCurrent()`.
- **BIP-321 DNS URI (`server/aliases/bip321.mjs`):** Only `onchain` + `bolt12` (`?lno=...`), no `bolt11`/label/message, max `MAX_DNS_URI = 2000` chars.

### Esplora Polling, Alarms, Gap Limit, and DNSSEC Self-Validation

- **Esplora (`server/aliases/bitcoin-chain.mjs`):** Defaults to `https://mempool.space/api,https://blockstream.info/api` (override via `BIP353_ESPLORA`). `5,000 ms` timeout, `2,000 ms` hedge on standalone `used()` calls (slow/failed hosts rest `60 s`); `payments()` and `tip()` use ordered fallback so payment and tip come from the same server.
- **Scan limits:** `GAP_LIMIT = 20`, `SCAN_LIMIT = 200`, `SCAN_BUDGET_MS = 10_000`, in-memory `unusedAt` cache (`SEEN_MS = 15 m`, `SEEN_MAX = 1000`, unused only).
- **Alarm cadence (`plan()`):**
  - `retrying` → `min(1 h, pollMs * 2^min(attempts, 6))`
  - `on` with `(target || offer)` → `min(pollMs, 30 s)` while `dns.status !== "published"`, else `pollMs` (default `60 s`) with `target`, or `RECHECK_MS` (`10 m`) when offer-only
  - Otherwise if `target || offer || addresses` → `1 h`
- **Rotation & late payments:** Tracks `payment_pending`, `payment_confirmed`, and `payment_reverted` (truncation-aware at `< 25` txs); rotates when `tip - height + 1 >= confirmations` (default `1`, min `1` via `BIP353_CONFIRMATIONS`). Skips rotation when `target.fixed === true`. Retired addresses are polled (`LATE_PER_TICK = 5`) hourly for `< 30 d` and daily thereafter.
- **DNSSEC self-validation (`server/aliases/bip353-dns.mjs`, `dnssec-sdk.mjs`, `bip353.mjs:286-293`):** Requires Worker flag `compatibility_flags = ["fetch_redirect_error"]`. `dnssecVerifier` runs `Bip353Resolver.resolve_alias_async(alias)`, frees the handle in `finally`, and requires `dnssec_validated === true`, exact `dns_name`, exact `uri`, and `0 <= ttl <= MAX_TTL (300)`. When re-verification returns `code === "unavailable"` (or throws), the service records `dns.error = "dnssec_unavailable"` **without changing `dns.status`**, so a previously `published` record can remain marked `published` indefinitely. Transition to `unverified` (`dns_mismatch` if `answer.ok`, else `dnssec_invalid`) applies only to other unsuccessful answers once `now() - dns.changedAt > (2 * publisher.ttl + 60) * 1000` ms measured from `changedAt`.

### Authoritative DNS and Cutover Freeze

- **`DNS_PUBLISHER=authoritative` (`server/aliases/bip353-authority.mjs`):** Enrolled aliases listed in `BIP353_OWNER_PINS` (JSON map `alias -> sha256`) call `DNS_AUTHORITY.publish({ rail: "owner", name, host, checkOnly, previous?, uri? })`, persisting `{ current, pending }` state in `bip353-authority:<alias>` to recover from lost receipts and failing closed (`dns_busy`) on mismatch or foreign records. Unenrolled aliases permit maintenance ops only and **never** fall back to Cloudflare for new writes.
- **Cloudflare publisher fallback (non-authoritative):** Uses `DNS_ZONE_ID` and `BIP353_DNS_TOKEN || DNS_TOKEN`, TTL clamped to `60..300` s (`BIP353_TTL`, default `60`).
- **`DNS_CUTOVER_FREEZE=on`:** Blocks all `AliasBip353` DO operations except `status` and `history` (`503 unavailable`) and reschedules alarms `+60 s`.

### BIP-353 Registration, Activation, and Rotation Loop

```mermaid
sequenceDiagram
  participant Owner as "Owner / Wallet"
  participant Edge as "Worker /api/aliases/v2/bip353/*"
  participant Auth as "v1 Ark Proof or AliasV2 Passkey"
  participant DO as "AliasBip353 DO (per alias)"
  participant Chain as "Esplora (mempool/blockstream)"
  participant DNS as "DNS Publisher (CF or DNS_AUTHORITY)"
  participant WASM as "Bundled WASM DNSSEC Verifier"

  Owner->>Edge: POST /register { alias, descriptor, auth }
  Edge->>Auth: Verify v1 Ark owner (wins) or v2 Passkey
  Edge->>DO: register(owner, descriptor)
  DO->>DNS: Verify no foreign TXT record
  DO->>Chain: Scan firstUnused (gap limit 20, max 200, 10s budget)
  DO-->>Owner: 200 { challenge, index, address, message, expires_at (15m) }

  Owner->>Owner: Sign BIP-322 single-key proof (wpkh/tr/sh-wpkh/pkh)
  Owner->>Edge: POST /activate { alias, challenge, address, signature, auth }
  Edge->>Auth: Verify owner auth
  Edge->>DO: Verify BIP-322 (lockTime=0, seq=0), delete proof, nextUnused
  DO->>DNS: Publish bitcoin:{addr}[?lno=...] TXT (TTL 60..300s)
  DO->>DO: Schedule alarm (<=30s until published)
  DO-->>Owner: 200 status

  loop Alarm Tick (60s when published with target)
    DO->>Chain: Check payments() and tip() (same server)
    opt Confirmed >= BIP353_CONFIRMATIONS (non-fixed target)
      DO->>Chain: Derive nextUnused (gap limit 20)
      DO->>DNS: Replace TXT with next address
    end
    DO->>WASM: Bip353Resolver.resolve_alias_async(alias)
    WASM-->>DO: dnssec_validated, exact dns_name, exact uri, ttl <= 300
  end
```

---

## Public Well-Known Discovery Endpoints

These endpoints answer on **both** `satspath.com` and `daemon.satspath.com` (unless noted).

### `GET /.well-known/lnurlp/:name`

LUD-16 / LUD-06 Lightning Address lookup and Arkade direct-method discovery.

- **Visibility:** `v2-worker.patch:91-109`, `rails.patch:272-302`, `external-lightning.patch:52-59`, `external.mjs`, and `v2-worker.mjs:122-145` are public. The base `routes.mjs` handler, headers, and CORS are **private**.
- **Method & query rules:** `GET` only (`405` on `payAliasV2` non-GET). The **v1 handler** (`routes.mjs` / `v2-worker.patch:95-100`) rejects all query strings except **exact** `?method=ark` (duplicate or extra params like `?method=ark&method=ln` return LUD-06 `ERROR`). By contrast, when `payAliasV2` (`server/aliases/v2-worker.mjs:122-145`) is wired ahead of v1 and handles a v2 alias, it reads only `hostname` and `pathname` and **ignores query strings** (so e.g. `?method=ark&method=ln` on a v2 alias returns the delegated provider's `payRequest` instead of an error).
- **v1 precedence:** `payAliasV2` (`v2-worker.mjs:122-145`, manually wired in private repo) yields (`null`) whenever `isProtectedName(name)` or `slot(env, name, hostname).get()` matches or throws, so v1 always wins.
- **Rail gating & `?method=ark` (`v2-worker.patch:102-108`):**
  - `if (!rails.lightning) return unavailable()` runs **before** checking `arkRequest`. Turning off Lightning also disables `?method=ark` (returns LUD-06 `ERROR`) even when `rails.ark === true`.
  - When `rails.lightning === true` and query is `?method=ark`: returns `{ address: row.arkAddress }` if `rails.ark === true`, else LUD-06 `ERROR` (never calls a delegated Lightning callback).
  - When `rails.lightning === true` and no query: calls `checkProviderBinding(row)` (which calls `externalPayment` in `server/aliases/external.mjs:39-68` for `row.lightningAddress`, allowing **general public HTTPS LUD-16 providers**, not Blink-only), filters `paymentOptions` by `activeRails(row)`, and sets `pay.transferAmounts = [{ method: "Ark", available: true }]` when `rails.ark === true`.
- **v2 Lightning delegation (when `payAliasV2` is wired and `LIGHTNING_DELEGATION=on`):** Rate-limited by `ALIAS_V2_LIMIT` with key `"pay:" + ip` (`429`). Only `blink.sv` is approved; enforces `redirect: 'manual'`, rejects `response.redirected`, `application/json`, `<= 16,384` bytes, `4,000 ms` timeout, tries `fallback` only if primary fails, and returns validated provider JSON with `access-control-allow-origin: *`, `cache-control: no-store`, `nosniff`.
- **External LUD-16 SSRF check vs. Workers limitation (v1 `externalPayment`):**
  - **Node (`server/aliases/pinned-fetch.mjs`):** True connection-time DNS IP pinning (`publicLookup` inside `https.request`, rejecting non-unicast IPs and IP literals).
  - **Workers (`server/aliases/external.mjs`):** Runs a DoH A/AAAA preflight via `cloudflare-dns.com` (rejecting non-zero status, `TC`, non-public, or mixed answers; `65,536`-byte cap, `8,000 ms` timeout), **but cannot pin the socket IP** used by the subsequent `fetch()`.

### `GET /.well-known/satspath/:name`

Serves the canonical signed SatsPath Lightning profile (`lnProfile.signed`) for eligible v1 aliases (`server/aliases/hosted-lightning.mjs:255-288`).

- **Hosts & guards:** Both `satspath.com` and `daemon.satspath.com`; label 1–63 lowercase alphanumeric/hyphen excluding `chello`, `mutinynet-ark`, and `signet-onchain` (fall through to static assets/404). `GET` only (`405`, `allow: GET`), no query string (`400`).
- **Headers:** `content-type: application/json; charset=utf-8`, `cache-control: no-store`, `x-content-type-options: nosniff`, `access-control-allow-origin: *`.
- **Response:** Returns exact canonical `lnProfile.signed` (`{ profile, signature }`, `methods: [Lightning]`, label `"Arkade LNURL v1"` or `"Blink LNURL v1"`, `sequence: row.revision`, 32-hex `nonce`, `pqc_required: false`, `revoked: false`) only when eligible, no pending `transfer`/`upgrade`, and `nostr-key` matches `publication`/`announced` + `verify_signed_profile`. Otherwise `404`.
- **Client fallback:** `src/lib/satspathProfile.ts:225-226` checks both `/.well-known/satspath/<user>` and `/.well-known/satspath/<user>.json`, with an **8 KiB** cap and `10 s` timeout.

### `GET /.well-known/nostr.json`

NIP-05 identity lookup requested by clients as `https://<domain>/.well-known/nostr.json?name=<user>` (`src/lib/nostrAlias.ts:18`).

- **Visibility:** The HTTP route handler, headers, and CORS live in **private** `satspath/daemon-wallet-worker`.
- **Verified DO logic (`publicIdentity(storage)`, `rails.patch:249-267`):** Returns `{ author, relays, alias }` or `null` when `!row?.live`, no `job`, expired, alias mismatch, or `(row.rails && (job.revision ?? 0) !== (row.revision ?? 0))` — suppressing stale NIP-05 entries during relay outages after a rail revision change.

---

## Static Asset Proxy, Health, Authoritative DNS, Release Probe, and Local Dev

### Worker to VPS Caddy Static Asset Proxy

`server/deploy/wallet-assets.patch` replaces two `env.ASSETS.fetch(...)` calls in the private Worker with `walletAsset(request, env)` (`server/deploy/wallet-assets.mjs`).

- **Path/method gate:** Requires `env.ORIGIN_KEY`, `GET` or `HEAD`, `!pathname.includes("..")`, and `pathname` matching `/^\/(?:assets\/|fonts\/|brand\/)?[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:html|txt|json|js|mjs|css|woff2|wasm|png|svg|jpg|ico)$/`. Query strings are stripped. `/index.html` maps to `/`. Excludes `/api/*`, `.map`, deeper directories, and percent-encoded slashes.
- **Origin fetch:** `https://daemon-origin.satspath.com/_wallet<path>` with `{ method, headers: { "x-origin-key": env.ORIGIN_KEY }, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10000) }`. All caller headers (cookies, `Authorization`, `If-None-Match`) are dropped. On `404` for `/assets/*`, cancels body and retries `/_previous<path>`.
- **VPS Caddy (`server/deploy/wallet.caddy`):** Validates `method GET HEAD` and `header X-Origin-Key {$ORIGIN_KEY}`; strips `/_wallet` → `/srv/daemon-wallet/current` and `/_previous` → `/srv/daemon-wallet/previous`; sets `Cache-Control "no-store"`.
- **CSP & Cache-Control injection:** Origin security and cookie headers are ignored. The Worker issues a `HEAD` to bundled `env.ASSETS` for `policy = pathname === "/satspath-compiler.js" ? pathname : "/index.html"` and copies only `content-security-policy`, `x-frame-options`, `x-content-type-options`, and `referrer-policy`. `/satspath-compiler.js` keeps isolated CSP `default-src 'none'; script-src 'wasm-unsafe-eval'`; `/index.html` keeps main document CSP without `unsafe-eval`/`wasm-unsafe-eval`. Sets `cache-control: public, max-age=31536000, immutable` for `/assets/*`, else `no-cache, no-transform`.
- **Fallback to `env.ASSETS`:** Triggers when `ORIGIN_KEY` is unset, path/method is rejected, origin returns status `!== 200`, `HEAD` policy template lacks `content-security-policy`, or fetch throws/times out (`10 s`).
- **`/release.json`:** Forbidden inside the uploaded tarball (`server/deploy/receive.py:45`). Generated on the VPS as `{ commit, entry, sha256 }` (SHA-256 of the single `assets/index-[\w-]+\.js` bundle) and served at `/_wallet/release.json` with `no-cache, no-transform`.

### `GET /api/satspath/health`

- **Visibility:** The `satspath-bridge` service implementing this endpoint is **private** (`server/deploy/README.md:29`).
- **Expected contract:** HTTP `200`, JSON with `ok === true && network === "mainnet"`.
- **Checked in two places:**
  1. VPS loopback `http://127.0.0.1:9738/api/satspath/health` in `server/deploy/receive.py:82-88` (`5 s` timeout, reads `<= 1024 B`).
  2. Public edge `https://daemon.satspath.com/api/satspath/health` in `server/deploy/release-checks.mjs:61-62`.

### `daemon-release-check` Probe

A dedicated Cloudflare Worker (`server/deploy/wrangler.probe.toml`, `server/deploy/release-probe.mjs`) deployed at `https://daemon-release-check.marck23x.workers.dev` with service binding `WALLET` → `satspath-daemon-host` (`workers_dev = true`, `preview_urls = false`).

- **Auth & routing:** Requires `env.RELEASE_CHECK_TOKEN`, `POST`, empty query string, path matching `/^\/(worker|wallet)\/([a-f0-9]{40})$/`, and `Authorization: Bearer <token>` verified via `timingSafeEqual` (after byte-length check). Anything else returns bare `404`. Never forwards caller URLs, headers, or bodies to `env.WALLET`.
- **Exact trigger (`server/deploy/verify-release.mjs:10-30`):** CI runs the public check first and invokes the probe **only** when `response.status === 403 && response.headers.get("cf-mitigated") === "challenge"` and `RELEASE_CHECK_TOKEN` is set. Plain `403`, `500`, network errors, or revision mismatches never trigger fallback.
- **Checks run (`server/deploy/release-checks.mjs`):**
  - `POST /worker/:sha` (`verifyWorker`, 6×5s retry): `POST /api/aliases/v2/challenge` (`200`, `x-wallet-revision === sha`, `no-store`, 32-char base64url `nonce`, `expiresAt > Date.now()`) and `GET /api/aliases/invoice` (`405`, `allow: POST`). *(Writes a real expiring nonce into `AliasV2` DO.)*
  - `POST /wallet/:sha` (`verifyWallet`, 6×5s retry): `/release.json` (`commit === sha`), `GET /api/aliases/rails` (`400`, `no-store`), `GET /api/aliases/invoice` (`405`, `allow: POST`), `GET /` (`200`, CSP has `sha256-` and no `unsafe-eval`, references `/${release.entry}`), `GET /${release.entry}` (SHA-256 matches `release.sha256`), `GET /satspath-compiler.js` (CSP contains `'wasm-unsafe-eval'`), and `GET /api/satspath/health` (`200`, `ok && network === "mainnet"`).
- **Result:** `204` (`x-verified-revision: <sha>`, `cache-control: no-store`) or `503`.
- **Blind spots:** Calling via `WALLET` service binding bypasses public DNS, TLS, edge routing, Bot Fight Mode, and WAF rules. It does not exercise alias claims, transfers, invoices, BIP-353 routes, authoritative DNS, `LIGHTNING_DELEGATION`, or HTTP delivery of `wallet-service-worker.mjs`, `manifest.json`, or `.wasm` assets.

### Private 5-Zone Authoritative DNSSEC

When `DNS_PUBLISHER=authoritative`, the Worker calls the `DNS_AUTHORITY` service binding backed by `server/aliases/authority.py` (with `dns/gateway.py` private). Misconfiguration fails closed and never falls back to Cloudflare.

- **Exact 5 managed zones (`server/deploy/README.md:41`):**
  1. `user._bitcoin-payment.satspath.com`
  2. `user._bitcoin-payment.btc.satspath.com`
  3. `user._bitcoin-payment.daemon.satspath.com`
  4. `user._bitcoin-payment.btc.daemon.satspath.com`
  5. `ark.satspath.com` (consolidates split Ark records: Founders `<name>.user._bitcoin-payment.ark.satspath.com`, Daemon `<name>.user._bitcoin-payment.daemon.ark.satspath.com`)
- **Legacy split Ark name:** `<name>.user._bitcoin-payment.ark.daemon.satspath.com` is permitted for reads/relay (`dns.mjs`, `aliasDnsTransport.ts`, Cloudflare migration in `replace.mjs:60-63`), but **never** written by `authoritative.mjs`/`authority.py`.
- **`ARK_DNS_SPLIT` (`server/aliases/replace.mjs:24-45`):** `"on"` or comma-separated alias list (default off). On authoritative publisher, `ARK_DNS_SPLIT === "on"` throws `unavailable` (only inventoried `split_aliases`/`split_hosts`/`splitDns` are permitted).
- **`DNS_UNIFIED`:** Referenced in `server/deploy/README.md:45` (`DNS_UNIFIED=staging`) for private Worker unified-TXT cutover (`server/aliases/unified.mjs:19` enforces `MAX_DNS_URI = 2,000` chars; `server/aliases/authoritative.mjs:81` `unifiedUri()` enforces `1,400` chars); the runtime switch lives in **private** `satspath/daemon-wallet-worker`.

### Local Dev Mock and Optional Cloudflare Pages Middleware

- **Vite local dev mock (`plugins/vite-plugin-alias-mock.ts`, `apply: "serve"`):**
  - Serves `/api/aliases/v2/*`, `/api/aliases/v2/bip353/*`, and `/.well-known/lnurlp/:name` (supports `?domain=<domain>`) from in-memory stores (`memoryStore()`, `memoryAliasStore()`, `memoryPublisher()`); state resets on restart.
  - RP ID `localhost`; origins `http(s)://localhost:${port}`; Founders code `SATSPATH_MOCK_FOUNDERS_CODE || "founders"`.
  - **Key divergences from production:**
    - **`LIGHTNING_DELEGATION` defaults ON** (`process.env.LIGHTNING_DELEGATION !== "off"` — the exact opposite of the production Worker).
    - **No DNSSEC validation** (`verifyDns` reads `memoryPublisher` directly without WASM).
    - **No rate limiting**, **no v1 `slot()`/Ark/boarding auth** (always delegates to passkey `service.authorize`), and **no `BIP353` kill switch** (always `"on"`).
    - Makes real outbound mainnet calls: `pinnedFetch` for Blink Lightning and `esploraChain()` for BIP-353 address history.
- **Cloudflare Pages middleware (`functions/_middleware.ts`):** Optional HTTP Basic Auth (no-op unless both `BASIC_AUTH_USERNAME` and `BASIC_AUTH_PASSWORD` are set; uses `crypto.subtle.timingSafeEqual`). **Not used** in the production `satspath-daemon-host` Worker + VPS Caddy deployment.

### Static Asset Proxy and Release Probe Flow

```mermaid
sequenceDiagram
  participant User as "Browser / Client"
  participant CI as "GitHub Actions CI"
  participant Probe as "daemon-release-check"
  participant Worker as "satspath-daemon-host"
  participant Assets as "env.ASSETS (bundled)"
  participant Caddy as "VPS Caddy (daemon-origin)"

  User->>Worker: GET /assets/index-abc.js (or /satspath-compiler.js)
  Worker->>Caddy: GET /_wallet/:path (X-Origin-Key, no caller headers, 10s)
  alt Origin returns 404 on /assets/*
    Worker->>Caddy: GET /_previous/:path (X-Origin-Key)
  end
  alt Origin returns 200
    Worker->>Assets: HEAD /index.html (or /satspath-compiler.js)
    Assets-->>Worker: CSP, X-Frame-Options, nosniff, Referrer-Policy
    Worker-->>User: 200 origin body + bundled CSP + Cache-Control
  else Origin missing, non-200, or timeout
    Worker->>Assets: Fallback env.ASSETS.fetch(request)
    Assets-->>User: Bundled fallback asset
  end

  CI->>Worker: Public verifyWorker/verifyWallet
  Worker-->>CI: 403 with cf-mitigated: challenge
  opt ONLY on 403 + cf-mitigated: challenge + RELEASE_CHECK_TOKEN
    CI->>Probe: POST /(worker|wallet)/:sha (Bearer token)
    Probe->>Probe: timingSafeEqual token check (else bare 404)
    Probe->>Worker: WALLET service binding checks (skips DNS/TLS/WAF)
    Worker-->>Probe: Revisions, headers, /release.json, /api/satspath/health
    Probe-->>CI: 204 (x-verified-revision) or 503
  end
```

---

## Reference Tables

### Rate Limits

| Binding | Namespace ID | Limit / Period | Key Format | Endpoints | Repo Visibility |
| --- | --- | --- | --- | --- | --- |
| `TRANSFER_LIMIT` | `49175` | `120` / `60 s` | `CF-Connecting-IP \|\| "unknown"` | `POST /api/aliases/rails`, `POST /api/aliases/transfer` (and fallback for `/invoice`) | Public (`v2-worker.patch:42-44`) |
| `ALIAS_V2_LIMIT` | `49176` | `60` / `60 s` | `<ip>` (v2 API), `pay:<ip>` (`payAliasV2`), `bip353:<ip>` (BIP-353) | `/api/aliases/v2/*`, `payAliasV2`, `/api/aliases/v2/bip353/*` | Public (`v2-worker.patch:54-57`) |
| `DAEMON_LIMIT` | Private | Private | Private | `POST /api/aliases/register`, `POST /api/aliases/founders` | **Private** (`satspath/daemon-wallet-worker`) |
| `RECEIVER_LIMIT` | Private | Private | `invoice:<ip>` (falls back to `TRANSFER_LIMIT`) | `POST /api/aliases/invoice` | Config **private**; fallback public (`hosted-lightning.mjs:538`) |
| *(none)* | — | Unlimited in handler | — | `POST /api/aliases/dns`, `GET /.well-known/satspath/:name`, `GET /api/aliases/rails` | Public |

### Durable Object Classes, Bindings, and Storage Keys

| Binding | Class Name | SQLite Migration Tag | Sharding | Key Schema |
| --- | --- | --- | --- | --- |
| `PAYMENT_ROUTES` | `AliasRoutes` (wraps `PaymentRoutes`) | Base migration (private) | Per alias (`host === domain ? name : name + "@" + host`) + `#founders-directory`, `#daemon-directory` | `routes`, `upgrade`, `transfer`, `nostr-key`, `publication`, `announced`, `alias:<alias>` |
| `ALIAS_V2` | `AliasV2` | `alias-v2` | Singleton `idFromName("registry")` | `alias:<alias>`, `cred:<credId>`, `nonce:<nonce>`, `expiry:<expiresAt>:nonce:<nonce>`, `audit:<alias>:<8-digit-rev>` |
| `ALIAS_BIP353` | `AliasBip353` | `alias-bip353` | Per alias `idFromName(alias)` | `alias`, `state`, `proof`, `address:<hash>:<10-digit-index>`, `audit:<8-digit-serial>`, `bip353-authority:<alias>` |

### HTTP Error Codes by Subsystem

| Status | Alias v1 (`/register`, `/founders`, `/rails`, `/transfer`, `/invoice`, `/dns`) | Alias v2 (`/api/aliases/v2/*`) | BIP-353 (`/api/aliases/v2/bip353/*`) | LUD-16 (`/.well-known/lnurlp/:name`) |
| --- | --- | --- | --- | --- |
| `200` | Success (`GET /rails`, `/published`, `/transfer` preflight, `/invoice`, `/dns`) | `available`, `alias`, `lightning`, `login`, `update` | `status`, `boarding`, `register`, `activate`, `disable`, `offer`, `history` | Valid payRequest, `?method=ark`, or LUD-06 `{ status: "ERROR", reason }` |
| `201` / `202` | `202 accepted` (`POST /rails`, `/transfer`) | `201` (`register`) | — | — |
| `400` | `invalid_cursor`, `bad_request`, `query_not_allowed`, `invalid_json`, `missing_body`, `invalid_content_length`, `amount_out_of_range`, empty `400` (`/dns`, `/rails`, `/transfer`) | `invalid_alias`, `invalid_routes`, `invalid_credential`, `invalid_assertion`, `expired_challenge`, `bad_json`, `query_not_allowed`, `provider_not_allowed` (`GET /lightning`) | `invalid_alias`, `bad_json`, `query_not_allowed` | — |
| `401` | `tester_auth_required` (with `x-satspath-auth: tester`), Founders Basic Auth | `founders_code` | — | — |
| `403` | Invalid `Origin` or Schnorr proof failure | `origin`, `forbidden` | `origin`, `forbidden` | — |
| `404` | Root host API call, ineligible `GET /rails`, ineligible `/.well-known/satspath/:name` | `not_found` | `not_found` (incl. `/tick`) | — |
| `405` | Wrong method (`allow: POST` on `/invoice`, `allow: GET` on `/satspath/:name`) | `method_not_allowed` | `method_not_allowed` | `405` (`payAliasV2` non-GET) |
| `409` | `stale_revision`, `pending`, `stale_profile`, `identity_mismatch`, `provider_conflict`, `conflict`, disabled rail | `taken`, `credential_in_use`, `stale_revision` | `dns_busy` | — |
| `413` | `payload_too_large` (`/invoice > 1024 B`) | `too_large` (`> 16,384 B`) | `too_large` (`> 16,384 B`) | — |
| `415` | `unsupported_media_type` (`/invoice`) | `json_only` | `json_only` | — |
| `422` | — | `provider_not_allowed`, `lightning_disabled`, `lightning_unavailable` (`register`/`update`) | Domain `Bip353Error` (e.g. `already_enabled`, `offer_expired`, `uri_too_long`, `scan_limit`, descriptor errors) | — |
| `429` | `rate_limited` (`TRANSFER_LIMIT`, `RECEIVER_LIMIT`, `DAEMON_LIMIT`) | `rate_limited` (`ALIAS_V2_LIMIT`) | `rate_limited` (`bip353:<ip>`) | `429` (`pay:<ip>`) |
| `500` / `502` / `503` / `504` | `502 invalid_invoice`/`invoice_expiring`/`provider_metadata`/`provider_callback`, `503 provider_unavailable`/`unavailable`, `504 provider_timeout`, `507` capacity (private) | `500 internal` (rolls back DO, returned as `503 unavailable`), `503 lightning_disabled`/`lightning_unavailable` | `503 bip353_disabled`, `dns_unavailable`, `chain_unavailable`, `unavailable` (incl. `DNS_CUTOVER_FREEZE`) | — |

### TTL and Timeout Caps

| Artifact / Operation | Cap / Value | Source |
| --- | --- | --- |
| Hosted Lightning invoice TTL | `100 s` server max (`120 s` client max); `60 s` minimum remaining | `hosted-lightning.mjs:26-27`, `hostedLightning.ts:13` |
| Hosted Lightning upstream deadline | `6,500 ms` aggregate | `hosted-lightning.mjs:25` |
| Payment rails update offer (`expires`) | `5 min` max (`4 min` sent by client) | `transfer.mjs:198` |
| Wallet-to-wallet transfer offer (`expires`) | `15 min` max | `transfer.mjs:291` |
| Auto-quote TTL | `60 s` | `src/lib/satspathAuto.ts:83` |
| Alias v2 WebAuthn nonce TTL | `5 min` (single-use) | `v2.mjs:13` |
| BIP-353 proof challenge TTL | `15 min` (max `5` attempts) | `bip353.mjs:24-25` |
| BIP-353 BOLT12 minimum remaining life / withdrawal margin | `24 h` min to add / `2 h` pre-expiry withdrawal | `offer.mjs:19`, `bip353.mjs:32` |
| BIP-353 DNS TTL / Esplora timeout & hedge / poll | `60..300 s` TTL; `5 s` timeout, `2 s` hedge; `60 s` poll (`30 s` pending, `10 m` offer-only) | `bip353-dns.mjs:18-19`, `bitcoin-chain.mjs:3-5`, `bip353.mjs:29,335` |
| DNS relay (`/api/aliases/dns`) upstream timeout | `4,000 ms` (direct browser DoH: `1.6 s`, fallback window `30 s`) | `dns.mjs:85`, `aliasDnsTransport.ts` |
| Blink delegation resolution timeout | `4,000 ms` (`16,384 B` max) | `lightning.mjs:17-18` |
| External LUD-16 fetch timeout | `8,000 ms` (`65,536 B` max) | `external.mjs` |
| `/.well-known/satspath/:name` client fetch | `10 s` timeout (`8 KiB` max) | `satspathProfile.ts:41` |
| DNSSEC verification / Nostr profile / Owner QR TTL | `86,400 s` DNSSEC; `30 d` Nostr (`7 d` renewal); `90 d` Owner QR (`60 s` skew) | `rails.patch`, `ownerIdentity.ts` |
| Worker → VPS Caddy asset fetch | `10,000 ms` timeout | `wallet-assets.mjs:23` |
| `receive.py` loopback health check | `5 s` timeout (`1,024 B` max) | `receive.py:82-88` |

### Feature Flags and Environment Variables

| Variable / Binding | Scope | Default / Rollout Status | Effect |
| --- | --- | --- | --- |
| `WALLET_ALIAS_V2` | GitHub repo var → CI `VITE_ALIAS_V2` | Unset (`false` per `server/deploy/README.md:15`) | `true` enables **only the v2 wallet UI** on `daemon.satspath.com` and triggers Worker deploy in CI. Does **not** gate `/api/aliases/v2/*` Worker routes, which remain active once the patched Worker is deployed (e.g. via `WALLET_DEPLOY_WORKER=true` or `BIP353=on\|withdraw`). |
| `BIP353` | GitHub repo var & Worker var | `off` | `on` enables API + UI (`VITE_BIP353=true`); `withdraw` enables maintenance withdrawal only (UI off) |
| `LIGHTNING_DELEGATION` | Worker var (and dev mock env) | Off in Worker (`"on"` required + `checkHost`); **ON by default** in dev mock | Gates v2 Blink delegation and `payAliasV2` |
| `DNS_PUBLISHER` | Worker var | `cloudflare` (default when unset) | Set to `authoritative` to use `DNS_AUTHORITY` binding; invalid values fail closed |
| `BIP353_OWNER_PINS` | Worker var | Unset | JSON map `{ "<alias>": "<64-hex-sha256>" }` of aliases enrolled on authoritative DNS |
| `DNS_CUTOVER_FREEZE` | Worker var | Unset | `"on"` pauses `AliasBip353` writes/alarms (`503`), keeps `status` and `history` readable |
| `ARK_DNS_SPLIT` | Worker var | Unset (off) | `"on"` or CSV alias list for split Ark records; `"on"` rejected on authoritative publisher |
| `DNS_UNIFIED` | Worker var (**private**) | Documented as `staging` cutover flag (`server/deploy/README.md:45`) | Private Worker switch for unified BIP-321 TXT publishing |
| `BIP353_KEY` | Worker secret | Required when `BIP353 !== "off"` | 32-byte base64 AES-256-GCM key sealing descriptors |
| `BIP353_DNS_TOKEN` / `DNS_TOKEN` / `DNS_ZONE_ID` | Worker secrets/vars | Required when `BIP353 !== "off"` | Cloudflare DNS publisher credentials (unused for enrolled authoritative aliases) |
| `BIP353_TTL` / `BIP353_CONFIRMATIONS` / `BIP353_ESPLORA` | Worker vars | `60` / `1` / `mempool.space,blockstream.info` | BIP-353 DNS TTL (`60..300`), confirmation depth (`>=1`), CSV Esplora endpoints |
| `FOUNDERS_CODE` | Worker secret | Always required by `deploy-worker.sh` | Guards Founders registration on `satspath.com` (v1 & v2) |
| `ORIGIN_KEY` | Worker secret + VPS Caddy env | Required for VPS proxy | Authenticates Worker → `daemon-origin.satspath.com` (`X-Origin-Key`) |
| `RELEASE_CHECK_TOKEN` | `daemon-release-check` secret + CI | Optional fallback | Bearer token for probe fallback on `403` + `cf-mitigated: challenge` |
| `WALLET_REVISION` | Worker var (set by CI) | Git commit SHA (40-hex) | Emitted as `x-wallet-revision` by `AliasV2` DO |
| `WALLET_DEPLOY_WORKER` | GitHub `wallet-production` var | Unset | Forces Worker deploy in CI independently of `WALLET_ALIAS_V2`/`BIP353` (activates `/api/aliases/v2/*` routes on the Worker even while the `WALLET_ALIAS_V2` UI stays unset) |

---

## Security Invariants and What Endpoints Do NOT Do

| Area | Verified Guarantee (DOES) | Non-Capability / Explicit Boundary (DOES NOT) |
| --- | --- | --- |
| Key custody | Stores only public destinations, per-alias `nostr-key` (v1), WebAuthn public keys (v2), and AES-256-GCM sealed public descriptors (BIP-353). | **Never** generates, holds, logs, or derives wallet spending keys, seeds, or mnemonics. |
| Hosted invoices | Attests only provider-issued mainnet BOLT11 matching `profileHash`, exact sats, Blink `h === sha256(metadata)`, low-S payee pubkey, and `60..100 s` TTL, re-checking DO state post-I/O. | **Never** signs payer-supplied invoices, active-Ark aliases, BOLT12 offers, non-Blink external addresses, root `satspath.com` calls, or CORS `*`. |
| DNS relay (`/api/aliases/dns`) | Restricts forwarding to 13 exact DS/DNSKEY zones + hosted TXT regex, `<= 256 B`, clean OPT `DO=1`, `redirect: "manual"`, `4 s` timeout. | **Not** an open resolver, does **not** rate-limit inside `dns.mjs`, and does **not** replace client-side DNSSEC validation. |
| Alias v2 | Serializes claims, reverse `cred:` index, single-use 5-min nonces, `signCount`, and audit logs inside one `AliasV2` SQLite DO transaction; enforces v1 precedence. | Does **not** publish DNS records or Nostr profiles, does **not** enable Ark routes in UI, and does **not** approve any Lightning provider other than `blink.sv` or raw new `lnurl`. |
| External Lightning SSRF | Validates public unicast A/AAAA via DoH preflight in Workers (`external.mjs`) and pins socket IPs in Node (`pinned-fetch.mjs`). | In Cloudflare Workers, **cannot** pin the resolved IP address used by the subsequent `fetch()` socket against DNS rebinding. |
| Lightning delegation | Allows general public HTTPS LUD-16 (`externalPayment`) on v1 registration/Founders/transfer and v1 `/.well-known/lnurlp/:name`; restricts **Blink-only** (`@blink.sv`, checking `text/identifier`, pinned callback hosts, unmodified `metadata`) strictly to v2 delegation (`lightning.mjs`), `POST /api/aliases/rails` external Lightning updates, and external Lightning providers on hosted `POST /api/aliases/invoice` attestation (Blink is the only supported **external** Lightning provider for `/api/aliases/invoice`; eligible native Arkade aliases without an external `lightningAddress` are also supported per `hosted-lightning.mjs:81-85,404-447` and `authoritative.mjs:31-41`). Returns `transferAmounts: [{ method: "Ark", available: true }]` when both LN and Ark are active on v1. | Does **not** prove account ownership of the Blink or external address; does **not** answer `?method=ark` or expose `transferAmounts` when `rails.lightning` is `false`. |
| BIP-353 & BOLT12 | Verifies BIP-322 single-key proofs (`wpkh`, `tr` key path, `sh-wpkh` full, `pkh`), enforces `onchain_off`, rotates on Esplora-confirmed payments, withdraws BOLT12 offers `2 h` pre-expiry, and self-validates DNSSEC via WASM. | Does **not** verify non-single-key / Taproot script-path / arbitrary P2SH proofs (`inconclusive`, rejected), does **not** prove BOLT12 node ownership/reachability, and `BIP353=off` does **not** withdraw existing DNS records (only `withdraw` does). |
| Wallet Identity QR (`satspath-id:1:`) | In `owner-preview` builds, enforces strict payer pinning for `bitcoin` + `satspath.com` aliases (`ark`/`onchain` only). | Production builds are **issuance-only** (`MODE !== "owner-preview"`), reject scanned `satspath-id:` QRs, and **never** bind Lightning invoices to `satspath-id:`. |
| Asset proxy & CSP | Strips caller headers/cookies/queries, rejects `.map`, falls back `_wallet` → `_previous/assets/*` → `env.ASSETS`, and locks CSP to bundled `_headers`. | Does **not** trust origin `Set-Cookie`/`Content-Security-Policy` headers, does **not** install `satspath-bridge`, and VPS rollbacks do **not** roll back Worker DO migrations. |
| `daemon-release-check` | Runs only on `403` + `cf-mitigated: challenge` with `timingSafeEqual` Bearer auth and never forwards caller payloads. | Does **not** test public DNS, TLS, WAF/Bot Fight Mode, mutating alias/BIP-353 flows, or HTTP delivery of `wallet-service-worker.mjs`, `manifest.json`, or `.wasm`. |
| `v2-worker.patch` & `transfer.mjs` | Adds `AliasV2`, `AliasBip353`, `ALIAS_V2_LIMIT`, `fetch_redirect_error`, and `?method=ark`. | Wires delegation and shared name reservations. `transfer.mjs` does **not** include `rails/v3` `publicKeys` validation and uses `content-length` + `req.json()` on `transfer()`. |
| `vite-plugin-alias-mock.ts` | Enables localhost development of v2 and BIP-353 flows with real Blink and Esplora calls. | Local dev only (`apply: "serve"`): `LIGHTNING_DELEGATION` defaults **ON**, no WASM DNSSEC, no rate limiting, no v1 ownership checks, and data is lost on restart. |

For wallet identities, POST to the same wallet-access endpoint with operation `devices`. The wallet signs `identity-devices` with a fresh nonce over alias, change and (for enrollment) credential. Changes are list, add (label), view, edit, detach and remove. Credential changes require the id and current version. Enrollment additionally requires a verified `identity-add` ceremony over alias and label. The registry groups by verified Ark wallet and binds each alias scope to its ownership term. Login returns only still-live scopes. Payment authorization checks the signing credential and active per-alias grant on every write.
