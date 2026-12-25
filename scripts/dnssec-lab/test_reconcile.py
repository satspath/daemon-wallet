import hashlib
import io
import json
from contextlib import redirect_stdout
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

import reconcile

ARK_A = "ark1" + "a" * 110
ARK_B = "ark1" + "b" * 110
BTC_A = "bc1p" + "c" * 58
BTC_B = "bc1p" + "d" * 58
LNO_A = "lno1testoffer"
DIGEST_A = hashlib.sha256(ARK_A.encode("ascii")).hexdigest()
DIGEST_B = hashlib.sha256(ARK_B.encode("ascii")).hexdigest()

SAMPLE_DNSKEY = "257 3 13 mdsswUyr3DPW132mOi8V9xESWE8jTo0dxCjjnopKl+GqJxpVXckHAeF+KkxLbxILfDLUT0rAK9iUzy1L53eKGQ=="


def _make_reader(records, soas=None, legacy=None):
    """Build mocked (read_zone_soa, read_txt, read_legacy) callables.

    records maps (role, zone, owner) -> value; if missing, falls back to ("*", zone, owner).
    """
    soas = soas or {}
    legacy = legacy or {}

    def read_zone_soa(role, zone):
        if (role, zone) in soas:
            return soas[(role, zone)]
        return soas.get(("*", zone), 10)

    def read_txt(role, zone, owner):
        if (role, zone, owner) in records:
            return records[(role, zone, owner)]
        return records.get(("*", zone, owner))

    def read_legacy(role, zone, owner):
        if (role, zone, owner) in legacy:
            return legacy[(role, zone, owner)]
        return legacy.get(("*", zone, owner))

    return read_zone_soa, read_txt, read_legacy


