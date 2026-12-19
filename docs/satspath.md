# SatsPath On-Chain Alias Verification

Daemon Wallet integrates SatsPath (`@satspath/wasm`) as an explicit, opt-in address verification step inside the native Bitcoin **Send** form.

## Scope

- Available only for normal on-chain BTC sends.
- Hidden for asset sends, designated currency accounts, and external app payment intents.
- Existing inputs (Bitcoin addresses, BIP-21 URIs, Arkade addresses, BOLT11 invoices, LNURL, Lightning Addresses, and Arkade Cash vouchers) behave identically to before.
- No transaction is created, signed, or broadcast by SatsPath. The wallet keeps full ownership of recipient validation, fee calculation, limits, and final confirmation.

## Flow

1. Open **Send** and choose **Pay with SatsPath**.
2. Choose a verification mode:
   - **DNSSEC (BIP-353)** (default): queries DNS-over-HTTPS resolvers and verifies the RFC 9102 DNSSEC proof locally inside the SatsPath WASM module.
   - **Signed profile** (optional): fetches a signed profile over HTTPS and verifies its signature and on-chain ownership proof against an **independently obtained** 33-byte compressed secp256k1 identity public key (`02`/`03` + 64 hex characters).
3. Enter the recipient alias (for example `alex@example.com`), exact amount in whole satoshis, and (for signed profiles) the compressed identity public key. No requests are made while typing, and the alias is never passed to the wallet's LNURL or Branta lookups.
4. Select **Resolve & verify** to lazily import `@satspath/wasm/signed-profile`, initialize WASM via `initSatsPathWasm(sdk)`, and call `createWalletAdapter(sdk).prepare(...)`.
5. Review the exact verified destination address, whole-sat amount, network, alias, verification source, DNS record or pinned identity key, and proof expiry.
6. Select **Use verified address** to construct a fresh on-chain `SendInfo` state bound to the alias, address, exact satoshis, active network, active operator URL, and proof expiry.
7. Complete the wallet's ordinary Bitcoin send review and confirmation (**Continue** -> **Tap to Sign**).

## Supported Networks

| Active wallet network | Adapter request network | Expected response network |
| --------------------- | ----------------------- | ------------------------- |
| `bitcoin`             | `mainnet`               | `bitcoin`                 |
| `testnet`             | `testnet`               | `testnet`                 |
| `signet`              | `signet`                | `signet`                  |
| `regtest`             | `regtest`               | `regtest`                 |

`mutinynet`, `testnet4`, and unknown/empty networks fail closed with no silent fallback.

## Fail-Closed Guarantees

- **Strict request & response checks:** rejects invalid aliases, non-integer/out-of-range amounts, malformed identity keys, unexpected handoff/proof fields, wrong rails (`lightning`, `ark`, `silent_payment`), mismatched alias/amount/network, mismatched DNS name or identity pin, expired proofs, and non-onchain or multi-rail BIP-21 URIs (extra query parameters, fragments, duplicate params, percent-encoded keys, ambiguous testnet/regtest legacy addresses).
- **Exact amount binding (no max fee deduction):** SatsPath sends disable the wallet's send-max fee deduction so fees are never silently subtracted from the recipient's bound amount. If the balance cannot cover the exact amount plus network fees, confirmation fails with insufficient funds.
- **Fresh state & edit invalidation:** applying a verified address constructs a fresh `SendInfo` object without stale assets, app intents, invoices, Ark addresses, LNURL state, or contact-save ticks. Editing the recipient, amount, asset, or scanning a QR detaches the SatsPath binding.
- **Stale async protection:** any edit, verification mode toggle, sheet close, unmount, or network/operator change immediately invalidates in-flight resolutions.
- **Confirmation guards:** expiry, active network, operator URL, exact address, exact arriving satoshis, and absence of non-onchain targets/assets/app intents are re-checked at handoff, on **Continue**, on the confirmation screen (with expiry timers), and immediately before calling `payOnchain`.
- **No silent fallback:** if `@satspath/wasm` fails to load or verification fails, resolution stops with a concise neutral error.

## Privacy & Logging

- No signers, private keys, seeds, or spending credentials are ever passed to SatsPath.
- Aliases, signed profiles, identity public keys, payment URIs, and raw SDK errors are never logged.
- Entering an alias inside the SatsPath sheet never triggers LNURL or Branta requests.

## Dependencies and deployment

`pnpm install` installs `@satspath/wasm` from the vendored `vendor/satspath-wasm.tgz`. The wallet includes the initializer in `src/lib/satspathWasm.ts`.

Deploy the response headers in `public/_headers` or configure their equivalent on your host. **Only `/satspath-compiler.js`** may compile WASM. For that worker, replace the site-wide CSP rather than appending a second policy, or the site-wide policy will still block compilation:

```http
Content-Security-Policy: default-src 'none'; script-src 'wasm-unsafe-eval'
Cache-Control: no-cache
```

Keep both `'wasm-unsafe-eval'` and `'unsafe-eval'` out of the document CSP. Serve `.wasm` assets from the same origin with `Content-Type: application/wasm`.

## Current Limits

- Supports **on-chain BTC only** (no Lightning, Ark, BOLT12, or Silent Payment handoffs in this flow).
- Browser resolution depends on CORS and DNS-over-HTTPS provider availability.
- Non-expiring pinned signed profiles (`expires_at: null`) are accepted when explicitly returned by the SDK for a pinned profile; DNSSEC proofs always require a finite future expiry.
- Does not persist aliases in contacts/recents or transaction metadata.

## Testing

To reproduce the CI smoke check from the repository root:

```bash
pnpm install
pnpm exec playwright install chromium --with-deps
pnpm build
node scripts/test-satspath.mjs
```

After setup, the smoke test runs offline. Playwright intercepts the profile request and serves `src/test/fixtures/sdk-signed-onchain.json`, a public signed regtest profile from the SatsPath SDK. The real WASM resolver must return the expected on-chain address for 21,000 sats and reject a mismatched identity pin. No live profile service or regtest node is required.

The check also verifies that the worker can compile WASM while the document cannot. Building first enables the wallet’s first-launch check against `dist/index.html`.

To run the focused unit tests on Linux with two CPUs:

```bash
taskset -c 0,1 pnpm vitest run --maxWorkers 2 src/test/lib/satspath.test.ts src/test/lib/satspathWasm.test.ts src/test/screens/wallet/send-satspath.test.tsx src/test/lib/i18n.parity.test.ts
```
