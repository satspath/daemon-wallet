from contextlib import redirect_stdout
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import dns.dnssec
import dns.flags
import dns.message
import dns.name
import dns.rcode
import dns.rdata
import dns.rdatatype
import dns.rrset

_SPEC = importlib.util.spec_from_file_location("verify_cutover", Path(__file__).with_name("verify-cutover.py"))
verify_cutover = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(verify_cutover)

ZONE = "ark.satspath.com"
SECOND_ZONE = "user._bitcoin-payment.satspath.com"
CSK_RDATA = "257 3 13 mdsswUyr3DPW132mOi8V9xESWE8jTo0dxCjjnopKl+GqJxpVXckHAeF+KkxLbxILfDLUT0rAK9iUzy1L53eKGQ=="
ALT_RDATA = "257 3 13 oJMRESz5E4gYzS/q6XDrvU1qMPYIjCWzJaOau8XNEZeqCYKD5ar0IRd8KqXXFJkqmVfRvMGPmM1x8fGAa2XhSA=="
ZSK_RDATA = "256 3 13 oJMRESz5E4gYzS/q6XDrvU1qMPYIjCWzJaOau8XNEZeqCYKD5ar0IRd8KqXXFJkqmVfRvMGPmM1x8fGAa2XhSA=="


def _ds_text(zone, key_rdata):
    return str(
        dns.dnssec.make_ds(
            dns.name.from_text(zone + "."),
            dns.rdata.from_text("IN", "DNSKEY", key_rdata),
            "SHA256",
        )
    ).lower()


def _make_response(fqdn, rdtype, *, rcode=dns.rcode.NOERROR, ad=True, tc=False, rrset=None):
    query = dns.message.make_query(fqdn.rstrip(".") + ".", rdtype, want_dnssec=True, id=0)
    reply = dns.message.make_response(query)
    reply.set_rcode(rcode)
    if ad:
        reply.flags |= dns.flags.AD
    if tc:
        reply.flags |= dns.flags.TC
    if rrset is not None:
        reply.answer.append(rrset)
    return query, reply


def _txt_rrset(fqdn, chunks):
    name = dns.name.from_text(fqdn.rstrip(".") + ".")
    quoted = " ".join('"' + "".join(f"\\{b:03d}" for b in bytes.fromhex(c)) + '"' for c in chunks)
    return dns.rrset.from_text(name, 300, "IN", "TXT", quoted)


