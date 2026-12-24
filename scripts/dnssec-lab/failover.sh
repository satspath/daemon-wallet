#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
# The lab uses Node's public fetch API and an isolated, local JSON pipe.
# Use a self-contained Linux Node binary compatible with the container.
: "${NODE_BIN:?Set NODE_BIN to an absolute path to a standalone Node 22+ executable}"
tar cf - --transform='s|.*/||' scripts/dnssec-lab/{failover.py,monitor.py,publish.mjs} \
  server/aliases/{authoritative.mjs,authority.py,replace.mjs,blink.mjs} |
  docker run --pull=never --rm -i --network none --read-only --cap-drop ALL \
    --security-opt no-new-privileges --cpus=1 --memory=512m --pids-limit 64 \
    --tmpfs /tmp:rw,nosuid,nodev,noexec,size=192m,mode=1777 \
    -v "$NODE_BIN:/node:ro" --entrypoint sh satspath-dns-lab:local \
    -c 'tar xf - && python3 failover.py'
