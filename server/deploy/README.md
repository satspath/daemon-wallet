# Daemon Wallet production

A push to `master` or a manual **CI** run on that branch builds the mainnet wallet and runs the tests. A scheduled check every 30 minutes also looks for missed releases. It skips the live commit and any commit with a failed CI run. Re-run a failed job after addressing the cause. The protected `wallet-production` job downloads the tested archive, checks the current GitHub revision, installs it over SSH, and verifies the public commit, bundle digest, CSP and mainnet bridge. A failed public check requests a rollback for that revision. An older run cannot roll back a newer release.

The VPS serves the UI through the existing private Caddy origin. Cloudflare still handles API requests, alias storage, DNS and the CSP from the bundled `_headers`. The Worker uses the previous release for missing fingerprinted chunks and its packaged wallet if the origin fails. The workflow never installs server code or changes a daemon database.

## Provisioning and changes to the edge

- Restrict the GitHub environment to the `master` branch. Set `WALLET_VPS_HOST` and `WALLET_KNOWN_HOSTS` to the server IP and its verified SSH host key line. Store a dedicated Ed25519 private key in `WALLET_DEPLOY_KEY`. Keep administrator credentials outside Actions.
- On the VPS, create an unprivileged `wallet-deploy` user with no sudo access, a root-owned home and a root-owned `.ssh/authorized_keys`. Prefix the dedicated public key with `restrict,command="/usr/bin/python3 -I /usr/local/libexec/daemon-wallet-release"`. Install `receive.py` at that path as root. Only `/srv/daemon-wallet` and its `releases` subdirectory need write access for this user. The receiver accepts `deploy <full SHA>` with a gzip tar archive on standard input, or `rollback <active SHA>`.
- Install `public/_headers` as `/etc/daemon-wallet/headers` and import `wallet.caddy` inside the existing origin block, with the same origin key as the bridge. Validate Caddy with the service environment before activation. A changed CSP requires reviewing the new policy and updating both the bundled policy and the VPS copy before the next deploy.
- Follow the [alias worker instructions](../../docs/satspath.md) first. Apply `wallet-assets.patch` after `hosted-lightning.patch` and copy `wallet-assets.mjs` beside the private Worker's entrypoint. Keep the Worker bindings, signed profile routes and a tested fallback build. Changes to the Worker or the private bridge require a separate server release.

To check a deployment from a checkout, run `node server/deploy/verify.mjs "$(git rev-parse HEAD)"`. A manual rollback uses the restricted SSH command above with the current full SHA. Confirm the previous commit at `https://daemon.satspath.com/release.json`.
