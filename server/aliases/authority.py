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


def unified_target(uri, ark, allow_without_ark=False):
    # Only the authenticated Worker validates the offer semantics. Constrain
    # its wire representation here before constructing any DNS update.
    if not isinstance(uri, str) or len(uri) > 1400:
        raise Conflict()
    match = re.fullmatch(
        r"bitcoin:(bc1p[a-z0-9]{58})?(?:\?(?:lno=(lno1[a-z0-9]+)(?:&ark=(ark1[a-z0-9]{110}))?|ark=(ark1[a-z0-9]{110})))?",
        uri,
    )
    if not match:
        raise Conflict()
    btc_part, lno_part, ark_after_lno, ark_only = match.groups()
    if not (btc_part or lno_part):
        raise Conflict()
    ark_part = ark_after_lno if ark_after_lno is not None else ark_only
    if ark_part is not None:
        if ark_part != ark:
            raise Conflict()
    elif not allow_without_ark:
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


def nsec_covers(owner, nxt, origin, target):
    if not owner.is_subdomain(origin) or not nxt.is_subdomain(origin):
        raise Conflict()
    if owner < nxt:
        return owner < target < nxt
    if nxt == origin:
        return owner < target
    return False


def common_ancestor(a, b):
    while not a.is_subdomain(b):
        b = b.parent()
    return b


def closest_encloser(qname, origin, nsec_owner, nsec_next):
    candidates = [common_ancestor(qname, nsec_owner)]
    if nsec_next != origin:
        candidates.append(common_ancestor(qname, nsec_next))
    return max(candidates, key=lambda n: len(n.labels))


def matches_ark_standard(value, ark, allow_without_ark=False):
    if value == f"bitcoin:?ark={ark}" or value == disabled_marker("ark", ark):
        return True
    try:
        unified_target(value, ark, allow_without_ark=allow_without_ark)
        return True
    except Conflict:
        return False


