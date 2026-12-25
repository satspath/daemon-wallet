"""Offline BIP-353-shaped DNS capacity check. Only uses .test and ephemeral keys."""
from pathlib import Path
from subprocess import run, Popen, STDOUT
import json
import os
import time

import dns.dnssec
import dns.message
import dns.name
import dns.query
import dns.rdatatype
import dns.rrset

COUNT = 10_000
PARENT = "satspath.test"
CHILDREN = [f"user._bitcoin-payment.{rail}{domain}" for domain in
            (PARENT, "daemon." + PARENT) for rail in ("", "btc.")]
PORT = 1053
os.umask(0o077)


def command(*args):
    run(args, check=True, stdout=-1)


def payload(zone, i):
    # Match the wire length of production values, with deliberately invalid addresses.
    return ("bitcoin:bc1p" + f"{i:058d}" if ".btc." in zone
            else "bitcoin:?ark=ark1" + f"{i:0110d}")


def sign(zone, records):
    with open(zone, "w") as file:
        file.write(f"""$ORIGIN {zone}.
$TTL 300
@ IN SOA ns.lab.test. hostmaster.lab.test. ( 1 3600 600 86400 300 )
@ IN NS ns.lab.test.
""")
        file.writelines(records)
    for flags in (["-f", "KSK"], []):
        command("dnssec-keygen", "-q", "-a", "ECDSAP256SHA256", *flags, zone)
    command("dnssec-signzone", "-S", "-n", "1", "-o", zone, zone)
    command("dnssec-verify", "-o", zone, zone + ".signed")


def query(name, kind, tcp=False):
    msg = dns.message.make_query(name, kind, want_dnssec=True, flags=0)
    transport = dns.query.tcp if tcp else dns.query.udp
    response = transport(msg, "127.0.0.1", port=PORT, timeout=2)
    if not response.flags & dns.flags.AA or response.rcode() != 0:
        raise RuntimeError("expected authoritative answer")
    return response.answer


def verified(name, kind, zone, keys=None, tcp=False):
    rr, sig = query(name, kind, tcp)
    if rr.rdtype != dns.rdatatype.from_text(kind):
        raise RuntimeError("unexpected record type")
    dns.dnssec.validate(rr, sig, {dns.name.from_text(zone): keys or rr})
    return rr


def negative(zone, keys):
    # This fixture has only direct children and NSEC (no wildcard, cuts or NSEC3).
    origin = dns.name.from_text(zone)
    for label, kind, status in (("absent", "TXT", 3), ("demo0", "A", 0)):
        name = dns.name.from_text(label, origin)
        message = dns.message.make_query(name, kind, want_dnssec=True, flags=0)
        answer = dns.query.tcp(message, "127.0.0.1", port=PORT, timeout=2)
        if answer.answer or not answer.flags & dns.flags.AA or answer.rcode() != status:
            raise RuntimeError("unexpected negative reply")
        nsecs = {}
        for rr in answer.authority:
            if rr.rdtype not in (dns.rdatatype.SOA, dns.rdatatype.NSEC):
                continue
            sig = answer.find_rrset(answer.authority, rr.name, "IN", "RRSIG", rr.rdtype)
            dns.dnssec.validate(rr, sig, {origin: keys})
            if rr.rdtype == dns.rdatatype.NSEC:
                nsecs[rr.name] = rr[0]
        answer.find_rrset(answer.authority, origin, "IN", "SOA")
        if status == 0:
            types = nsecs[name].to_text().split()[1:]
            if "TXT" not in types or "A" in types or "CNAME" in types:
                raise RuntimeError("invalid NODATA bitmap")
        else:
            # Both the missing name and wildcard sort before the first demo label.
            if not all(origin < q < nsecs[origin].next for q in (name, dns.name.from_text("*", origin))):
                raise RuntimeError("missing NXDOMAIN proof")


def check():
    parent_keys = verified(PARENT, "DNSKEY", PARENT)
    for zone in CHILDREN:
        ds = verified(zone, "DS", PARENT, parent_keys)
        keys, sig = query(zone, "DNSKEY")
        trusted = [key for key in keys if dns.dnssec.make_ds(zone + ".", key, "SHA256") in ds]
        if not trusted or keys.name != ds.name:
            raise RuntimeError("DS mismatch")
        dns.dnssec.validate(keys, sig, {keys.name: dns.rrset.from_rdata_list(keys.name, keys.ttl, trusted)})
        negative(zone, keys)
        for i in (0, COUNT // 2, COUNT - 1):
            for tcp in (False, True):
                txt = verified(f"demo{i}.{zone}", "TXT", zone, keys, tcp)
                if txt[0].strings != (payload(zone, i).encode(),):
                    raise RuntimeError("TXT mismatch")
        print("verified DS, DNSKEY, NXDOMAIN, NODATA and sampled UDP/TCP TXT", zone, flush=True)


def main():
    started = time.monotonic()
    delegations = []
    for zone in CHILDREN:
        sign(zone, (f'demo{i} IN TXT "{payload(zone, i)}"\n' for i in range(COUNT)))
        delegations.append(f"{zone}. IN NS ns.lab.test.\n")
        delegations.append(Path("dsset-" + zone + ".").read_text())
    sign(PARENT, delegations)
    signed = time.monotonic()
    with open("named.conf", "w") as file:
        file.write("""options {
 directory "/tmp"; recursion no; dnssec-validation no;
 listen-on port 1053 { 127.0.0.1; }; listen-on-v6 { none; };
 pid-file "/tmp/named.pid"; session-keyfile "/tmp/session.key";
 allow-transfer { none; }; notify no; empty-zones-enable no;
}; controls {};
""")
        for zone in [PARENT, *CHILDREN]:
            file.write(f'zone "{zone}" {{type primary; file "{zone}.signed";}};\n')
    with open("named.log", "w") as log:
        proc = Popen(["named", "-g", "-n", "1", "-c", "/tmp/named.conf"], stdout=log, stderr=STDOUT)
        try:
            for _ in range(160):
                if proc.poll() is not None:
                    raise RuntimeError(Path("named.log").read_text()[-800:])
                if " running\n" in Path("named.log").read_text():
                    break
                time.sleep(.1)
            check()
            rss = next(line for line in Path(f"/proc/{proc.pid}/status").read_text().splitlines()
                       if line.startswith("VmRSS:"))
            print(json.dumps(dict(aliases=COUNT*2, txt=COUNT*4, signing_and_verify_s=round(signed-started,2),
                signed_bytes=sum(p.stat().st_size for p in Path(".").glob("*.signed")), named_rss=rss)))
        finally:
            proc.terminate()
            proc.wait(timeout=10)


main()
