"""Run two independent authoritative processes on loopback, without public DNS access."""
import base64
import json
import os
from pathlib import Path
import secrets
import subprocess
import time

import dns.dnssec
import dns.message
import dns.query
import dns.tsigkeyring
from authority import Authority

os.umask(0o077)
hosts = {"satspath.com": "satspath.test", "daemon.satspath.com": "daemon.satspath.test"}
ark_zone = "ark.satspath.test"
zones = ["user._bitcoin-payment." + rail + host for host in hosts.values() for rail in ("", "btc.")]
zones.append(ark_zone)
primary = ("127.0.0.1", 1053)
secondary = ("127.0.0.1", 2053)
keys = {name: base64.b64encode(secrets.token_bytes(32)).decode() for name in ("publish", "replicate")}


def payload(zone, i):
    return ("bitcoin:bc1p" + f"{i:058d}" if ".btc." in zone
            else "bitcoin:?ark=ark1" + f"{i:0110d}")


def demo_owner(zone):
    return "demo.user._bitcoin-payment." if zone == ark_zone else "demo."


def configure(role, endpoint, count=0):
    root = Path("/tmp", role)
    root.mkdir()
    conf = f"""options {{
        directory "{root}"; recursion no; dnssec-validation no;
        listen-on port {endpoint[1]} {{ 127.0.0.1; }}; listen-on-v6 {{ none; }};
        pid-file "{root}/named.pid"; session-keyfile "{root}/session.key";
        allow-transfer {{ none; }}; empty-zones-enable no;
    }}; controls {{}};
    """
    for name, key in keys.items():
        if role == "primary" or name == "replicate":
            conf += f'key "{name}" {{ algorithm hmac-sha256; secret "{key}"; }};\n'
    for zone in zones:
        if role == "primary":
            (root / zone).write_text(f"""$ORIGIN {zone}.
$TTL 300
@ IN SOA ns.lab.test. hostmaster.lab.test. ( 1 60 30 86400 300 )
@ IN NS ns.lab.test.
""")
            if zone == ark_zone:
                with (root / zone).open("a") as seed:
                    seed.write('demo.user._bitcoin-payment IN TXT "bitcoin:?ark=ark1' + "1" * 110 + '"\n')
                    seed.write('demo.user._bitcoin-payment.daemon IN TXT "bitcoin:?ark=ark1' + "1" * 110 + '"\n')
                    for suffix in ("", ".daemon"):
                        for i in range(count):
                            seed.write(f'forum{i}.user._bitcoin-payment{suffix} IN TXT "{payload(zone, i)}"\n')
            elif ".btc." in zone and count:
                with (root / zone).open("a") as seed:
                    for i in range(count):
                        seed.write(f'forum{i} IN TXT "{payload(zone, i)}"\n')
            options = """type primary; dnssec-policy default; inline-signing yes;
                update-policy { grant publish zonesub TXT; };
                allow-transfer { key replicate; };
                notify explicit; also-notify { 127.0.0.1 port 2053 key replicate; };"""
        else:
            options = """type secondary; primaries { 127.0.0.1 port 1053 key replicate; };
                allow-notify { key replicate; }; notify no;"""
        conf += f'zone "{zone}" {{ file "{zone}"; {options} }};\n'
    (root / "named.conf").write_text(conf)
    return root


def start(root):
    with (root / "log").open("a") as log:
        return subprocess.Popen(["named", "-g", "-n", "1", "-c", str(root / "named.conf")],
                                cwd=root, stdout=log, stderr=subprocess.STDOUT)


def ask(endpoint, zone, kind, tcp=True):
    q = dns.message.make_query(zone, kind, want_dnssec=True, flags=0)
    result = (dns.query.tcp if tcp else dns.query.udp)(q, endpoint[0], port=endpoint[1], timeout=.8)
    if not result.flags & dns.flags.AA or result.rcode() or len(result.answer) != 2:
        raise RuntimeError("not ready")
    return result.answer


def wait_for(check, instances):
    for _ in range(120):
        if any(p.poll() is not None for p in instances):
            for role in ("primary", "secondary"):
                log = Path("/tmp",role,"log")
                if log.exists():
                    print([line[:160] for line in log.read_text().splitlines() if
                           "secret" not in line and ("failed" in line or "error" in line)][-5:])
            raise RuntimeError("named terminated")
        try:
            return check()
        except (RuntimeError, OSError, dns.exception.DNSException):
            time.sleep(.2)
    raise RuntimeError("timeout awaiting signed data")


