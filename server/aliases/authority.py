"""Private publisher backend. Configure with locally provisioned TSIG and DNSSEC pins."""
import re
import time

import dns.dnssec
import dns.flags
import dns.message
import dns.query
import dns.rcode
import dns.update


class Conflict(Exception):
    pass


class Authority:
    def __init__(self, primary, secondary, keyring, pins, hosts):
        self.primary, self.secondary = primary, secondary
        self.keyring, self.pins, self.hosts = keyring, pins, hosts

    def read(self, endpoint, zone, name):
        host, port = endpoint
        query = dns.message.make_query(f"{name}.{zone}.", "TXT", want_dnssec=True, flags=0)
        reply = dns.query.tcp(query, host, port=port, timeout=1)
        if not reply.flags & dns.flags.AA or reply.rcode() not in (0, 3):
            raise RuntimeError("authority unavailable")
        if not reply.answer:
            return None  # Atomic UPDATE prerequisites also require an empty name.
        if len(reply.answer) != 2:
            raise Conflict()
        txt, sig = reply.answer
        if txt.name != query.question[0].name or txt.rdtype != dns.rdatatype.TXT or len(txt) != 1:
            raise Conflict()
        dns.dnssec.validate(txt, sig, {dns.name.from_text(zone): self.pins[zone]})
        return b"".join(txt[0].strings).decode("ascii")

    def publish(self, data):
        try:
            return self._publish(**data)
        except Conflict:
            return {"status": "conflict"}

    def _publish(self, name, host, rail, address, checkOnly, mustExist, previous):
        if host not in self.hosts or rail not in ("ark", "btc") or name == "chello":
            raise Conflict()
        if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name):
            raise Conflict()
        btc = rail == "btc"
        pattern = r"bc1p[a-z0-9]{58}" if btc else r"ark1[a-z0-9]{110}"
        if not re.fullmatch(pattern, address) or (previous is not None and
                (not mustExist or not re.fullmatch(pattern, previous))):
            raise Conflict()
        prefix = "bitcoin:" if btc else "bitcoin:?ark="
        zone = "user._bitcoin-payment." + ("btc." if btc else "") + self.hosts[host]
        fqdn = f"{name}.user._bitcoin-payment." + ("btc." if btc else "") + host
        target = prefix + address
        current = self.read(self.primary, zone, name)
        if current is None and mustExist:
            raise Conflict()
        if current is not None and current != target and (previous is None or current != prefix + previous):
            raise Conflict()
        if not checkOnly and current != target:
            update = dns.update.Update(zone, keyring=self.keyring)
            if current is None:
                update.absent(name)
            else:
                update.present(name, "TXT", f'"{current}"')
            update.replace(name, 300, "TXT", f'"{target}"')
            result = dns.query.tcp(update, self.primary[0], port=self.primary[1], timeout=2)
            if result.rcode() != dns.rcode.NOERROR:
                raise Conflict()
        if not checkOnly:
            deadline = time.monotonic() + 12
            while any(self.read(endpoint, zone, name) != target for endpoint in (self.primary, self.secondary)):
                if time.monotonic() >= deadline:
                    raise RuntimeError("replication pending")
                time.sleep(.15)
        return dict(status="ok", fqdn=fqdn, exists=not checkOnly or current is not None,
                    created=not checkOnly and current is None, address=address)
