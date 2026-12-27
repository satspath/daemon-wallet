#!/usr/bin/env bash
# Called only for a tested, current master in the protected production environment.
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?}" "${GITHUB_SHA:?}" "${WALLET_WORKER_SOURCE:?}" "${GH_TOKEN:?}"
: "${CLOUDFLARE_ACCOUNT_ID:?}" "${CLOUDFLARE_API_TOKEN:?}"
[[ "$GITHUB_SHA" =~ ^[a-f0-9]{40}$ ]]
[[ "$WALLET_WORKER_SOURCE" =~ ^satspath/[a-zA-Z0-9._-]+@[a-f0-9]{40}$ ]] || {
    echo '::error::Expected a satspath repository pinned to a full Worker commit SHA.'
    exit 1
}

BIP353=${BIP353:-off}
LIGHTNING_DELEGATION=${LIGHTNING_DELEGATION:-off}
[[ "$LIGHTNING_DELEGATION" =~ ^(on|off)$ ]]
[[ "$BIP353" =~ ^(on|off|withdraw)$ ]]
wallet=$(pwd)
stage=$(mktemp -d "$RUNNER_TEMP/worker.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
# The private source, test output and Wrangler diagnostics must stay out of public logs.
phase='fetch private Worker'
trap 'echo "::error::Failed to $phase. Wallet deployment stopped."' ERR
cloud_token=$CLOUDFLARE_API_TOKEN
check_token=${RELEASE_CHECK_TOKEN:?}
unset RELEASE_CHECK_TOKEN
unset CLOUDFLARE_API_TOKEN
gh api "repos/${WALLET_WORKER_SOURCE%@*}/tarball/${WALLET_WORKER_SOURCE#*@}" > "$stage/source.tgz" 2>"$stage/fetch.log"
unset GH_TOKEN
mkdir "$stage/source"
tar -xzf "$stage/source.tgz" --strip-components=1 -C "$stage/source" 2>"$stage/unpack.log"

phase='stage the alias patch'
cd "$stage/source"
if [[ ! -f wrangler.toml ]]; then cd edge; fi
git apply --check "$wallet/server/aliases/v2-worker.patch" 2>"$stage/patch.log"
git apply "$wallet/server/aliases/v2-worker.patch" 2>>"$stage/patch.log"
cp "$wallet"/server/aliases/{v2,v2-worker,lightning}.mjs .
cp -R "$wallet"/bip353-bundle/{bip353-worker.mjs,dnssec-sdk.mjs,bip353-sdk} .
phase='run the private Worker tests'
node --test ./*.test.mjs >"$stage/test.log" 2>&1

phase='bundle the Worker'
npm install --prefix "$stage/tools" --ignore-scripts --no-audit --no-fund wrangler@4.176.1 >"$stage/install.log" 2>&1
wrangler="$stage/tools/node_modules/.bin/wrangler"
export WRANGLER_SEND_METRICS=false WRANGLER_HIDE_BANNER=true
"$wrangler" deploy --dry-run --var "WALLET_REVISION:$GITHUB_SHA" >"$stage/build.log" 2>&1
phase='verify the existing Worker secret'
export CLOUDFLARE_API_TOKEN=$cloud_token
"$wrangler" secret list --format json 2>"$stage/secret.log" | jq -e --arg mode "$BIP353" '
  any(.[]; .name == "FOUNDERS_CODE") and
  ($mode == "off" or (any(.[]; .name == "BIP353_KEY") and any(.[]; .name == "DNS_ZONE_ID") and
  any(.[]; .name == "DNS_TOKEN" or .name == "BIP353_DNS_TOKEN")))' >/dev/null
phase='deploy the Worker'
"$wrangler" deploy --keep-vars --var "LIGHTNING_DELEGATION:$LIGHTNING_DELEGATION" --var "BIP353:$BIP353" --var "WALLET_REVISION:$GITHUB_SHA" >"$stage/deploy.log" 2>&1
unset CLOUDFLARE_API_TOKEN cloud_token
cd "$wallet"
phase='verify the deployed Worker'
RELEASE_CHECK_TOKEN="$check_token" node server/deploy/verify-worker.mjs "$GITHUB_SHA"
