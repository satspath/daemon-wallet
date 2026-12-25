import hashlib
import unittest
from unittest.mock import patch

import dns.rcode

from authority import Authority, disabled_marker

ARK_A = "ark1" + "a" * 110
ARK_B = "ark1" + "b" * 110
BTC_A = "bc1p" + "c" * 58
BTC_B = "bc1p" + "d" * 58


class FakeReply:
    def __init__(self, rcode=dns.rcode.NOERROR):
        self._rcode = rcode

    def rcode(self):
        return self._rcode


class FakeAuthority(Authority):
    def __init__(self, initial):
        super().__init__(("127.0.0.1", 53), ("127.0.0.2", 53), None, {}, {"satspath.com": "satspath.com"})
        self.primary_db = dict(initial)
        self.secondary_db = dict(initial)
        self.updates = []

    def read(self, endpoint, zone, name):
        db = self.primary_db if endpoint == self.primary else self.secondary_db
        return db.get((zone, name))

    def apply_update(self, update):
        zone = update.origin.to_text().rstrip(".")
        self.updates.append(update)
        for rrset in update.update:
            if not len(rrset):
                continue
            name = rrset.name.to_text().rstrip(".")
            val = b"".join(rrset[0].strings).decode("ascii")
            self.primary_db[(zone, name)] = val
            self.secondary_db[(zone, name)] = val
        return FakeReply()


