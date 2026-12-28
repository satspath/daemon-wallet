# SatsPath alias payments

> **Documentation index:** [Daemon Wallet Architecture](./daemon-architecture.md) (visual overview, three-worker disambiguation, Mermaid flow diagrams, Does vs. Does NOT matrix) · [Endpoints & Edge Routing Reference](./daemon-endpoints.md) (Cloudflare Worker routes, auth, rate limits, payloads, Durable Objects) · [Editable System Diagram](./daemon-wallet-architecture.mmd) (standalone English Mermaid source).

Open **Send → Pay with SatsPath** for a BTC payment. Enter an alias such as `chelo@example.com` and choose an amount or **Max**. There is no manual payment-method selector, verification-method selector, or public key entry in **Pay with SatsPath**. The sheet is unavailable for asset transfers, designated currency accounts, and external app payment intents.

A typed amount is the exact number of whole sats the recipient should receive. **Max** uses your spendable balance as the total, including fees. Tapping **Max** alone makes no network requests. Editing the amount switches back to an exact payment.

When you compare routes with **Max**, the wallet deducts the quoted fee and checks the routes again for the resulting amount. Lightning providers may see your full spendable balance and receive multiple invoice requests. Review the recipient amount, fee and total before signing. A zero-fee route can use the full balance immediately. If the wallet cannot quote a Bitcoin exit for the full balance plus fees, Max checks the available exit amount after input and output fees. This only sets the amount for a fresh comparison. The final quote must still cover the exact recipient amount and add up to the spendable balance. If the fee consumes the balance or the total cannot match it within four comparisons, the wallet stops without preparing a payment.

## Papel onboarding

Create wallet opens password selection before generating a mnemonic. The explicit no-password option preserves the existing passwordless mode. Passkey creation on the welcome screen still uses its own flow.

On the production Bitcoin wallet, when standalone passkey aliases are unavailable, **Create alias** and **Founders** carry only a local name and domain choice into wallet setup. No name is registered at this point. The wallet opens the existing claim sheet for review, where the Founders code is requested at confirmation. From an existing wallet, use **Claim alias → SatsPath Founders**. Switching back to the public domain keeps the name you typed. You can choose an external receiver before activating Lightning with Arkade. Activation is still required to review a hosted claim. Use **Public keys → Transfer alias** to transfer an alias. Existing wallet-backed aliases require restoring the linked wallet.

For a passkey alias with Ark, share the Ark QR or copy the corresponding payment request. Registering a route does not publish a DNSSEC record for the name. Hosted Lightning uses a separate QR so the payer can verify the recipient. Deploy the updated AliasV2 service before enabling Ark editing. Removing a saved Ark destination requires an explicit signed `removeArk: true` on the update. Older editors that omit the destination must update before saving.


## Supported networks

| Wallet network | On-chain Bitcoin | Lightning | Arkade |
| --- | --- | --- | --- |
| Bitcoin mainnet | Yes | Yes | Yes |
| Testnet | Yes | No | Yes |
| Signet | Yes | Yes | Yes |
| Regtest | Yes | Yes | Yes |
| Mutinynet | No | No | Yes |

