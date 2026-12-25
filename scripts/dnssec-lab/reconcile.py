"""Read-only cross-zone drift detector against primary and secondary authorities."""
import argparse
import hashlib
import ipaddress
import json
from pathlib import Path
import re
import sys

import dns.dnssec
import dns.exception
import dns.flags
import dns.message
import dns.name
import dns.query
import dns.rcode
import dns.rdatatype
import dns.rrset

_ALIASES_DIR = str(Path(__file__).resolve().parents[2] / "server" / "aliases")
if _ALIASES_DIR not in sys.path:
    sys.path.insert(0, _ALIASES_DIR)

from authority import Authority, Conflict, PROFILE_PREFIX  # noqa: E402
from snapshot import HOSTS, directory as fetch_directory  # noqa: E402

ARK_ZONE = "ark.satspath.com"
LEGACY_DAEMON_ARK_ZONE = "ark.daemon.satspath.com"
ZONES = (
    *(f"user._bitcoin-payment.{rail}{host}" for host in HOSTS for rail in ("", "btc.")),
    ARK_ZONE,
)
LABEL_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
SHA256_HEX_RE = re.compile(r"[0-9a-f]{64}")
DS_PIN_RE = re.compile(r"\d+ \d+ 2 [0-9a-fA-F]{64}")
DNSKEY_RDATA_RE = re.compile(r"\d+ 3 \d+ [A-Za-z0-9+/= ]+")
DIRECT_ARK_RE = re.compile(r"bitcoin:\?ark=(ark1[a-z0-9]{110})")
UNIFIED_RE = re.compile(
    r"bitcoin:(bc1p[a-z0-9]{58})?(?:\?(?:lno=(lno1[a-z0-9]+)(?:&ark=(ark1[a-z0-9]{110}))?|ark=(ark1[a-z0-9]{110})))?"
)
DISABLED_ARK_RE = re.compile(r"satspath-rail-disabled=v1;rail=ark;sha256=([0-9a-f]{64})")
PROFILE_RE = re.compile(re.escape(PROFILE_PREFIX) + r"([0-9a-f]{64})")


def _is_dnskey_list(items):
    return bool(items) and all(isinstance(item, str) and DNSKEY_RDATA_RE.fullmatch(item.strip()) for item in items)


def _is_ds_list(items):
    return bool(items) and all(isinstance(item, str) and DS_PIN_RE.fullmatch(item.strip()) for item in items)


def load_pins(path):
    """Load DS SHA-256 pins (monitor.py format) or DNSKEY pins (authority.json format).

    Returns (mode, mapping) where mode is "ds" or "dnskey".
    """
    raw = json.loads(Path(path).read_text())
    if not isinstance(raw, dict) or not raw:
        raise ValueError("pins must be a non-empty JSON object")
    if "dnskeys" in raw and isinstance(raw["dnskeys"], dict):
        mapping = raw["dnskeys"]
        if not mapping:
            raise ValueError("dnskeys mapping must not be empty")
        mode = "dnskey"
    else:
        mapping = raw
        sample_values = [v for v in mapping.values()]
        if not all(isinstance(v, list) and v for v in sample_values):
            raise ValueError("each pinned zone must map to a non-empty list")
        if all(_is_dnskey_list(v) for v in sample_values):
            mode = "dnskey"
        elif all(_is_ds_list(v) for v in sample_values):
            mode = "ds"
        else:
            raise ValueError("pins must use consistent DS SHA-256 or DNSKEY rdata strings")
    normalized = {}
    for zone, entries in mapping.items():
        clean_zone = zone.rstrip(".").lower()
        if not re.fullmatch(r"[a-z0-9._-]+", clean_zone) or not isinstance(entries, list) or not entries:
            raise ValueError("invalid pinned zone")
        if mode == "ds":
            if not _is_ds_list(entries):
                raise ValueError(f"invalid DS SHA-256 pin for {clean_zone}")
            normalized[clean_zone] = sorted(item.strip().lower() for item in entries)
        else:
            if not _is_dnskey_list(entries):
                raise ValueError(f"invalid DNSKEY pin for {clean_zone}")
            rrset = dns.rrset.from_text(clean_zone + ".", 0, "IN", "DNSKEY", *[e.strip() for e in entries])
            normalized[clean_zone] = rrset
    return mode, normalized


def _validate_alias(alias):
    if not isinstance(alias, str) or alias.count("@") != 1:
        raise ValueError(f"invalid alias: {alias!r}")
    label, host = alias.split("@")
    if host not in HOSTS or not LABEL_RE.fullmatch(label):
        raise ValueError(f"invalid alias: {alias!r}")
    return label, host