class AuthorityRailsTest(unittest.TestCase):
    def setUp(self):
        self.ark_zone = "user._bitcoin-payment.satspath.com"
        self.btc_zone = "user._bitcoin-payment.btc.satspath.com"
        self.auth = FakeAuthority(
            {
                (self.ark_zone, "alice"): f"bitcoin:?ark={ARK_A}",
                (self.btc_zone, "alice"): f"bitcoin:{BTC_A}",
            }
        )

    def _publish(self, **kwargs):
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: self.auth.apply_update(update)):
            return self.auth.publish(kwargs)

    def test_unified_round_trip_and_compare_before_replace(self):
        uri = f"bitcoin:{BTC_A}?lno=lno1{'a' * 100}&ark={ARK_A}"
        data = dict(name="forum", host="satspath.com", rail="ark", address=ARK_A,
                    previous=None, mustExist=False, checkOnly=False, unified=uri)
        for change in (dict(unified=uri + "&ark=" + ARK_A), dict(unified=uri.replace(ARK_A, ARK_B)),
                       dict(unified=uri.replace("lno1", "lno1" + "x" * 1400)),
                       dict(rail="btc", address=BTC_A), dict(split=True), dict(previousUnified=uri)):
            self.assertEqual(self._publish(**{**data, **change})["status"], "conflict")
        self.assertFalse(self.auth.updates)
        self.assertEqual(self._publish(**data)["unified"], uri)
        self.assertEqual(self.auth.secondary_db[self.ark_zone, "forum"], uri)
        self.assertFalse(self._publish(**data)["created"])
        change = dict(data, previous=ARK_A, address=ARK_B, mustExist=True,
                      unified=uri.replace(ARK_A, ARK_B))
        self.assertEqual(self._publish(**change)["status"], "conflict")
        self.assertEqual(self._publish(**change, previousUnified=uri)["status"], "ok")
        self.assertEqual(self.auth.secondary_db[self.ark_zone, "forum"], change["unified"])
        self.assertEqual(len(self.auth.updates), 2)

    def test_split_accepts_only_matching_mainnet_base58check_owner_records(self):
        zone = "user._bitcoin-payment.ark.satspath.com"
        self.auth.split_aliases = {"alice@satspath.com"}
        args = dict(name="alice", host="satspath.com", rail="ark", address=ARK_A,
                    previous=None, mustExist=True, checkOnly=True, split=True)
        key = (self.ark_zone, "alice")
        for db in (self.auth.primary_db, self.auth.secondary_db):
            db[zone, "alice"] = f"bitcoin:?ark={ARK_A}"
        for address in ("1BoatSLRHtKNngkdXEeobR76b53LETtpyT", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNLy",
                        "1111111111111111111114oLvT2"):
            for suffix in ("", "?lno=lno1test"):
                uri = "bitcoin:" + address + suffix
                self.auth.primary_db[key] = uri
                self.assertEqual(self._publish(**args)["status"], "conflict")
                self.auth.secondary_db[key] = uri
                self.assertTrue(self._publish(**args)["standardChecked"])
        for invalid in ("", "1BoatSLRHtKNngkdXEeobR76b53LETtpyX", "3J98t1WpEZ73CNmQviecrnyiWrnqRhWNL0",
                        "mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn", address + "?ark=bad", address + "?amount=1"):
            self.auth.primary_db[key] = self.auth.secondary_db[key] = "bitcoin:" + invalid
            self.assertEqual(self._publish(**args)["status"], "conflict")
        self.assertFalse(self.auth.updates)

    def test_split_requires_a_pinned_existing_name_and_correct_branch(self):
        zone = "user._bitcoin-payment.ark.satspath.com"
        payload = dict(name="alice", host="satspath.com", rail="ark", address=ARK_B,
                       previous=ARK_A, mustExist=True, checkOnly=False, split=True)
        self.assertEqual(self._publish(**payload)["status"], "conflict")
        self.auth.split_aliases = {"alice@satspath.com"}
        self.assertEqual(self._publish(**dict(payload, split=False))["status"], "conflict")
        self.assertEqual(self._publish(**dict(payload, mustExist=False, previous=None))["status"], "conflict")
        self.auth.primary_db[zone, "alice"] = f"bitcoin:?ark={ARK_A}"
        for check in (True, False):
            self.assertEqual(self._publish(**dict(payload, checkOnly=check))["status"], "conflict")
        del self.auth.primary_db[self.ark_zone, "alice"]
        self.assertEqual(self._publish(**payload)["status"], "conflict")
        del self.auth.secondary_db[self.ark_zone, "alice"]
        self.assertTrue(self._publish(**dict(payload, checkOnly=True))["standardChecked"])
        for db in (self.auth.primary_db, self.auth.secondary_db):
            db[self.ark_zone, "alice"] = "bitcoin:" + BTC_A
        self.assertTrue(self._publish(**payload)["standardChecked"])
        self.assertEqual(self.auth.primary_db[zone, "alice"], f"bitcoin:?ark={ARK_B}")
        self.assertEqual(self.auth.primary_db[self.ark_zone, "alice"], "bitcoin:" + BTC_A)
        for bad in (dict(checkOnly=0), dict(mustExist=1), dict(split="true")):
            self.assertEqual(self._publish(**dict(payload, **bad))["status"], "conflict")
        self.assertEqual(len(self.auth.updates), 1)

    def test_split_retry_after_final_owner_check_timeout_is_idempotent(self):
        zone = "user._bitcoin-payment.ark.satspath.com"
        self.auth.split_aliases = {"alice@satspath.com"}
        for db in (self.auth.primary_db, self.auth.secondary_db):
            db[self.ark_zone, "alice"] = f"bitcoin:{BTC_A}"
            db[zone, "alice"] = f"bitcoin:?ark={ARK_A}"
        args = dict(name="alice", host="satspath.com", rail="ark", address=ARK_B,
                    previous=ARK_A, mustExist=True, checkOnly=False, split=True)
        with patch.object(self.auth, "check_standard", side_effect=[None, TimeoutError()]):
            with self.assertRaises(TimeoutError):
                self._publish(**args)
        self.assertEqual(self.auth.secondary_db[zone, "alice"], f"bitcoin:?ark={ARK_B}")
        self.assertTrue(self._publish(**args)["standardChecked"])
        self.assertEqual(len(self.auth.updates), 1)

    def test_disable_retry_reactivate_and_marker_format(self):
        expected_ark_marker = f"satspath-rail-disabled=v1;rail=ark;sha256={hashlib.sha256(ARK_A.encode()).hexdigest()}"
        self.assertEqual(disabled_marker("ark", ARK_A), expected_ark_marker)
        self.assertFalse(expected_ark_marker.startswith("bitcoin:"))

        # checkOnly does not write
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=True, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["enabled"], False)
        self.assertEqual(res["marker"], expected_ark_marker)
        self.assertEqual(len(self.auth.updates), 0)

        # Disable writes deterministic marker
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["marker"], expected_ark_marker)
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], expected_ark_marker)
        self.assertEqual(len(self.auth.updates), 1)

        # Retry is idempotent
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(len(self.auth.updates), 1)

        # Re-registration (previous=None) cannot reactivate a disabled marker
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=True, mustExist=False, previous=None,
        )
        self.assertEqual(res["status"], "conflict")

        # Reactivate with wrong previousEnabled fails
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=True, previousEnabled=True,
        )
        self.assertEqual(res["status"], "conflict")
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], expected_ark_marker)

        # Reactivate with exact previousEnabled=False succeeds
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=True, previousEnabled=False,
        )
        self.assertEqual(res["status"], "ok")
        self.assertNotIn("enabled", res)
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], f"bitcoin:?ark={ARK_A}")

    def test_transfer_while_disabled_and_foreign_record_protection(self):
        # Disable BTC first
        self._publish(
            name="alice", host="satspath.com", rail="btc", address=BTC_A,
            checkOnly=False, mustExist=True, previous=BTC_A, enabled=False, previousEnabled=True,
        )
        # Transfer disabled BTC A -> disabled BTC B
        res = self._publish(
            name="alice", host="satspath.com", rail="btc", address=BTC_B,
            checkOnly=False, mustExist=True, previous=BTC_A, enabled=False, previousEnabled=False,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(self.auth.primary_db[(self.btc_zone, "alice")], disabled_marker("btc", BTC_B))

        # Foreign record cannot be overwritten
        self.auth.primary_db[(self.btc_zone, "alice")] = "unrelated=record"
        res = self._publish(
            name="alice", host="satspath.com", rail="btc", address=BTC_A,
            checkOnly=False, mustExist=True, previous=BTC_B, enabled=True, previousEnabled=False,
        )
        self.assertEqual(res["status"], "conflict")
        self.assertEqual(self.auth.primary_db[(self.btc_zone, "alice")], "unrelated=record")

    def test_cannot_create_new_record_disabled_or_with_bad_flags(self):
        res = self._publish(
            name="bob", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=False, previous=None, enabled=False,
        )
        self.assertEqual(res["status"], "conflict")
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=True, mustExist=True, previous=ARK_A, enabled="false",
        )
        self.assertEqual(res["status"], "conflict")
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=True, mustExist=True, previous=None, previousEnabled=False,
        )
        self.assertEqual(res["status"], "conflict")

    def test_profile_commitment_lifecycle_and_validation(self):
        h1 = "1" * 64
        h2 = "2" * 64
        commit1 = f"bitcoin:?sp-profile-hash={h1}"
        commit2 = f"bitcoin:?sp-profile-hash={h2}"

        # checkOnly does not write and returns exact commitment marker
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=True, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
            profileHash=h1,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["enabled"], False)
        self.assertEqual(res["marker"], commit1)
        self.assertEqual(len(self.auth.updates), 0)

        # Publish commitment and retry idempotently
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
            profileHash=h1,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["marker"], commit1)
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], commit1)
        self.assertEqual(len(self.auth.updates), 1)

        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
            profileHash=h1,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(len(self.auth.updates), 1)

        # Missing or mismatched previousProfileHash conflicts without modifying TXT
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=False,
            profileHash=h2,
        )
        self.assertEqual(res["status"], "conflict")
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=False,
            profileHash=h2, previousProfileHash="f" * 64,
        )
        self.assertEqual(res["status"], "conflict")
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], commit1)

        # Transfer and rotate profile hash
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=False,
            profileHash=h2, previousProfileHash=h1,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["marker"], commit2)
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], commit2)

        # Disable LN reverts commitment -> legacy disabled marker
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=False,
            previousProfileHash=h2,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["marker"], disabled_marker("ark", ARK_B))
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], disabled_marker("ark", ARK_B))

        # Cannot claim previousProfileHash when current TXT is a legacy marker
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=False,
            profileHash=h1, previousProfileHash=h2,
        )
        self.assertEqual(res["status"], "conflict")

        # Migrate legacy marker -> profile commitment
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=False,
            profileHash=h1,
        )
        self.assertEqual(res["status"], "ok")
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], commit1)

        # Reenable Ark clears commitment
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_B,
            checkOnly=False, mustExist=True, previous=ARK_B, enabled=True, previousEnabled=False,
            previousProfileHash=h1,
        )
        self.assertEqual(res["status"], "ok")
        self.assertNotIn("enabled", res)
        self.assertNotIn("marker", res)
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], f"bitcoin:?ark={ARK_B}")

        # Reject invalid targets, rails, flags, hosts, special names, and malformed hashes
        bad_cases = [
            dict(name="alice", host="satspath.com", rail="btc", address=BTC_A, previous=BTC_A, enabled=False, previousEnabled=True, profileHash=h1),
            dict(name="alice", host="satspath.com", rail="btc", address=BTC_A, previous=BTC_A, enabled=True, previousEnabled=False, previousProfileHash=h1),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=True, previousEnabled=True, profileHash=h1),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, previousProfileHash=h1),
            dict(name="bob", host="satspath.com", rail="ark", address=ARK_A, previous=None, mustExist=False, enabled=False, previousEnabled=True, profileHash=h1),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=None, enabled=True, previousEnabled=False, previousProfileHash=h1),
            dict(name="chello", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash=h1),
            dict(name="mutinynet-ark", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash=h1),
            dict(name="signet-onchain", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash=h1),
            dict(name="Alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash=h1),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash="A" * 64),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash="a" * 63),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash="a" * 64 + "\n"),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash=commit1),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=False, previousEnabled=True, profileHash=123),
            dict(name="alice", host="satspath.com", rail="ark", address=ARK_A, previous=ARK_A, enabled=True, previousEnabled=False, previousProfileHash="bad"),
        ]
        for case in bad_cases:
            params = dict(checkOnly=True, mustExist=True)
            params.update(case)
            self.assertEqual(self._publish(**params)["status"], "conflict", case)

        # Unmanaged host is rejected even if configured in self.hosts
        custom = FakeAuthority({("user._bitcoin-payment.other.example", "alice"): f"bitcoin:?ark={ARK_A}"})
        custom.hosts = {"other.example": "other.example"}
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: custom.apply_update(update)):
            res = custom.publish(dict(
                name="alice", host="other.example", rail="ark", address=ARK_A,
                checkOnly=True, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
                profileHash=h1,
            ))
        self.assertEqual(res["status"], "conflict")

        # daemon.satspath.com is allowed for profile commitments
        daemon = FakeAuthority({("user._bitcoin-payment.daemon.satspath.com", "alice"): f"bitcoin:?ark={ARK_A}"})
        daemon.hosts = {"daemon.satspath.com": "daemon.satspath.com"}
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: daemon.apply_update(update)):
            res = daemon.publish(dict(
                name="alice", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
                profileHash=h1,
            ))
        self.assertEqual(res["status"], "ok")
        self.assertEqual(res["marker"], commit1)
        self.assertEqual(daemon.primary_db[("user._bitcoin-payment.daemon.satspath.com", "alice")], commit1)

        # Foreign TXT record cannot be overwritten by profile commitment
        self.auth.primary_db[(self.ark_zone, "alice")] = "unrelated=record"
        res = self._publish(
            name="alice", host="satspath.com", rail="ark", address=ARK_A,
            checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
            profileHash=h1,
        )
        self.assertEqual(res["status"], "conflict")
        self.assertEqual(self.auth.primary_db[(self.ark_zone, "alice")], "unrelated=record")


if __name__ == "__main__":
    unittest.main()
