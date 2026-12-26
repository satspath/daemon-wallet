# Lightning Address Delegation (LUD-06 / LUD-16)

Related documentation: [Daemon architecture](./daemon-architecture.md) · [Daemon endpoints](./daemon-endpoints.md) · [SatsPath alias payments](./satspath.md)

`name@satspath.com` returns the LNURL-pay object from the receiving wallet the user chose. The invoice and payment go straight to the provider: SatsPath does not receive, custody, or forward funds.

## Flow overview

```mermaid
sequenceDiagram
    participant P as Payer wallet
    participant W as Edge Worker (payAliasV2*)
    participant V1 as v1 AliasRoutes DO
    participant V2 as AliasV2 DO (v2.mjs)
    participant L as lightning.mjs
    participant DNS as DoH preflight / Node IP pin
    participant B as Blink (blink.sv)

    P->>W: GET /.well-known/lnurlp/:name
    W->>V1: Check isProtectedName and slot.get()
    alt v1 alias exists (or read error)
        V1-->>W: v1 wins (falls through to v1 resolver)
        W-->>P: v1 LNURL-pay response
    else v2 passkey alias
        W->>V2: Internal GET /lightning/:alias
        V2-->>W: Primary (+ optional fallback)
        W->>L: Check allowlist (blink.sv only)
        L->>DNS: Workers: external.mjs DoH / Node: pinned-fetch.mjs
        L->>B: GET https://blink.sv/.well-known/lnurlp/:user
        B-->>L: LNURL-pay JSON (max 16 KB, 4 s, no redirects)
        L-->>W: Validated JSON (metadata unmodified, CORS *, no-store)
        W-->>P: Unmodified provider LNURL-pay response
        P->>B: Original callback → BOLT11 invoice → direct payment
    end
```

\* `payAliasV2`, `takenInV2`, and `checkHost` are **not** wired by `server/aliases/v2-worker.patch` alone and require integration in the private `satspath/daemon-wallet-worker` repository.

## Two alias registries

|  | v1 (in production) | v2 (passkey aliases) |
| --- | --- | --- |
| Alias control | Wallet Ark key | Passkey (WebAuthn) |
| Change Lightning destination | **SatsPath → Public keys → Payment rails** | **Edit routes** in the alias panel |
| Blink delegation | Active | Implemented in public repo; requires private-repo wiring |

`truja@satspath.com` and `truja@daemon.satspath.com` are **v1** aliases. v1 always takes precedence: a v2 record can never shadow an existing v1 alias.

## Components

Public modules live in `satspath/daemon-wallet`; the base Worker (`worker.mjs`, `index.mjs`, `routes.mjs`, `publish.mjs`, `wrangler.toml`, `slot`, `isProtectedName`, `providerRequest`) lives in the private `satspath/daemon-wallet-worker` repository.

| Component | File |
| --- | --- |
| Allowlist, primary/fallback selection, LNURL client, LUD-06 response | `server/aliases/lightning.mjs` |
| Blink payRequest validator | `server/aliases/blink.mjs` |
| Workers DoH public-IP preflight (`checkPublic`) | `server/aliases/external.mjs` |
| Alias v2 registry, WebAuthn, audit log, HTTP endpoints | `server/aliases/v2.mjs` |
| Worker edge wrapper, rate limit (`ALIAS_V2_LIMIT`), kill switch | `server/aliases/v2-worker.mjs` |
| Connection-time IP-pinned HTTPS client (Node only) | `server/aliases/pinned-fetch.mjs` |
| Split Ark DNS migration / batch replacer | `server/aliases/replace.mjs`, `server/aliases/authoritative.mjs` |
| Private Worker patch (v2 routes, BIP-353, Arkade Money discovery) | `server/aliases/v2-worker.patch` |
| Local dev mock (`LIGHTNING_DELEGATION` defaults ON) | `plugins/vite-plugin-alias-mock.ts` |
| Live mainnet check (no payment) | `scripts/check-lightning-delegation.mjs` |

Published route shape, signed in full by the passkey:

```json
{ "lightning": { "address": "a@blink.sv", "fallback": "b@blink.sv", "enabled": false } }
```

`fallback` is optional and is queried only if the primary fails **before** answering the payer. `enabled` is stored only when `false`. No data migration is needed because both fields are optional.

## Security

