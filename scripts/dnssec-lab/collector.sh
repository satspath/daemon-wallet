#!/bin/sh
set -eu
cd "$(dirname "$0")"
: "${PRIMARY_IP:?}" "${SOA_CONTACT:?}"
test -s mirror.json
image=$(docker image inspect satspath-dns-lab:local --format '{{.Id}}')
docker volume create satspath-dns-collector >/dev/null
docker run --rm --network none --read-only --user 0 --cap-drop ALL --cap-add CHOWN \
  -v satspath-dns-collector:/state --entrypoint chown "$image" 65534:65534 /state
exec docker run -d --name satspath-dns-collector --restart unless-stopped \
  --network host --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 0 --cap-add SETUID --cap-add SETGID --cap-add SETPCAP --cap-add NET_BIND_SERVICE \
  --memory 256m --cpus .4 --pids-limit 64 --log-opt max-size=5m --log-opt max-file=2 \
  -e PRIMARY_IP -e PRIMARY_IPV6 -e SOA_CONTACT -v satspath-dns-collector:/state \
  -v "$PWD/collector.py:/collector.py:ro" -v "$PWD/shadow.py:/shadow.py:ro" \
  -v "$PWD/mirror.json:/input/mirror.json:ro" \
  --health-cmd 'setpriv --reuid=65534 --regid=65534 --clear-groups python3 -B /collector.py check' \
  --health-interval 2m --health-timeout 30s --health-start-period 60s \
  --entrypoint setpriv "$image" --reuid=65534 --regid=65534 --clear-groups \
  --inh-caps=+net_bind_service --ambient-caps=+net_bind_service python3 -B /collector.py
