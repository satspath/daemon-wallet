"""Progressive 5-zone delegation verifier over Google and Cloudflare DoH."""
import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import re
import subprocess

import dns.dnssec
import dns.exception
import dns.flags
import dns.message
import dns.name
import dns.rcode
import dns.rdatatype
import dns.rrset

PROVIDERS = ("dns.google", "cloudflare-dns.com")
SENTINEL_LABEL = "_cutover-absent-check"
ARK_ZONE = "ark.satspath.com"
LABEL_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
ARK_OWNER_RE = re.compile(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.user\._bitcoin-payment(?:\.daemon)?")
ZONE_RE = re.compile(r"[a-z0-9._-]+")
DS_PIN_RE = re.compile(r"\d+ \d+ 2 [0-9a-fA-F]{64}")
DNSKEY_RDATA_RE = re.compile(r"\d+ 3 \d+ [A-Za-z0-9+/= ]+")
CHUNK_RE = re.compile(r"(?:[a-f0-9]{2}){0,255}")


def _is_ds_list(items):
    return bool(items) and all(isinstance(i, str) and DS_PIN_RE.fullmatch(i.strip()) for i in items)


def _is_dnskey_list(items):
    return bool(items) and all(isinstance(i, str) and DNSKEY_RDATA_RE.fullmatch(i.strip()) for i in items)


def load_ds_pins(path):
    """Load zone -> sorted SHA-256 DS strings from pins.json (DS or dnskeys format)."""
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
        values = list(mapping.values())
        if not all(isinstance(v, list) and v for v in values):
            raise ValueError("each pinned zone must map to a non-empty list")
        if all(_is_ds_list(v) for v in values):
            mode = "ds"
        elif all(_is_dnskey_list(v) for v in values):
            mode = "dnskey"
        else:
            raise ValueError("pins must use consistent DS SHA-256 or DNSKEY rdata strings")
    result = {}
    for zone, entries in mapping.items():
        clean_zone = zone.rstrip(".").lower()
        if not ZONE_RE.fullmatch(clean_zone) or not isinstance(entries, list) or not entries:
            raise ValueError("invalid pinned zone")
        if mode == "ds":
            if not _is_ds_list(entries):
                raise ValueError(f"invalid DS SHA-256 pin for {clean_zone}")
            result[clean_zone] = sorted(e.strip().lower() for e in entries)
        else:
            if not _is_dnskey_list(entries):
                raise ValueError(f"invalid DNSKEY pin for {clean_zone}")
            rrset = dns.rrset.from_text(clean_zone + ".", 0, "IN", "DNSKEY", *[e.strip() for e in entries])
            result[clean_zone] = sorted(
                str(dns.dnssec.make_ds(rrset.name, key, "SHA256")).lower() for key in rrset
            )
    return result


def load_inventory(path):
    """Load mirror.py inventory JSON: {zone: {owner: [hex_chunk, ...]}}."""
    data = json.loads(Path(path).read_text())
    if not isinstance(data, dict):
        raise ValueError("inventory must be a JSON object")
    normalized = {}
    for zone, rows in data.items():
        clean_zone = zone.rstrip(".").lower()
        if not ZONE_RE.fullmatch(clean_zone) or not isinstance(rows, dict):
            raise ValueError(f"invalid inventory zone: {zone}")
        pattern = ARK_OWNER_RE if clean_zone == ARK_ZONE else LABEL_RE
        clean_rows = {}
        for owner, chunks in rows.items():
            if not isinstance(owner, str) or not pattern.fullmatch(owner):
                raise ValueError(f"invalid inventory owner in {clean_zone}")
            if not isinstance(chunks, list) or not chunks or not all(
                isinstance(c, str) and CHUNK_RE.fullmatch(c) for c in chunks
            ):
                raise ValueError(f"invalid TXT chunks for {owner}.{clean_zone}")
            clean_rows[owner] = chunks
        normalized[clean_zone] = clean_rows
    return normalized


def doh_query(provider, fqdn, rdtype):
    """Execute a DNSSEC-authenticated DoH query using curl (application/dns-message, DO=1)."""
    qname = fqdn.rstrip(".") + "."
    query = dns.message.make_query(qname, rdtype, want_dnssec=True, id=0)
    wire = base64.urlsafe_b64encode(query.to_wire()).decode().rstrip("=")
    raw = subprocess.check_output([
        "curl", "-fsS", "--max-time", "12", "--retry", "2",
        "-H", "Accept: application/dns-message",
        f"https://{provider}/dns-query?dns={wire}",
    ])
    answer = dns.message.from_wire(raw)
    if not query.is_response(answer):
        raise ValueError("mismatched DoH response")
    if answer.flags & dns.flags.TC:
        raise ValueError("truncated response (TC=1)")
    if not (answer.flags & dns.flags.AD):
        raise ValueError("missing AD flag")
    if answer.rcode() not in (dns.rcode.NOERROR, dns.rcode.NXDOMAIN):
        raise ValueError(f"unexpected rcode {answer.rcode()}")
    return query, answer


def _extract_rrset(query, answer, expected_rdtype):
    if answer.rcode() != dns.rcode.NOERROR:
        raise ValueError(f"expected NOERROR, got rcode {answer.rcode()}")
    records = [r for r in answer.answer if r.rdtype != dns.rdatatype.RRSIG]
    if len(records) != 1:
        raise ValueError("unexpected answer RRset count")
    rr = records[0]
    if rr.name != query.question[0].name or rr.rdtype != expected_rdtype or len(rr) == 0:
        raise ValueError("unexpected RRset name or type")
    return rr


def _check_ds_and_dnskey(zone, expected_ds, query_fn):
    zone_name = dns.name.from_text(zone + ".")
    ds_sets = {}
    key_sets = {}
    key_rrsets = {}
    ds_rrsets = {}
    for provider in PROVIDERS:
        q_ds, a_ds = query_fn(provider, zone + ".", "DS")
        rr_ds = _extract_rrset(q_ds, a_ds, dns.rdatatype.DS)
        ds_sets[provider] = sorted(rd.to_text().lower() for rd in rr_ds)
        ds_rrsets[provider] = rr_ds

        q_key, a_key = query_fn(provider, zone + ".", "DNSKEY")
        rr_key = _extract_rrset(q_key, a_key, dns.rdatatype.DNSKEY)
        key_sets[provider] = sorted(rd.to_text() for rd in rr_key)
        key_rrsets[provider] = rr_key

    errors = []
    ds_ok = True
    key_ok = True
    if ds_sets[PROVIDERS[0]] != ds_sets[PROVIDERS[1]]:
        errors.append("DS mismatch between dns.google and cloudflare-dns.com")
        ds_ok = False
    if key_sets[PROVIDERS[0]] != key_sets[PROVIDERS[1]]:
        errors.append("DNSKEY mismatch between dns.google and cloudflare-dns.com")
        key_ok = False

    if ds_ok and key_ok:
        parent_ds = ds_sets[PROVIDERS[0]]
        rr_key = key_rrsets[PROVIDERS[0]]
        all_key_ds = sorted(str(dns.dnssec.make_ds(zone_name, k, "SHA256")).lower() for k in rr_key)
        ksk_key_ds = sorted(
            str(dns.dnssec.make_ds(zone_name, k, "SHA256")).lower() for k in rr_key if k.flags & 1
        )
        exact_match = parent_ds == expected_ds and all_key_ds == expected_ds
        ksk_match = bool(ksk_key_ds) and parent_ds == ksk_key_ds and expected_ds in (all_key_ds, ksk_key_ds)
        if not (exact_match or ksk_match):
            if parent_ds != expected_ds and not ksk_match:
                errors.append("DS does not match pinned SHA-256 digests")
                ds_ok = False
            if all_key_ds != expected_ds and not ksk_match:
                errors.append("DNSKEY does not match pinned SHA-256 digests")
                key_ok = False
    return ds_ok, key_ok, errors


def _check_nxdomain_sentinel(zone, query_fn):
    sentinel = f"{SENTINEL_LABEL}.{zone}."
    for provider in PROVIDERS:
        _, answer = query_fn(provider, sentinel, "TXT")
        if answer.rcode() != dns.rcode.NXDOMAIN:
            return False, f"sentinel {sentinel} on {provider} returned rcode {answer.rcode()} instead of NXDOMAIN"
        records = [r for r in answer.answer if r.rdtype != dns.rdatatype.RRSIG]
        if records:
            return False, f"sentinel {sentinel} on {provider} unexpectedly returned answer RRsets"
    return True, None


def _check_inventory_record(zone, owner, expected_chunks, query_fn):
    fqdn = f"{owner}.{zone}."
    observed = {}
    for provider in PROVIDERS:
        query, answer = query_fn(provider, fqdn, "TXT")
        rr = _extract_rrset(query, answer, dns.rdatatype.TXT)
        if len(rr) != 1:
            return f"inventory TXT {owner}.{zone} on {provider} has {len(rr)} strings records (expected 1)"
        observed[provider] = [chunk.hex() for chunk in rr[0].strings]
    if observed[PROVIDERS[0]] != observed[PROVIDERS[1]]:
        return f"inventory TXT {owner}.{zone} differs between dns.google and cloudflare-dns.com"
    if observed[PROVIDERS[0]] != expected_chunks:
        return f"inventory TXT {owner}.{zone} differs from exported inventory"
    return None


def verify_zones(zones, pins, inventory=None, query_fn=doh_query):
    """Verify DS/DNSKEY pins, signed NXDOMAIN sentinel, and optional inventory TXT parity."""
    zone_reports = []
    total_inventory = 0
    for zone in zones:
        clean_zone = zone.rstrip(".").lower()
        errors = []
        if clean_zone not in pins:
            zone_reports.append({
                "zone": clean_zone,
                "ok": False,
                "ds": False,
                "dnskey": False,
                "nxdomain": False,
                "inventoryChecked": 0,
                "errors": [f"zone {clean_zone} missing from pins"],
            })
            continue

        try:
            ds_ok, key_ok, ds_errors = _check_ds_and_dnskey(clean_zone, pins[clean_zone], query_fn)
            errors.extend(ds_errors)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, dns.exception.DNSException) as exc:
            ds_ok, key_ok = False, False
            errors.append(f"DS/DNSKEY check failed: {exc}")

        try:
            nx_ok, nx_error = _check_nxdomain_sentinel(clean_zone, query_fn)
            if nx_error:
                errors.append(nx_error)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, dns.exception.DNSException) as exc:
            nx_ok = False
            errors.append(f"NXDOMAIN sentinel check failed: {exc}")

        inv_checked = 0
        inv_ok = True
        if inventory is not None:
            if clean_zone not in inventory:
                inv_ok = False
                errors.append(f"zone {clean_zone} missing from inventory")
            else:
                items = sorted(inventory[clean_zone].items())
                inv_checked = len(items)
                total_inventory += inv_checked

                def _run_item(item):
                    owner, chunks = item
                    try:
                        return _check_inventory_record(clean_zone, owner, chunks, query_fn)
                    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, dns.exception.DNSException) as exc:
                        return f"inventory TXT {owner}.{clean_zone} failed: {exc}"

                with ThreadPoolExecutor(max_workers=3) as pool:
                    for err in pool.map(_run_item, items):
                        if err:
                            inv_ok = False
                            errors.append(err)

        zone_ok = ds_ok and key_ok and nx_ok and inv_ok and not errors
        zone_reports.append({
            "zone": clean_zone,
            "ok": zone_ok,
            "ds": ds_ok,
            "dnskey": key_ok,
            "nxdomain": nx_ok,
            "inventoryChecked": inv_checked,
            "errors": errors,
        })

    return {
        "ok": bool(zone_reports) and all(item["ok"] for item in zone_reports),
        "zonesChecked": len(zone_reports),
        "inventoryRecordsChecked": total_inventory,
        "zones": zone_reports,
    }


def build_parser():
    parser = argparse.ArgumentParser(description="Progressive 5-zone DNSSEC cutover verifier over DoH.")
    parser.add_argument("--pins", required=True, type=Path, help="pins.json (DS SHA-256 or dnskeys format)")
    parser.add_argument("--zones", required=True, nargs="+", help="One or more delegated zones to verify")
    parser.add_argument("--inventory", type=Path, help="Optional mirror.py inventory JSON for TXT parity")
    return parser


def main(argv=None):
    parser = build_parser()
    args = parser.parse_args(argv)
    zones = []
    seen = set()
    for raw_zone in args.zones:
        clean = raw_zone.rstrip(".").lower()
        if not ZONE_RE.fullmatch(clean):
            parser.error(f"invalid zone: {raw_zone}")
        if clean in seen:
            parser.error(f"duplicate zone: {clean}")
        seen.add(clean)
        zones.append(clean)
    pins = load_ds_pins(args.pins)
    inventory = load_inventory(args.inventory) if args.inventory else None
    report = verify_zones(zones, pins, inventory=inventory)
    print(json.dumps(report, indent=2, sort_keys=True))
    return 0 if report["ok"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
