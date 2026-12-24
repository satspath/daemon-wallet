import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import dns.rdata

import mirror
import shadow


class ShadowTest(unittest.TestCase):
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
            zones = {zone: {"demo": ["00"]} for zone in mirror.ZONES}
            with patch.object(shadow, "SOURCE", source):
                source.write_text(json.dumps(zones))
                self.assertEqual(shadow.snapshot(), zones)
                for bad in (dict(zones, invalid={}), dict(zones, **{mirror.ZONES[0]: {"@": ["00"]}})):
                    source.write_text(json.dumps(bad))
                    with self.assertRaises(ValueError):
                        shadow.snapshot()

    def test_legacy_inventory_requires_two_matching_providers(self):
        with patch.object(mirror, "lookup", side_effect=[["01"], ["01"], None, None, None, None]):
            name, records = mirror.inspect(("chello@satspath.com", None))
            self.assertEqual(name, "chello")
            self.assertEqual(records, {"user._bitcoin-payment.satspath.com": ["01"]})
        with patch.object(mirror, "lookup", return_value=None):
            with self.assertRaisesRegex(ValueError, "missing standard"):
                mirror.inspect(("chello@satspath.com", None))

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


if __name__ == "__main__":
    unittest.main()