These are eligibility checks only; not every route is guaranteed to be available for every alias. Route availability depends on the proofs and records published for the alias, DNSSEC/CORS/DNS-over-HTTPS reachability, account permissions, compatible solvers, HTTPS ASP limits, and spendable wallet balance. The wallet has no Lightning solver discovery on testnet. The wallet maps Bitcoin mainnet (`bitcoin`) to the [browser SDK](https://github.com/satspath/satspath-sdk/blob/main/docs/SDK_QUICKSTART.md) network `mainnet` and requires results labeled `bitcoin`. The SDK's separate non-payable mainnet inspection API never authorizes a payment. Direct payments outside SatsPath retain the wallet's usual network support.

## Required recipient checks

```mermaid
flowchart LR
    IN["Send: alias + amount or Max"] --> RT["Stage 1 - selectSatspathRoute: rail veto, dual DoH DNSSEC, conditional well-known profile (Lightning or on-chain fallback only; not needed for direct DNSSEC Arkade/on-chain), quote routes (may request hosted invoice w/ consent)"]
    RT -->|"No valid route or proof"| BLK["Block payment"]
    RT -->|"Route quoted"| PIN["Stage 2 - verifyRecipient (20s): fresh NIP-05, kind 30078, bindings, local origin pin"]
    PIN -->|"Missing, stale, changed key, or older seq"| BLK
    PIN -->|"Valid & pin matches"| REV["Review lowest-fee route, total, expiry (max 60s)"]
    REV -->|"Continue + Tap to Sign"| SIGN["Recheck proofs, save pin, fund"]
```

The wallet checks the selected SatsPath route before showing the review and repeats the checks at signing, including for **Max** and scanned requests. A fresh NIP-05 lookup, signed kind 30078 event, current signed payment profile and independent DNSSEC evidence are all required. The domain sees the alias and Nostr relays see the subscription. Missing proofs, ambiguous methods, a changed event during review or an expired quote stop the payment. Each check has a 20-second deadline.

For direct instructions, every Bitcoin and Arkade destination on the signed card must match its exact DNSSEC payment record. The selected destination must also match the wallet quote. Hosted names use the dedicated Bitcoin and Arkade records, preserving the owner's separate BIP-353 offer. Signed profiles must match the original DNSSEC commitment. For hosted Lightning the two profiles have distinct revisions and nonces, so the wallet compares the public identity and exact Lightning address while retaining the signed challenge, invoice and receiver checks. No payment can be authorized by Nostr alone.

Typing a hosted address, scanning its Lightning Address QR or opening a SatsPath URI leads to the verified review. A mixed Bitcoin URI containing a hosted LNURL is blocked. Use the alias directly. Other wallets, direct addresses, standalone invoices and unrelated Lightning addresses are outside this alias check.

Compare the first public key with the recipient over a separate trusted channel. On signing the wallet stores the public identity, latest sequence and event ID locally under a hash of network and canonical alias. This happens before funding, so a failed payment can still leave a pin. A changed identity, older sequence, conflicting event, corrupt record or unavailable storage or Web Locks blocks the transfer. Verify identity changes with the recipient. There is no automatic key replacement. The browser stores these pins per origin across wallets. Clearing site data or moving to a different browser loses that history. A first-use pin cannot detect a simultaneous compromise of both sources on the first lookup. The hosted service manages the Nostr profile key.

## Wallet identity QR

This release enables **issuance only** on Bitcoin mainnet. Payment authorization, existing pins, fees, Lightning routing and payment QRs retain the behavior described above. Scanning an identity code in Send displays an informational message without importing a contact or requesting a quote.

For the 15 existing eligible aliases, the unlocked wallet prepares a signed identity in memory when Home or Receive resolves its verified names. The migration list maps a hash of the canonical alias and both exact addresses to a public directory key. The excluded alias is skipped. No background signature is uploaded, copied or used for payment. Locking clears the prepared proof. Restoring the same wallet restores the author.

In **Receive → Other formats → Wallet identity QR**, select a verified alias and tap **Verify and show identity QR** for a prepared contact. Other aliases keep the manual **Sign identity QR** option. The wallet reads DNSSEC and the signed Nostr profile and checks every published static destination against its own current addresses. A missing proof or a different address stops issuance. This can disclose the alias to DNS resolvers, the domain and relays.

The owner signs an application event using [NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md). The wallet uses HKDF-SHA256 with separate versioned contexts for the Bitcoin wallet and canonical full alias. Restoring the same wallet material restores the author. The signer is discarded on lock, reset or wallet replacement. Only the signed public proof goes into the identity QR. It is exchanged directly and never published to the hosted Worker or relays by this flow. The private signing material stays on the recipient device.

The compact `satspath-id:1:` encoding binds a kind 30078 event to the alias, creation and expiry times and a SHA-256 commitment to the network, directory key and exact Bitcoin and Arkade destinations. An absent static rail is also committed. Service event renewals can advance the sequence without changing that commitment. A service-managed [NIP-05](https://github.com/nostr-protocol/nips/blob/master/05.md) directory identity still supports existing discovery clients. It cannot produce an owner's signature. A service compromise can still deny availability. A compromised payer device or malicious wallet build is outside this protection.

### Strict payer preview

Only the separate local Vite mode `owner-preview` enables the following flow. The default production build does not enable it. Neither QR data nor a browser setting can turn it on. Use test wallets and stop before sending funds.

1. Obtain the signed identity QR from the recipient.
2. The payer scans the identity QR in **Send**, or enters the alias and pastes the code in **Verify recipient identity**. A scan only opens the verification screen. Compare the displayed alias and six groups with the recipient in person or on an independently authenticated channel. Obtain the final two groups over that channel, enter them, check the confirmation box and save. A fingerprint provided alongside an untrusted QR cannot establish who sent it.
3. Review the exact destination, amount and fee separately. The signature covers the alias and static destinations for 90 days. It never authorizes a payment amount, a dynamic Lightning invoice, an offer or a transfer. The wallet rechecks the signed contact, Nostr profile and exact split DNSSEC records at review and immediately before funding. A changed contact during review requires a new review.
4. Repeat verification for a new paying wallet, a new browser or a lost local record. Renew an expired contact with a fresh code from the same wallet. Changing a destination requires new signed evidence and a new comparison. A different identity cannot replace a saved key through this flow, even after expiry. Recovery from a lost key requires a separate verified handover.

Contact records contain the public author, commitment, signature and timestamp. Their storage keys include a hash of network, paying wallet public key and alias. The previous per-origin directory pin remains a separate rollback check. On signing, the wallet records the latest directory identity, sequence and event ID under a Web Lock. A failed payment can still advance this pin. Existing directory pins are never promoted to verified owners.

In the preview, hosted mainnet names allow only signed static destinations. The identity signature does not authorize dynamic Lightning invoices. Other domains retain their existing behavior.

### Migration of existing aliases

Run `node scripts/check-owner-migration.mjs <held-alias>` with Playwright Chromium installed. This reads public records, discloses the published names to the verification services and checks for unchanged directory digests and payment refusal without a contact. It runs the strict preview locally. It never claims an alias, writes DNS, submits an invoice or sends funds. Check all 16 entries before starting. A match establishes consistency only.

1. Keep the current directory, Nostr profile and [BIP-353](https://bips.dev/353/) records in place. Keep the retired alias reserved and outside this inventory.
2. The eligible wallets sign locally on unlock. There is no central progress counter. Start sharing with one consenting owner of the 15 eligible names. Use the original wallet to create the identity QR and a separate paying wallet to compare the fingerprint. Verify both routes through review without sending funds. Stop if the current wallet lacks either published destination. Repeat individually for the remaining 14.
3. Keep the excluded alias on hold until its actual owner participates. Leave the primary offer and every Bitcoin, Arkade and Lightning destination unchanged. There is no administrative signature or hardcoded payment exception. Existing Phoenix routing is independent of this opt-in identity exchange.
4. Roll out the strict payer client only after recipients can share their codes. This release exposes the issuance UI ahead of enforcement. Activating strict payments requires a separate release. Do not roll back by deleting signatures or automatically trusting a directory key. Pause distribution if checks fail.

## Automatic route selection and verification

**Pay with SatsPath** uses the SatsPath SDK together with real wallet quotes (`PaymentRouter` and native wallet checks) to select the lowest-fee verified route eligible for the active network, account permissions, and spendable balance.

- **No activity while typing:** Nothing is fetched or resolved until you press the action button.
- **DNS privacy** — The browser sends the DNS question to Cloudflare by POST and to Google by GET. The Google URL contains the encoded alias, which may appear in provider logs. Both providers can see the wallet site's origin. The queries omit the payment amount, credentials and referrer. The SDK validates both DNSSEC proofs locally and requires the same payment instruction from both providers.
- **Explicit Lightning consent:** When Lightning is eligible for the active network and account permissions, the sheet displays a notice explaining that checking routes may contact the recipient's profile and Lightning provider to request an invoice, and uses the **Compare routes & request invoice** action. When Lightning is not eligible, the action is **Find lowest-fee route** and no invoice is requested.
- **No raw profile trust:** An unanchored profile is never trusted on its own. Signed profile discovery requires DNSSEC to independently commit to the profile via `sp-profile-hash` (SHA-256 of the canonical profile or canonical signed envelope per SatsPath core), fetched from the well-known SatsPath profile endpoint over HTTPS and bounded by DNSSEC TTL and profile expiry. The mainnet pilot publishes an independent, direct Arkade TXT when a claim succeeds.
- **Comparing Bitcoin and Lightning** requires a DNSSEC commitment to a signed profile for Lightning. On-chain accepts a verified BIP-353 DNSSEC record (dual DNS-over-HTTPS agreement) or a committed profile returning a single valid address URI for the exact amount. Standard Lightning profiles use the verified receiver key and current ownership proof. The managed pilot also supports the signed invoice flow described below. Both paths require consent to request an invoice and check network, payment hash, expiry, exact millisatoshi amount and the native `RouteQuote`.
- **Direct Arkade:** Under the current SDK, direct Arkade requires its own BIP-353 DNSSEC instruction alone (it cannot be combined with `sp-profile-hash` in the same DNS TXT record). It must match the wallet's active HTTPS ASP origin (`/v1/info`, network, and amount limits), signer key, and own Ark address (`ark1` on Bitcoin mainnet, `tark1` on supported test networks) at selection, import, Continue, and signing.
- **Proof validity** includes the earliest DNSSEC, payment profile, Nostr event and quote expiry. The SDK inspection result alone cannot authorize a payment. The sheet and signing screen show the public identity.

The SDK receives no spending credentials. Standard handoffs use `createWalletAdapter(sdk).prepare(...)` from the pinned package. The wallet discards in-flight results and active quotes whenever inputs change, the sheet closes, the wallet identity changes, or the network, operator, permissions, or spendable balance change.

## Papel appearance

Use the sun or moon menu beside the language selector on the welcome screen, or open **Settings → Theme** in the wallet. Both controls share one preference. **Auto** follows system changes. **Light** and **Dark** persist across reloads. The two landscape engravings ship with the app and use the same layout.

Papel colors and type live in `src/tokens.css`. The root palette applies to wallet screens, sheets and confirmation overlays, including elements mounted outside the page. Shared controls use `src/satspath.css` and the Tailwind aliases in `src/app.css`. Keep the QR itself on white in both modes.

Change first-paint colors in the startup CSS in `index.html`, the config provider and the web manifest. The inline script uses a temporary dark browser bar color until the config provider loads. Production pins that script by hash. Any edit inside the script requires a coordinated [CSP review and server update](../server/deploy/README.md) before deployment, even if `pnpm csp:check` passes locally.

## Claim and receive on the mainnet pilot

[Daemon Wallet Architecture](./daemon-architecture.md) · [Endpoints & Edge Routing Reference](./daemon-endpoints.md) · [Editable system diagram (Mermaid)](./daemon-wallet-architecture.mmd)

```mermaid
flowchart LR
    W["Mainnet Wallet (Arkade, BTC, LN)"] -->|"POST /api/aliases/register or /founders"| DO["Worker + Durable Object"]
    DO --> DNS["Split DNSSEC records (Arkade, btc companion, or sp-profile-hash)"]
    DO --> LN["LUD-16 /.well-known/lnurlp/:name"]
    DO --> N["Async Nostr kind 0 + 30078, then NIP-05"]
    DNS --> RX["Home & Receive dual-DoH DNSSEC check (max 512 directory entries)"]
    LN --> RX
    N --> RX
```

On Bitcoin mainnet, the pilot wallet shows **SatsPath Founders** above **Claim alias** when the wallet and operator networks match. With passkey alias registration enabled, the welcome screen also offers **SatsPath Founders**. This shortcut opens the alias registration form with `@satspath.com` selected and an empty access code. Ordinary registration still defaults to `@daemon.satspath.com`.

The alias panel uses the Arkade and Bitcoin boarding addresses from `getDisplayAddresses` after Executor registration. Both pilot domains require all three routes. If the local Lightning receiver is off, expand **Activate Lightning with Arkade** and review the disclosure before enabling it. The wallet waits for the active receiver’s stable LNURL before review. The service rejects incomplete claims before reservation. Linking these destinations publicly can reveal that they belong to one wallet.

Use [the HTTPS wallet](https://daemon.satspath.com) for both types of claim. Local HTTP previews cannot submit credentials.

- **Claim alias** registers `@daemon.satspath.com` using `POST /api/aliases/register`. Anyone can submit the name, domain and reviewed routes without an access code. The service stores each name independently of the four legacy daemon instances. Per Cloudflare location the public endpoint allows 600 requests per minute per shared IP and six attempts per minute per Lightning receiver.
- **SatsPath Founders · @satspath.com** registers `@satspath.com` through `POST /api/aliases/founders`. The confirmation sends the shared code in the authorization header and the reviewed routes as JSON. The wallet clears the field on submission. The service checks the origin and the private verifier and limits attempts to six per minute per client IP at each Cloudflare location. Anyone with the phrase can claim an available name. The code cannot replace a reserved destination. Root reservations use an independent registry. Existing records for `chello`, `mutinynet-ark` and `signet-onchain` are protected.

In the records below, `<domain>` is the selected domain. The wallet rechecks wallet scope, network, operator, addresses and receiver, then requires a matching publication receipt. Wait 45 seconds after a timeout and retry with the same alias and destinations. A different destination is rejected. A removed published record requires operator intervention.

- **Arkade** uses a BIP-353 record with `bitcoin:?ark=<address>` at `<name>.user._bitcoin-payment.<domain>`.
  With `ARK_DNS_SPLIT` active for an alias, split Arkade records move to the consolidated `ark.satspath.com` zone (`<name>.user._bitcoin-payment.ark.satspath.com` for Founders and `<name>.user._bitcoin-payment.daemon.ark.satspath.com` for Daemon) so wallets such as Phoenix can continue with LNURL. Legacy `<name>.user._bitcoin-payment.ark.daemon.satspath.com` is kept as a read-only fallback only and is never written by the authoritative publisher. The wallet tries the standard name first, then the split Ark name. See [the rollout steps](lightning-delegation.md#separate-arkade-dns-record-phoenix-compatibility), [endpoints reference](./daemon-endpoints.md), and [architecture overview](./daemon-architecture.md).
- **Bitcoin** uses a separate single-instruction TXT with `bitcoin:<address>` at `<name>.user._bitcoin-payment.btc.<domain>`. For this pilot only, the wallet verifies that exact DNSSEC name and keeps the user’s original alias in the receipt. The existing profile for `chello` is separate. External BIP-353 clients would need to know the companion Bitcoin name.
- **Lightning Address** uses [LUD-16](https://github.com/lnurl/luds/blob/luds/16.md) discovery at `https://<domain>/.well-known/lnurlp/<name>`. The pilot checks the stable provider link against the on-chain destination at registration and discovery. It advertises the pilot identifier and retains the Arkade callback. The provider domain is visible to clients. The wallet uses the verified alias for the unified address when the callback matches its own receiver. While verification is pending, the wallet offers a payment link without displaying a different Lightning name. Lightning Address discovery alone does not satisfy the signed-profile requirement in **Pay with SatsPath**.

The dashboard and Receive show pending matches separately until a fresh DNSSEC record exactly matches the Arkade address. Display verification does not require an operator quote. Sends still perform the full route checks. Both screens compare the active Arkade address digest locally against the public directory. The pilot wallet accepts at most 512 entries across both domains. A larger response hides aliases in the dashboard and Receive until the directory is paginated or the limit is revised. The wallet checks the matching name with both DNSSEC providers using a 1,000-sat reference amount. This check moves no funds. DNS providers can observe the name. Verification pauses in the background, resumes when visible and retries after 30 seconds if a record is still pending. A cached negative DNS answer may delay discovery. The wallet hides expired or mismatched aliases and keeps amount-specific requests and token payments separate.

In **Receive → Other formats → SatsPath QR**, select an alias, tap **Verify and show QR**, then choose **Use as unified QR**. The first verification of each name per Receive visit discloses the name to its domain and the configured Nostr relays. The default SatsPath alias QR uses the same checks. The wallet refreshes the proof every minute and when returning to the screen. If verification fails, retry or choose a separate payment format.

In **SatsPath → Public keys**, the payment method selector also selects the local key checks. These are separate for each full alias, wallet and network. Older wallet-wide entries stay local and are never applied to an alias automatically. To reuse a key, enter it for the selected alias. Saving an expected key does not rotate the service identity, change the operator or publish a new receiver. Publish supported receiver changes separately with the wallet signature.

An identity key must match the signed profile. An operator key must match the operator encoded in the active Arkade address when Arkade is enabled. The hosted Lightning profile has no static receiver key. Saving a fixed Lightning receiver key prevents verification while that method is enabled. Remove the local expectation to resume the hosted flow. The wallet reads the registration again after profile verification and hides the code if publication changed during the check.

**Verified public keys** shows the per-alias Nostr author, the signed profile identity and the active wallet's compressed public key. These keys serve different purposes. The wallet checks the NIP-05 author against both signatures, the signed alias, active methods and destinations. It also matches the wallet key and current SDK addresses, including the registry digest of the Arkade address even when Arkade is disabled. Enabled Arkade routes also require the matching DNS proof. An external Lightning address must match the signed profile and registry. The unified QR then carries only the SatsPath alias and optional sats. A compatible payer resolves the current published rails, including any external Lightning destination. Wallet-specific payment addresses are never appended. Choose a separate rail to leave alias mode.

In **Receive → Arkade address**, both hosted domains are listed after DNSSEC verification. With Lightning configured, names without a matching Lightning callback appear as read-only Arkade entries. If only some names verify, use **Try again** on the SatsPath card. When this wallet can save keys, **Public keys → Local keys → Add** or **Edit** opens the manual QR key settings. If the wallet or network is unavailable, reading keys failed, or the wallet was reset, open **Advanced settings → Manual key settings** to inspect the fields. Resolve the warning before saving. Entering keys here is optional when claiming an alias.

Receive labels the verified Lightning address and lets you copy it by tapping the name. In the Arkade format the deposit address and the alias have separate copy actions. Tapping the QR copies the encoded payment request. A different device may require local activation of Arkade Lightning. The wallet tries the other verified names if the first callback fails to match the active receiver.

## Choose payment rails for an alias

On the mainnet pilot, open **SatsPath → Public keys**, select a registered alias and choose which payment methods to publish. To receive only on-chain through that name, turn off **Lightning** and **Arkade**, leave **Bitcoin on-chain** on and choose **Publish alias changes**. Keep at least one method enabled. Use the same selector to turn methods back on. Other aliases and the wallet’s Lightning settings stay unchanged.

With **Arkade** off and **Lightning** enabled for this wallet or a supported Blink address, **Pay with SatsPath** on the hosted wallet can compare Lightning with the separate Bitcoin record. Turning off **Bitcoin on-chain** as well leaves Lightning as the only candidate. With **Arkade** enabled, the direct Arkade payment keeps priority at zero fee. No invoice is requested just for changing a setting.

To receive Lightning in Blink, enter your `@blink.sv` address in **Lightning from another wallet** and choose **Save on this device only**. This saves a local preference. In **Payment rails**, select the alias, enable Lightning, explicitly choose the saved Blink address and review the full public destination. Turn off Arkade and Bitcoin on-chain for Lightning only. Choose **Publish alias changes** to sign. Future Lightning payments to this alias go to that account. You can restore the wallet as receiver with another signed change. Leaving the receiver unchanged preserves the registered destination, even if you saved a different local preference.

This comparison covers native Arkade Lightning receivers and Blink on public `@daemon.satspath.com` and founders’ `@satspath.com` aliases. Other external addresses, BOLT 12 offers and the reserved legacy names keep their previous behavior. An ordinary Lightning address lookup alone never authorizes a SatsPath payment.

On the SatsPath home card, **Ark disabled** lists matching directory entries with Arkade explicitly switched off. Choose **Manage** to open **Payment rails** with that alias selected. Opening the panel does not change any payment route. A failed DNS check alone never marks an alias as disabled.

The selector includes matching directory entries even when the Arkade payment record is disabled. A directory match alone cannot verify a receiving address. The wallet checks the registered address digest and signs a short-lived change for that alias, its current revision and the selected methods. This requires the wallet that owns the registered Arkade address. The service keeps all three destinations so they can be reactivated.

A rail-only signature uses the original v1 message. An explicit receiver update uses v2 and binds the destination or a null value for the native wallet. A BOLT 12 registration cannot be replaced through this form.

Acceptance queues publication. The wallet checks the revision and active settings again before showing confirmation. DNS caches may show old records for up to five minutes. Nostr relays can take longer. Before comparing mainnet routes on the hosted site, the wallet asks the registry for the alias without sending the amount. Pending changes pause comparison. Disabled methods are excluded even when DNS still advertises them. Enabled methods still require all payment proofs. Disabling a method removes it from new discovery through the alias. It cannot revoke an address, offer or invoice someone already has.

### Hosted Lightning verification

When Lightning is active for the native wallet or Blink and Arkade is disabled, the primary TXT record contains `bitcoin:?sp-profile-hash=<sha256>`. The hash commits to a canonical Lightning-only profile at `https://<domain>/.well-known/satspath/<name>`. Its identity is the service’s existing per-alias key. This profile is separate from the Nostr relay copy. The wallet checks the DNSSEC commitment, WASM signature, exact alias and method, revision and proof lifetime. It never accepts a raw LNURL as a substitute for those checks.

After invoice consent, the wallet at `https://daemon.satspath.com` sends the alias, amount, profile hash and a fresh random challenge to `POST https://daemon.satspath.com/api/aliases/invoice`. This same-origin request omits credentials and the page path. The service and Lightning provider see the amount. The service verifies that the registered Arkade session still returns the correct Bitcoin boarding address, then uses the registered Lightning receiver. For native payments it requests the Lightning option from that session. For Blink the signed profile includes the registered address and the label `Blink LNURL v1`. The service checks the provider identifier, callback host and amount limits. The BOLT11 description hash must match the exact LNURL metadata for that receiver. It checks the current revision again before signing the exact invoice, its payee, expiry, alias, profile hash, amount and challenge. It never signs an invoice supplied by the payer.

Arkade’s plain-description invoices use this separate attestation because the standard Lightning Address handoff expects a metadata hash. The wallet verifies the alias signature, BOLT11 signature and actual payee before requesting a quote. A missing or stale commitment, pending change, provider mismatch, invalid signature or reused response excludes the route. A new comparison is required after quote expiry. Standard signed profiles still follow the SDK’s normal Lightning Address checks.

## Activity and historical receipts

Activity and receipts show the payment method when the wallet can identify it. For sends, the receipt separates the paid alias from the underlying destination. If two aliases resolve to one Arkade address, each payment retains the name recorded for its own transaction ID. For incoming LNURL payments, **Received at** identifies the receiving address recorded by the provider. Several SatsPath names can share this address, so the wallet cannot infer which one the payer entered or who paid.

New outgoing SatsPath payments store the canonical alias with the local transaction ID only if the verified rail and destination match the funded payment. Activity and the receipt show the alias. The actual destination remains available to copy. The local activity metadata limit is 250 entries. A restored wallet may lack those labels. When an older send has a stored Arkade destination and no saved alias, recent activity, history and receipts label all verified matches as **current**. Each list matches address hashes locally against one directory response and rechecks only matching names over DNSSEC. This can reveal those names to the DNS providers. Matches expire and are never written into the original receipt. The name originally entered cannot be reconstructed from the address. Incoming payments do not reveal the sender’s alias.

## Automatic Nostr publication

After a confirmed registration, the service schedules publication in the Durable Object for the full alias. The wallet can close immediately. The service generates a separate signing key for each name and keeps it in that object. That key signs directory profiles. The owner key used for strict payments is derived and controlled separately by each wallet.

The service publishes a [kind 0 metadata event](https://github.com/nostr-protocol/nips/blob/master/01.md) with the alias, NIP-05 identifier and, when enabled, Lightning address. It also signs a SatsPath profile and publishes it in a kind 30078 event. The profile lists the confirmed payment destinations. Public relay copies can outlive the registration. The service publishes its NIP-05 mapping only after a relay returns both exact events. It retries delivery to obtain two confirmations, reusing the signed events. Profiles last 30 days and renewal starts seven days before expiration. A pending renewal keeps the last confirmed author discoverable while that profile remains valid.

## Optional Nostr lookup

In **SatsPath → Public keys → Verify via Nostr**, select one of the wallet’s DNSSEC-verified aliases or enter an alias and optionally its trusted 64-character hex Nostr author key. A pinned author skips the domain lookup. Otherwise `resolveNostrAlias` from `@satspath/wasm/wallet` obtains the key from the domain’s [NIP-05](https://github.com/nostr-protocol/nips/blob/master/05.md) mapping. This exposes the queried name to the domain. The wallet queries its configured relays for kind `30078` with `d=satspath-profile:<alias>`. Relays can see that filter.

The SDK checks the newest matching signed event, detects conflicts, verifies the SatsPath envelope with WASM and checks the alias, author, expiry and revocation. This lookup is read-only and returns `paymentAuthorized: false`. The optional lookup does not store a payment pin. The separate send flow records the identity on explicit confirmation. Nostr discovery cannot replace the DNSSEC commitment, receiver key and invoice checks required by automatic Lightning routing.

## Review, expiry, and confirmation

1. Review the selected rail, verified alias, destination or invoice, amount, estimated fee and total, network, proof source (and DNS record name for DNSSEC proofs), routes checked, and expiry.
2. Automatic quotes last **at most 60 seconds**, capped by the earliest of the route price, quote validity, and DNSSEC/profile proof expiry. Use **Compare routes again** at any time (or after expiry) to fetch a fresh comparison.
3. Import the verified destination or invoice (along with the quoted `pendingLnSend` for Lightning) into **Send**. The wallet revalidates the result with `validateSatspathBinding` before applying.
4. Select **Continue**, review the final details, and explicitly press **Tap to Sign** to authorize payment. There is **no auto-send** and **no automatic higher-fee fallback** if the selected route expires, fails, or changes. Neither Lightning nor Arkade deducts fees from the verified recipient amount, and SatsPath on-chain sends never deduct fees from the bound amount on send-max.
5. An expired quote/proof, changed network/operator/wallet, invalid quote, mixed target, or insufficient spendable balance blocks payment.

To change a verified off-chain amount, remove verification and compare routes again. Editing or replacing the recipient drops the binding. Only the recipient pin and normal wallet activity records persist.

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

Run `pnpm vitest run src/test/lib/satspathAuto.test.ts` to check route selection with a 2,500-sat regtest invoice from a disposable LND node. The tests simulate discovery and quotes, compare Lightning and on-chain fees with Arkade disabled, and check that Arkade wins a zero-fee tie when available.

Run `pnpm vitest run src/test/lib/{hostedInvoice,hostedLightning,satspathProfile,satspathAuto,recipientTrust}.test.ts` for the hosted mainnet flow. These tests generate disposable signing keys and synthetic BOLT11 invoices locally. They cover proof validation, invoice substitution, consent, network restrictions and fee selection.

Run the following commands from the repository root to reproduce the CI smoke check.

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

In **SatsPath → Transfer alias**, use **New wallet** first. Enter the existing alias, sign and copy the 15-minute public offer. This shares the payment destinations and public contract parameters with the hosted service. Use only a wallet you control. Never paste a seed or private key. On the current wallet, paste that offer, verify the alias and compare all three destinations against the new device. Signing transfers future control of that alias. Existing balances and other aliases stay with the old wallet.

The service checks the two wallets’ signatures, reconstructs the Ark and boarding scripts and checks the Lightning provider binding. This flow supports hosted, fully registered mainnet aliases with compatible Arkade contracts and a single signing identity. An invite or a saved public key cannot authorize changes. The per-alias Nostr identity stays with the service. Keep both wallets until DNS, Lightning and Nostr have converged. Acceptance queues publication. Cached records can still point to the old wallet.

If a mobile network blocks direct DNS over HTTPS, the hosted site may relay the public SatsPath DNS question and chain queries to the same two providers. This reveals those questions to the host. The browser SDK still checks both DNSSEC chains and consensus.

### Worker integration

The private deployment uses the changes in `server/aliases/worker.patch` against the previous Worker release (642d660b). Copy the DNS, transfer and replace modules alongside the Worker entrypoint. Bundle ownership.mjs as browser ESM against this checkout’s SDK with esbuild. Run `node --test server/aliases/*.test.mjs` and the Worker tests before deployment. Preserve Durable Object bindings, alarms and existing DNS configuration. The two hosted domains share zone quota. Each full alias uses two TXT records. Check remaining quota before a registration event.

### Passkey aliases v2

On production mainnet, **Settings → My identity** offers passkey access when `WALLET_ALIAS_V2` is `preview` or `true`. Preview keeps wallet-backed onboarding at the normal URL. Turning the flag off hides the new controls. It does not revoke registered credentials.

- **Aliases with passkeys → Create alias** opens independent registration. Founders still requires an invitation. **Sign in** opens an alias through the device credential picker. Independent aliases keep their signed route editor. The active in-wallet session is held in memory for that wallet instance. Sign in again after a reload and retain your own copy of any descriptor.
- **Verified wallet alias → Single-alias passkey → Add passkey** links a credential with view-only access by default. Choose **Allow destination changes** in the original wallet, then **Sign in** to switch payment methods, select Blink or the original Lightning receiver, and manage BIP-353 destinations. Each change requires a fresh signature. Existing BOLT 12 restrictions and Bitcoin address proofs still apply. **Revoke editing** invalidates the grant even for existing sessions. Previously submitted changes may still publish. Only the original wallet can grant access, change public keys or release the alias. Use **Unlink passkey** and confirm to revoke future sign-ins, then remove the entry from the device credential manager if desired. A lost passkey does not prevent unlinking with the original wallet.
- Linking requires the live Ark owner and a fresh wallet signature over the action, name and credential. Status checks and revocation also use signed challenges. The Worker rechecks the current Ark owner at login. The link is stored separately from the V2 payment registry. No payment destination, DNS record, public key or transfer authorization changes.

The private Worker serves `/api/aliases/v2/*` only on `https://daemon.satspath.com`. The WebAuthn RP ID stays `daemon.satspath.com` for both alias domains. A single SQLite-backed Durable Object serializes v2 claims, credential lookups, revision changes and nonce consumption in transactions. Its alarm removes expired challenges in batches. Keep its binding and registry name stable across releases.

1. In a staging checkout of the private Worker with the alias patches above and `server/deploy/wallet-assets.patch` applied, set `WALLET` to the absolute path of this checkout and run the following commands.

   ```sh
   git apply --check "$WALLET/server/aliases/v2-worker.patch"
   git apply "$WALLET/server/aliases/v2-worker.patch"
   cp "$WALLET/server/aliases/v2.mjs" "$WALLET/server/aliases/v2-worker.mjs" "$WALLET/server/aliases/lightning.mjs" .
   node --test *.test.mjs
   wrangler deploy --dry-run
   ```

2. Verify that `index.mjs` exports `AliasV2`, the `ALIAS_V2` binding is present and the `alias-v2` migration follows all existing migrations. If the private config uses an inline bindings array, add the new entry to that array. Check that rate limit namespace `49176` is unused. The initial policy allows 60 requests per minute per IP at each Cloudflare location. Check shared-network traffic before adjusting it.
3. Set `FOUNDERS_CODE` as an encrypted Worker secret in the target environment using the dashboard or the interactive `wrangler secret put FOUNDERS_CODE` prompt during the edge release. Keep the value out of files, request logs and build variables. If absent, registration under `satspath.com` is denied. The Vite mock code has no production fallback.
4. Confirm that the Worker route covers the v2 prefix and that cache rules respect `no-store`. Keep WAF protection active and verify the API returns JSON rather than an HTML challenge. Exclude request bodies and credentials from traces. POST requests require the exact wallet origin and accept no query string. Registration, login and updates require JSON of at most 16 KiB.
5. Run `node --test server/aliases/v2.test.mjs` in the wallet checkout. Test `GET /api/aliases/v2/available` without parameters for HTTP 400 JSON, then check a test alias with a passkey through registration, lookup, login and update before enabling the UI. Confirm old alias routes still work.

**Release constraints.** The Worker rejects protected names, retired names and existing legacy rows. After validation, V1 reserves the full alias in the same registry transaction system used for passkey registrations. A V1 reservation survives a failed publication so V1 can retry. Keep this guard active even when the V2 UI or Lightning delegation is disabled. Verify [Lightning delegation](lightning-delegation.md#deployment) separately. Publishing BIP-353 and signed Nostr profiles remains a separate integration.

For the wallet document, review HTTPS redirects and certificate coverage before enabling HSTS on the wallet host. Start with a short lifetime and leave subdomains and preload out of the initial rollout. A suitable Permissions Policy for the wallet is `camera=(self), publickey-credentials-create=(self), publickey-credentials-get=(self), microphone=(), geolocation=()`. Test QR scanning, passkeys and embedded providers first. Apply at the edge or coordinate changes to the [pinned header files](../server/deploy/README.md) and the Worker asset header allowlist.

### WebKit verification

When WebKit refuses to instantiate the compiled SDK in the page, the production build can run hosted alias discovery and Nostr signature verification in a second mode of the isolated compiler worker. This mode checks a build-time SHA-256 digest of the SDK bytes, has no network access and accepts discovery, verification and separate wallet adapter jobs. iPhones on the hosted wallet use this mode directly for display checks. DNS packets go through the same two-provider transport and local DNSSEC checks. A manual retry prefers the hosted relay for 30 seconds. The UI reports a short error code instead of exposing resolver details or wallet data. The separate prepare operation supports hosted mainnet DNSSEC names for Ark and on-chain payments. For hosted Lightning the page fetches the exact well-known profile and passes its bytes to the isolated verifier for signature and canonical profile checks. The worker itself only requests DNS packets and fixed Arkade operator metadata from the page. The normal handoff checks still run before signing. Display results never authorize payments.

### External Lightning addresses and BOLT 12 offers

On mainnet, expand Lightning from another wallet (optional) under Public keys, when claiming an alias, or in Transfer alias. The default is the current wallet. Select an external Lightning address or a BOLT 12 offer. The two are mutually exclusive. Saved choices belong to the local wallet. A claim adds the selected destination to the signed Nostr Lightning method. The Nostr contact card keeps the hosted alias. The verified Arkade LNURL remains necessary for the Lightning address and ownership checks. A public offer does not prove control of the node. Review the full value before claiming. Use Link wallet with your current alias and the same destinations to sign a replacement or remove the offer. Changing local preferences alone does not edit a published alias.

For an external address, the hosted Lightning address returns the provider’s LNURL-pay callback and original metadata. Any public HTTPS LUD-16 provider can be used, including providers with a separate invoice host. The wallet accepts tags, internationalized domains and the default identifier. Provider support for these features varies. The worker checks A and AAAA records using Cloudflare DNS over HTTPS, rejects mixed or non-public answers, and validates LNURL-pay metadata. It rejects redirects, private hosts, the two hosted aliases as recursive destinations, and callbacks requiring additional payer data. Use the public Internet Worker runtime without private network access. DNS preflight is not address pinning. The payer must independently validate the callback when it connects. It cannot establish ownership. Check the receiving account before confirming. A provider failure makes Lightning unavailable until recovery or a signed update. Ark and on-chain destinations are unchanged.

Only reusable mainnet offers without an amount, quantity limit or expiry are accepted for the alias. The ordinary Send and Receive screens do not handle external offers.

For the managed edge worker apply `server/aliases/bolt12.patch` after `worker.patch`, then `external-lightning.patch`, `public-lightning.patch`, `rails.patch`, `hosted-lightning.patch` and `blink.patch`. Copy the current `transfer.mjs`, `blink.mjs`, `external.mjs`, `replace.mjs`, `authoritative.mjs` and `hosted-lightning.mjs` from `server/aliases/`. Run `node scripts/build-offer-validator.mjs PATH_TO_EDGE` from the repository root to bundle the offer validator and `hostedInvoiceTerms`. Run `node --test *.test.mjs` in the staged edge directory before deployment. Route the well-known profile path on both managed domains and the invoice POST path on the daemon domain to this worker.

Deploy the worker changes before enabling the wallet UI. The wallet reads and updates `/api/aliases/rails`. The worker queues each change. It publishes a signed profile commitment for eligible Lightning aliases and a non-payment marker for other disabled records. It also updates the directory and refreshes Nostr. Existing eligible aliases with an old disabled marker migrate through a new revision when the alarm runs. Opening the alias settings schedules the alarm if needed. Allow for DNS cache expiry. Lightning discovery reads the active methods from the alias registry. Private DNS installations also require the updated `server/aliases/authority.py` and the existing `publisher.patch` integration.

Passkey-controlled (v2) aliases use a separate resolver with an approved provider list. See [Lightning Address delegation](./lightning-delegation.md).

An alias can also publish a rotating on-chain address of the owner's wallet, a BOLT12 offer, or both, in one BIP-321 URI at its standard BIP-353 name. It is off by default and needs the separate Ark record. See [BIP-353 on-chain](./bip353.md).

### In-person alias QR

The main SatsPath alias code uses the SatsPath mark on a white background in both themes. In **Receive → Other formats**, choose **Lightning address · QR** to show the verified Lightning address without a scheme or amount.

Choose **SatsPath QR** in the same menu to select a verified alias or add an amount. The QR contains `satspath:user@domain` with an optional whole-satoshi amount such as `?sats=1000`. Invalid amounts hide the QR. Other parameters are rejected. The QR disappears if verification expires.

On WebKit the wallet fetches public operator information in parallel with DNSSEC, without including the alias or credentials. Ark verification allows up to 20 seconds total across operator key attempts for cold DNSSEC and operator lookups. Pricing still uses the 8-second budget and all expiry checks apply.

The SatsPath QR sheet also offers direct Bitcoin, Arkade, Lightning and BIP21 requests for the verified destinations. An exact amount omits reusable Lightning addresses from direct requests because they cannot specify an invoice amount. Offers are not converted to Lightning addresses. Use SatsPath for dynamic resolution. Direct codes can retain old destinations after a route change. Tap the request to copy it. On the main screen with a manually selected alias, tapping the name copies the alias and the copy button copies the complete request.

Scanning a QR with an amount opens a fee comparison automatically. Without an amount, enter sats and request comparison. Automatic previews never request a Lightning invoice. To include Lightning, explicitly request comparison with an invoice. Review the selected destination, fee, amount and total before signing. Editing the amount or alias invalidates the quote.

### My identity and shared passkeys

On a hosted Bitcoin wallet, open **My identity → My passkeys**, select a verified alias and name a new credential. Confirm using the device prompt. If the browser presents a QR code, scan it with the phone camera. The credential starts with view access for that alias only. Select another alias of the same Ark wallet and choose **Allow viewing** to share it. **Allow destination changes** requires separate approval for each alias and passkey. Each payment change still needs its own signature.

Sign in once and use the alias selector to switch between permitted aliases. The wallet can remove access for one alias, revert editing to view-only or remove a credential from the entire identity. Removal does not delete a passkey from a device manager. An identity supports eight named credentials and twelve alias links per credential. Existing single-alias credentials and independent aliases remain separate. Credentials do not recover funds or authorize transfers.

**Transfer alias** is also available from Public keys. In the new wallet generate a signed code, then review it in the current wallet and compare all destinations before signing. Keep both wallets until publication is verified. Funds stay in the original wallet. A transfer invalidates access to the transferred alias without affecting the rest of the identity.
