"""Export directory-visible TXT RRsets for private comparison only."""
import base64
from concurrent.futures import ThreadPoolExecutor
from functools import partial
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

import dns.flags
import dns.message
import dns.rdatatype

from snapshot import directory, HOSTS

ZONES = tuple(f"user._bitcoin-payment.{rail}{host}"
              for host in HOSTS for rail in ("", "btc.", "ark."))


def lookup(provider, fqdn):
    query = dns.message.make_query(fqdn + ".", "TXT", want_dnssec=True, id=0)
    wire = base64.urlsafe_b64encode(query.to_wire()).decode().rstrip("=")
    answer = dns.message.from_wire(subprocess.check_output([
        "curl", "-fsS", "--max-time", "12", "--retry", "2",
        "-H", "Accept: application/dns-message",
        f"https://{provider}/dns-query?dns={wire}"]))
    if (not query.is_response(answer) or not answer.flags & dns.flags.AD
            or answer.flags & dns.flags.TC or answer.rcode() not in (0, 3)):
        raise ValueError("unverified response")
    records = [r for r in answer.answer if r.rdtype != dns.rdatatype.RRSIG]
    if not records:
        return None
    if (len(records) != 1 or records[0].name != query.question[0].name
            or records[0].rdtype != dns.rdatatype.TXT or len(records[0]) != 1):
        raise ValueError("unexpected RRset")
    return [chunk.hex() for chunk in records[0][0].strings]


# Public DNS inventory also includes legacy records outside the hosted directory.
LEGACY = ("chello@satspath.com", "chello@daemon.satspath.com",
          "mutinynet-ark@satspath.com", "signet-onchain@satspath.com")


def profile_pins(path, entries):
    path = path.resolve()
    if path.is_relative_to(Path(__file__).resolve().parents[2]):
        raise ValueError("trusted inventory must be outside checkout")
    with path.open("rb") as source:
        pins = json.loads(subprocess.check_output(
            ["node", str(Path(__file__).with_name("profile-pins.mjs"))], stdin=source))
    for alias, pin in pins.items():
        if alias not in entries or pin["arkDigest"] != entries[alias]:
            raise ValueError("profile inventory does not match directory")
    return pins


def inspect(item, pins=None):
    alias, digest = item
    label, host = alias.split("@")
    rows = {}
    expected = (pins or {}).get(alias)
    for rail in ("", "btc.", "ark."):
        zone = f"user._bitcoin-payment.{rail}{host}"
        first, second = [lookup(provider, f"{label}.{zone}")
                         for provider in ("dns.google", "cloudflare-dns.com")]
        if first != second:
            raise ValueError("resolvers disagree")
        if rail == "ark." and expected is not None:
            if (not first or digest is None or expected["arkDigest"] != digest
                    or bytes.fromhex("".join(first)) != b"bitcoin:?sp-profile-hash=" + expected["hash"].encode("ascii")):
                raise ValueError("split profile mismatch")
            rows[zone] = first
            continue
        if first is None:
            continue
        value = bytes.fromhex("".join(first))
        if digest is not None:
            marker = re.fullmatch(rb"satspath-rail-disabled=v1;rail=ark;sha256=([0-9a-f]{64})", value)
            if value.startswith(b"bitcoin:?ark="):
                actual = hashlib.sha256(value.split(b"=", 1)[1]).hexdigest()
            elif marker:
                actual = marker[1].decode("ascii")
            elif rail == "ark.":
                raise ValueError("unverified split destination")
            else:
                actual = None
            if actual is not None and actual != digest:
                raise ValueError("directory mismatch")
        rows[zone] = first
    if f"user._bitcoin-payment.{host}" not in rows:
        if digest is None or f"user._bitcoin-payment.ark.{host}" not in rows:
            raise ValueError("missing standard record and verified split destination")
    return label, rows


def main():
    if len(sys.argv) not in (2, 3):
        raise SystemExit("usage: mirror.py OUTPUT [TRUSTED_SPLIT_PROFILES]")
    initial = directory()
    pins = profile_pins(Path(sys.argv[2]), initial) if len(sys.argv) == 3 else {}
    zones = {z: {} for z in ZONES}
    entries = dict.fromkeys(LEGACY)
    entries.update(initial)
    with ThreadPoolExecutor(3) as pool:
        for name, rows in pool.map(partial(inspect, pins=pins), entries.items()):
            for zone, chunks in rows.items():
                zones[zone][name] = chunks
    if initial != directory():
        raise ValueError("directory changed")
    path = Path(sys.argv[1]).resolve()
    if path.is_relative_to(Path(__file__).resolve().parents[2]):
        raise ValueError("export outside checkout")
    path.touch(mode=0o600, exist_ok=False)
    path.write_text(json.dumps(zones, sort_keys=True))
    print(len(entries), "names", sum(map(len, zones.values())), "TXT records")


if __name__ == "__main__":
    main()
