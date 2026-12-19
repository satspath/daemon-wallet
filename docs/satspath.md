# SatsPath alias payments

Open **Send → Pay with SatsPath** for a BTC payment. Select the payment method, enter an alias such as `alex@example.com` and enter a positive whole number of sats. The sheet is unavailable for asset transfers, designated currency accounts and external app payment intents.

## Supported networks

| Wallet network | On-chain Bitcoin | Lightning | Arkade |
| --- | --- | --- | --- |
| Bitcoin mainnet | Yes | Yes | Yes |
| Testnet | Yes | No | Yes |
| Signet | Yes | Yes | Yes |
| Regtest | Yes | Yes | Yes |
| Mutinynet | No | No | Yes |

These are eligibility checks. Lightning still needs a compatible solver and Arkade needs a supported HTTPS operator. The wallet has no Lightning solver discovery on testnet. The wallet maps Bitcoin mainnet (`bitcoin`) to the [browser SDK](https://github.com/satspath/satspath-sdk/blob/main/docs/SDK_QUICKSTART.md) network `mainnet` and requires results labeled `bitcoin`. The SDK's separate non-payable mainnet inspection API never authorizes a payment. Direct payments outside SatsPath retain the wallet's usual network support.

## Verification

Obtain public keys through an independent channel. Use compressed public keys of 33 bytes (66 hex characters beginning with `02` or `03`). Never paste a seed or private key.

- **On-chain Bitcoin** uses a BIP-353 DNSSEC record by default. Alternatively, choose a signed profile and enter its identity public key. Select **Resolve & verify**. The resulting Bitcoin URI must have a single address and the exact amount.
- **Lightning** requires the signed profile's identity public key and the receiving Lightning node's public key. **Request & verify invoice** authorizes the SDK to contact the profile, check ownership and request a BOLT11 through LNURL-pay. The SDK verifies the recipient against the receiver key. The wallet checks the invoice network, payment hash, expiry and exact amount in millisatoshis. At resolution the earliest expiry must be at least 60 seconds away.
- **Arkade** requires the operator's public key, independently obtained from the operator. The SDK looks up the alias with DNSSEC and checks the wallet's active HTTPS operator at `/v1/info`, including network and amount limits. The wallet requires a single Ark destination and exact amount in the returned Bitcoin URI, using canonical `ark1` addresses on Bitcoin mainnet and `tark1` addresses on supported test networks. Both the recipient and the wallet's own Ark address must match the expected network prefix and pinned operator key at import, on continue, and after awaiting the wallet's address at signing.

No lookup happens while typing. The SDK receives no spending credentials. Resolution uses `createWalletAdapter(sdk).prepare(...)` from the pinned package. The wallet discards pending results if the method, input, provider, network or relevant permissions change. A failed request leaves the user on the selected method.

## Review and confirmation

1. Review the alias, method, destination, amount, network, proof and expiry. Import the verified invoice or address into **Send**.
2. Select **Continue**. For Lightning the wallet requests a quote for that exact invoice. If the quote fails, select **Continue** again to retry while the invoice is valid. Verify the displayed fees and total. Arkade uses the wallet's native off-chain send. Neither method deducts fees from the verified recipient amount.
3. **Tap to Sign** authorizes payment. A changed method, mixed targets, changed operator, expired proof, invalid quote or insufficient spendable balance blocks payment. A Lightning quote must match the invoice hash, amount and displayed fees. Returning to the form allows a new quote. Arkade rechecks the operator against the wallet before sending.

To change a verified off-chain amount, remove verification and verify a new payment. Editing or replacing the recipient drops the binding. The wallet never automatically pays through a different method. Verification metadata stays in the send flow. Normal wallet activity records still apply.

## Dependencies and deployment

`pnpm install` installs `@satspath/wasm` from the vendored `vendor/satspath-wasm.tgz`. The wallet includes the initializer in `src/lib/satspathWasm.ts`.

Deploy the response headers in `public/_headers` or configure their equivalent on your host. **Only `/satspath-compiler.js`** may compile WASM. For that worker, replace the site-wide CSP rather than appending a second policy, or the site-wide policy will still block compilation:

```http
Content-Security-Policy: default-src 'none'; script-src 'wasm-unsafe-eval'
Cache-Control: no-cache
```

Keep both `'wasm-unsafe-eval'` and `'unsafe-eval'` out of the document CSP. Serve `.wasm` assets from the same origin with `Content-Type: application/wasm`.

## Current Limits

- Lightning is limited to signed-profile BOLT11 payments. BOLT12 and Silent Payments are unavailable through this flow.
- Browser resolution depends on CORS and DNS-over-HTTPS provider availability.
- Non-expiring pinned signed profiles (`expires_at: null`) are accepted when explicitly returned by the SDK for a pinned on-chain profile. DNSSEC and Lightning proofs always require a finite future expiry.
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