def load_directory(path):
    """Load directory from JSON: {alias: digest}, [{alias, digest}], or {routes: [...]}."""
    if path is None:
        return fetch_directory()
    data = json.loads(Path(path).read_text())
    entries = {}
    if isinstance(data, dict) and "routes" in data and isinstance(data["routes"], list):
        if data.get("partial"):
            raise ValueError("incomplete alias directory")
        rows = data["routes"]
    elif isinstance(data, list):
        rows = data
    elif isinstance(data, dict):
        rows = [{"alias": k, "digest": v} for k, v in data.items()]
    else:
        raise ValueError("unsupported directory JSON format")
    for row in rows:
        if not isinstance(row, dict) or "alias" not in row or "digest" not in row:
            raise ValueError("invalid directory entry")
        alias, digest = row["alias"], row["digest"]
        _validate_alias(alias)
        if not isinstance(digest, str) or not SHA256_HEX_RE.fullmatch(digest):
            raise ValueError(f"invalid directory digest for {alias}")
        if alias in entries:
            raise ValueError(f"duplicate directory alias: {alias}")
        entries[alias] = digest
    return entries


def parse_split_aliases(value):
    """Parse --split-aliases from a comma-separated string or path to a file."""
    if not value:
        return frozenset()
    path = Path(value)
    if path.is_file():
        text = path.read_text().strip()
        if not text:
            return frozenset()
        if text.startswith("["):
            items = json.loads(text)
            if not isinstance(items, list) or not all(isinstance(i, str) for i in items):
                raise ValueError("split aliases JSON file must contain an array of strings")
        else:
            items = []
            for line in text.splitlines():
                stripped = line.split("#", 1)[0].strip()
                if stripped:
                    items.extend(part.strip() for part in stripped.split(",") if part.strip())
    else:
        items = [part.strip() for part in value.split(",") if part.strip()]
    for alias in items:
        _validate_alias(alias)
    return frozenset(items)


def split_target(host, label):
    if host == "daemon.satspath.com":
        return ARK_ZONE, f"{label}.user._bitcoin-payment.daemon", f"{label}.user._bitcoin-payment.daemon.{ARK_ZONE}"
    return ARK_ZONE, f"{label}.user._bitcoin-payment", f"{label}.user._bitcoin-payment.ark.{host}"


def _verify_dnskey_rrset(zone, rr, mode, expected):
    if mode == "ds":
        observed = sorted(str(dns.dnssec.make_ds(rr.name, key, "SHA256")).lower() for key in rr)
        if observed != expected:
            raise RuntimeError("DNSKEY pin mismatch")
    else:
        observed = sorted(rd.to_text() for rd in rr)
        pinned = sorted(rd.to_text() for rd in expected)
        if observed != pinned:
            raise RuntimeError("DNSKEY pin mismatch")


def query_signed_rr(endpoint, name, rdtype, trust_anchor, timeout=2.5):
    query = dns.message.make_query(name, rdtype, want_dnssec=True, flags=0)
    reply = dns.query.tcp(query, endpoint[0], port=endpoint[1], timeout=timeout)
    if reply.rcode() or not (reply.flags & dns.flags.AA) or (reply.flags & dns.flags.TC):
        raise RuntimeError("bad authoritative reply")
    if len(reply.answer) != 2:
        raise RuntimeError("expected signed RRset")
    rr, sig = reply.answer
    if rr.name != query.question[0].name or rr.rdtype != query.question[0].rdtype:
        raise RuntimeError("wrong RRset")
    if trust_anchor is not None:
        dns.dnssec.validate(rr, sig, {rr.name: trust_anchor})
    return rr, sig


def verify_zone_endpoint(endpoint, zone, mode, expected):
    keys, key_sig = query_signed_rr(endpoint, zone + ".", "DNSKEY", None)
    _verify_dnskey_rrset(zone, keys, mode, expected)
    dns.dnssec.validate(keys, key_sig, {keys.name: keys})
    soa, _ = query_signed_rr(endpoint, zone + ".", "SOA", keys)
    return keys, soa[0].serial


