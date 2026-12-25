#!/bin/sh
set -eu
cd "$(dirname "$0")"
test -s mirror.json
image=$(docker image inspect satspath-dns-lab:local --format '{{.Id}}')
docker volume create satspath-dns-shadow >/dev/null
docker run --rm --network none --read-only --user 0 --cap-drop ALL --cap-add CHOWN \
  -v satspath-dns-shadow:/state --entrypoint chown "$image" 65534:65534 /state
exec docker run -d --name satspath-dns-shadow --restart unless-stopped \
  --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --user 65534:65534 --memory 256m --cpus .4 --pids-limit 64 \
  --log-opt max-size=5m --log-opt max-file=2 \
  --tmpfs /tmp:rw,nosuid,nodev,noexec,size=16m,mode=1777 \
  -v satspath-dns-shadow:/state -v "$PWD/shadow.py:/shadow.py:ro" \
  -v "$PWD/mirror.json:/input/mirror.json:ro" \
  --health-cmd 'python3 -B /shadow.py check' --health-interval 5m --health-timeout 30s \
  --health-start-period 90s --entrypoint python3 "$image" -B /shadow.py
