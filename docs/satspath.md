# SatsPath alias payments

Open **Send → Pay with SatsPath** for a BTC payment. Enter only an alias such as `chelo@example.com` and a positive whole number of sats. There is no manual payment-method selector, verification-method selector, or public key entry in **Pay with SatsPath**. The sheet is unavailable for asset transfers, designated currency accounts, and external app payment intents.

## Supported networks

| Wallet network | On-chain Bitcoin | Lightning | Arkade |
| --- | --- | --- | --- |
| Bitcoin mainnet | Yes | Yes | Yes |
| Testnet | Yes | No | Yes |
| Signet | Yes | Yes | Yes |
| Regtest | Yes | Yes | Yes |
| Mutinynet | No | No | Yes |

These are eligibility checks only; not every route is guaranteed to be available for every alias. Route availability depends on the proofs and records published for the alias, DNSSEC/CORS/DNS-over-HTTPS reachability, account permissions, compatible solvers, HTTPS ASP limits, and spendable wallet balance. The wallet has no Lightning solver discovery on testnet. The wallet maps Bitcoin mainnet (`bitcoin`) to the [browser SDK](https://github.com/satspath/satspath-sdk/blob/main/docs/SDK_QUICKSTART.md) network `mainnet` and requires results labeled `bitcoin`. The SDK's separate non-payable mainnet inspection API never authorizes a payment. Direct payments outside SatsPath retain the wallet's usual network support.

## Automatic route selection and verification

**Pay with SatsPath** uses the SatsPath SDK together with real wallet quotes (`PaymentRouter` and native wallet checks) to select the lowest-fee verified route eligible for the active network, account permissions, and spendable balance.

- **No activity while typing:** Nothing is fetched or resolved until you press the action button.
- **DNS privacy** — The browser sends the DNS question to Cloudflare by POST and to Google by GET. The Google URL contains the encoded alias, which may appear in provider logs. Both providers can see the wallet site's origin. The queries omit the payment amount, credentials and referrer. The SDK validates both DNSSEC proofs locally and requires the same payment instruction from both providers.
- **Explicit Lightning consent:** When Lightning is eligible for the active network and account permissions, the sheet displays a notice explaining that checking routes may contact the recipient's profile and Lightning provider to request an invoice, and uses the **Compare routes & request invoice** action. When Lightning is not eligible, the action is **Find lowest-fee route** and no invoice is requested.
- **No raw profile trust:** An unanchored profile is never trusted on its own. Signed profile discovery requires DNSSEC to independently commit to the profile via `sp-profile-hash` (SHA-256 of the canonical profile or canonical signed envelope per SatsPath core), fetched from the well-known SatsPath profile endpoint over HTTPS and bounded by DNSSEC TTL and profile expiry. The mainnet pilot publishes an independent, direct Arkade TXT when a claim succeeds.
- **On-chain and Lightning comparison:** One alias can compare on-chain Bitcoin and Lightning via a DNSSEC-committed signed profile. On-chain accepts a verified BIP-353 DNSSEC record (dual DNS-over-HTTPS agreement) or a committed profile returning a single valid address URI for the exact amount. Lightning uses the profile's receiver key and current proof, requests a BOLT11 invoice via LNURL-pay only after explicit consent, and validates network, payment hash, expiry, millisatoshi amount, and the native `RouteQuote`.
- **Direct Arkade:** Under the current SDK, direct Arkade requires its own BIP-353 DNSSEC instruction alone (it cannot be combined with `sp-profile-hash` in the same DNS TXT record). It must match the wallet's active HTTPS ASP origin (`/v1/info`, network, and amount limits), signer key, and own Ark address (`ark1` on Bitcoin mainnet, `tark1` on supported test networks) at selection, import, Continue, and signing.
- **Proof validity and software scope:** Checks are limited to dual DoH DNSSEC proof validity (within TTL and expiry), committed profile/signature checks, and wallet-side quote binding and explicit signing using the pinned SDK/WASM adapter with no spending credentials. The SDK's non-payable inspection API never authorizes a payment, and neither the Pay with SatsPath form nor its review sheet shows hexadecimal public keys (local own-key storage remains separate under **SatsPath identity**).

The SDK receives no spending credentials. Resolution uses `createWalletAdapter(sdk).prepare(...)` from the pinned package. The wallet discards in-flight results and active quotes whenever inputs change, the sheet closes, the wallet identity changes, or the network, operator, permissions, or spendable balance change.

## Claim and receive on the mainnet pilot

[Architecture diagram in Spanish](./daemon-wallet-architecture.svg) · [Editable Mermaid diagram](./daemon-wallet-architecture.mmd)

The alias panel uses the Arkade and Bitcoin boarding addresses from `getDisplayAddresses` after Executor registration. Both pilot domains require all three routes. If the local Lightning receiver is off, expand **Activate Lightning with Arkade** and review the disclosure before enabling it. The wallet waits for the active receiver’s stable LNURL before review. The service rejects incomplete claims before reservation. Linking these destinations publicly can reveal that they belong to one wallet.

Use [the HTTPS wallet](https://daemon.satspath.com) for both types of claim. Local HTTP previews cannot submit credentials.

- **Claim alias** registers `@daemon.satspath.com` using `POST /api/aliases/register`. Anyone can submit the name, domain and reviewed routes without an access code. The service stores each name independently of the four legacy daemon instances. Per Cloudflare location the public endpoint allows 600 requests per minute per shared IP and six attempts per minute per Lightning receiver.
- **Founders · @satspath.com** registers `@satspath.com` through `POST /api/aliases/founders`. The confirmation sends the shared code in the authorization header and the reviewed routes as JSON. The wallet clears the field on submission. The service checks the origin and the private verifier and limits attempts to six per minute per client IP at each Cloudflare location. Anyone with the phrase can claim an available name. The code cannot replace a reserved destination. Root reservations use an independent registry. Existing records for `chello`, `mutinynet-ark` and `signet-onchain` are protected.

In the records below, `<domain>` is the selected domain. The wallet rechecks wallet scope, network, operator, addresses and receiver, then requires a matching publication receipt. Wait 45 seconds after a timeout and retry with the same alias and destinations. A different destination is rejected. A removed published record requires operator intervention.

- **Arkade** uses a BIP-353 record with `bitcoin:?ark=<address>` at `<name>.user._bitcoin-payment.<domain>`.
- **Bitcoin** uses a separate single-instruction TXT with `bitcoin:<address>` at `<name>.user._bitcoin-payment.btc.<domain>`. For this pilot only, the wallet verifies that exact DNSSEC name and keeps the user’s original alias in the receipt. The existing profile for `chello` is separate. External BIP-353 clients would need to know the companion Bitcoin name.
- **Lightning Address** uses [LUD-16](https://github.com/lnurl/luds/blob/luds/16.md) discovery at `https://<domain>/.well-known/lnurlp/<name>`. The pilot checks the stable provider link against the on-chain destination at registration and discovery. It advertises the pilot identifier and retains the Arkade callback. The provider domain is visible to clients. The wallet uses the verified alias for the unified address when the callback matches its own receiver. While verification is pending, the wallet offers a payment link without displaying a different Lightning name. Lightning Address discovery alone does not satisfy the signed-profile requirement in **Pay with SatsPath**.

The dashboard and Receive show pending matches separately until a fresh DNSSEC record exactly matches the Arkade address. Display verification does not require an operator quote. Sends still perform the full route checks. Both screens compare the active Arkade address digest locally against the public directory. The pilot wallet accepts at most 512 entries across both domains. A larger response hides aliases in the dashboard and Receive until the directory is paginated or the limit is revised. The wallet checks the matching name with both DNSSEC providers using a 1,000-sat reference amount. This check moves no funds. DNS providers can observe the name. Verification pauses in the background, resumes when visible and retries after 30 seconds if a record is still pending. A cached negative DNS answer may delay discovery. The wallet hides expired or mismatched aliases and keeps amount-specific requests and token payments separate.

Receive labels the verified Lightning address and lets you copy it by tapping the name. In the Arkade format the deposit address and the alias have separate copy actions. Tapping the QR copies the encoded payment request. A different device may require local activation of Arkade Lightning. The wallet tries the other verified names if the first callback fails to match the active receiver.

## Activity and historical receipts

Activity displays the full alias on its own line. The receipt shows the paid alias and the underlying destination separately. Both remain readable on narrow screens. If two aliases resolve to one Arkade address, each payment retains the name recorded for its own transaction ID.

New outgoing SatsPath payments store the canonical alias with the local transaction ID only if the verified rail and destination match the funded payment. Activity and the receipt show the alias. The actual destination remains available to copy. The local activity metadata limit is 250 entries. A restored wallet may lack those labels. When an older send has a stored Arkade destination and no saved alias, recent activity, history and receipts label all verified matches as **current**. Each list matches address hashes locally against one directory response and rechecks only matching names over DNSSEC. This can reveal those names to the DNS providers. Matches expire and are never written into the original receipt. The name originally entered cannot be reconstructed from the address. Incoming payments do not reveal the sender’s alias.

## Automatic Nostr publication

After a confirmed registration, the service schedules publication in the Durable Object for the full alias. The wallet can close immediately. The service generates a separate signing key for each name and keeps it in that object. Only the service controls these profile identities. The wallet’s spending keys and Nostr backup identity stay separate.

The service publishes a [kind 0 metadata event](https://github.com/nostr-protocol/nips/blob/master/01.md) with the alias, NIP-05 identifier and, when enabled, Lightning address. It also signs a SatsPath profile and publishes it in a kind 30078 event. The profile lists the confirmed payment destinations. Public relay copies can outlive the registration. The service publishes its NIP-05 mapping only after a relay returns both exact events. It retries delivery to obtain two confirmations, reusing the signed events. Profiles last 30 days and renewal starts seven days before expiration. A pending renewal keeps the last confirmed author discoverable while that profile remains valid.

## Optional Nostr lookup

In **SatsPath → Public keys → Verify via Nostr**, select one of the wallet’s DNSSEC-verified aliases or enter an alias and optionally its trusted 64-character hex Nostr author key. A pinned author skips the domain lookup. Otherwise `resolveNostrAlias` from `@satspath/wasm/wallet` obtains the key from the domain’s [NIP-05](https://github.com/nostr-protocol/nips/blob/master/05.md) mapping. This exposes the queried name to the domain. The wallet queries its configured relays for kind `30078` with `d=satspath-profile:<alias>`. Relays can see that filter.

The SDK checks the newest matching signed event, detects conflicts, verifies the SatsPath envelope with WASM and checks the alias, author, expiry and revocation. This lookup is read-only and returns `paymentAuthorized: false`. The wallet never adds a trusted author automatically. Nostr discovery cannot replace the DNSSEC commitment, receiver key and invoice checks required by automatic Lightning routing.

## Review, expiry, and confirmation

1. Review the selected rail, verified alias, destination or invoice, amount, estimated fee and total, network, proof source (and DNS record name for DNSSEC proofs), routes checked, and expiry.
2. Automatic quotes last **at most 60 seconds**, capped by the earliest of the route price, quote validity, and DNSSEC/profile proof expiry. Use **Compare routes again** at any time (or after expiry) to fetch a fresh comparison.
3. Import the verified destination or invoice (along with the quoted `pendingLnSend` for Lightning) into **Send**. The wallet revalidates the result with `validateSatspathBinding` before applying.
4. Select **Continue**, review the final details, and explicitly press **Tap to Sign** to authorize payment. There is **no auto-send** and **no automatic higher-fee fallback** if the selected route expires, fails, or changes. Neither Lightning nor Arkade deducts fees from the verified recipient amount, and SatsPath on-chain sends never deduct fees from the bound amount on send-max.
5. An expired quote/proof, changed network/operator/wallet, invalid quote, mixed target, or insufficient spendable balance blocks payment.

To change a verified off-chain amount, remove verification and compare routes again. Editing or replacing the recipient drops the binding. Verification metadata stays in the send flow; normal wallet activity records still apply.

## Dependencies and deployment

`pnpm install` installs `@satspath/wasm` from the vendored `vendor/satspath-wasm.tgz`. The wallet includes the initializer in `src/lib/satspathWasm.ts`.

Deploy the response headers in `public/_headers` or configure their equivalent on your host. **Only `/satspath-compiler.js`** may compile WASM. For that worker, replace the site-wide CSP rather than appending a second policy, or the site-wide policy will still block compilation:

```http
Content-Security-Policy: default-src 'none'; script-src 'wasm-unsafe-eval'
Cache-Control: no-cache
```

Keep both `'wasm-unsafe-eval'` and `'unsafe-eval'` out of the document CSP. Serve `.wasm` assets from the same origin with `Content-Type: application/wasm`.

## Current Limits

- Lightning is limited to DNSSEC-committed signed-profile BOLT11 payments. BOLT12 and Silent Payments are unavailable through this flow.
- Not all routes are guaranteed to be available for every alias; browser resolution depends on published commitments/records, CORS, and DNS-over-HTTPS provider availability.
- Automatic quotes expire after at most 60 seconds (or earlier if the route price, Lightning quote, DNSSEC TTL, or proof expires).
- Alias history is local to this wallet. It does not add entries to contacts.

## Testing

To reproduce the CI smoke check from the repository root:

```bash
pnpm install
pnpm exec playwright install chromium --with-deps
pnpm build
node scripts/test-satspath.mjs
```

After setup, Playwright runs offline using the SDK's public signed fixtures in `src/test/fixtures`. The real WASM resolver must return the expected 21,000-sat regtest address and the exact 2,500-sat Signet invoice. The test also checks mismatched keys, explicit invoice consent, a bounded offline Arkade mainnet verification (`bitcoin` ↔ `mainnet` mapping with `ark1` checks and rejection of mismatched HRPs/networks/amounts), and real SDK denial for invalid Arkade config without external traffic. The Arkade integration tests use the public Mutinynet receiver vector and its synthetic `ark1` re-encoding with simulated DNSSEC handoffs and wallets. No test transfers funds.

The check also verifies that the worker can compile WASM while the document cannot. Building first enables the wallet’s first-launch check against `dist/index.html`.

To run the focused unit tests on Linux with two CPUs:

```bash
taskset -c 0,1 pnpm vitest run --maxWorkers 2 src/test/lib/satspath.test.ts src/test/lib/satspathWasm.test.ts src/test/screens/wallet/send-satspath.test.tsx src/test/lib/i18n.parity.test.ts
```

## Moving a hosted alias

In **SatsPath → Link another wallet**, use **New wallet** first. Enter the existing alias, sign and copy the 15-minute public offer. This shares the payment destinations and public contract parameters with the hosted service. Use only a wallet you control. Never paste a seed or private key. On the current wallet, paste that offer, verify the alias and compare all three destinations against the new device. Signing transfers future control of that alias. Existing balances and other aliases stay with the old wallet.

The service checks the two wallets’ signatures, reconstructs the Ark and boarding scripts and checks the Lightning provider binding. This flow supports hosted, fully registered mainnet aliases with compatible Arkade contracts and a single signing identity. An invite or a saved public key cannot authorize changes. The per-alias Nostr identity stays with the service. Keep both wallets until DNS, Lightning and Nostr have converged. Acceptance queues publication. Cached records can still point to the old wallet.

If a mobile network blocks direct DNS over HTTPS, the hosted site may relay the public SatsPath DNS question and chain queries to the same two providers. This reveals those questions to the host. The browser SDK still checks both DNSSEC chains and consensus.

### Worker integration

The private deployment uses the changes in `server/aliases/worker.patch` against the previous Worker release (642d660b). Copy the DNS, transfer and replace modules alongside the Worker entrypoint. Bundle ownership.mjs as browser ESM against this checkout’s SDK with esbuild. Run `node --test server/aliases/*.test.mjs` and the Worker tests before deployment. Preserve Durable Object bindings, alarms and existing DNS configuration. The two hosted domains share zone quota. Each full alias uses two TXT records. Check remaining quota before a registration event.

### WebKit verification

When WebKit refuses to instantiate the compiled SDK in the page, the production build can run hosted alias discovery and Nostr signature verification in a second mode of the isolated compiler worker. This mode checks a build-time SHA-256 digest of the SDK bytes, has no network access and accepts discovery, verification and separate wallet adapter jobs. iPhones on the hosted wallet use this mode directly for display checks. DNS packets go through the same two-provider transport and local DNSSEC checks. A manual retry prefers the hosted relay for 30 seconds. The UI reports a short error code instead of exposing resolver details or wallet data. The separate prepare operation supports hosted mainnet DNSSEC names for Ark and on-chain payments. The page only forwards DNS and fixed Arkade operator metadata. The normal handoff checks still run before signing. Display results never authorize payments.

### External Lightning addresses and BOLT 12 offers

On mainnet, expand Lightning from another wallet (optional) under Public keys, when claiming an alias, or in Link another wallet. The default is the current wallet. Select an external Lightning address or a BOLT 12 offer. The two are mutually exclusive. Saved choices belong to the local wallet. A claim adds the selected destination to the signed Nostr Lightning method. The Nostr contact card keeps the hosted alias. The verified Arkade LNURL remains necessary for the Lightning address and ownership checks. A public offer does not prove control of the node. Review the full value before claiming. Use Link wallet with your current alias and the same destinations to sign a replacement or remove the offer. Changing local preferences alone does not edit a published alias.

For an external address, the hosted Lightning address returns the provider’s LNURL-pay callback and original metadata. Any public HTTPS LUD-16 provider can be used, including providers with a separate invoice host. The wallet accepts tags, internationalized domains and the default identifier. Provider support for these features varies. The worker checks A and AAAA records using Cloudflare DNS over HTTPS, rejects mixed or non-public answers, and validates LNURL-pay metadata. It rejects redirects, private hosts, the two hosted aliases as recursive destinations, and callbacks requiring additional payer data. Use the public Internet Worker runtime without private network access. DNS preflight is not address pinning. The payer must independently validate the callback when it connects. It cannot establish ownership. Check the receiving account before confirming. A provider failure makes Lightning unavailable until recovery or a signed update. Ark and on-chain destinations are unchanged.

Only reusable mainnet offers without an amount, quantity limit or expiry are accepted for the alias. The ordinary Send and Receive screens do not handle external offers.

For the managed edge worker apply server/aliases/bolt12.patch after worker.patch, then external-lightning.patch and public-lightning.patch. Copy server/aliases/transfer.mjs and server/aliases/external.mjs and run `node scripts/build-offer-validator.mjs PATH_TO_EDGE` from the repository root. Run `node --test *.test.mjs` in the staged edge directory before deployment. Both environments use the same offer validator.

### In-person alias QR

The main SatsPath alias code uses the SatsPath mark on a white background in both themes. In **Receive → Other formats**, choose **Lightning address · QR** to show the verified Lightning address without a scheme or amount.

Choose **SatsPath QR** in the same menu to select a verified alias or add an amount. The QR contains `satspath:user@domain` with an optional whole-satoshi amount such as `?sats=1000`. Invalid amounts hide the QR. Other parameters are rejected. The QR disappears if verification expires.

On WebKit the wallet fetches public operator information in parallel with DNSSEC, without including the alias or credentials. Ark verification allows up to 20 seconds total across operator key attempts for cold DNSSEC and operator lookups. Pricing still uses the 8-second budget and all expiry checks apply.

Scanning a QR with an amount opens a fee comparison automatically. Without an amount, enter sats and request comparison. Automatic previews never request a Lightning invoice. To include Lightning, explicitly request comparison with an invoice. Review the selected destination, fee, amount and total before signing. Editing the amount or alias invalidates the quote.
