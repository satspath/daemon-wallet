# Daemon Wallet

Daemon Wallet is a **fork of [Arkade Wallet](https://github.com/arkade-os/wallet)**, the self-custodial Bitcoin wallet available at [arkade.money](https://arkade.money/). This fork adds SatsPath alias payments to **Send**.

Thank you to **Ark Labs** and the [Arkade Wallet contributors](https://github.com/arkade-os/wallet/graphs/contributors) for building the original wallet and sharing its source code under the [MIT License](./LICENSE).

> **Status:** Development fork with a [Bitcoin mainnet pilot](https://daemon.satspath.com). Anyone can claim an available daemon alias. Root aliases require the founders code.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/daemon-architecture.md](./docs/daemon-architecture.md) | Visual architecture, three-worker disambiguation, Mermaid flow diagrams, and Does vs. Does NOT matrix |
| [docs/daemon-endpoints.md](./docs/daemon-endpoints.md) | Cloudflare Worker endpoint, auth, rate-limit, payload, Durable Object, and edge-routing reference |
| [docs/daemon-wallet-architecture.mmd](./docs/daemon-wallet-architecture.mmd) | Standalone editable English Mermaid architecture diagram |
| [docs/satspath.md](./docs/satspath.md) | SatsPath alias payments, trust model, wallet identity QR, rails, claims, and protocol details |
| [docs/bip353.md](./docs/bip353.md) | BIP-353 / BIP-321 owner authority, descriptors, proof-of-control, polling, and authoritative DNS |
| [docs/lightning-delegation.md](./docs/lightning-delegation.md) | Passkey v2 Lightning Address delegation, split Arkade DNS for Phoenix, and Arkade Money discovery |
| [docs/hosted-alias-e2e.md](./docs/hosted-alias-e2e.md) | Playwright hosted-alias browser test suite against the sibling Worker |
| [server/deploy/README.md](./server/deploy/README.md) | Production deployment, release verification, automatic Worker release, and 5-zone DNS cutover |

Before creating or restoring a wallet, choose English, Español or Português in the top right of the welcome screen. The app saves the language on this device. You can change it later in Settings.

## Wallet identity QR (Receive)

On Bitcoin mainnet, open **Receive → Other formats → Wallet identity QR**, select your verified hosted alias and choose **Verify and show identity QR** if prepared automatically, or **Sign identity QR** for manual issuance. The 15 eligible existing names are signed locally when the unlocked wallet verifies its names. Only the holder can choose to share the QR. Your wallet checks the public destinations against its current addresses and signs a code that expires in 90 days. Share it privately. This release only issues codes. Scanning an identity code cannot start a payment or save a contact. Existing payment QRs, Lightning routes and DNSSEC and Nostr checks remain active. See the [staged rollout](./docs/satspath.md#wallet-identity-qr).

## SatsPath alias lookup (Send)

Choose **Send → Pay with SatsPath**, enter an alias and amount, and let the wallet compare eligible verified routes with real wallet quotes. No manual payment-method or public-key entry is needed in **Send**.

- **DNSSEC and Nostr are both required.** Compare the public identity with the recipient on first use. Signing saves the identity for this network and alias in this browser. A different key, unavailable proof, stale profile or destination mismatch blocks payment. Hosted Lightning addresses open the same review.
- **Lowest-fee selection** checks **On-chain Bitcoin**, **Lightning**, and **Arkade** concurrently via the SatsPath SDK and picks the lowest verified fee.
- **DNSSEC profile commitment** discovers identity and Lightning receiver keys from a signed well-known profile only when a DNSSEC `sp-profile-hash` record commits to it.
- **Lightning invoice consent** requires explicit consent before requesting a BOLT11 invoice, and carries that exact quote through confirmation.
- **Arkade** verifies a direct DNSSEC address against the active HTTPS operator and its signer key on Bitcoin mainnet (`ark1`) and supported test networks (`tark1`). Direct Arkade payments are unaffected.

Review the verified route, destination, amount, fees, and expiry before signing. See the [network matrix and verification steps](./docs/satspath.md).

The wallet bundles the pinned [SatsPath SDK](https://github.com/satspath/satspath-sdk) as `@satspath/wasm`. See [Refreshing the dependency](#refreshing-satspathwasm).

## SatsPath alias claim and local public keys

Open **SatsPath** on the dashboard to manage an alias or save public keys. The dashboard shows the active wallet’s verified pilot alias. Public keys stay inside the panel.

- **Claim** uses a same-origin JSON request to `POST /api/aliases/register` on the hosted wallet with no redirects. The wallet previews local or insecure origins and blocks submission there. Other HTTPS hosts keep the original name-only registration contract.
- **Mainnet pilot** at [daemon.satspath.com](https://daemon.satspath.com) links the Arkade and on-chain Bitcoin addresses in Receive. Both pilot domains require an active Lightning receiver alongside Arkade and Bitcoin. If needed, enable Lightning with Arkade in the claim sheet before reviewing all three routes. Review the public association before confirming. Public registration requires no access code. Never enter a wallet password or recovery phrase. The wallet rechecks the destinations and requires an exact publication receipt. The claim moves no funds.
- **Founders · @satspath.com** opens the root-domain claim on the mainnet pilot. Review the full name and destinations, then enter the shared founders code in the password field. This uses a separate same-origin endpoint. Anyone who knows the code can register an available name.
- **Nostr publication** is automatic after confirmation on either pilot domain. The service holds a distinct profile signing key per alias, publishes public metadata and a signed SatsPath profile, and renews it while the wallet is closed. Relays can retain copies. Use **Public keys → Verify via Nostr** to check the result.
- **Receive** shows a copyable alias after both DNSSEC proofs verify the active Arkade address. A matching Lightning callback lets people pay the same `@daemon.satspath.com` or `@satspath.com` address from a Lightning Address wallet. Arkade issues the invoice. The public directory lists aliases and SHA-256 hashes of Arkade destinations. Anyone with a candidate address can compare its hash.
- **Activity** saves the alias locally for new SatsPath transfers alongside the actual destination. For outgoing payments without a saved name, recent activity, history and receipts show all currently verified aliases of the stored Arkade destination. These labels do not establish which alias the sender used.
- **Verify via Nostr** in Public keys checks a signed SatsPath profile through a trusted public key or a NIP-05 lookup. This optional check does not publish a profile or authorize a payment. See [SatsPath](./docs/satspath.md) for the verification rules.
- **Keys** works independently, including in local preview, for storing a SatsPath identity key plus optional Lightning receiver and Arkade operator keys. Entries must be 33-byte compressed secp256k1 public keys (`02`/`03`, 66 hex characters) validated with `@noble/curves/secp256k1.js`. Never enter private keys, `nsec` values, or recovery phrases. Keys stay in `localStorage` scoped to the current wallet, network and selected hosted alias when present, clear on wallet reset, are never sent to `/api/aliases/claim`, `/api/aliases/register`, or `/api/aliases/founders`, and are not autofilled or automatically trusted for payments. Alias-specific entries add local verification checks to Receive. See [the hosted key checks](docs/satspath.md#claim-and-receive-on-the-mainnet-pilot) before saving a Lightning key.

## Upstream Attribution & License

Daemon Wallet retains the original [MIT License](./LICENSE) and copyright notice (`Copyright (c) 2025 Ark Labs`).

Arkade Wallet is a self-custodial Bitcoin wallet delivered as a lightweight Progressive Web App built around the open-source ARK protocol and [arkd](https://github.com/arkade-os/arkd), enabling Virtual Transaction Outputs (VTXOs) for instant off-chain pre-confirmations and batched, fee-efficient on-chain settlement.

## Refreshing `@satspath/wasm`

The `@satspath/wasm` dependency is vendored as a local tarball (`vendor/satspath-wasm.tgz`) with provenance metadata (`vendor/satspath-wasm.provenance.json`) recording the `github.com/satspath/satspath-sdk` commit, package version, SHA-256 checksum, and SRI integrity hash.

The [incremental Git bundle](./vendor/satspath-sdk.bundle) includes the changes since SDK commit `c17b82e`, including browser DNSSEC, Nostr event expiry checks and cancellation of rejected NIP-05 responses. To recover the exact source in a separate checkout, run these commands from the wallet repository.

```bash
git clone https://github.com/satspath/satspath-sdk.git ../satspath-sdk-rebuild
git -C ../satspath-sdk-rebuild bundle verify "$PWD/vendor/satspath-sdk.bundle"
git -C ../satspath-sdk-rebuild fetch "$PWD/vendor/satspath-sdk.bundle" HEAD
git -C ../satspath-sdk-rebuild checkout --detach bb050e2304f2d935cd01a0930e051ef2e50cfa12
```

Use a clean SDK checkout for the following steps.

1. Build the WASM package inside the clean `satspath/satspath-sdk` checkout:

   ```bash
   node crates/satspath-wasm/scripts/build-package.mjs pkg/release
   ```

2. From this repository root, run the vendor refresh script with the SDK checkout root:

   ```bash
   node scripts/vendor-satspath.mjs <path-to-satspath-sdk-checkout>
   ```

The script verifies the SDK checkout is clean (ignoring only untracked output under `pkg/release/`) and points at `github.com/satspath/satspath-sdk`, validates `@satspath/wasm` metadata and required files without executing package lifecycle scripts, packs the staged package with `gitHead` set to the SDK commit, writes `vendor/satspath-wasm.tgz` and `vendor/satspath-wasm.provenance.json`, updates `@satspath/wasm` to `file:vendor/satspath-wasm.tgz` via `pnpm --ignore-scripts`, and verifies the updated `pnpm-lock.yaml` integrity hash.

If other dependencies in your workspace require lifecycle build scripts (for example after a fresh install), run `pnpm install` separately.

## Upstream Screenshots

<!-- Using a table for more consistent layout -->
<table>
  <tr>
    <td width="50%" align="center">
      <img src="./mockup/new-wallet.png" alt="New Wallet" width="250">
    </td>
    <td width="50%" align="center">
      <img src="./mockup/home-arkade-wallet.png" alt="Home Screen" width="250">
    </td>
  </tr>
</table>

## Arkade Lightning address (`@arkade.money`)

On explicit Bitcoin mainnet (`bitcoin`) without a custom `VITE_LNURL_SERVER`, **Settings → Advanced → Lightning address** and **Receive** offer an optional opt-in for Arkade's Lightning address service (`@arkade.money` at `https://lnurl.arkade.sh`). It starts off by default, and the wallet contacts the service only after you turn it on.

Your choice stays local to this device and wallet public key, separate from Nostr backups, and clears on wallet reset. Enabling shares your receive addresses and a service authentication token while your seed stays on this device. Turning it off stops future use on this wallet, and the provider keeps existing records.

An explicitly configured `VITE_LNURL_SERVER` (with optional `VITE_LNURL_DOMAIN`) always takes precedence over the public option.

## Operator outages

A wallet that has previously loaded on this browser can unlock and show its last synced balance and activity during a temporary Arkade operator outage. Settings and local backup controls remain accessible. The wallet checks for reconnection and resumes operator-dependent actions when the service returns. First-time setup requires a reachable operator.

## Recovering an asset mint

Minting with a new control asset requires two separate issuances. The wallet saves a local recovery record before
submitting each one and imports the control asset as soon as its issuance is known. If the control asset is not yet
spendable, the wait ends after 60 seconds; return to the mint screen and resume the original mint without issuing
another control asset. This flow requires Web Locks support and a secure browser context.

If an issuance's outcome is unknown (for example, the browser closed while submitting it), the wallet cannot
determine safely whether retrying would create a duplicate. Check wallet activity and contact support before
discarding the recovery record. Discarding it or clearing browser storage can make a later mint incur another fee.
Recovery records are stored in this browser, not in the Nostr backup; use the same wallet and operator to resume.

## Environment Variables

| Variable                      | Description                                                         | Example Value                                                                        |
| ----------------------------- | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `VITE_OPERATOR_URL`           | Override the default operator URL (`VITE_ARK_SERVER` still works)   | `VITE_OPERATOR_URL=http://localhost:7070`                                            |
| `VITE_APP_VERSION`            | App version string shown in support diagnostics                     | `VITE_APP_VERSION=1.2.3`                                                             |
| `VITE_CHATWOOT_WEBSITE_TOKEN` | ChatWoot website token for customer support integration             | `VITE_CHATWOOT_WEBSITE_TOKEN=your-token`                                             |
| `VITE_CHATWOOT_BASE_URL`      | ChatWoot server base URL for customer support integration           | `VITE_CHATWOOT_BASE_URL=https://app.chatwoot.com`                                    |
| `VITE_EXECUTOR_ENABLED`       | Set to `false` to turn the Executor off (no in-app setting)         | `VITE_EXECUTOR_ENABLED=false`                                                        |
| `VITE_EXECUTOR_URL`           | Override the network's Executor, which boards and renews offline    | `VITE_EXECUTOR_URL=http://localhost:7280`                                            |
| `VITE_EXECUTOR_RENEWAL_WINDOW`| Regtest only: the Executor's renewal window in seconds              | `VITE_EXECUTOR_RENEWAL_WINDOW=85800`                                                 |
| `VITE_MAX_PERCENTAGE`         | Override the max fee percentage (default 10)                        | `VITE_MAX_PERCENTAGE=5`                                                              |
| `VITE_NOSTR_RELAY_URL`        | Override the default Nostr relay URLs for backup                    | `VITE_NOSTR_RELAY_URL=wss://relay.example.com`                                       |
| `VITE_SENTRY_DSN`             | Enable Sentry error tracking (only in production, not on localhost) | `VITE_SENTRY_DSN=your-sentry-dsn`                                                    |
| `VITE_UTXO_MAX_AMOUNT`        | Override the server's utxoMaxAmount                                 | `VITE_UTXO_MAX_AMOUNT=-1`                                                            |
| `VITE_UTXO_MIN_AMOUNT`        | Override the server's utxoMinAmount                                 | `VITE_UTXO_MIN_AMOUNT=330`                                                           |
| `VITE_VERIFIED_ASSETS_URL`    | URL to fetch the verified assets list                               | `VITE_VERIFIED_ASSETS_URL=https://arklabshq.github.io/asset-registry/mutinynet.json` |
| `VITE_VTXO_MAX_AMOUNT`        | Override the server's vtxoMaxAmount                                 | `VITE_VTXO_MAX_AMOUNT=-1`                                                            |
| `VITE_VTXO_MIN_AMOUNT`        | Override the server's vtxoMinAmount                                 | `VITE_VTXO_MIN_AMOUNT=330`                                                           |
| `CI`                          | Set to `true` for Continuous Integration environments               | `CI=true`                                                                            |
| `GENERATE_SOURCEMAP`          | Disable source map generation during build                          | `GENERATE_SOURCEMAP=false`                                                           |

## Docker

No Daemon Wallet Docker image is automatically published from this fork; `.github/workflows/docker-publish.yml` is restricted to manual `workflow_dispatch` runs.

### Upstream image (Arkade Wallet)

The upstream Arkade Wallet image is published on GitHub Container Registry:

```bash
docker pull ghcr.io/arkade-os/wallet:latest
docker run -p 8080:80 ghcr.io/arkade-os/wallet:latest
```

Open [http://localhost:8080](http://localhost:8080) to view the wallet.

### Runtime configuration

Environment variables can be passed at runtime to configure the wallet without rebuilding the image:

```bash
docker run -p 8080:80 \
  -e VITE_OPERATOR_URL=https://arkade.computer \
  ghcr.io/arkade-os/wallet:latest
```

See the [Environment Variables](#environment-variables) table for all supported variables.

### Build locally

Ensure `vendor/satspath-wasm.tgz` is present first (see [Refreshing `@satspath/wasm`](#refreshing-satspathwasm)); the `Dockerfile` copies it before `pnpm install --frozen-lockfile`.

```bash
docker build -t daemon-wallet .

# With build-time configuration
docker build \
  --build-arg VITE_OPERATOR_URL=https://arkade.computer \
  -t daemon-wallet .
```

## Content Security Policy

The policy is served by nginx (`nginx-security-headers.conf`) for Docker and by `public/_headers` for Cloudflare
Pages. Both are static, so:

- Setting `VITE_CHATWOOT_BASE_URL` to a host other than `https://app.chatwoot.com` requires adding that origin to
  `script-src` in the file your deployment uses.
- The inline theme bootstrap in `index.html` is allowed by hash. `pnpm csp:check` (run on pre-commit and before
  `pnpm build`) verifies it; `pnpm csp:fix` updates it after editing that block.
- `public/_headers` allows `https://static.cloudflareinsights.com` because Cloudflare Web Analytics injects its
  beacon into HTML responses at the edge, so the script is not in the build. Beware of Cloudflare features that
  inject _inline_ script — Rocket Loader, Email Obfuscation — which the hash-only `script-src` blocks and
  `pnpm csp:check` cannot catch, since it only sees the built `index.html`.

## Getting Started

### Prerequisites

- Node.js v24.22.1 (see `.nvmrc`)
- PNPM >=8

### Installation

Install dependencies

```bash
pnpm install
```

## Development

### `pnpm run start`

Runs the app in the development mode.\
Open [http://localhost:3002](http://localhost:3002) to view it in the browser.

The page will reload if you make edits.\
You will also see any lint errors in the console.

### `pnpm run build`

Builds the app for production to the `dist` folder.\
The initial download includes onboarding, unlock, home, local history and payment receipts. Secondary screens load on first use. Deploy all of `dist/assets/` together and keep the previous release's hashed assets available for open tabs. React and Arkade dependencies have separate content hashes so browsers can reuse them across UI changes.

### `pnpm run regtest:start`

Starts the regtest environment and sets up the arkd instance.\
Requires Docker and Node.js v20.19+ or v22.12+. The stack is driven by the in-house
`arkade-regtest` Node CLI (`regtest/regtest.mjs`) — no Nigiri required.

Use `pnpm run regtest:stop` to stop it and `pnpm run regtest:clean` to tear it down.

### Funding your local wallet

To interact with Ark features, you need Regtest coins.

1. Copy your address from the wallet's **Receive** screen (ensure it starts with bcrt1 for Regtest).
2. Run the faucet command (the `--confirm` flag mines a block so the deposit confirms):

```bash
node regtest/regtest.mjs faucet <bcrt-address> <btc> --confirm
```

### e2e tests

> note: e2e tests require a regtest environment to be running.
> `pnpm run regtest:start` to start and setup the regtest environment.
> `pnpm run regtest:setup` verifies that arkd and the Nostr relay are reachable.

> note: e2e tests use playwright for ui testing, you may need to run
> `pnpm exec playwright install` once to download new browsers.

Run the tests with:

```bash
pnpm run test:e2e
```

Run the tests in interactive mode with:

```bash
pnpm run test:e2e --ui
```

Access the playwright code generator tool with:

```bash
pnpm run test:codegen
```

On CI the suite runs as four parallel jobs: two browser projects (`Mobile Chrome`,
`Google Chrome`) times two file groups defined in `.github/workflows/playwright.yml`:

- `assets-send`: `asset.test.ts`, `send.test.ts`
- `core`: every other file in `src/test/e2e/`

The groups list files explicitly, so **a new test file must be added to one of them**,
otherwise it will never run on CI.

## App links

Another site can open the wallet with a query string. The wallet asks before it shares an address or sends funds, then returns to `callback` by navigating there. Build the link with `URLSearchParams` — a BIP21 and a callback are both URLs, and raw `&` / `?` will be parsed as the wallet's own query.

Connect (the address a user would copy from Receive, plus the x-only public key):

```
https://arkade.money/?action=connect&callback=https%3A%2F%2Farkade.trade%2Fconnect
```

Approval opens `callback?address=<ark address>&pubkey=<64 hex chars>`. Decline opens `callback?error=denied`.

Pay (the existing send screen, prefilled — nothing is broadcast until the user signs):

```
https://arkade.money/?action=send&request=<percent-encoded BIP21>&callback=https%3A%2F%2Farkade.trade%2Fvault
```

Success opens `callback?status=sent&txid=<txid>` when there is a txid. `sent` reports that the payment was committed; for swaps, `txid` is the funding transaction. An onchain swap keeps the wallet open and defers this callback until its payout claim is broadcast. Backing out opens `callback?error=denied`. `callback` is optional on send.

Error codes in `callback?error=<code>`: `denied` (the user declined or backed out) and `invalid` (the request was malformed, such as a bad action, address, or BIP21; sent only when the request still carried a valid `callback`).

`callback` must be `https`, or `http` on `localhost`, `127.0.0.1`, or `[::1]`. The whole query must stay under 6000 characters. The wallet appends its params; it does not fill a template, and it will not leave a pre-set `address` in place on decline.

An installed wallet on Chrome or Edge also handles the `web+arkade` protocol (`public/manifest.json` sends it to the hash). The actions are the same:

```
web+arkade://connect?callback=https%3A%2F%2Farkade.trade%2Fconnect
web+arkade://send?request=<percent-encoded BIP21>&callback=https%3A%2F%2Farkade.trade%2Fvault
```

The browser asks once before it lets the installed app own that protocol. Safari has no manifest protocol handler, so an iOS app uses the https link, which opens in the browser. That page shows **Open in App**: Chrome and Edge launch `web+arkade://` in the installed app, and Safari explains that it cannot switch there, so the request stays on this page. Ark notes keep using `web+arkade://` and are not treated as connect or send.

## Solver priority

Settings > Solvers has a compact Priority view with one row per give/receive direction. Open a direction to set its order in a sheet; the Cards view manages built-in and pasted cards, with add/edit forms in separate sheets. Manual priority is the default; move buttons adjust its saved order. Most used counts successful swaps from this wallet's persisted history and falls back to saved priority when that history cannot be read. Cost order estimates the requested trade amount from advertised fees and price feeds when quoting; Settings does not quote a reference amount.

Switch off a card to pause it across all directions, or switch off a solver in a direction sheet to pause only that route. Cards and saved priorities stay intact, and card-wide pauses preserve each direction's choices. A card's declared key also pauses its registry mirrors; cards without a key remain scoped to their local source. Pauses exclude new quote preparation, including cost-feed requests, while issued quotes and active swaps retain their selected solver.

Choose Prefer first in a direction sheet to try one enabled solver before the others. Sort the rest by Most used or Lowest estimated cost; a failed preferred solver still falls back to those candidates. No preference restores normal sorting. A missing or paused preferred solver is skipped while its saved choice remains available for later. Manual ordering also keeps the preferred solver first and lets you reorder the remainder.

Repeated quote failures temporarily move a solver behind healthy alternatives, including a saved preferred solver. Two consecutive failures start a one-minute cooldown; further failures double it up to fifteen minutes. A verified quote restores priority, and thirty quiet minutes forget the streak. Reliability is retained across reloads per network and direction. Cooling solvers remain enabled as last-resort fallbacks; the direction sheet explains their reduced priority without changing the saved preference. Cancellations and request limits do not count as solver faults.

Priorities are local to this wallet, scoped by network and ordered direction, and cleared on wallet reset. Solvers with different discovery public keys stay distinct even when names match. Quote preparation can try the next eligible solver; accepting a quote keeps that solver and the confirmed terms throughout funding and recovery.

## Open offers

Swap > View quotes uses saved solver routing when an enabled solver supports the requested swap.
After saved-solver discovery settles, it automatically searches open offers if no eligible solver
supports the pair/direction. It also falls back when every eligible solver uses fixed feed pricing
and their calculated quotes all exclude the amount. A negotiated solver's indicative feed price,
loading discovery and temporary quote/feed failures do not trigger a public search. The composer explains an automatic
search before View quotes; a supported route still offers a manual Find open offers action.
Public searches share the selected pair and amount on the configured Nostr relays; the recipient
address, invoice and wallet identity are not broadcast. Held Arkade assets remain selectable when
no known solver advertises their pair. Searches start only in the quote view, and failed searches
require a manual retry.

Open discovery uses the wallet's Nostr bootstrap relays (`VITE_NOSTR_RELAY_URL` overrides
them), together with known cards' relays. A solver must listen on a shared relay to reply;
an empty search does not prove that no solver exists.

Open responses carry signed solver cards, exact atomic price amounts and an expiry. The user
can choose any eligible offer. Selection requests a verified quote from that solver; worse
terms require a new choice. Confirmation accepts the retained quote, including when another
tab owns the swap driver. Settings pauses and trust restrictions continue to apply. Saving a
newly discovered solver is an optional action after a successful swap.

The composer supports swaps between Arkade assets. Bitcoin onchain payouts use native BTC
from Arkade. Onchain review
shows the prepared recipient and network; the receive amount is before the Bitcoin claim fee.
External EVM settlement and Lightning invoice targets are not exposed by this composer.
Existing Lightning send and receive flows continue to use their existing screens.

## Troubleshooting

### `address already in use` (Port 5000) on macOS

macOS AirPlay Receiver uses port 5000 by default, which conflicts with the regtest stack.

- **Fix:** Go to `System Settings > General > AirDrop & Handoff` and disable **AirPlay Receiver**.
