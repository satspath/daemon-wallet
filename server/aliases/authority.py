"""Private publisher backend. Configure with locally provisioned TSIG and DNSSEC pins."""
import hashlib
import re
import time

import dns.dnssec
import dns.flags
import dns.message
import dns.query
import dns.rcode
import dns.update


MANAGED_HOSTS = frozenset(("satspath.com", "daemon.satspath.com"))
LEGACY_SPECIAL_NAMES = frozenset(("chello", "mutinynet-ark", "signet-onchain"))
PROFILE_HASH_RE = re.compile(r"[0-9a-f]{64}")
PROFILE_PREFIX = "bitcoin:?sp-profile-hash="


class Conflict(Exception):
    pass


def owner_address(value):
    if re.fullmatch(r"bc1[a-z0-9]+", value):
        return True
    # Owner descriptors can also issue mainnet P2PKH and P2SH-P2WPKH.
    alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
    if not 26 <= len(value) <= 35 or value[0] not in "13":
        return False
    number = 0
    for char in value:
        digit = alphabet.find(char)
        if digit < 0:
            return False
        number = number * 58 + digit
    zeros = len(value) - len(value.lstrip("1"))
    raw = bytes(zeros) + number.to_bytes((number.bit_length() + 7) // 8, "big")
    if len(raw) != 25 or raw[0] not in (0, 5):
        return False
    return hashlib.sha256(hashlib.sha256(raw[:-4]).digest()).digest()[:4] == raw[-4:]


def unified_target(uri, ark):
    # Only the authenticated Worker validates the offer semantics. Constrain
    # its wire representation here before constructing any DNS update.
    if (not isinstance(uri, str) or len(uri) > 1400 or not re.fullmatch(
            r"bitcoin:bc1p[a-z0-9]{58}\?lno=lno1[a-z0-9]+&ark=" + re.escape(ark), uri)):
        raise Conflict()
    return uri


def txt_rdata(value):
    # One RR, with multiple character strings for large BIP353 instructions.
    return " ".join(f'"{value[i:i+255]}"' for i in range(0, len(value), 255))


def disabled_marker(rail, address):
    digest = hashlib.sha256(address.encode("utf-8")).hexdigest()
    return f"satspath-rail-disabled=v1;rail={rail};sha256={digest}"


def profile_commitment(profile_hash):
    if not isinstance(profile_hash, str) or not PROFILE_HASH_RE.fullmatch(profile_hash):
        raise Conflict()
    return PROFILE_PREFIX + profile_hash


class Authority:
    def __init__(self, primary, secondary, keyring, pins, hosts, split_aliases=()):
        self.split_aliases = frozenset(split_aliases)
        self.primary, self.secondary = primary, secondary
        self.keyring, self.pins, self.hosts = keyring, pins, hosts

    def read(self, endpoint, zone, name):
        host, port = endpoint
        query = dns.message.make_query(f"{name}.{zone}.", "TXT", want_dnssec=True, flags=0)
        reply = dns.query.tcp(query, host, port=port, timeout=1)
        if not reply.flags & dns.flags.AA or reply.rcode() not in (0, 3):
            raise RuntimeError("authority unavailable")
        if not reply.answer:
            if reply.rcode() != dns.rcode.NXDOMAIN:
                raise Conflict()  # Never claim a name with another record type.
            # Direct children of a flat NSEC zone. Require denial for both the label
            # and a wildcard. UPDATE also requires that the name is still absent.
            origin = dns.name.from_text(zone)
            absent = {query.question[0].name, dns.name.from_text("*", origin)}
            for rr in reply.authority:
                if rr.rdtype != dns.rdatatype.NSEC or not rr.name.is_subdomain(origin):
                    continue
                sig = reply.find_rrset(reply.authority, rr.name, "IN", "RRSIG", rr.rdtype)
                dns.dnssec.validate(rr, sig, {origin: self.pins[zone]})
                end = rr[0].next
                if not end.is_subdomain(origin):
                    raise Conflict()
                absent = {n for n in absent if not (rr.name < n and (n < end or end == origin))}
            if absent:
                raise RuntimeError("missing signed denial")
            return None
        if reply.rcode() or len(reply.answer) != 2:
            raise Conflict()
        txt, sig = reply.answer
        if txt.name != query.question[0].name or txt.rdtype != dns.rdatatype.TXT or len(txt) != 1:
            raise Conflict()
        dns.dnssec.validate(txt, sig, {dns.name.from_text(zone): self.pins[zone]})
        return b"".join(txt[0].strings).decode("ascii")

    def check_standard(self, host, name):
        zone = "user._bitcoin-payment." + self.hosts[host]
        standard = self.read(self.primary, zone, name)
        if standard != self.read(self.secondary, zone, name):
            raise Conflict()
        # Only an absent name or unambiguous owner instructions trigger wallet fallback.
        if standard is None:
            return
        match = re.fullmatch(r"bitcoin:([A-Za-z0-9]*)(?:[?]lno=(lno1[a-z0-9]+))?", standard)
        if not match or not (owner_address(match[1]) if match[1] else match[2]):
            raise Conflict()

    def publish(self, data):
        try:
            return self._publish(**data)
        except Conflict:
            return {"status": "conflict"}

    def _publish(
        self,
        name,
        host,
        rail,
        address,
        checkOnly,
        mustExist,
        previous,
        enabled=True,
        previousEnabled=True,
        profileHash=None,
        previousProfileHash=None,
        split=False,
        unified=None,
        previousUnified=None,
    ):
        if (not isinstance(checkOnly, bool) or not isinstance(mustExist, bool)
                or not isinstance(split, bool) or name in LEGACY_SPECIAL_NAMES
                or host not in self.hosts or rail not in ("ark", "btc")):
            raise Conflict()
        # Only inventoried aliases may already use a separate Ark zone.
        if split != (rail == "ark" and f"{name}@{host}" in self.split_aliases):
            raise Conflict()
        if split and (profileHash is not None or previousProfileHash is not None):
            raise Conflict()
        if not isinstance(enabled, bool) or not isinstance(previousEnabled, bool):
            raise Conflict()
        if not enabled and not mustExist:
            raise Conflict()
        if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name):
            raise Conflict()
        btc = rail == "btc"
        pattern = r"bc1p[a-z0-9]{58}" if btc else r"ark1[a-z0-9]{110}"
        if not re.fullmatch(pattern, address) or (previous is not None and
                (not mustExist or not re.fullmatch(pattern, previous))):
            raise Conflict()
        if previous is None and not previousEnabled:
            raise Conflict()
        if profileHash is not None:
            if btc or enabled or not mustExist or host not in MANAGED_HOSTS or name in LEGACY_SPECIAL_NAMES:
                raise Conflict()
            target_profile = profile_commitment(profileHash)
        else:
            target_profile = None
        if previousProfileHash is not None:
            if (
                btc
                or previousEnabled
                or previous is None
                or not mustExist
                or host not in MANAGED_HOSTS
                or name in LEGACY_SPECIAL_NAMES
            ):
                raise Conflict()
            previous_profile = profile_commitment(previousProfileHash)
        else:
            previous_profile = None
        prefix = "bitcoin:" if btc else "bitcoin:?ark="
        branch = "btc." if btc else ("ark." if split else "")
        zone = "user._bitcoin-payment." + branch + self.hosts[host]
        fqdn = f"{name}.user._bitcoin-payment." + branch + host
        target = prefix + address if enabled else (
            target_profile if target_profile is not None else disabled_marker(rail, address)
        )
        expected_previous = None if previous is None else (
            prefix + previous if previousEnabled else (
                previous_profile if previous_profile is not None else disabled_marker(rail, previous)
            )
        )
        if unified is not None or previousUnified is not None:
            if btc or split or host not in MANAGED_HOSTS:
                raise Conflict()
            if unified is not None:
                if not enabled:
                    raise Conflict()
                target = unified_target(unified, address)
            if previousUnified is not None:
                if previous is None or not previousEnabled:
                    raise Conflict()
                expected_previous = unified_target(previousUnified, previous)
        if split:
            self.check_standard(host, name)
        current = self.read(self.primary, zone, name)
        if current is None and (mustExist or split):
            raise Conflict()
        if current is not None and current != target and (expected_previous is None or current != expected_previous):
            raise Conflict()
        if not checkOnly and current != target:
            update = dns.update.Update(zone, keyring=self.keyring)
            if current is None:
                update.absent(name)
            else:
                update.present(name, "TXT", txt_rdata(current))
            update.replace(name, 300, "TXT", txt_rdata(target))
            result = dns.query.tcp(update, self.primary[0], port=self.primary[1], timeout=2)
            if result.rcode() != dns.rcode.NOERROR:
                raise Conflict()
        if not checkOnly:
            deadline = time.monotonic() + 12
            while any(self.read(endpoint, zone, name) != target for endpoint in (self.primary, self.secondary)):
                if time.monotonic() >= deadline:
                    raise RuntimeError("replication pending")
                time.sleep(.15)
        receipt = dict(
            status="ok",
            fqdn=fqdn,
            exists=not checkOnly or current is not None,
            created=not checkOnly and current is None,
            address=address,
        )
        if unified is not None:
            receipt["unified"] = unified
        if split:
            if not checkOnly:
                self.check_standard(host, name)
            receipt["standardChecked"] = True
        if not enabled:
            receipt["enabled"] = False
            receipt["marker"] = target
        return receipt