class CutoverTest(unittest.TestCase):
    def _build_query_fn(self, overrides=None, inventory_map=None, sentinel_rcode=dns.rcode.NXDOMAIN):
        overrides = overrides or {}
        inventory_map = inventory_map or {}

        def fake_query(provider, fqdn, rdtype):
            clean = fqdn.rstrip(".").lower()
            key = (provider, clean, rdtype)
            if key in overrides:
                val = overrides[key]
                if isinstance(val, Exception):
                    raise val
                return val
            if rdtype == "DS":
                rr = dns.rrset.from_text(clean + ".", 300, "IN", "DS", _ds_text(clean, CSK_RDATA))
                return _make_response(clean, "DS", rrset=rr)
            if rdtype == "DNSKEY":
                rr = dns.rrset.from_text(clean + ".", 300, "IN", "DNSKEY", CSK_RDATA)
                return _make_response(clean, "DNSKEY", rrset=rr)
            if rdtype == "TXT" and clean.startswith(verify_cutover.SENTINEL_LABEL + "."):
                return _make_response(clean, "TXT", rcode=sentinel_rcode)
            if rdtype == "TXT" and clean in inventory_map:
                return _make_response(clean, "TXT", rrset=_txt_rrset(clean, inventory_map[clean]))
            return _make_response(clean, "TXT", rcode=dns.rcode.NXDOMAIN)

        return fake_query

    def test_clean_pass_with_inventory_and_multipart_txt(self):
        long_chunk_1 = (b"a" * 255).hex()
        long_chunk_2 = b"tail".hex()
        inventory = {
            ZONE: {
                "alice.user._bitcoin-payment": [b"bitcoin:?ark=test".hex()],
                "bob.user._bitcoin-payment.daemon": [long_chunk_1, long_chunk_2],
            },
            SECOND_ZONE: {
                "alice": [b"bitcoin:?ark=test".hex()],
            },
        }
        inv_map = {
            f"alice.user._bitcoin-payment.{ZONE}": [b"bitcoin:?ark=test".hex()],
            f"bob.user._bitcoin-payment.daemon.{ZONE}": [long_chunk_1, long_chunk_2],
            f"alice.{SECOND_ZONE}": [b"bitcoin:?ark=test".hex()],
        }
        pins = {
            ZONE: [_ds_text(ZONE, CSK_RDATA)],
            SECOND_ZONE: [_ds_text(SECOND_ZONE, CSK_RDATA)],
        }
        report = verify_cutover.verify_zones(
            [ZONE, SECOND_ZONE], pins, inventory=inventory, query_fn=self._build_query_fn(inventory_map=inv_map)
        )
        self.assertTrue(report["ok"])
        self.assertEqual(report["zonesChecked"], 2)
        self.assertEqual(report["inventoryRecordsChecked"], 3)

    def test_ksk_zsk_parent_ds_and_dnskeys_pin_format(self):
        with tempfile.TemporaryDirectory() as tmp:
            pins_path = Path(tmp) / "pins.json"
            pins_path.write_text(json.dumps({"dnskeys": {ZONE: [CSK_RDATA, ZSK_RDATA]}}))
            pins = verify_cutover.load_ds_pins(pins_path)
            self.assertEqual(pins[ZONE], sorted([_ds_text(ZONE, CSK_RDATA), _ds_text(ZONE, ZSK_RDATA)]))

        def fake_query(provider, fqdn, rdtype):
            clean = fqdn.rstrip(".").lower()
            if rdtype == "DS":
                rr = dns.rrset.from_text(clean + ".", 300, "IN", "DS", _ds_text(clean, CSK_RDATA))
                return _make_response(clean, "DS", rrset=rr)
            if rdtype == "DNSKEY":
                rr = dns.rrset.from_text(clean + ".", 300, "IN", "DNSKEY", CSK_RDATA, ZSK_RDATA)
                return _make_response(clean, "DNSKEY", rrset=rr)
            return _make_response(clean, "TXT", rcode=dns.rcode.NXDOMAIN)

        report = verify_cutover.verify_zones([ZONE], pins, query_fn=fake_query)
        self.assertTrue(report["ok"])

    def test_ds_mismatch(self):
        pins = {ZONE: [_ds_text(ZONE, CSK_RDATA)]}
        wrong_ds = dns.rrset.from_text(ZONE + ".", 300, "IN", "DS", _ds_text(ZONE, ALT_RDATA))
        overrides = {
            ("dns.google", ZONE, "DS"): _make_response(ZONE, "DS", rrset=wrong_ds),
            ("cloudflare-dns.com", ZONE, "DS"): _make_response(ZONE, "DS", rrset=wrong_ds),
        }
        report = verify_cutover.verify_zones([ZONE], pins, query_fn=self._build_query_fn(overrides=overrides))
        self.assertFalse(report["ok"])
        self.assertFalse(report["zones"][0]["ds"])
        self.assertTrue(any("DS does not match" in e for e in report["zones"][0]["errors"]))

    def test_missing_ad_flag_and_truncated_response(self):
        query, reply_no_ad = _make_response(ZONE, "DS", ad=False)
        with patch.object(verify_cutover.subprocess, "check_output", return_value=reply_no_ad.to_wire()):
            with self.assertRaisesRegex(ValueError, "missing AD flag"):
                verify_cutover.doh_query("dns.google", ZONE, "DS")

        _, reply_tc = _make_response(ZONE, "DS", ad=True, tc=True)
        with patch.object(verify_cutover.subprocess, "check_output", return_value=reply_tc.to_wire()):
            with self.assertRaisesRegex(ValueError, "truncated"):
                verify_cutover.doh_query("cloudflare-dns.com", ZONE, "DS")

        pins = {ZONE: [_ds_text(ZONE, CSK_RDATA)]}
        overrides = {("cloudflare-dns.com", ZONE, "DS"): ValueError("missing AD flag")}
        report = verify_cutover.verify_zones([ZONE], pins, query_fn=self._build_query_fn(overrides=overrides))
        self.assertFalse(report["ok"])
        self.assertTrue(any("missing AD flag" in e for e in report["zones"][0]["errors"]))

    def test_google_cloudflare_disagreement(self):
        pins = {ZONE: [_ds_text(ZONE, CSK_RDATA)]}
        alt_key = dns.rrset.from_text(ZONE + ".", 300, "IN", "DNSKEY", ALT_RDATA)
        overrides = {("cloudflare-dns.com", ZONE, "DNSKEY"): _make_response(ZONE, "DNSKEY", rrset=alt_key)}
        report = verify_cutover.verify_zones([ZONE], pins, query_fn=self._build_query_fn(overrides=overrides))
        self.assertFalse(report["ok"])
        self.assertFalse(report["zones"][0]["dnskey"])
        self.assertTrue(any("DNSKEY mismatch" in e for e in report["zones"][0]["errors"]))

    def test_non_nxdomain_sentinel(self):
        pins = {ZONE: [_ds_text(ZONE, CSK_RDATA)]}
        report = verify_cutover.verify_zones(
            [ZONE], pins, query_fn=self._build_query_fn(sentinel_rcode=dns.rcode.NOERROR)
        )
        self.assertFalse(report["ok"])
        self.assertFalse(report["zones"][0]["nxdomain"])
        self.assertTrue(any("instead of NXDOMAIN" in e for e in report["zones"][0]["errors"]))

    def test_inventory_txt_mismatch(self):
        expected = [b"bitcoin:?ark=expected".hex()]
        actual = [b"bitcoin:?ark=tampered".hex()]
        inventory = {ZONE: {"alice.user._bitcoin-payment": expected}}
        inv_map = {f"alice.user._bitcoin-payment.{ZONE}": actual}
        pins = {ZONE: [_ds_text(ZONE, CSK_RDATA)]}
        report = verify_cutover.verify_zones(
            [ZONE], pins, inventory=inventory, query_fn=self._build_query_fn(inventory_map=inv_map)
        )
        self.assertFalse(report["ok"])
        self.assertTrue(any("differs from exported inventory" in e for e in report["zones"][0]["errors"]))
        # Ensure raw TXT hex payload is never leaked in output
        self.assertNotIn(expected[0], json.dumps(report))
        self.assertNotIn(actual[0], json.dumps(report))

        # Google vs Cloudflare TXT disagreement
        overrides = {
            (
                "cloudflare-dns.com",
                f"alice.user._bitcoin-payment.{ZONE}",
                "TXT",
            ): _make_response(
                f"alice.user._bitcoin-payment.{ZONE}",
                "TXT",
                rrset=_txt_rrset(f"alice.user._bitcoin-payment.{ZONE}", actual),
            )
        }
        inv_map = {f"alice.user._bitcoin-payment.{ZONE}": expected}
        report = verify_cutover.verify_zones(
            [ZONE],
            pins,
            inventory=inventory,
            query_fn=self._build_query_fn(overrides=overrides, inventory_map=inv_map),
        )
        self.assertFalse(report["ok"])
        self.assertTrue(any("differs between dns.google and cloudflare-dns.com" in e for e in report["zones"][0]["errors"]))

    def test_cli_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pins_path = root / "pins.json"
            pins_path.write_text(json.dumps({ZONE: [_ds_text(ZONE, CSK_RDATA)]}))
            inv_path = root / "mirror.json"
            inv_path.write_text(json.dumps({ZONE: {"alice.user._bitcoin-payment": [b"ok".hex()]}}))

            with patch.object(
                verify_cutover,
                "verify_zones",
                return_value={"ok": True, "zonesChecked": 1, "inventoryRecordsChecked": 1, "zones": []},
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    code = verify_cutover.main([
                        "--pins", str(pins_path), "--zones", ZONE, "--inventory", str(inv_path)
                    ])
                self.assertEqual(code, 0)
                self.assertTrue(json.loads(buf.getvalue())["ok"])

            with patch.object(
                verify_cutover,
                "verify_zones",
                return_value={"ok": False, "zonesChecked": 1, "inventoryRecordsChecked": 0, "zones": []},
            ):
                buf = io.StringIO()
                with redirect_stdout(buf):
                    code = verify_cutover.main(["--pins", str(pins_path), "--zones", ZONE])
                self.assertEqual(code, 1)
                self.assertFalse(json.loads(buf.getvalue())["ok"])


if __name__ == "__main__":
    unittest.main()
