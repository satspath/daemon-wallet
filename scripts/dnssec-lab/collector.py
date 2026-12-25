"""Read-only, separate BIND signer for NS-Global enrollment. No public delegation."""
import hashlib
import ipaddress
import signal
import time
import os
import re
import subprocess
import sys

import dns.dnssec
import dns.query

from shadow import ROOT, SOURCE, pin, query, snapshot, txt

COLLECTOR = "204.87.183.53"
COLLECTOR6 = "2607:7c80:54:6::53"


def primary_v6():
    value = os.environ.get("PRIMARY_IPV6")
    if not value:
        return None
    addr = ipaddress.IPv6Address(value)
    if not addr.is_global or addr.is_multicast or addr.scope_id or addr.ipv4_mapped:
        raise ValueError("expected a global IPv6 address")
    return str(addr)


def setup(data, restricted=False):
    addr = ipaddress.IPv4Address(os.environ["PRIMARY_IP"])
    v6 = primary_v6()
    collectors = f"{COLLECTOR};" + (f" {COLLECTOR6};" if v6 else "")
    local = f"{addr};" + (f" {v6};" if v6 else "")
    contact = os.environ["SOA_CONTACT"]
    if not re.fullmatch(r"[a-zA-Z0-9_-]+@satspath\.com", contact):
        raise ValueError("expected a simple satspath.com mailbox")
    fingerprint = hashlib.sha256(SOURCE.read_bytes() + addr.packed + contact.encode()).hexdigest()
    marker = ROOT / "initialized"
    fresh = not marker.exists()
    if not fresh:
        if marker.read_text() != fingerprint:
            raise RuntimeError("state already belongs to another snapshot")
    elif any(ROOT.iterdir()):
        raise RuntimeError("incomplete configuration")
    if not fresh and not (ROOT / "pins.json").is_file():
        raise RuntimeError("missing DNSKEY pins; restore the volume")
    if restricted:
        collectors = ""
    config = f"""options {{
        directory "/state"; recursion no; dnssec-validation no;
        listen-on port 53 {{ {addr}; }}; listen-on-v6 port 53 {{ {v6 or "none"}; }};
        pid-file "/state/named.pid"; session-keyfile "/state/session.key";
        allow-query {{ {collectors} {local} }};
        allow-transfer {{ none; }}; empty-zones-enable no;
        version none; hostname none; server-id none;
    }};
    controls {{}};
    """
    transfer = "none;" if restricted else collectors
    notify = "notify no;" if restricted else f"notify explicit; also-notify {{ {collectors} }};"
    for zone, rows in data.items():
        # A fresh signer, independent of the TSIG mirror. No update key here.
        body = f"""$ORIGIN {zone}.
$TTL 300
@ IN SOA ns1.satspath.com. {contact.replace('@', '.')}. ( 1 300 60 1209600 300 )
@ IN NS ns1.satspath.com.
@ IN NS ns-global.kjsl.com.
"""
        body += "".join(f"{name} IN TXT {txt(value)}\n" for name, value in rows.items())
        if fresh:
            (ROOT / zone).write_text(body)
        elif (ROOT / zone).read_text() != body:
            raise RuntimeError("unexpected zone file change")
        config += f"""zone "{zone}" {{
            type primary; file "{zone}"; inline-signing yes; dnssec-policy default;
            allow-update {{ none; }}; allow-transfer {{ {transfer} }};
            {notify}
        }};
        """
    conf = ROOT / "named.conf.next"
    conf.write_text(config)
    subprocess.run(["named-checkconf", str(conf)], check=True)
    conf.replace(ROOT / "named.conf")
    if fresh:
        marker.write_text(fingerprint)
    return fresh


def verify(data, enroll=False):
    addr = str(ipaddress.IPv4Address(os.environ["PRIMARY_IP"]))
    verify_address(data, addr, enroll)
    if v6 := primary_v6():
        verify_address(data, v6)


def verify_address(data, addr, enroll=False):
    pins = {}
    for zone, rows in data.items():
        keys, sig = query(53, zone, "DNSKEY", dns.query.tcp, addr)
        trust = {keys.name: keys}
        dns.dnssec.validate(keys, sig, trust)
        pins[zone] = sorted(str(dns.dnssec.make_ds(keys.name, k, "SHA256")) for k in keys)
        for protocol in (dns.query.tcp, dns.query.udp):
            soa, sig = query(53, zone, "SOA", protocol, addr)
            dns.dnssec.validate(soa, sig, trust)
            if str(soa[0].rname) != os.environ["SOA_CONTACT"].replace("@", ".") + ".":
                raise RuntimeError("unexpected contact")
            for name, chunks in rows.items():
                rr, sig = query(53, name + "." + zone, "TXT", protocol, addr)
                dns.dnssec.validate(rr, sig, trust)
                if len(rr) != 1 or [b.hex() for b in rr[0].strings] != chunks:
                    raise RuntimeError("TXT mismatch")
    pin(ROOT / "pins.json", pins, enroll)
    print("Verified", len(data), "zones,", sum(map(len, data.values())), "TXT via UDP/TCP", "IPv6" if ":" in addr else "IPv4")


if __name__ == "__main__":
    if sys.argv[1:] == ["check"]:
        verify(snapshot())
    elif not sys.argv[1:]:
        data = snapshot()
        fresh = setup(data, restricted=True)
        # Keep the collector inaccessible until all served keys match the enrolled pins.
        proc = subprocess.Popen(["/usr/sbin/named", "-g", "-n", "1", "-c", "/state/named.conf"])
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        try:
            deadline = time.monotonic() + 90
            while proc.poll() is None:
                try:
                    verify(data, enroll=fresh)
                    break
                except (dns.exception.DNSException, OSError, RuntimeError):
                    if time.monotonic() >= deadline:
                        raise
                    time.sleep(1)
            if proc.poll() is not None:
                raise RuntimeError("named exited during enrollment")
            setup(data)
            proc.send_signal(signal.SIGHUP)
            sys.exit(proc.wait())
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
    else:
        raise SystemExit("expected no arguments or check")