def keyset():
    pins = {}
    for zone in zones:
        rr, sig = ask(primary, zone, "DNSKEY")
        dns.dnssec.validate(rr, sig, {rr.name: rr})
        pins[zone] = rr
    return pins


def answer(endpoint, zone, kind, tcp=True):
    records, sig = ask(endpoint, (demo_owner(zone) if kind == "TXT" else "") + zone, kind, tcp)
    dns.dnssec.validate(records, sig, {dns.name.from_text(zone): pins[zone]})
    return records[0]


def consistent():
    for zone in zones:
        if answer(primary, zone, "SOA").serial != answer(secondary, zone, "SOA").serial:
            raise RuntimeError("replication pending")


def resolve(endpoint, zone, tcp):
    for server in (endpoint, secondary):
        try:
            return answer(server,zone,"TXT",tcp).strings[0]
        except (OSError, dns.exception.Timeout):
            continue
    raise RuntimeError("no authority")


def check_monitor(online):
    from monitor import collect
    digests = {zone: sorted(str(dns.dnssec.make_ds(rr.name, key, "SHA256")) for key in rr)
               for zone, rr in pins.items()}
    metrics = set(collect(digests, primary, secondary))
    for zone in zones:
        assert f'satspath_dns_verified{{zone="{zone}",role="secondary"}} 1' in metrics
        assert f'satspath_dns_verified{{zone="{zone}",role="primary"}} {int(online)}' in metrics
        assert f'satspath_dns_replicated{{zone="{zone}"}} {int(online)}' in metrics


def exercise():
    service = Authority(
        primary, secondary, dns.tsigkeyring.from_text({"publish": keys["publish"]}),
        pins, hosts, split_hosts=("satspath.com", "daemon.satspath.com"),
    )
    with subprocess.Popen(["/node", "/tmp/publish.mjs"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          text=True) as client:
        try:
            for line in client.stdout:
                response = service.publish(json.loads(line))
                client.stdin.write(json.dumps(response)+"\n")
                client.stdin.flush()
        finally:
            client.stdin.close()
        if client.wait(timeout=5):
            raise RuntimeError("publisher failed")


if __name__ == "__main__":
    count = 2000
    first = configure("primary", primary, count)
    second = configure("secondary", secondary)
    instances = [start(first)]
    try:
        pins = wait_for(keyset, instances)
        instances.append(start(second))
        wait_for(consistent,instances)
        print("five signed zones replicated",flush=True)
        exercise()
        wait_for(consistent,instances)
        print("publication, idempotence, conflict and route replacement passed",flush=True)
        instances[0].terminate()
        instances[0].wait(timeout=10)
        check_monitor(False)
        try:
            Authority(primary, secondary, dns.tsigkeyring.from_text({"publish":keys["publish"]}),
                      pins, hosts).publish(dict(name="offline", host="satspath.com", rail="ark",
                          address="ark1"+"0"*110, checkOnly=False, mustExist=False, previous=None))
        except (OSError, dns.exception.Timeout):
            print("write unavailable during outage, no promotion", flush=True)
        else:
            raise RuntimeError("unexpected write outcome during outage")
        for zone in zones:
            expected = "bitcoin:bc1p"+"1"*58 if ".btc." in zone else "bitcoin:?ark=ark1"+"1"*110
            for tcp in (True,False):
                assert resolve(primary,zone,tcp)==expected.encode()
        print("primary stopped, ten signed reads passed over UDP/TCP",flush=True)
        checked = 0
        for zone in zones:
            if zone == ark_zone:
                owners = [f"forum{i}.user._bitcoin-payment{suffix}" for suffix in ("", ".daemon") for i in range(count)]
            elif ".btc." in zone:
                owners = [f"forum{i}" for i in range(count)]
            else:
                continue
            for owner in owners:
                i = int(owner.split(".")[0][len("forum"):])
                rr, sig = ask(secondary, f"{owner}.{zone}", "TXT", tcp=False)
                if (rr.name != dns.name.from_text(f"{owner}.{zone}") or len(rr) != 1
                        or rr[0].strings != (payload(zone, i).encode(),)):
                    raise RuntimeError("incorrect secondary record")
                dns.dnssec.validate(rr, sig, {dns.name.from_text(zone): pins[zone]})
                checked += 1
        print("primary still offline, verified", checked, "signed TXT on secondary", flush=True)
        instances[0]=start(first)
        wait_for(consistent,instances)
        for zone in zones:
            assert answer(primary,zone,"TXT")==answer(secondary,zone,"TXT")
        check_monitor(True)
        print("primary restored, all serials, signed TXT and monitoring checks agree")
    finally:
        for proc in instances:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)
