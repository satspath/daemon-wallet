#!/usr/bin/env bash
set -euo pipefail
umask 077
: "${WALLET_VPS_HOST:?}" "${WALLET_KNOWN_HOSTS:?}" "${WALLET_DEPLOY_KEY:?}" "${GITHUB_SHA:?}"
[[ "$GITHUB_SHA" =~ ^[0-9a-f]{40}$ ]]
[[ "$WALLET_VPS_HOST" =~ ^[0-9.]+$ ]]
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
printf '%s\n' "$WALLET_DEPLOY_KEY" > "$tmp/key"
unset WALLET_DEPLOY_KEY
printf '%s\n' "$WALLET_KNOWN_HOSTS" > "$tmp/hosts"
target=(ssh -F /dev/null -T -i "$tmp/key" -o IdentitiesOnly=yes -o BatchMode=yes
        -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$tmp/hosts" -o ConnectTimeout=15
        -o ServerAliveInterval=15 "wallet-deploy@$WALLET_VPS_HOST")
"${target[@]}" "deploy $GITHUB_SHA" < wallet.tar.gz
for attempt in {1..6}; do
    if "${target[@]}" "verify $GITHUB_SHA" < /dev/null; then
        if node server/deploy/verify.mjs "$GITHUB_SHA"; then
            exit 0
        elif [[ $? -eq 78 ]]; then
            echo '::warning::Verified the active release and mainnet bridge on the VPS. The runner received a Cloudflare browser challenge.'
            exit 0
        fi
    fi
    sleep 5
done
echo 'Health check failed, restoring the previous release.' >&2
"${target[@]}" "rollback $GITHUB_SHA" < /dev/null
exit 1
