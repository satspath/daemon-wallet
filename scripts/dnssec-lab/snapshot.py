"""Read-only preflight of published payment records. No credentials required."""
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlencode

HOSTS = ("satspath.com", "daemon.satspath.com")
DIRECTORY = "https://daemon.satspath.com/api/aliases/published"
RESOLVERS = ("https://dns.google/resolve", "https://cloudflare-dns.com/dns-query")


def read(url):
    return json.loads(subprocess.check_output([
        "curl", "-fsS", "--max-time", "15", "--retry", "2",
        "-H", "Accept: application/dns-json", url]))


def directory():
    entries = {}
    cursor = None
    while True:
        page = read(DIRECTORY + ("?" + urlencode({"after": cursor}) if cursor else ""))
        if page.get("partial"):
            raise ValueError("incomplete alias directory")
        for row in page["routes"]:
            alias = row["alias"]
            name, host = alias.split("@")
            if (host not in HOSTS or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name)
                    or alias in entries):
                raise ValueError("invalid or duplicate row")
            entries[alias] = row["digest"]
        cursor = page.get("after")
        if not cursor:
            if not entries:
                raise ValueError("empty directory")
            return entries
        if cursor != page["routes"][-1]["alias"]:
            raise ValueError("invalid cursor")


def lookup(resolver, fqdn):
    reply = read(resolver + "?" + urlencode({"name": fqdn, "type": "TXT", "do": 1}))
    if reply.get("AD") is not True or reply.get("Status") not in (0, 3):
        raise ValueError("missing authenticated DNS answer")
    answers = [r for r in reply.get("Answer", []) if r["type"] != 46]
    if not answers:
        return None
    if len(answers) != 1 or answers[0]["name"].rstrip(".") != fqdn or answers[0]["type"] != 16:
        raise ValueError("unexpected answer")
    value = answers[0]["data"]
    return json.loads(value) if value.startswith('"') else value


def inspect(item):
    alias, digest = item
    name, host = alias.split("@")
    records = []
    for rail in ("", "btc."):
        zone = f"user._bitcoin-payment.{rail}{host}"
        values = [lookup(resolver, name + "." + zone) for resolver in RESOLVERS]
        value = values[0]
        if value != values[1]:
            raise ValueError("provider mismatch")
        if rail and value is None:
            continue
        if rail:
            if not re.fullmatch(r"bitcoin:bc1p[a-z0-9]{58}", value):
                raise ValueError("unexpected Bitcoin record")
        elif (not value or not re.fullmatch(r"bitcoin:\?ark=ark1[a-z0-9]{110}", value)
              or sha256(value.split("=")[1].encode()).hexdigest() != digest):
            raise ValueError("Ark record differs from directory")
        records.append((zone, f'{name} 300 IN TXT "{value}"\n'))
    return records


def main():
    os.umask(0o077)
    out = Path(sys.argv[1]).resolve()
    if out.is_relative_to(Path(__file__).resolve().parents[2]):
        raise ValueError("choose a private directory outside this repo")
    initial = directory()
    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = list(pool.map(inspect, sorted(initial.items())))
    if initial != directory():
        raise ValueError("directory changed during export")
    out.mkdir(mode=0o700, exist_ok=False)
    files = {}
    for host in HOSTS:
        for rail in ("", "btc."):
            zone = f"user._bitcoin-payment.{rail}{host}"
            body = "".join(line for entries in rows for z, line in entries if z == zone)
            path = out / (zone + ".inc")
            path.write_text(body)
            files[path.name] = sha256(body.encode()).hexdigest()
            print(zone, len(body.splitlines()))
    (out / "SHA256SUMS").write_text("".join(f"{v}  {k}\n" for k, v in files.items()))
    print("aliases", len(rows), "without published Bitcoin TXT", sum(len(row) == 1 for row in rows))


if __name__ == "__main__":
    main()
