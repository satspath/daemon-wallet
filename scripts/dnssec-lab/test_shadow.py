import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import dns.rdata

import collector
import mirror
import shadow


class ShadowTest(unittest.TestCase):
    def test_collector_upgrade_preserves_zones_and_limits_transfers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "snapshot.json"
            src.write_text("{}")
            state = root / "state"
            state.mkdir()
            env = {"PRIMARY_IP": "192.0.2.1", "SOA_CONTACT": "test@satspath.com"}
            data = {"example.test": {"one": ["00"]}}
            with patch.object(collector, "SOURCE", src), patch.object(collector, "ROOT", state), \
                    patch.dict(collector.os.environ, env, clear=True), patch("collector.subprocess.run"):
                self.assertTrue(collector.setup(data, restricted=True))
                self.assertNotIn(collector.COLLECTOR, (state / "named.conf").read_text())
                with self.assertRaisesRegex(RuntimeError, "missing DNSKEY"):
                    collector.setup(data)
                shadow.pin(state / "pins.json", {"example.test": ["pin"]}, True)
                collector.setup(data)
                conf = state / "named.conf"
                old = conf.read_text()
                self.assertNotIn(collector.COLLECTOR6, old)
                zone = state / "example.test"
                before = zone.stat().st_mtime_ns
                collector.os.environ["PRIMARY_IPV6"] = "2604:2dc0:202:300::1"
                collector.setup(data)
                for directive in ("allow-transfer", "also-notify"):
                    self.assertIn(directive + " { 204.87.183.53; 2607:7c80:54:6::53; };", conf.read_text())
                self.assertEqual(zone.stat().st_mtime_ns, before)
                collector.os.environ["PRIMARY_IPV6"] = "::"
                with self.assertRaises(ValueError):
                    collector.setup(data)

    def test_disabled_ark_digest(self):
        digest = hashlib.sha256(b"destination").hexdigest()
        marker = "satspath-rail-disabled=v1;rail=ark;sha256=" + digest
        for value in (marker, marker + "x", marker.replace("ark", "btc"), marker[:-1] + "X", marker[:-1] + "0"):
            with patch.object(mirror, "lookup", side_effect=[None] * 4 + [[value.encode().hex()]] * 2):
                if value == marker:
                    self.assertEqual(len(mirror.inspect(("demo@satspath.com", digest))), 1)
                else:
                    with self.assertRaises(ValueError):
                        mirror.inspect(("demo@satspath.com", digest))

    def test_pin_interruption(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "pins.json"
            with patch("shadow.json.dump", side_effect=OSError()):
                with self.assertRaises(OSError):
                    shadow.pin(path, {}, True)
            self.assertFalse(path.exists())
            shadow.pin(path, {"ok": 1}, True)
            shadow.pin(path, {"ok": 1}, False)

    def test_chunks_round_trip_without_zone_directives(self):
        chunks = [b'x"\n$INCLUDE file\\;'.hex(), bytes(range(255)).hex()]
        rr = dns.rdata.from_text("IN", "TXT", shadow.txt(chunks))
        self.assertEqual([part.hex() for part in rr.strings], chunks)
        for bad in ([], ["abc"], ["00" * 256], ["$INCLUDE"]):
            with self.assertRaises(ValueError):
                shadow.txt(bad)

    def test_rejects_zone_and_label_injection(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "mirror.json"
            zones = {
                zone: (
                    {
                        "alice.user._bitcoin-payment": ["00"],
                        "bob.user._bitcoin-payment.daemon": ["00"],
                    }
                    if zone == mirror.ARK_ZONE
                    else {"demo": ["00"]}
                )
                for zone in mirror.ZONES
            }
            with patch.object(shadow, "SOURCE", source):
                source.write_text(json.dumps(zones))
                self.assertEqual(shadow.snapshot(), zones)
                for bad in (
                    dict(zones, invalid={}),
                    dict(zones, **{mirror.ZONES[0]: {"@": ["00"]}}),
                    dict(zones, **{mirror.ARK_ZONE: {"demo": ["00"]}}),
                    dict(zones, **{mirror.ARK_ZONE: {"alice.user._bitcoin-payment.other": ["00"]}}),
                ):
                    source.write_text(json.dumps(bad))
                    with self.assertRaises(ValueError):
                        shadow.snapshot()

    def test_legacy_inventory_requires_two_matching_providers(self):
        with patch.object(mirror, "lookup", side_effect=[["01"], ["01"], None, None, None, None]):
            records = mirror.inspect(("chello@satspath.com", None))
            self.assertEqual(records, {("user._bitcoin-payment.satspath.com", "chello"): ["01"]})
        with patch.object(mirror, "lookup", return_value=None):
            with self.assertRaisesRegex(ValueError, "missing standard"):
                mirror.inspect(("chello@satspath.com", None))

    def test_split_profile_requires_separate_verified_commitment_and_ark_digest(self):
        alias, digest, profile = "demo@satspath.com", "a" * 64, "b" * 64
        pins = {alias: {"arkDigest": digest, "hash": profile}}
        chunks = [b"bitcoin:?sp-profile-hash=".hex(), profile.encode().hex()]
        def inspect(expected, answer=chunks):
            with patch.object(mirror, "lookup", side_effect=[None] * 4 + [answer] * 2):
                return mirror.inspect((alias, digest), pins=expected)
        self.assertEqual(inspect(pins)[(mirror.ARK_ZONE, "demo.user._bitcoin-payment")], chunks)
        for wrong in ({}, {alias: {"arkDigest": digest, "hash": digest}},
                      {alias: {"arkDigest": profile, "hash": profile}}):
            with self.assertRaises(ValueError):
                inspect(wrong)
        with self.assertRaises(ValueError):
            inspect(pins, None)
        with self.assertRaises(ValueError):
            inspect(pins, [b"bitcoin:other".hex()])

    def test_split_only_requires_a_matching_direct_destination(self):
        entry = ("demo@satspath.com", hashlib.sha256(b"destination").hexdigest())
        for value in (b"bitcoin:?ark=destination", b"bitcoin:other"):
            answers = [None] * 4 + [[value.hex()]] * 2
            with patch.object(mirror, "lookup", side_effect=answers):
                if value.endswith(b"destination"):
                    self.assertEqual(len(mirror.inspect(entry)), 1)
                else:
                    with self.assertRaises(ValueError):
                        mirror.inspect(entry)

    def test_daemon_split_and_unified_digest_validation(self):
        ark = "ark1" + "a" * 110
        btc = "bc1p" + "c" * 58
        digest = hashlib.sha256(ark.encode()).hexdigest()
        unified = f"bitcoin:{btc}?lno=lno1testoffer&ark={ark}".encode()
        seen = []

        def fake_lookup(_, fqdn):
            seen.append(fqdn)
            if "ark.daemon.satspath.com" in fqdn:
                return None
            if ".btc." in fqdn:
                return [f"bitcoin:{btc}".encode().hex()]
            if "daemon.ark.satspath.com" in fqdn:
                return [f"bitcoin:?ark={ark}".encode().hex()]
            return [unified.hex()]

        with patch.object(mirror, "lookup", side_effect=fake_lookup):
            records = mirror.inspect(("alice@daemon.satspath.com", digest))
        self.assertIn("alice.user._bitcoin-payment.daemon.ark.satspath.com", seen)
        self.assertIn("alice.user._bitcoin-payment.ark.daemon.satspath.com", seen)
        self.assertEqual(
            records[(mirror.ARK_ZONE, "alice.user._bitcoin-payment.daemon")],
            [f"bitcoin:?ark={ark}".encode().hex()],
        )
        self.assertEqual(
            records[("user._bitcoin-payment.daemon.satspath.com", "alice")],
            [unified.hex()],
        )

        wrong_digest = "0" * 64
        with patch.object(mirror, "lookup", side_effect=fake_lookup):
            with self.assertRaisesRegex(ValueError, "directory mismatch"):
                mirror.inspect(("alice@daemon.satspath.com", wrong_digest))

        # Partial unified URI without on-chain address still validates Ark digest.
        no_btc = f"bitcoin:?lno=lno1testoffer&ark={ark}".encode()
        def fake_no_btc(_, fqdn):
            if "ark.daemon.satspath.com" in fqdn:
                return None
            if ".btc." in fqdn:
                return None
            if "daemon.ark.satspath.com" in fqdn:
                return [f"bitcoin:?ark={ark}".encode().hex()]
            return [no_btc.hex()]
        with patch.object(mirror, "lookup", side_effect=fake_no_btc):
            self.assertEqual(
                mirror.inspect(("alice@daemon.satspath.com", digest))[("user._bitcoin-payment.daemon.satspath.com", "alice")],
                [no_btc.hex()],
            )

        # Unmigrated legacy ark.daemon.satspath.com record aborts export.
        def fake_legacy(_, fqdn):
            if "ark.daemon.satspath.com" in fqdn:
                return [f"bitcoin:?ark={ark}".encode().hex()]
            return None
        with patch.object(mirror, "lookup", side_effect=fake_legacy):
            with self.assertRaisesRegex(ValueError, "unmigrated legacy ark.daemon.satspath.com"):
                mirror.inspect(("alice@daemon.satspath.com", digest))

    def test_empty_zone_preserved_and_pins_never_reenroll(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            src = root / "snapshot.json"
            src.write_text(json.dumps({zone: {} for zone in mirror.ZONES}))
            (root / "initialized").write_text(hashlib.sha256(src.read_bytes()).hexdigest())
            with patch.object(shadow, "ROOT", root), patch.object(shadow, "SOURCE", src):
                data = shadow.snapshot()
                self.assertEqual(len(data), 5)
                with self.assertRaisesRegex(RuntimeError, "missing DNSKEY"):
                    shadow.initialize(data)
                pins = root / "pins.json"
                shadow.pin(pins, {"zone": ["example"]}, True)
                self.assertFalse(shadow.initialize(data))
                with self.assertRaisesRegex(RuntimeError, "DNSKEY changed"):
                    shadow.pin(pins, {}, True)

    def test_disagreement_stops_export(self):
        with patch.object(mirror, "lookup", side_effect=[["01"], ["02"]]):
            with self.assertRaisesRegex(ValueError, "disagree"):
                mirror.inspect(("demo@satspath.com", ""))

    def test_split_ark_must_match_directory(self):
        entry = ("demo@satspath.com", hashlib.sha256(b"destination").hexdigest())
        def lookup(_, name):
            if ".btc." in name:
                return None
            if ".ark." in name:
                return [b"bitcoin:?ark=other".hex()]
            return [b"bitcoin:example".hex()]
        with patch.object(mirror, "lookup", lookup):
            with self.assertRaisesRegex(ValueError, "directory mismatch"):
                mirror.inspect(entry)

    def test_alerts_reference_monitor_metrics(self):
        import monitor
        alerts = Path(__file__).with_name("alerts.yml").read_text()
        with patch.object(monitor, "signed", side_effect=RuntimeError("offline")):
            emitted = list(monitor.collect({"ark.satspath.com": ["pin"]}, ("127.0.0.1", 53), ("127.0.0.2", 53)))
        metric_names = {line.split("{")[0].split()[0] for line in emitted}
        for name in (
            "satspath_dns_probe_timestamp_seconds",
            "satspath_dns_verified",
            "satspath_dns_replicated",
            "satspath_dns_signature_seconds",
            "SatspathDnsMonitorTargetDown",
            "SatspathDnsMonitorProbeMissing",
        ):
            self.assertIn(name, alerts)
            if name.startswith("satspath_dns_") and name != "satspath_dns_signature_seconds":
                self.assertIn(name, metric_names)


if __name__ == "__main__":
    unittest.main()
