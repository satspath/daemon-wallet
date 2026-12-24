# Hosted alias browser tests

Check out daemon-wallet-worker beside daemon-wallet or set ALIAS_EDGE to its absolute edge directory. Install the wallet dependencies and Playwright Chromium or set CHROMIUM_PATH to an installed Chromium executable. From the wallet root run

```sh
pnpm exec playwright test -c playwright.alias.config.ts
```

The tests mount AliasPanel with a synthetic wallet. Playwright intercepts the hosted origin and passes registrations to the sibling Worker in memory. Arkade, provider discovery, DNS and storage use fixtures. No live invite, payment or DNS publication is needed.

Both public and founder claims accept a Lightning Address or the bech32 LNURL-pay for its HTTPS /.well-known/lnurlp/user endpoint. Arbitrary provider URLs cannot be represented by the hosted Lightning Address field. Arkade activation is still required for the underlying receiver. The tests check the alias payment metadata, reject a wrong founder code, and verify two successive publications of all three keys. Local saves leave the registry alone. Under Public keys, save the edits, select the alias in Payment rails, review the old and new values, check the publication box and publish. The wallet signs the full set. Omitting a previously published key removes it from the next card. Existing public copies may persist.

The test uses a generated Ark owner and mock discovery. It checks rejection of a modified request, committed Worker state, signed Nostr card contents and persistence of local edits after reload. DNS writes and relay acknowledgements are simulated. The hosted profile signer and payment destinations are independent of these declared keys.

## Checking a publication

Saving keys on a device does not sign an alias update. Review the selected alias, approve the proposed
keys in Payment rails and publish. Registry confirmation covers the committed revision. To check relay
delivery, use Verify via Nostr without a pinned author. The wallet checks the payment profile separately
from the latest signed kind 0 card and compares its declared keys with the alias registry. Pinning an
author skips registry access. A matching card confirms the declaration, not control of the declared keys.

## Automatic key publication

In Payment rails select the wallet-owned alias and choose Detect and publish keys.
Daemon verifies the hosted payment profile, compares its destinations with the wallet and
registry, and checks that the identity matches the Nostr author. The Arkade operator is
included only for active Ark payments. Hosted Lightning supplies no fixed receiver key.
Existing declarations are preserved, and conflicts require manual review. Only the
wallet can authorize the update. Verification via Nostr remains separate from registration.