class Authority:
    def __init__(
        self,
        primary,
        secondary,
        keyring,
        pins,
        hosts,
        split_aliases=(),
        split_hosts=(),
        replication_timeout=14.0,
        owner_aliases=(),
    ):
        if (isinstance(replication_timeout, bool)
                or not isinstance(replication_timeout, (int, float))
                or not (1.0 <= replication_timeout <= 15.0)):
            raise ValueError("replication_timeout must be between 1.0 and 15.0 seconds")
        self.split_aliases = frozenset(split_aliases)
        self.split_hosts = frozenset(split_hosts)
        self.owner_aliases = frozenset(owner_aliases)
        if not self.owner_aliases <= self.split_aliases:
            raise ValueError("owner records must have a separate Ark name")
        self.primary, self.secondary = primary, secondary
        self.keyring, self.pins, self.hosts = keyring, pins, hosts
        self.replication_timeout = float(replication_timeout)

    def ark_root(self):
        if "satspath.com" in self.hosts:
            return self.hosts["satspath.com"]
        daemon = self.hosts.get("daemon.satspath.com")
        if daemon and daemon.startswith("daemon."):
            return daemon[len("daemon."):]
        raise Conflict()

    def target_location(self, host, name, btc, split):
        if btc:
            return (
                "user._bitcoin-payment.btc." + self.hosts[host],
                name,
                f"{name}.user._bitcoin-payment.btc.{host}",
            )
        if not split:
            return (
                "user._bitcoin-payment." + self.hosts[host],
                name,
                f"{name}.user._bitcoin-payment.{host}",
            )
        zone = "ark." + self.ark_root()
        if host == "daemon.satspath.com":
            return zone, f"{name}.user._bitcoin-payment.daemon", f"{name}.user._bitcoin-payment.daemon.ark.{host[len('daemon.'):]}"
        return zone, f"{name}.user._bitcoin-payment", f"{name}.user._bitcoin-payment.ark.{host}"

    def read(self, endpoint, zone, owner):
        host, port = endpoint
        query = dns.message.make_query(f"{owner}.{zone}.", "TXT", want_dnssec=True, flags=0)
        reply = dns.query.tcp(query, host, port=port, timeout=2.5)
        if not reply.flags & dns.flags.AA or reply.rcode() not in (0, 3):
            raise RuntimeError("authority unavailable")
        if not reply.answer:
            if reply.rcode() != dns.rcode.NXDOMAIN:
                raise Conflict()  # Never claim a name with another record type.
            # RFC 4035 closest-encloser NSEC denial works for both flat zones and consolidated ark.satspath.com.
            origin = dns.name.from_text(zone)
            qname = query.question[0].name
            if not qname.is_subdomain(origin) or qname == origin:
                raise Conflict()
            nsecs = []
            for rr in reply.authority:
                if rr.rdtype != dns.rdatatype.NSEC or not rr.name.is_subdomain(origin):
                    continue
                sig = reply.find_rrset(reply.authority, rr.name, dns.rdataclass.IN, dns.rdatatype.RRSIG, rr.rdtype)
                dns.dnssec.validate(rr, sig, {origin: self.pins[zone]})
                end = rr[0].next
                if not end.is_subdomain(origin):
                    raise Conflict()
                nsecs.append((rr.name, end))
            covering = [
                (o, n) for o, n in nsecs
                if nsec_covers(o, n, origin, qname) and not (n != origin and n.is_subdomain(qname))
            ]
            if not covering:
                raise RuntimeError("missing signed denial")
            proven = False
            for o, n in covering:
                ce = closest_encloser(qname, origin, o, n)
                wildcard = dns.name.from_text("*", ce)
                if any(nsec_covers(wo, wn, origin, wildcard) for wo, wn in nsecs):
                    proven = True
                    break
            if not proven:
                raise RuntimeError("missing signed denial")
            return None
        if reply.rcode() or len(reply.answer) != 2:
            raise Conflict()
        txt, sig = reply.answer
        if txt.name != query.question[0].name or txt.rdtype != dns.rdatatype.TXT or len(txt) != 1:
            raise Conflict()
        dns.dnssec.validate(txt, sig, {dns.name.from_text(zone): self.pins[zone]})
        return b"".join(txt[0].strings).decode("ascii")

    def check_standard(
        self,
        host,
        name,
        *,
        check_only,
        must_exist,
        compat,
        address,
        previous,
        enabled=True,
        previous_enabled=True,
    ):
        zone = "user._bitcoin-payment." + self.hosts[host]
        standard = self.read(self.primary, zone, name)
        if standard != self.read(self.secondary, zone, name):
            raise Conflict()
        if compat:
            if standard is None:
                if must_exist or not check_only:
                    raise Conflict()
                return
            target_ok = matches_ark_standard(
                standard, address, allow_without_ark=(must_exist and not enabled)
            )
            prev_ok = check_only and previous is not None and matches_ark_standard(
                standard, previous, allow_without_ark=(must_exist and not previous_enabled)
            )
            if not (target_ok or prev_ok):
                raise Conflict()
            return
        # Only an absent name or unambiguous owner instructions trigger wallet fallback.
        if standard is None:
            return
        if not must_exist:
            raise Conflict()
        match = re.fullmatch(r"bitcoin:([A-Za-z0-9]*)(?:[?]lno=(lno1[a-z0-9]+))?", standard)
        if not match or not (owner_address(match[1]) if match[1] else match[2]):
            raise Conflict()

    def publish(self, data):
        try:
            if data.get("rail") == "owner":
                return self._owner(**data)
            return self._publish(**data)
        except Conflict:
            return {"status": "conflict"}

    def _owner(self, name, host, rail, checkOnly, previous=None, uri=None, automatic=False):
        # Only an enrolled owner can publish at the standard name. The separate
        # Ark and BTC records belong to a different publisher.
        if (not isinstance(name, str) or not isinstance(host, str)
                or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", name)
                or name in LEGACY_SPECIAL_NAMES or host not in MANAGED_HOSTS
                or not isinstance(automatic, bool)
                or not isinstance(checkOnly, bool)):
            raise Conflict()
        alias = f"{name}@{host}"
        # Private signed RPC only. Migrated names must keep the pinned path.
        if automatic:
            if alias in self.owner_aliases or (alias not in self.split_aliases and host not in self.split_hosts):
                raise Conflict()
        elif alias not in self.owner_aliases:
            raise Conflict()
        zone, owner, fqdn = self.target_location(host, name, False, False)
        if zone not in self.pins:
            raise Conflict()

        def validate(value):
            if value is None:
                return
            if not isinstance(value, str) or len(value) > 2000:
                raise Conflict()
            match = re.fullmatch(r"bitcoin:([A-Za-z0-9]*)(?:[?]lno=(lno1[a-z0-9]+))?", value)
            if not match or not (owner_address(match[1]) if match[1] else match[2]):
                raise Conflict()

        current = self.read(self.primary, zone, owner)
        validate(current)
        if current != self.read(self.secondary, zone, owner):
            raise Conflict()
        if checkOnly:
            if previous is not None or uri is not None:
                raise Conflict()
        else:
            validate(uri)
            digest = hashlib.sha256(current.encode("ascii")).hexdigest() if current else None
            if previous != digest:
                raise Conflict()
            if current != uri:
                update = dns.update.Update(zone, keyring=self.keyring)
                if current is None:
                    update.absent(owner)
                else:
                    update.present(owner, "TXT", txt_rdata(current))
                if uri is None:
                    update.delete(owner, "TXT")
                else:
                    update.replace(owner, 60, "TXT", txt_rdata(uri))
                result = dns.query.tcp(update, self.primary[0], port=self.primary[1], timeout=2)
                if result.rcode() != dns.rcode.NOERROR:
                    raise Conflict()
                self._replicated(zone, owner, uri)
            current = uri
        return dict(status="ok", fqdn=fqdn, uri=current)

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
        compat=False,
    ):
        if (not isinstance(checkOnly, bool) or not isinstance(mustExist, bool)
                or not isinstance(split, bool) or not isinstance(compat, bool)
                or name in LEGACY_SPECIAL_NAMES
                or host not in self.hosts or rail not in ("ark", "btc")):
            raise Conflict()
        known_split = rail == "ark" and f"{name}@{host}" in self.split_aliases
        if known_split and not split:
            raise Conflict()
        if split and (rail != "ark" or (not known_split and host not in self.split_hosts)):
            raise Conflict()
        if split and not known_split and host not in MANAGED_HOSTS:
            raise Conflict()
        if compat and (not split or rail != "ark" or host not in self.split_hosts
                       or profileHash is not None or previousProfileHash is not None):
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
        zone, owner, fqdn = self.target_location(host, name, btc, split)
        if zone not in self.pins:
            raise Conflict()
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
                target = unified_target(unified, address, allow_without_ark=mustExist)
            if previousUnified is not None:
                if previous is None or not previousEnabled:
                    raise Conflict()
                expected_previous = unified_target(previousUnified, previous, allow_without_ark=True)
        if split:
            self.check_standard(
                host, name, check_only=checkOnly, must_exist=mustExist,
                compat=compat, address=address, previous=previous,
                enabled=enabled, previous_enabled=previousEnabled,
            )
        current = self.read(self.primary, zone, owner)
        if current is None and (mustExist or (split and (known_split or host not in self.split_hosts))):
            raise Conflict()
        if current is not None and current != target and (expected_previous is None or current != expected_previous):
            raise Conflict()
        if not checkOnly and current != target:
            update = dns.update.Update(zone, keyring=self.keyring)
            if current is None:
                update.absent(owner)
            else:
                update.present(owner, "TXT", txt_rdata(current))
            update.replace(owner, 300, "TXT", txt_rdata(target))
            result = dns.query.tcp(update, self.primary[0], port=self.primary[1], timeout=2)
            if result.rcode() != dns.rcode.NOERROR:
                raise Conflict()
        if not checkOnly:
            self._replicated(zone, owner, target)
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
                self.check_standard(
                    host, name, check_only=False, must_exist=mustExist,
                    compat=compat, address=address, previous=previous,
                    enabled=enabled, previous_enabled=previousEnabled,
                )
            receipt["standardChecked"] = True
        if not enabled:
            receipt["enabled"] = False
            receipt["marker"] = target
        return receipt

    def _replicated(self, zone, owner, target):
        deadline = time.monotonic() + self.replication_timeout
        primary_ok = False
        secondary_ok = False
        delay = 0.15
        while True:
            if not primary_ok:
                primary_ok = self.read(self.primary, zone, owner) == target
            if primary_ok and not secondary_ok:
                secondary_ok = self.read(self.secondary, zone, owner) == target
            if primary_ok and secondary_ok:
                break
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise RuntimeError("replication pending")
            time.sleep(min(delay, remaining))
            delay = min(1.0, delay * 1.6)