class ReconcileTest(unittest.TestCase):
    def test_clean_split_root_daemon_disabled_and_profile(self):
        disabled = f"satspath-rail-disabled=v1;rail=ark;sha256={DIGEST_A}"
        profile = "bitcoin:?sp-profile-hash=" + "e" * 64
        directory = {
            "alice@satspath.com": DIGEST_A,
            "bob@daemon.satspath.com": DIGEST_A,
            "carol@satspath.com": DIGEST_A,
            "dave@satspath.com": DIGEST_A,
        }
        records = {
            ("*", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "alice"): f"bitcoin:{BTC_A}",
            ("*", "ark.satspath.com", "bob.user._bitcoin-payment.daemon"): f"bitcoin:?ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.daemon.satspath.com", "bob"): f"bitcoin:{BTC_A}",
            ("*", "ark.satspath.com", "carol.user._bitcoin-payment"): disabled,
            ("*", "ark.satspath.com", "dave.user._bitcoin-payment"): profile,
        }
        findings = reconcile.reconcile_records(directory, frozenset(directory), *_make_reader(records))
        self.assertEqual(findings, [])

    def test_clean_unified_compat_and_partial_unified(self):
        directory = {
            "alice@satspath.com": DIGEST_A,
            "bob@daemon.satspath.com": DIGEST_A,
            "carol@satspath.com": DIGEST_A,
            "legacy@satspath.com": DIGEST_A,
        }
        records = {
            # Full unified + compat (root)
            ("*", "user._bitcoin-payment.satspath.com", "alice"): f"bitcoin:{BTC_A}?lno={LNO_A}&ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "alice"): f"bitcoin:{BTC_A}",
            ("*", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
            # Partial unified without on-chain address (daemon) with btc. disabled marker
            ("*", "user._bitcoin-payment.daemon.satspath.com", "bob"): f"bitcoin:?lno={LNO_A}&ark={ARK_A}",
            (
                "*",
                "user._bitcoin-payment.btc.daemon.satspath.com",
                "bob",
            ): f"satspath-rail-disabled=v1;rail=btc;sha256={hashlib.sha256(BTC_A.encode()).hexdigest()}",
            ("*", "ark.satspath.com", "bob.user._bitcoin-payment.daemon"): f"bitcoin:?ark={ARK_A}",
            # Partial unified without ark= (Ark disabled marker in ark.satspath.com)
            ("*", "user._bitcoin-payment.satspath.com", "carol"): f"bitcoin:{BTC_A}?lno={LNO_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "carol"): f"bitcoin:{BTC_A}",
            (
                "*",
                "ark.satspath.com",
                "carol.user._bitcoin-payment",
            ): f"satspath-rail-disabled=v1;rail=ark;sha256={DIGEST_A}",
            # Legacy non-unified direct Ark (active btc. is allowed)
            ("*", "user._bitcoin-payment.satspath.com", "legacy"): f"bitcoin:?ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "legacy"): f"bitcoin:{BTC_A}",
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records))
        self.assertEqual(findings, [])

    def test_replica_mismatch_soa_and_txt(self):
        directory = {"alice@satspath.com": DIGEST_A}
        records = {
            ("*", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
            ("secondary", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_B}",
        }
        soas = {
            ("primary", "ark.satspath.com"): 10,
            ("secondary", "ark.satspath.com"): 9,
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records, soas=soas))
        replica = [f for f in findings if f["type"] == "replica_mismatch"]
        self.assertEqual(len(replica), 2)
        self.assertTrue(any("SOA serial mismatch" in f["detail"] for f in replica))
        self.assertTrue(any("TXT mismatch" in f["detail"] for f in replica))

    def test_unified_compat_drift_wrong_and_missing(self):
        directory = {"alice@satspath.com": DIGEST_A, "bob@daemon.satspath.com": DIGEST_A}
        records = {
            ("*", "user._bitcoin-payment.satspath.com", "alice"): f"bitcoin:{BTC_A}?lno={LNO_A}&ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "alice"): f"bitcoin:{BTC_A}",
            ("*", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_B}",
            ("*", "user._bitcoin-payment.daemon.satspath.com", "bob"): f"bitcoin:?lno={LNO_A}&ark={ARK_A}",
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records))
        compat = [f for f in findings if f["type"] == "unified_compat_drift"]
        self.assertEqual({f["alias"] for f in compat}, {"alice@satspath.com", "bob@daemon.satspath.com"})
        self.assertTrue(any(f["type"] == "directory_digest_mismatch" and f["alias"] == "alice@satspath.com" for f in findings))

    def test_unified_btc_drift_wrong_missing_and_unexpected(self):
        directory = {
            "alice@satspath.com": DIGEST_A,
            "bob@satspath.com": DIGEST_A,
            "carol@satspath.com": DIGEST_A,
        }
        records = {
            ("*", "user._bitcoin-payment.satspath.com", "alice"): f"bitcoin:{BTC_A}?lno={LNO_A}&ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "alice"): f"bitcoin:{BTC_B}",
            ("*", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
            ("*", "user._bitcoin-payment.satspath.com", "bob"): f"bitcoin:{BTC_A}?lno={LNO_A}&ark={ARK_A}",
            ("*", "ark.satspath.com", "bob.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
            ("*", "user._bitcoin-payment.satspath.com", "carol"): f"bitcoin:?lno={LNO_A}&ark={ARK_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "carol"): f"bitcoin:{BTC_A}",
            ("*", "ark.satspath.com", "carol.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records))
        btc_drift = [f for f in findings if f["type"] == "unified_btc_drift"]
        self.assertEqual(
            {f["alias"] for f in btc_drift},
            {"alice@satspath.com", "bob@satspath.com", "carol@satspath.com"},
        )

    def test_split_standard_present(self):
        directory = {"alice@satspath.com": DIGEST_A}
        records = {
            ("*", "user._bitcoin-payment.satspath.com", "alice"): f"bitcoin:?ark={ARK_A}",
            ("*", "ark.satspath.com", "alice.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
        }
        findings = reconcile.reconcile_records(
            directory, frozenset({"alice@satspath.com"}), *_make_reader(records)
        )
        self.assertEqual([f["type"] for f in findings], ["split_standard_present"])

    def test_legacy_ark_daemon_present(self):
        directory = {"bob@daemon.satspath.com": DIGEST_A}
        records = {
            ("*", "ark.satspath.com", "bob.user._bitcoin-payment.daemon"): f"bitcoin:?ark={ARK_A}",
        }
        legacy = {
            ("*", "ark.daemon.satspath.com", "bob.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records, legacy=legacy))
        self.assertEqual([f["type"] for f in findings], ["legacy_ark_daemon_present"])

    def test_directory_digest_mismatch(self):
        directory = {
            "alice@satspath.com": DIGEST_B,
            "bob@satspath.com": DIGEST_B,
            "carol@satspath.com": DIGEST_A,
        }
        records = {
            ("*", "user._bitcoin-payment.satspath.com", "alice"): f"bitcoin:?ark={ARK_A}",
            ("*", "ark.satspath.com", "bob.user._bitcoin-payment"): f"bitcoin:?ark={ARK_A}",
            ("*", "ark.satspath.com", "carol.user._bitcoin-payment"): "bitcoin:unexpected-format",
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records))
        mismatch = [f for f in findings if f["type"] == "directory_digest_mismatch"]
        self.assertEqual(
            {f["alias"] for f in mismatch},
            {"alice@satspath.com", "bob@satspath.com", "carol@satspath.com"},
        )

    def test_missing_destination(self):
        directory = {"alice@satspath.com": DIGEST_A, "bob@satspath.com": DIGEST_A}
        records = {
            ("*", "user._bitcoin-payment.satspath.com", "bob"): f"bitcoin:{BTC_A}?lno={LNO_A}",
            ("*", "user._bitcoin-payment.btc.satspath.com", "bob"): f"bitcoin:{BTC_A}",
        }
        findings = reconcile.reconcile_records(directory, frozenset(), *_make_reader(records))
        missing = [f for f in findings if f["type"] == "missing_destination"]
        self.assertEqual({f["alias"] for f in missing}, {"alice@satspath.com", "bob@satspath.com"})

    def test_input_loaders_and_pins(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Directory formats
            for name, payload in (
                ("dict.json", {"alice@satspath.com": DIGEST_A}),
                ("list.json", [{"alias": "alice@satspath.com", "digest": DIGEST_A}]),
                ("routes.json", {"partial": False, "routes": [{"alias": "alice@satspath.com", "digest": DIGEST_A}]}),
            ):
                p = root / name
                p.write_text(json.dumps(payload))
                self.assertEqual(reconcile.load_directory(p), {"alice@satspath.com": DIGEST_A})

            # Split aliases formats
            self.assertEqual(
                reconcile.parse_split_aliases("alice@satspath.com, bob@daemon.satspath.com"),
                frozenset({"alice@satspath.com", "bob@daemon.satspath.com"}),
            )
            split_txt = root / "splits.txt"
            split_txt.write_text("# comment\nalice@satspath.com\nbob@daemon.satspath.com\n")
            self.assertEqual(
                reconcile.parse_split_aliases(str(split_txt)),
                frozenset({"alice@satspath.com", "bob@daemon.satspath.com"}),
            )
            split_json = root / "splits.json"
            split_json.write_text(json.dumps(["alice@satspath.com"]))
            self.assertEqual(reconcile.parse_split_aliases(str(split_json)), frozenset({"alice@satspath.com"}))

            # Pins formats: DS (monitor.py) and dnskeys (authority.json)
            ds_val = str(
                dns.dnssec.make_ds(
                    dns.name.from_text("ark.satspath.com."),
                    dns.rdata.from_text("IN", "DNSKEY", SAMPLE_DNSKEY),
                    "SHA256",
                )
            )
            ds_file = root / "ds-pins.json"
            ds_file.write_text(json.dumps({"ark.satspath.com": [ds_val]}))
            mode, loaded = reconcile.load_pins(ds_file)
            self.assertEqual(mode, "ds")
            self.assertEqual(loaded, {"ark.satspath.com": [ds_val.lower()]})

            key_file = root / "key-pins.json"
            key_file.write_text(json.dumps({"dnskeys": {"ark.satspath.com": [SAMPLE_DNSKEY]}}))
            mode, loaded = reconcile.load_pins(key_file)
            self.assertEqual(mode, "dnskey")
            expected_rdata = dns.rdata.from_text("IN", "DNSKEY", SAMPLE_DNSKEY)
            self.assertEqual(loaded["ark.satspath.com"][0], expected_rdata)

    def test_cli_exit_codes_and_live_reconcile_integration(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            ds_val = str(
                dns.dnssec.make_ds(
                    dns.name.from_text("ark.satspath.com."),
                    dns.rdata.from_text("IN", "DNSKEY", SAMPLE_DNSKEY),
                    "SHA256",
                )
            )
            pins_path = root / "pins.json"
            pins_path.write_text(json.dumps({z: [ds_val] for z in reconcile.ZONES}))
            dir_path = root / "dir.json"
            dir_path.write_text(json.dumps({"alice@satspath.com": DIGEST_A}))

            with patch.object(reconcile, "reconcile", return_value=[]):
                out = io.StringIO()
                with redirect_stdout(out):
                    code = reconcile.main([
                        "127.0.0.1", "127.0.0.1",
                        "--primary-port", "1053", "--secondary-port", "2053",
                        "--pins", str(pins_path), "--directory", str(dir_path),
                    ])
                self.assertEqual(code, 0)
                parsed = json.loads(out.getvalue())
                self.assertTrue(parsed["ok"])
                self.assertNotIn(SAMPLE_DNSKEY, out.getvalue())

            with patch.object(reconcile, "reconcile", return_value=[{"type": "missing_destination", "detail": "none"}]):
                out = io.StringIO()
                with redirect_stdout(out):
                    code = reconcile.main([
                        "192.0.2.1", "192.0.2.2",
                        "--pins", str(pins_path), "--directory", str(dir_path),
                    ])
                self.assertEqual(code, 1)
                self.assertFalse(json.loads(out.getvalue())["ok"])

    def test_read_legacy_unpinned_behavior(self):
        def fake_tcp(query, host, port=53, timeout=2.5):
            reply = dns.message.make_response(query)
            if "absent" in str(query.question[0].name):
                reply.set_rcode(dns.rcode.REFUSED)
                return reply
            reply.flags |= dns.flags.AA
            rr = dns.rrset.from_text(query.question[0].name, 300, "IN", "TXT", f'"bitcoin:?ark={ARK_A}"')
            reply.answer.append(rr)
            return reply

        with patch.object(reconcile.dns.query, "tcp", side_effect=fake_tcp):
            self.assertIsNone(reconcile.read_legacy_unpinned(("192.0.2.1", 53), "absent.user._bitcoin-payment.ark.daemon.satspath.com"))
            self.assertEqual(
                reconcile.read_legacy_unpinned(("192.0.2.1", 53), "alice.user._bitcoin-payment.ark.daemon.satspath.com"),
                f"bitcoin:?ark={ARK_A}",
            )


if __name__ == "__main__":
    unittest.main()