def read_legacy_unpinned(endpoint, fqdn, timeout=2.5):
    query = dns.message.make_query(fqdn + ".", "TXT", want_dnssec=True, flags=0)
    reply = dns.query.tcp(query, endpoint[0], port=endpoint[1], timeout=timeout)
    if reply.rcode() in (dns.rcode.REFUSED, dns.rcode.NOTAUTH):
        return None
    if reply.rcode() == dns.rcode.NXDOMAIN and not reply.answer:
        return None
    if not (reply.flags & dns.flags.AA) and not reply.answer:
        return None
    if reply.rcode() == dns.rcode.NOERROR and not reply.answer:
        return None
    if reply.rcode() != dns.rcode.NOERROR:
        raise RuntimeError(f"legacy query rcode {reply.rcode()}")
    records = [r for r in reply.answer if r.rdtype != dns.rdatatype.RRSIG]
    if not records:
        return None
    txt = records[0]
    if txt.rdtype != dns.rdatatype.TXT or len(txt) < 1:
        raise RuntimeError("unexpected legacy RRset")
    return b"".join(txt[0].strings).decode("utf-8", errors="replace")


def _extract_ark_digest(value):
    """Return (has_destination, digest_or_none, unrecognized)."""
    if value is None:
        return False, None, False
    direct = DIRECT_ARK_RE.fullmatch(value)
    if direct:
        return True, hashlib.sha256(direct[1].encode("ascii")).hexdigest(), False
    disabled = DISABLED_ARK_RE.fullmatch(value)
    if disabled:
        return True, disabled[1], False
    profile = PROFILE_RE.fullmatch(value)
    if profile:
        return True, None, False
    return True, None, True


def _parse_standard(value):
    """Return dict describing standard TXT record semantics."""
    if value is None:
        return {"kind": "none", "btc": None, "lno": None, "ark": None, "digest": None}
    direct = DIRECT_ARK_RE.fullmatch(value)
    if direct:
        return {
            "kind": "direct_ark",
            "btc": None,
            "lno": None,
            "ark": direct[1],
            "digest": hashlib.sha256(direct[1].encode("ascii")).hexdigest(),
        }
    disabled = DISABLED_ARK_RE.fullmatch(value)
    if disabled:
        return {"kind": "disabled_ark", "btc": None, "lno": None, "ark": None, "digest": disabled[1]}
    unified = UNIFIED_RE.fullmatch(value)
    if unified:
        btc_part, lno_part, ark_after_lno, ark_only = unified.groups()
        if btc_part or lno_part:
            ark_part = ark_after_lno if ark_after_lno is not None else ark_only
            digest = hashlib.sha256(ark_part.encode("ascii")).hexdigest() if ark_part else None
            return {"kind": "unified", "btc": btc_part, "lno": lno_part, "ark": ark_part, "digest": digest}
    return {"kind": "other", "btc": None, "lno": None, "ark": None, "digest": None}


def _finding(kind, alias=None, zone=None, fqdn=None, detail=""):
    entry = {"type": kind, "detail": detail}
    if alias is not None:
        entry["alias"] = alias
    if zone is not None:
        entry["zone"] = zone
    if fqdn is not None:
        entry["fqdn"] = fqdn
    return entry


def _short_hash(value):
    if value is None:
        return "missing"
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]


def _check_zone_soa(findings, primary_soa, secondary_soa, zone):
    if primary_soa is None or secondary_soa is None:
        findings.append(
            _finding(
                "replica_mismatch",
                zone=zone,
                detail=f"SOA unavailable (primary={primary_soa}, secondary={secondary_soa})",
            )
        )
    elif primary_soa != secondary_soa:
        findings.append(
            _finding(
                "replica_mismatch",
                zone=zone,
                detail=f"SOA serial mismatch (primary={primary_soa}, secondary={secondary_soa})",
            )
        )


def _read_pair(findings, read_txt, alias, zone, owner, fqdn):
    values = {}
    errors = {}
    for role in ("primary", "secondary"):
        try:
            values[role] = read_txt(role, zone, owner)
        except (OSError, ValueError, RuntimeError, Conflict, dns.exception.DNSException) as exc:
            values[role] = None
            errors[role] = type(exc).__name__
    if errors:
        detail = ", ".join(f"{role}={err}" for role, err in sorted(errors.items()))
        findings.append(_finding("query_error", alias=alias, zone=zone, fqdn=fqdn, detail=detail))
        return None, None, False
    p_val, s_val = values["primary"], values["secondary"]
    if p_val != s_val:
        findings.append(
            _finding(
                "replica_mismatch",
                alias=alias,
                zone=zone,
                fqdn=fqdn,
                detail=f"TXT mismatch (primary={_short_hash(p_val)}, secondary={_short_hash(s_val)})",
            )
        )
    return p_val, s_val, True


