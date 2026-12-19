# SatsPath Test Fixtures

- `sdk-signed-onchain.json` — copied verbatim from `satspath-sdk` `crates/satspath-wasm/tests/fixtures/sdk-signed-onchain.json` (canonical source: `satspath/satspath` commit `2141ec422bf96f0c8193c5b209885c6ef015d819`, `crates/satspath-conformance/vectors/sdk-signed-onchain.json`).

Public **REGTEST** conformance vector only; contains no private keys, seeds, or credentials. Used by `scripts/test-satspath.mjs` to exercise real signed-profile verification offline against `example.com`.
