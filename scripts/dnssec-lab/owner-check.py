"""Exercise the owner-only path against two disposable signed .test authorities."""
import hashlib
import dns.tsigkeyring
import failover as lab
from authority import Authority


def run():
    primary = lab.configure("primary", lab.primary)
    secondary = lab.configure("secondary", lab.secondary)
    procs = [lab.start(primary)]
    try:
        lab.pins = lab.wait_for(lab.keyset, procs)
        procs.append(lab.start(secondary))
        lab.wait_for(lab.consistent, procs)
        alias = "demo@satspath.com"
        auth = Authority(lab.primary, lab.secondary,
                         dns.tsigkeyring.from_text({"publish": lab.keys["publish"]}),
                         lab.pins, lab.hosts, [alias], split_hosts=lab.hosts, owner_aliases=[alias])
        args = dict(name="demo", host="satspath.com", rail="owner")
        old = None
        for target in ["bitcoin:bc1p" + "a"*58 + "?lno=lno1" + "a"*400,
                       "bitcoin:?lno=lno1" + "b"*400, None]:
            previous = hashlib.sha256(old.encode()).hexdigest() if old else None
            result = auth.publish(dict(args, checkOnly=False, previous=previous, uri=target))
            assert result["status"] == "ok" and result["uri"] == target
            assert auth.publish(dict(args, checkOnly=True)) == result
            assert auth.publish(dict(args, checkOnly=False, previous="0"*64,
                                     uri=None))["status"] == "conflict"
            old = target
        for host in lab.hosts:
            fresh = dict(name="chelo", host=host, rail="owner", automatic=True)
            assert auth.publish(dict(fresh, checkOnly=True))["uri"] is None
            combined = "bitcoin:bc1p" + "b"*58 + "?lno=lno1" + "c"*400
            assert auth.publish(dict(fresh, checkOnly=False, previous=None, uri=combined))["uri"] == combined
            assert auth.publish(dict(fresh, checkOnly=True))["uri"] == combined
            assert auth.publish(dict(fresh, checkOnly=False, previous=None, uri=None))["status"] == "conflict"
            previous = hashlib.sha256(combined.encode()).hexdigest()
            assert auth.publish(dict(fresh, checkOnly=False, previous=previous, uri=None))["uri"] is None
            print(f"Verified automatic chelo@{host} in isolated {lab.hosts[host]} zone")
        lab.wait_for(lab.consistent, procs)
        print("Verified owner create, rotation, withdrawal, stale update and replication")
    finally:
        for proc in procs:
            if proc.poll() is None:
                proc.terminate()
                proc.wait(timeout=10)


if __name__ == "__main__":
    run()
