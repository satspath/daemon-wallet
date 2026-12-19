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
- **Explicit Lightning consent:** When Lightning is eligible for the active network and account permissions, the sheet displays a notice explaining that checking routes may contact the recipient's profile and Lightning provider to request an invoice, and uses the **Compare routes & request invoice** action. When Lightning is not eligible, the action is **Find lowest-fee route** and no invoice is requested.
- **No raw profile trust:** An unanchored profile is never trusted on its own. Signed profile discovery requires DNSSEC to independently commit to the profile via `sp-profile-hash` (SHA-256 of the canonical profile or canonical signed envelope per SatsPath core), fetched from the well-known SatsPath profile endpoint over HTTPS and bounded by DNSSEC TTL and profile expiry. Claiming an alias registers the name only; it does not publish a profile or payment routes.
- **On-chain and Lightning comparison:** One alias can compare on-chain Bitcoin and Lightning via a DNSSEC-committed signed profile. On-chain accepts a verified BIP-353 DNSSEC record (dual DNS-over-HTTPS agreement) or a committed profile returning a single valid address URI for the exact amount. Lightning uses the profile's receiver key and current proof, requests a BOLT11 invoice via LNURL-pay only after explicit consent, and validates network, payment hash, expiry, millisatoshi amount, and the native `RouteQuote`.
- **Direct Arkade:** Under the current SDK, direct Arkade requires its own BIP-353 DNSSEC instruction alone (it cannot be combined with `sp-profile-hash` in the same DNS TXT record). It must match the wallet's active HTTPS ASP origin (`/v1/info`, network, and amount limits), signer key, and own Ark address (`ark1` on Bitcoin mainnet, `tark1` on supported test networks) at selection, import, Continue, and signing.
- **Proof validity and software scope:** Checks are limited to dual DoH DNSSEC proof validity (within TTL and expiry), committed profile/signature checks, and wallet-side quote binding and explicit signing using the pinned SDK/WASM adapter with no spending credentials. The SDK's non-payable inspection API never authorizes a payment, and neither the Pay with SatsPath form nor its review sheet shows hexadecimal public keys (local own-key storage remains separate under **SatsPath identity**).

The SDK receives no spending credentials. Resolution uses `createWalletAdapter(sdk).prepare(...)` from the pinned package. The wallet discards in-flight results and active quotes whenever inputs change, the sheet closes, the wallet identity changes, or the network, operator, permissions, or spendable balance change.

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
- Does not persist aliases in contacts/recents or transaction metadata.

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