def reconcile_records(directory, split_aliases, read_zone_soa, read_txt, read_legacy=None):
    """Run cross-zone drift checks using injected read helpers and return structured findings."""
    findings = []
    for zone in ZONES:
        try:
            p_soa = read_zone_soa("primary", zone)
        except (OSError, ValueError, RuntimeError, Conflict, dns.exception.DNSException) as exc:
            findings.append(_finding("query_error", zone=zone, detail=f"primary zone check failed: {type(exc).__name__}"))
            p_soa = None
        try:
            s_soa = read_zone_soa("secondary", zone)
        except (OSError, ValueError, RuntimeError, Conflict, dns.exception.DNSException) as exc:
            findings.append(_finding("query_error", zone=zone, detail=f"secondary zone check failed: {type(exc).__name__}"))
            s_soa = None
        if p_soa is not None or s_soa is not None:
            _check_zone_soa(findings, p_soa, s_soa, zone)

    for alias in sorted(directory):
        digest = directory[alias]
        label, host = _validate_alias(alias)
        std_zone = f"user._bitcoin-payment.{host}"
        std_fqdn = f"{label}.{std_zone}"
        btc_zone = f"user._bitcoin-payment.btc.{host}"
        btc_fqdn = f"{label}.{btc_zone}"
        ark_zone, ark_owner, ark_fqdn = split_target(host, label)

        std_p, std_s, std_ok = _read_pair(findings, read_txt, alias, std_zone, label, std_fqdn)
        btc_p, btc_s, btc_ok = _read_pair(findings, read_txt, alias, btc_zone, label, btc_fqdn)
        ark_p, ark_s, ark_ok = _read_pair(findings, read_txt, alias, ark_zone, ark_owner, ark_fqdn)

        if host == "daemon.satspath.com" and read_legacy is not None:
            legacy_owner = f"{label}.user._bitcoin-payment"
            legacy_fqdn = f"{legacy_owner}.{LEGACY_DAEMON_ARK_ZONE}"
            leg_p, leg_s, _ = _read_pair(
                findings, read_legacy, alias, LEGACY_DAEMON_ARK_ZONE, legacy_owner, legacy_fqdn
            )
            if leg_p is not None or leg_s is not None:
                findings.append(
                    _finding(
                        "legacy_ark_daemon_present",
                        alias=alias,
                        zone=LEGACY_DAEMON_ARK_ZONE,
                        fqdn=legacy_fqdn,
                        detail="unmigrated legacy ark.daemon.satspath.com record present",
                    )
                )

        if not (std_ok and btc_ok and ark_ok):
            continue

        # Prefer primary for cross-zone comparison; fall back to secondary when primary is absent.
        std_val = std_p if std_p is not None else std_s
        btc_val = btc_p if btc_p is not None else btc_s
        ark_val = ark_p if ark_p is not None else ark_s

        if alias in split_aliases and (std_p is not None or std_s is not None):
            findings.append(
                _finding(
                    "split_standard_present",
                    alias=alias,
                    zone=std_zone,
                    fqdn=std_fqdn,
                    detail="split alias unexpectedly has a standard TXT record",
                )
            )

        parsed_std = _parse_standard(std_val)
        if parsed_std["kind"] == "unified":
            if parsed_std["ark"] is not None:
                expected_ark = f"bitcoin:?ark={parsed_std['ark']}"
                if ark_val != expected_ark:
                    findings.append(
                        _finding(
                            "unified_compat_drift",
                            alias=alias,
                            zone=ark_zone,
                            fqdn=ark_fqdn,
                            detail="standard unified ark target differs from ark.satspath.com record"
                            if ark_val is not None
                            else "standard unified ark target missing from ark.satspath.com",
                        )
                    )
            if parsed_std["btc"] is not None:
                expected_btc = f"bitcoin:{parsed_std['btc']}"
                if btc_val != expected_btc:
                    findings.append(
                        _finding(
                            "unified_btc_drift",
                            alias=alias,
                            zone=btc_zone,
                            fqdn=btc_fqdn,
                            detail="standard unified btc target differs from btc. record"
                            if btc_val is not None
                            else "standard unified btc target missing from btc. record",
                        )
                    )
            elif btc_val is not None and btc_val.startswith("bitcoin:"):
                findings.append(
                    _finding(
                        "unified_btc_drift",
                        alias=alias,
                        zone=btc_zone,
                        fqdn=btc_fqdn,
                        detail="btc. record is active while standard unified URI omits btc address",
                    )
                )

        has_std_ark = parsed_std["kind"] in ("direct_ark", "disabled_ark") or (
            parsed_std["kind"] == "unified" and parsed_std["ark"] is not None
        )
        has_split_ark, split_digest, split_unrecognized = _extract_ark_digest(ark_val)

        if not has_std_ark and not has_split_ark:
            findings.append(
                _finding(
                    "missing_destination",
                    alias=alias,
                    zone=ark_zone,
                    fqdn=ark_fqdn,
                    detail="neither standard nor split Ark destination exists",
                )
            )
            continue

        if parsed_std["digest"] is not None and parsed_std["digest"] != digest:
            findings.append(
                _finding(
                    "directory_digest_mismatch",
                    alias=alias,
                    zone=std_zone,
                    fqdn=std_fqdn,
                    detail="standard Ark SHA-256 digest differs from directory",
                )
            )

        if split_unrecognized:
            findings.append(
                _finding(
                    "directory_digest_mismatch",
                    alias=alias,
                    zone=ark_zone,
                    fqdn=ark_fqdn,
                    detail="unrecognized split Ark TXT record format",
                )
            )
        elif split_digest is not None and split_digest != digest:
            findings.append(
                _finding(
                    "directory_digest_mismatch",
                    alias=alias,
                    zone=ark_zone,
                    fqdn=ark_fqdn,
                    detail="split Ark SHA-256 digest differs from directory",
                )
            )

    return findings


