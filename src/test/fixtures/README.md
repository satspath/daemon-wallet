# SatsPath Test Fixtures

- `sdk-signed-onchain.json` — copied verbatim from `satspath-sdk` `crates/satspath-wasm/tests/fixtures/sdk-signed-onchain.json` (canonical source: `satspath/satspath` commit `2141ec422bf96f0c8193c5b209885c6ef015d819`, `crates/satspath-conformance/vectors/sdk-signed-onchain.json`).
- `sdk-signed-lightning.json` — copied verbatim from `satspath-sdk` `crates/satspath-wasm/tests/fixtures/sdk-signed-lightning.json` (public **SIGNET** test vector with a 2,500-sat BOLT11 invoice).

Both the **REGTEST** on-chain and **SIGNET** Lightning vectors are public and contain no private keys, seeds, or credentials. Used by `scripts/test-satspath.mjs` to exercise real signed-profile verification offline against `example.com`.