- **Metadata:** returned byte-for-byte (whitespace included), because the invoice `description_hash` commits to those exact bytes. No invoice is modified or signed.
- **SSRF:** the only reachable URL shape is `https://<approved-provider>/.well-known/lnurlp/<user>`. Redirects are rejected (`redirect: 'manual'`, `response.redirected` rejected). Limits: 16,384 bytes and 4,000 ms per destination.
- **DNS rebinding:** in Node (`pinned-fetch.mjs`), DNS answers are validated inside the socket lookup (`ipaddr.js`, global unicast only). Cloudflare Workers cannot pin the socket IP of `fetch()`: there, `external.mjs` (`checkPublic`) performs a DoH preflight for `A` and `AAAA` records via `cloudflare-dns.com` (rejecting non-zero status, `TC`, empty, or mixed/non-public answers), backed by the allowlist, TLS, and absence of private networks.
- **Destination changes:** passkey with user verification (`UP` + `UV`), single-use 5-minute nonce, monotonic `signCount`, and revision check (`stale_revision` → `409`). The UI shows **Now** and **After signing** before prompting for the passkey.
- **Rate limiting:** `ALIAS_V2_LIMIT` (`60` requests / `60` s per Cloudflare location) keyed `<ip>` for `/api/aliases/v2/*` and `pay:<ip>` for `payAliasV2` (`429`).
- **Audit:** writes `audit:<alias>:<8-digit-rev>` before each state change with `before` and `after` routes.
- **Cycle prevention:** no destination may be under `satspath.com`.
- **Ownership:** a responding destination does not prove who owns the account; the UI states this explicitly.
- **Public privacy:** `GET /api/aliases/v2/alias/:alias` omits `credential`, `lightning.fallback`, and `lightning` when `enabled === false`.

To approve another provider, add its domain and a callback-host validator to `PROVIDERS` in `server/aliases/lightning.mjs`, and update `LIGHTNING_PROVIDERS` in `src/lib/externalAlias.ts` (a test asserts both stay in sync).

## Deployment