def reconcile(primary, secondary, mode, pins, directory, split_aliases=()):
    """Run live DNSSEC-validated reconciliation against (primary, secondary) over TCP."""
    missing = [zone for zone in ZONES if zone not in pins]
    if missing:
        raise ValueError(f"missing pins for zones: {', '.join(missing)}")
    endpoints = {"primary": primary, "secondary": secondary}
    authorities = {}
    soas = {}
    zone_errors = {}
    hosts = {host: host for host in HOSTS}

    for role, endpoint in endpoints.items():
        verified_pins = {}
        soas[role] = {}
        zone_errors[role] = {}
        for zone in ZONES:
            try:
                keys, serial = verify_zone_endpoint(endpoint, zone, mode, pins[zone])
                verified_pins[zone] = keys
                soas[role][zone] = serial
            except (OSError, ValueError, RuntimeError, dns.exception.DNSException) as exc:
                zone_errors[role][zone] = exc
        if LEGACY_DAEMON_ARK_ZONE in pins:
            try:
                keys, _ = verify_zone_endpoint(endpoint, LEGACY_DAEMON_ARK_ZONE, mode, pins[LEGACY_DAEMON_ARK_ZONE])
                verified_pins[LEGACY_DAEMON_ARK_ZONE] = keys
            except (OSError, ValueError, RuntimeError, dns.exception.DNSException) as exc:
                zone_errors[role][LEGACY_DAEMON_ARK_ZONE] = exc
        authorities[role] = Authority(primary, secondary, {}, verified_pins, hosts)

    def read_zone_soa(role, zone):
        if zone in zone_errors[role]:
            raise zone_errors[role][zone]
        return soas[role][zone]

    def read_txt(role, zone, owner):
        if zone in zone_errors[role]:
            raise zone_errors[role][zone]
        return authorities[role].read(endpoints[role], zone, owner)

    def read_legacy(role, zone, owner):
        if zone in authorities[role].pins:
            return authorities[role].read(endpoints[role], zone, owner)
        return read_legacy_unpinned(endpoints[role], f"{owner}.{zone}")

    return reconcile_records(directory, split_aliases, read_zone_soa, read_txt, read_legacy)


def build_parser():
    parser = argparse.ArgumentParser(description="Read-only cross-zone DNS drift detector.")
    parser.add_argument("primary", type=ipaddress.ip_address)
    parser.add_argument("secondary", type=ipaddress.ip_address)
    parser.add_argument("--primary-port", type=int, default=53)
    parser.add_argument("--secondary-port", type=int, default=53)
    parser.add_argument("--pins", required=True, type=Path, help="pins.json (DS SHA-256 or dnskeys format)")
    parser.add_argument("--directory", type=Path, help="Alias directory JSON (omit for live snapshot.directory())")
    parser.add_argument("--split-aliases", help="Comma-separated split aliases or path to file")
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    if not (1 <= args.primary_port <= 65535 and 1 <= args.secondary_port <= 65535):
        parser.error("ports must be between 1 and 65535")
    primary = (str(args.primary), args.primary_port)
    secondary = (str(args.secondary), args.secondary_port)
    if primary == secondary:
        parser.error("primary and secondary endpoints must differ")
    mode, pins = load_pins(args.pins)
    directory = load_directory(args.directory)
    split_aliases = parse_split_aliases(args.split_aliases)
    findings = reconcile(primary, secondary, mode, pins, directory, split_aliases)
    report = {
        "ok": not findings,
        "aliasesChecked": len(directory),
        "zonesChecked": len(ZONES),
        "findingsCount": len(findings),
        "findings": findings,
    }
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if not findings else 1


if __name__ == "__main__":
    raise SystemExit(main())
