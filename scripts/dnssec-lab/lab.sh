#!/bin/sh
set -eu
docker run --pull=never --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges --cpus=1 --memory=512m --pids-limit 64 --tmpfs /tmp:rw,nosuid,nodev,noexec,size=192m,mode=1777 satspath-dns-lab:local < run.py
