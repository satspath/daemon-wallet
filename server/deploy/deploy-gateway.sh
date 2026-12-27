#!/usr/bin/env bash
# Operator-only. Both revisions must have been reviewed before deployment.
set -euo pipefail
[[ $# == 2 && $1 =~ ^[a-f0-9]{40}$ && $2 =~ ^[a-f0-9]{40}$ ]] || {
  echo "Usage: $0 WALLET_FULL_SHA WORKER_FULL_SHA" >&2
  exit 2
}
wallet=$(cd "$(dirname "$0")/../.." && pwd)
worker=${WORKER_DIR:-"$wallet/../daemon-wallet-worker"}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
for suffix in '' _test; do
  git -C "$wallet" show "$1:server/aliases/authority$suffix.py" > "$tmp/authority$suffix.py"
  git -C "$worker" show "$2:dns/gateway$suffix.py" > "$tmp/gateway$suffix.py"
done
cd "$tmp"
sha256sum authority.py gateway.py > checksums
python3 -B -m unittest authority_test gateway_test
sha256sum -c checksums
python3 -c '
import json, pathlib
print(json.dumps({name:pathlib.Path(name).read_bytes().decode() for name in ("authority.py","gateway.py")}))
' | ssh -o BatchMode=yes -o StrictHostKeyChecking=yes ubuntu@40.160.151.237 \
  'sudo -n /usr/bin/python3 -IB /usr/local/lib/satspath-recovery/deploy_gateway.py'
