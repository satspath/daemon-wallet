"""Persistent, network-isolated BIND pair for a frozen alias snapshot."""
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
import tempfile

import dns.dnssec
import dns.flags
import dns.message
import dns.query
import dns.rdata
import dns.rdatatype

ROOT = Path("/state")
SOURCE = Path("/input/mirror.json")
PORTS = {"primary": 1053, "secondary": 2053}
ARK_ZONE = "ark.satspath.com"
ZONES = {
    *(f"user._bitcoin-payment.{rail}{host}" for host in ("satspath.com", "daemon.satspath.com") for rail in ("", "btc.")),
    ARK_ZONE,
}
LABEL_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
ARK_OWNER_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.user\._bitcoin-payment(?:\.daemon)?")
os.umask(0o077)


def txt(chunks):
    # Encode each character-string separately. Never interpolate DNS data as zone directives.
    if not chunks or not all(re.fullmatch(r"(?:[a-f0-9]{2}){0,255}", c) for c in chunks):
        raise ValueError("invalid TXT fragments")
    return " ".join('"' + "".join(f"\\{b:03d}" for b in bytes.fromhex(c)) + '"' for c in chunks)


def snapshot():
    data = json.loads(SOURCE.read_bytes())
    if set(data) != ZONES:
        raise ValueError("invalid zone set")
    for zone, rows in data.items():
        if not isinstance(rows, dict):
            raise ValueError("missing records")
        pattern = ARK_OWNER_RE if zone == ARK_ZONE else LABEL_RE
        for name, chunks in rows.items():
            if not pattern.fullmatch(name):
                raise ValueError("invalid label")
            txt(chunks)
    return data


def initialize(data):
    fingerprint = hashlib.sha256(SOURCE.read_bytes()).hexdigest()
    marker = ROOT / "initialized"
    if marker.exists():
        if marker.read_text() != fingerprint:
            raise RuntimeError("snapshot changed; use a fresh volume")
        if not (ROOT / "pins.json").is_file():
            raise RuntimeError("missing DNSKEY pins; restore the volume")
        return False
    if any(ROOT.iterdir()):
        raise RuntimeError("incomplete initialization")
    with (ROOT / "replicate.key").open("w") as stream:
        subprocess.run(["tsig-keygen", "-a", "hmac-sha256", "replicate"], stdout=stream, check=True)
    for role, port in PORTS.items():
        folder = ROOT / role
        folder.mkdir()
        config = f"""options {{
            directory "{folder}"; recursion no; dnssec-validation no;
            listen-on port {port} {{ 127.0.0.1; }}; listen-on-v6 {{ none; }};
            pid-file "{folder}/named.pid"; session-keyfile "{folder}/session.key";
            allow-transfer {{ none; }}; empty-zones-enable no;
        }};
        controls {{}};
        include "/state/replicate.key";
        """
        for zone, rows in data.items():
            if role == "primary":
                body = f"""$ORIGIN {zone}.
$TTL 300
@ IN SOA ns1.shadow.invalid. hostmaster.shadow.invalid. ( 1 120 30 86400 300 )
@ IN NS ns1.shadow.invalid.
@ IN NS ns2.shadow.invalid.
"""
                body += "".join(f"{name} IN TXT {txt(value)}\n" for name, value in rows.items())
                (folder / zone).write_text(body)
                options = """type primary; dnssec-policy default; inline-signing yes;
                    allow-update { none; }; allow-transfer { key replicate; };
                    notify explicit; also-notify { 127.0.0.1 port 2053 key replicate; };"""
            else:
                options = """type secondary; primaries { 127.0.0.1 port 1053 key replicate; };
                    allow-notify { key replicate; }; notify no;"""
            config += f'zone "{zone}" {{ file "{zone}"; {options} }};\n'
        conf = folder / "named.conf"
        conf.write_text(config)
        subprocess.run(["named-checkconf", str(conf)], check=True)
    marker.write_text(fingerprint)
    return True


def query(port, name, kind, transport, address="127.0.0.1"):
    q = dns.message.make_query(name + ".", kind, want_dnssec=True, flags=0)
    r = transport(q, address, port=port, timeout=2)
    if transport is dns.query.udp and r.flags & dns.flags.TC:
        r = dns.query.tcp(q, address, port=port, timeout=2)
    if (r.rcode() or not r.flags & dns.flags.AA or r.flags & (dns.flags.RA | dns.flags.TC)
            or len(r.answer) != 2):
        raise RuntimeError("expected signed authoritative response")
    rr, sig = r.answer
    if rr.name != q.question[0].name or rr.rdtype != q.question[0].rdtype:
        raise RuntimeError("wrong RRset")
    return rr, sig


def pin(path, observed, enroll):
    if enroll and not path.exists():
        with tempfile.TemporaryDirectory(dir=path.parent) as scratch:
            temp = Path(scratch) / "pins"
            with temp.open("x") as stream:
                json.dump(observed, stream)
                stream.flush()
                os.fsync(stream.fileno())
            os.link(temp, path)
            fd = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
    if json.loads(path.read_text()) != observed:
        raise RuntimeError("DNSKEY changed")


def verify(data, enroll=False):
    pins = ROOT / "pins.json"
    observed = {}
    for zone, rows in data.items():
        keys, signature = query(1053, zone, "DNSKEY", dns.query.tcp)
        trust = {keys.name: keys}
        dns.dnssec.validate(keys, signature, trust)
        observed[zone] = sorted(str(dns.dnssec.make_ds(keys.name, k, "SHA256")) for k in keys)
        serials = set()
        for port in PORTS.values():
            soa, sig = query(port, zone, "SOA", dns.query.tcp)
            dns.dnssec.validate(soa, sig, trust)
            serials.add(soa[0].serial)
            for name, chunks in rows.items():
                for transport in (dns.query.tcp, dns.query.udp):
                    rr, sig = query(port, name + "." + zone, "TXT", transport)
                    dns.dnssec.validate(rr, sig, trust)
                    if len(rr) != 1 or [b.hex() for b in rr[0].strings] != chunks:
                        raise RuntimeError("snapshot mismatch")
        if len(serials) != 1:
            raise RuntimeError("serial mismatch")
    pin(pins, observed, enroll)
    print("Verified", len(data), "zones and", sum(map(len, data.values())), "TXT on both servers over TCP/UDP", flush=True)


def serve(data):
    fresh = initialize(data)
    processes = []
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        for role in PORTS:
            conf = ROOT / role / "named.conf"
            processes.append(subprocess.Popen(["named", "-g", "-n", "1", "-c", str(conf)]))
        deadline = time.monotonic() + 90
        while all(p.poll() is None for p in processes):
            try:
                verify(data, enroll=fresh)
                break
            except (dns.exception.DNSException, OSError, RuntimeError):
                if time.monotonic() > deadline:
                    raise
                time.sleep(1)
        while all(p.poll() is None for p in processes):
            time.sleep(1)
        raise RuntimeError("named exited")
    finally:
        for p in processes:
            p.terminate()
        for p in processes:
            p.wait(timeout=10)


if __name__ == "__main__":
    if sys.argv[1:] == ["check"]:
        verify(snapshot())
    elif not sys.argv[1:]:
        serve(snapshot())
    else:
        raise SystemExit("expected no arguments or check")