The Cloudflare Worker source is private (`satspath/daemon-wallet-worker`) and is not in this repository; the manual wiring steps below have **not** been tested inside that private repository here. The baseline is the passkey aliases v2 integration described in [satspath.md](satspath.md#passkey-aliases-v2): `v2-worker.patch`, the `AliasV2` Durable Object, `ALIAS_V2_LIMIT`, and `FOUNDERS_CODE`. `server/deploy/deploy-worker.sh` copies `v2.mjs`, `v2-worker.mjs`, `lightning.mjs`, and `bip353-bundle/{bip353-worker.mjs,dnssec-sdk.mjs,bip353-sdk}`; it does **not** copy `blink.mjs` (or `external.mjs`), which must already exist in the private Worker.

**Important `v2-worker.patch` gap:** applying `server/aliases/v2-worker.patch` alone registers `/api/aliases/v2/` (`handleAliasV2(request, env, { slot, isProtectedName })`) and `/api/aliases/v2/bip353/`, but does **not** wire `payAliasV2`, `takenInV2`, or `checkHost` (or `fetchImpl`). With only the patch applied, v2 Lightning delegation stays disabled: new Lightning destinations are rejected and v2 payments are not resolved.

To wire delegation in the private Worker:

1. Copy `external.mjs` if the Worker copy does not export `checkPublic`, and define the dependencies in `worker.mjs`:

   ```js
   import { handleAliasV2, payAliasV2, takenInV2 } from './v2-worker.mjs'
   import { checkPublic } from './external.mjs'
   import { providerRequest } from './routes.mjs'
   const aliasV2 = { slot, isProtectedName, checkHost: (host) => checkPublic(host, providerRequest, fetch) }
   ```

2. Pass `aliasV2` to `handleAliasV2(request, env, aliasV2)`.
3. Immediately before the existing `lnurlp` handler, for both domains:

   ```js
   const paid = await payAliasV2(request, env, aliasV2)
   if (paid) return paid
   ```

4. Confirm that `slot(env, name, domain).get()` and `isProtectedName` cover **every** name that v1 serves or reserves, including legacy daemon instances.
5. In every v1 registration/transfer handler (`/api/aliases/register`, `/api/aliases/founders`, and transfers), return `409` if `await takenInV2(env, name, domain)` before reserving. **Without this step, a later v1 registration could hijack payments to a v2 alias.**
6. Add the Worker variable `LIGHTNING_DELEGATION = "off"`.
7. Deploy with the flag `off` and run Worker tests. Nothing should change.
8. Set `LIGHTNING_DELEGATION = "on"`, register a test alias, and verify:

   ```bash
   node scripts/check-lightning-delegation.mjs target@blink.sv test@daemon.satspath.com --invoice
   ```

**Local dev mock difference:** in `plugins/vite-plugin-alias-mock.ts` (`apply: 'serve'`), `LIGHTNING_DELEGATION` defaults **ON** (`!== 'off'`), uses real mainnet `pinnedFetch`, supports `/.well-known/lnurlp/:name?domain=<domain>`, and skips rate limiting and v1 `slot` checks. In the Cloudflare Worker, delegation is **OFF** unless `LIGHTNING_DELEGATION === 'on'` **and** `checkHost` is provided.

## Separate Arkade DNS record (Phoenix compatibility)

Phoenix checks `<name>.user._bitcoin-payment.<domain>` first when an alias is typed by hand. If a TXT record exists there without a BOLT12 offer (`lno=`), Phoenix stops with an invalid-offer error (`Bip353InvalidOffer`) and does not try LNURL. Legacy v1 aliases publish Arkade, a disabled rail marker, or a profile hash commitment at that name — all three fail in Phoenix.

The split layout moves Arkade records into the consolidated `ark.satspath.com` zone, leaving the standard name free for LNURL fallback (or owner BIP-353):

```mermaid
flowchart LR
    P["Phoenix (typed alias)"] --> STD["name.user._bitcoin-payment.domain"]
    STD -->|"No TXT record"| LN["LNURL (/.well-known/lnurlp/:name)"]
    STD -->|"Legacy Ark TXT (no lno=)"| ERR["Bip353InvalidOffer (stops)"]

    SW["SatsPath wallet"] --> STD
    SW -->|"Fallback if standard missing"| ARK_F["name.user._bitcoin-payment.ark.satspath.com (Founders)"]
    SW -->|"Fallback if standard missing"| ARK_D["name.user._bitcoin-payment.daemon.ark.satspath.com (Daemon)"]
    SW -->|"Legacy read fallback only"| ARK_L["name.user._bitcoin-payment.ark.daemon.satspath.com"]
    SW -->|"On-chain companion"| BTC["name.user._bitcoin-payment.btc.domain"]
```

- **Five-zone consolidated layout (`server/aliases/authoritative.mjs` `railFqdn` and `server/aliases/authority.py`):** the authoritative zones are `user._bitcoin-payment.satspath.com`, `user._bitcoin-payment.btc.satspath.com`, `user._bitcoin-payment.daemon.satspath.com`, `user._bitcoin-payment.btc.daemon.satspath.com`, and `ark.satspath.com`. Split Ark records use `ark.satspath.com` for Founders (`satspath.com`) and `daemon.ark.satspath.com` for Daemon (`daemon.satspath.com`).
- **Legacy `ark.daemon.satspath.com` read fallback:** allowed for reading and Cloudflare migration in `server/aliases/dns.mjs`, `src/lib/aliasDnsTransport.ts`, `server/aliases/replace.mjs`, Ark payment fallback (`src/lib/satspath.ts`), display lookup (`src/lib/satspathProfile.ts`), and `validateSatspathBinding`. It is **never written** by `authoritative.mjs` or `authority.py`.
- **Wallet:** queries the standard name first and falls back to the split Ark name with the same DNSSEC, operator, and address proofs (managed `satspath.com` and `daemon.satspath.com` aliases only).
- **Server (`server/aliases/replace.mjs`):** in Cloudflare mode, deletes and creates the TXT record in a single batch (TTL `300`); if it sees an unrelated, duplicate, or missing record (or an owner's BIP-353 record when reverting), it refuses to write.
- **Switch (`ARK_DNS_SPLIT`):** unset or other values (including `'off'` and `'true'`) disable splitting. Accepts a comma-separated list of exact aliases (e.g., `truja@daemon.satspath.com`) or `'on'` for all. **In authoritative mode (`DNS_PUBLISHER=authoritative`), `ARK_DNS_SPLIT === 'on'` throws `'unavailable'`** — only explicitly inventoried `split_aliases` / `split_hosts` / `splitDns` names may use a separate Ark zone.

Rollout order:

1. Deploy the wallet and `dns.mjs` so the DNS relay accepts `ark.satspath.com`, `daemon.ark.satspath.com`, and legacy `ark.daemon.satspath.com` before moving any record.
2. Wait for open wallets to refresh; older builds will not find moved Arkade records.

In **Cloudflare DNS mode** (default, when `DNS_PUBLISHER` is unset or `cloudflare`):

3. Copy `replace.mjs` into the private Worker. Audit everything in the private repo that reads or publishes the standard name (especially `publish.mjs` with `mustExist`, new registrations, and retries), and call `replaceDns(env, row, row, dns)` after registration.
4. Enable `ARK_DNS_SPLIT` for a single alias and run `replaceDns(env, row, row, dns)` inside its Durable Object with no other pending operation (idempotent).
5. Wait 5 minutes (TTL `300`). Confirm Phoenix accepts the typed alias and another SatsPath wallet can still pay it over Arkade before widening the list or switching to `on`.

In **`DNS_PUBLISHER=authoritative` mode**, steps 3–5 do **not** migrate an alias: `replaceDns` delegates to `replaceHosted` (`server/aliases/replace.mjs`, `server/aliases/authoritative.mjs`), which passes `mustExist: true` to `publishHosted` (`server/aliases/authoritative.mjs:130,236`), raising `Conflict` if the split record does not already exist (`server/aliases/authority.py:410-411`), and `check_standard` (`server/aliases/authority.py:252-254`) raises `Conflict` if a legacy `bitcoin:?ark=…` record still occupies `<name>.user._bitcoin-payment.<domain>`. Therefore, **authoritative split updates are blocked for any alias that still has a legacy Ark record at the standard name or lacks a pre-populated split record in `ark.satspath.com`**: migrate those aliases to split records **before** authoritative cutover (in Cloudflare mode via steps 3–5, confirming the split record exists and the standard name no longer holds `bitcoin:?ark=…`), populate the authoritative zones from that migrated inventory via the [5-zone cutover sequence](../server/deploy/README.md#private-dns-5-zone-cutover-sequence) and [rehearsal checks](../scripts/dnssec-lab/README.md#five-zone-rehearsal-and-rollback), and verify both primary and secondary authoritative servers serve the split record before enabling `DNS_PUBLISHER=authoritative`.

Rollback (Cloudflare DNS mode): check the standard name `<name>.user._bitcoin-payment.<domain>` **first** and keep `ARK_DNS_SPLIT` active until any owner-published BIP-353 record is cleared via **owner-authorized BIP-353 withdrawal** — do **not** merely delete the standard-name TXT record manually. Follow [`docs/bip353.md#rollback`](bip353.md#rollback) (single-alias withdrawal: the owner turns off on-chain receiving and removes any BOLT12 offer, and the operator confirms both are withdrawn) before removing the alias from `ARK_DNS_SPLIT` and re-running step 4 to restore the standard name. Manually removing DNS without clearing `AliasBip353` state allows the next BIP-353 alarm to restore the owner record or treat the restored Ark record as foreign DNS (`dns_busy`). Turning off `ARK_DNS_SPLIT` while an owner BIP-353 record remains causes `replaceDns` to reject rollback with `ambiguous DNS` (`server/aliases/replace.mjs`), and can cause subsequent DNS updates for that alias to fail too. Keep the updated `replace.mjs` deployed until rollback completes because the older version does not recognize the split Ark names.

Limits: third-party wallets reading Arkade from the standard BIP-353 name will no longer find it. `v2` passkey aliases do not publish Arkade TXT records.

## Arkade Money discovery

The `routes.mjs` hunk in `server/aliases/v2-worker.patch` adds Arkade Money discovery to v1 `/.well-known/lnurlp/:name`:

- `arkRequest` checks for the **exact** query string `?method=ark` (`new URL(request.url).search === "?method=ark"`). Extra or duplicate parameters fail.
- **`if (!rails.lightning) return unavailable()` runs before `if (arkRequest)`.** Disabling the Lightning rail therefore blocks `?method=ark` as well (returns LUD-06 `ERROR`), even when `rails.ark` is `true`.
- When `rails.lightning` is `true`:
  - `GET /.well-known/lnurlp/:name?method=ark` returns `{ "address": "ark1…" }` if `rails.ark` is `true`, otherwise LUD-06 `ERROR` (without calling the delegated Lightning callback).
  - Standard `GET /.well-known/lnurlp/:name` returns the provider payload and sets `transferAmounts: [{ "method": "Ark", "available": true }]` when `rails.ark` is `true` (omitted when `rails.ark` is `false`), including when Lightning is delegated.
- Client consumer (`src/screens/Wallet/Send/Form.tsx`): checks `transferAmounts` for `method === 'Ark' && available` to set `lnUrlArkMethodAvailable` and omit Lightning-only `paymentOptions` when computing `lnurlPayableRanges`.

To verify a deployment, compare the returned `address` against the alias's signed Ark TXT record, and confirm that disabling Ark removes `transferAmounts` and makes `?method=ark` return `ERROR`.

## Shutdown and rollback

- **Immediate:** set `LIGHTNING_DELEGATION = "off"`. Payments fall back to the existing v1 Worker path and v2 aliases stop resolving Lightning; other v2 routes remain editable and data is preserved.
- **Full:** `wrangler rollback` to the previous Worker version. Do **not** delete the `AliasV2` Durable Object class — that erases registered v2 aliases.
- **Single alias:** the owner turns off **Receive over Lightning** or signs a new destination.

A wallet that already fetched an earlier callback may still complete that payment.

## First mainnet transfer

Run manually by a person from a wallet separate from the receiver:

1. For an already-delegated pilot alias (e.g. `truja@daemon.satspath.com` → `trujasx@blink.sv`), send 1–100 sats.
2. For `truja@satspath.com`, update the destination on <https://daemon.satspath.com> using the wallet that registered the alias: save `trujasx@blink.sv` under **Lightning from another wallet**, open **Payment rails**, choose `truja@satspath.com`, keep Lightning enabled, select that address, and publish.
3. Confirm both endpoints match:

   ```bash
   node scripts/check-lightning-delegation.mjs trujasx@blink.sv truja@satspath.com --invoice
   ```

4. Send 1–100 sats and confirm arrival in Blink.

## Tests

```bash
node --test server/aliases/*.test.mjs
pnpm test:unit
```

The optional end-to-end flow uses a virtual passkey against real Blink addresses without sending funds:

```bash
LIVE_LIGHTNING=one@blink.sv LIVE_LIGHTNING_ALT=two@blink.sv pnpm exec playwright test alias-lightning
```

## What it does and does not do

**What it does:**

- Delegates `/.well-known/lnurlp/:name` for Blink v2 passkey aliases (with optional fallback) and returns unmodified, validated provider JSON with `no-store` and CORS `*`.
- Enforces v1 precedence over v2 and serializes passkey mutations, nonces, and audit logs inside `AliasV2`.
- Supports Arkade Money discovery (`transferAmounts` and `?method=ark`) on v1 `/.well-known/lnurlp/:name` when both Lightning and Ark rails are enabled.

**What it does not do:**

- Does **not** allow any v2 provider other than `blink.sv` (`PROVIDERS` in `lightning.mjs` and `LIGHTNING_PROVIDERS` in `src/lib/externalAlias.ts`). A fallback cannot cover a Blink outage.
- Does **not** accept raw `lnurl` strings on new or added v2 Lightning routes (`provider_not_allowed`).
- Does **not** pin the socket IP inside Cloudflare Workers (`external.mjs` performs DoH preflight only; only Node's `pinned-fetch.mjs` pins during DNS lookup).
- Does **not** prove ownership of the Blink account.
- Does **not** custody, receive, or forward funds (payments settle directly between payer and Blink).
- Does **not** wire `payAliasV2`, `takenInV2`, or `checkHost` in `server/aliases/v2-worker.patch` alone (requires private Worker repo integration).
- Does **not** serve `?method=ark` when `rails.lightning` is `false` (returns LUD-06 `ERROR`).
- Does **not** enable Ark routes in the v2 UI (`RoutesForm.tsx` / `Create.tsx` keep Ark disabled even though `validateRoutes` accepts `ark` syntax).
- Does **not** publish DNS or Nostr profiles on v2 alias registration or update.

## Limitations

- Because Blink is the only approved v2 provider, a backup Blink address does not protect against a Blink outage.
- Provider `metadata` names the Blink account. Payers see it, and wallets that require metadata to match the typed alias will reject the payment; metadata is intentionally left unmodified.
- **Phoenix rejects typed v1 aliases** until the split Arkade DNS record is enabled (see [above](#separate-arkade-dns-record-phoenix-compatibility)). The alias LNURL QR bypasses that DNS check.
- Multi-wallet external interoperability testing and full mainnet transfer evidence remain pending.
- Blink and whoever controls the Blink account hold custody of funds received there.
