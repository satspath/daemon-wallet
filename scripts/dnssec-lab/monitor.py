"""Print Prometheus text metrics for signed authoritative SOA and DNSKEY sets."""
import argparse
import ipaddress
import json
from pathlib import Path
import re
import time

import dns.dnssec
import dns.flags
import dns.message
import dns.query


def signed(endpoint, zone, kind, expected):
    q = dns.message.make_query(zone, kind, want_dnssec=True, flags=0)
    reply = dns.query.tcp(q, endpoint[0], port=endpoint[1], timeout=2)
    if reply.rcode() or not reply.flags & dns.flags.AA or reply.flags & dns.flags.TC:
        raise RuntimeError("bad authoritative reply")
    rr, sig = reply.answer
    if rr.name != q.question[0].name or rr.rdtype != q.question[0].rdtype:
        raise RuntimeError("wrong RRset")
    if kind == "DNSKEY":
        if sorted(str(dns.dnssec.make_ds(rr.name, key, "SHA256")) for key in rr) != expected:
            raise RuntimeError("pin mismatch")
        expected = rr
    dns.dnssec.validate(rr, sig, {rr.name: expected})
    return rr, min(item.expiration for item in sig)


def collect(pins, primary, secondary):
    for zone, expected in pins.items():
        if not re.fullmatch(r"[a-z0-9._-]+", zone) or not expected:
            raise ValueError("invalid pinned zone")
        serials = []
        for role, endpoint in (("primary", primary), ("secondary", secondary)):
            labels = f'{{zone="{zone}",role="{role}"}}'
            try:
                keys, key_expiry = signed(endpoint, zone, "DNSKEY", expected)
                soa, soa_expiry = signed(endpoint, zone, "SOA", keys)
                remaining = min(key_expiry, soa_expiry) - int(time.time())
                serials.append(soa[0].serial)
                yield f"satspath_dns_serial{labels} {soa[0].serial}"
                yield f"satspath_dns_signature_seconds{labels} {remaining}"
                yield f"satspath_dns_verified{labels} 1"
            except (OSError, ValueError, RuntimeError, dns.exception.DNSException):
                yield f"satspath_dns_verified{labels} 0"
        agree = len(serials) == 2 and serials[0] == serials[1]
        yield f'satspath_dns_replicated{{zone="{zone}"}} {int(agree)}'
    yield f"satspath_dns_probe_timestamp_seconds {int(time.time())}"


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("pins", type=Path)
    parser.add_argument("primary", type=ipaddress.ip_address)
    parser.add_argument("secondary", type=ipaddress.ip_address)
    args = parser.parse_args()
    pins = json.loads(args.pins.read_text())
    if not isinstance(pins, dict) or not pins or args.primary == args.secondary:
        parser.error("expected pinned zones and two distinct addresses")
    print("\n".join(collect(pins, (str(args.primary), 53), (str(args.secondary), 53))))
