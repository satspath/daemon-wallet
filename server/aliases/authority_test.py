import hashlib
import unittest
from unittest.mock import patch

import dns.rcode

from authority import Authority, closest_encloser, disabled_marker, nsec_covers
import dns.name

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
    def __init__(self, initial, split_hosts=()):
        hosts = {"satspath.com": "satspath.com", "daemon.satspath.com": "daemon.satspath.com"}
        pins = {
            "user._bitcoin-payment.satspath.com": None,
            "user._bitcoin-payment.btc.satspath.com": None,
            "user._bitcoin-payment.daemon.satspath.com": None,
            "user._bitcoin-payment.btc.daemon.satspath.com": None,
            "ark.satspath.com": None,
        }
        super().__init__(("127.0.0.1", 53), ("127.0.0.2", 53), None, pins, hosts, split_hosts=split_hosts)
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
        self.split_zone = "ark.satspath.com"
        self.split_owner = "alice.user._bitcoin-payment"
        self.auth = FakeAuthority(
            {
                (self.ark_zone, "alice"): f"bitcoin:?ark={ARK_A}",
                (self.btc_zone, "alice"): f"bitcoin:{BTC_A}",
            }
        )

    def _publish(self, **kwargs):
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: self.auth.apply_update(update)):
            return self.auth.publish(kwargs)

    def test_automatic_owner_requires_managed_split_scope(self):
        data = dict(name="chelo", host="satspath.com", rail="owner", checkOnly=True, automatic=True)
        self.assertEqual(self._publish(**data)["status"], "conflict")
        self.auth.split_hosts = {"satspath.com"}
        self.assertEqual(self._publish(**data)["uri"], None)
        for bad in (dict(automatic=1), dict(host="example.org"), dict(name="../chelo"), dict(automatic=False)):
            self.assertEqual(self._publish(**{**data, **bad})["status"], "conflict")
        self.auth.owner_aliases = {"chelo@satspath.com"}
        self.assertEqual(self._publish(**data)["status"], "conflict")
        self.assertFalse(self.auth.updates)

    def test_owner_preserves_original_and_requires_exact_signed_previous(self):
        key = (self.ark_zone, "alice")
        original = "bitcoin:" + BTC_A + "?lno=lno1" + "a"*350
        self.auth.primary_db[key] = self.auth.secondary_db[key] = original
        data = dict(name="alice", host="satspath.com", rail="owner", checkOnly=True)
        self.assertEqual(self._publish(**data)["status"], "conflict")
        self.auth.owner_aliases = self.auth.split_aliases = {"alice@satspath.com"}
        self.assertEqual(self._publish(**data)["uri"], original)
        self.assertFalse(self.auth.updates)
        change = dict(data, checkOnly=False, previous=hashlib.sha256(original.encode()).hexdigest(),
                      uri="bitcoin:" + BTC_B)
        for bad in (dict(name="bob"), dict(previous="0"*64), dict(uri="bitcoin:?ark="+ARK_A),
                    dict(uri="bitcoin:"), dict(uri="bitcoin:?lno=lno1a&amount=1")):
            self.assertEqual(self._publish(**{**change, **bad})["status"], "conflict")
        self.auth.secondary_db[key] = "bitcoin:" + BTC_A
        self.assertEqual(self._publish(**change)["status"], "conflict")
        self.assertFalse(self.auth.updates)
        self.auth.secondary_db[key] = original
        self.assertEqual(self._publish(**change)["uri"], change["uri"])
        self.assertEqual(self.auth.secondary_db[key], change["uri"])
        self.assertEqual(self._publish(**change)["status"], "conflict")
        self.assertEqual(len(self.auth.updates), 1)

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
        self.auth.split_aliases = {"alice@satspath.com"}
        args = dict(name="alice", host="satspath.com", rail="ark", address=ARK_A,
                    previous=None, mustExist=True, checkOnly=True, split=True)
        key = (self.ark_zone, "alice")
        for db in (self.auth.primary_db, self.auth.secondary_db):
            db[self.split_zone, self.split_owner] = f"bitcoin:?ark={ARK_A}"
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
        payload = dict(name="alice", host="satspath.com", rail="ark", address=ARK_B,
                       previous=ARK_A, mustExist=True, checkOnly=False, split=True)
        self.assertEqual(self._publish(**payload)["status"], "conflict")
        self.auth.split_aliases = {"alice@satspath.com"}
        self.assertEqual(self._publish(**dict(payload, split=False))["status"], "conflict")
        self.assertEqual(self._publish(**dict(payload, mustExist=False, previous=None))["status"], "conflict")
        self.auth.primary_db[self.split_zone, self.split_owner] = f"bitcoin:?ark={ARK_A}"
        for check in (True, False):
            self.assertEqual(self._publish(**dict(payload, checkOnly=check))["status"], "conflict")
        del self.auth.primary_db[self.ark_zone, "alice"]
        self.assertEqual(self._publish(**payload)["status"], "conflict")
        del self.auth.secondary_db[self.ark_zone, "alice"]
        self.assertTrue(self._publish(**dict(payload, checkOnly=True))["standardChecked"])
        for db in (self.auth.primary_db, self.auth.secondary_db):
            db[self.ark_zone, "alice"] = "bitcoin:" + BTC_A
        self.assertTrue(self._publish(**payload)["standardChecked"])
        self.assertEqual(self.auth.primary_db[self.split_zone, self.split_owner], f"bitcoin:?ark={ARK_B}")
        self.assertEqual(self.auth.primary_db[self.ark_zone, "alice"], "bitcoin:" + BTC_A)
        for bad in (dict(checkOnly=0), dict(mustExist=1), dict(split="true")):
            self.assertEqual(self._publish(**dict(payload, **bad))["status"], "conflict")
        self.assertEqual(len(self.auth.updates), 1)

    def test_split_retry_after_final_owner_check_timeout_is_idempotent(self):
        self.auth.split_aliases = {"alice@satspath.com"}
        for db in (self.auth.primary_db, self.auth.secondary_db):
            db[self.ark_zone, "alice"] = f"bitcoin:{BTC_A}"
            db[self.split_zone, self.split_owner] = f"bitcoin:?ark={ARK_A}"
        args = dict(name="alice", host="satspath.com", rail="ark", address=ARK_B,
                    previous=ARK_A, mustExist=True, checkOnly=False, split=True)
        with patch.object(self.auth, "check_standard", side_effect=[None, TimeoutError()]):
            with self.assertRaises(TimeoutError):
                self._publish(**args)
        self.assertEqual(self.auth.secondary_db[self.split_zone, self.split_owner], f"bitcoin:?ark={ARK_B}")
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

    def test_split_hosts_new_creation_and_profile_hash_across_both_domains(self):
        auth = FakeAuthority({}, split_hosts=("satspath.com", "daemon.satspath.com"))
        h1 = "3" * 64
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: auth.apply_update(update)):
            for host, owner, fqdn in (
                ("satspath.com", "newuser.user._bitcoin-payment", "newuser.user._bitcoin-payment.ark.satspath.com"),
                (
                    "daemon.satspath.com",
                    "newuser.user._bitcoin-payment.daemon",
                    "newuser.user._bitcoin-payment.daemon.ark.satspath.com",
                ),
            ):
                # New split creation rejects any non-empty standard name
                std_zone = f"user._bitcoin-payment.{host}"
                auth.primary_db[(std_zone, "newuser")] = auth.secondary_db[(std_zone, "newuser")] = f"bitcoin:{BTC_A}"
                res = auth.publish(dict(
                    name="newuser", host=host, rail="ark", address=ARK_A,
                    checkOnly=True, mustExist=False, previous=None, split=True,
                ))
                self.assertEqual(res["status"], "conflict")
                del auth.primary_db[(std_zone, "newuser")]
                del auth.secondary_db[(std_zone, "newuser")]

                res = auth.publish(dict(
                    name="newuser", host=host, rail="ark", address=ARK_A,
                    checkOnly=False, mustExist=False, previous=None, split=True,
                ))
                self.assertEqual(res["status"], "ok")
                self.assertEqual(res["fqdn"], fqdn)
                self.assertTrue(res["created"])
                self.assertTrue(res["standardChecked"])
                self.assertEqual(auth.secondary_db[("ark.satspath.com", owner)], f"bitcoin:?ark={ARK_A}")

                # Split hosted-Lightning profile commitment updates consolidated ark.satspath.com
                res = auth.publish(dict(
                    name="newuser", host=host, rail="ark", address=ARK_A,
                    checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
                    profileHash=h1, split=True,
                ))
                self.assertEqual(res["status"], "ok")
                self.assertEqual(res["marker"], f"bitcoin:?sp-profile-hash={h1}")
                self.assertEqual(auth.secondary_db[("ark.satspath.com", owner)], f"bitcoin:?sp-profile-hash={h1}")

    def test_unified_compat_creation_rotation_disable_and_conflict(self):
        auth = FakeAuthority({}, split_hosts=("satspath.com", "daemon.satspath.com"))
        uri_a = f"bitcoin:{BTC_A}?lno=lno1{'a' * 100}&ark={ARK_A}"
        uri_b = f"bitcoin:{BTC_B}?lno=lno1{'a' * 100}&ark={ARK_B}"
        std_zone = "user._bitcoin-payment.daemon.satspath.com"
        owner = "bolt.user._bitcoin-payment.daemon"
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: auth.apply_update(update)):
            # Preflight compat allows empty standard name, but writing before standard is rejected
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=True, mustExist=False, previous=None, split=True, compat=True,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=False, previous=None, split=True, compat=True,
            ))["status"], "conflict")
            auth.primary_db[(std_zone, "bolt")] = auth.secondary_db[(std_zone, "bolt")] = f"bitcoin:{BTC_A}"
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=True, mustExist=False, previous=None, split=True, compat=True,
            ))["status"], "conflict")
            del auth.primary_db[(std_zone, "bolt")]
            del auth.secondary_db[(std_zone, "bolt")]

            # Write standard unified first, confirm retry/recovery preflight passes, then write compat copy
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=False, previous=None, unified=uri_a,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=True, mustExist=False, previous=None, split=True, compat=True,
            ))["status"], "ok")
            res = auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=False, previous=None, split=True, compat=True,
            ))
            self.assertEqual(res["status"], "ok")
            self.assertEqual(res["fqdn"], "bolt.user._bitcoin-payment.daemon.ark.satspath.com")
            self.assertTrue(res["standardChecked"])
            self.assertEqual(auth.secondary_db[("ark.satspath.com", owner)], f"bitcoin:?ark={ARK_A}")

            # Rotation updates standard then compat; compat rejects profileHash and mismatched standard
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=False, mustExist=True, previous=ARK_A, unified=uri_b, previousUnified=uri_a,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=False, mustExist=True, previous=ARK_A, split=True, compat=True,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=True, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=True,
                profileHash="4" * 64, split=True, compat=True,
            ))["status"], "conflict")

            # Disable standard then compat
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=False, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=True,
                previousUnified=uri_b,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=False, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=True,
                split=True, compat=True,
            ))["status"], "ok")
            self.assertEqual(auth.secondary_db[("ark.satspath.com", owner)], disabled_marker("ark", ARK_B))

            # Foreign standard record blocks compat update; bitcoin:<btc> alone is invalid when Ark is enabled
            auth.primary_db[(std_zone, "bolt")] = auth.secondary_db[(std_zone, "bolt")] = f"bitcoin:{BTC_A}"
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=True, mustExist=True, previous=ARK_B, enabled=True, previousEnabled=True,
                split=True, compat=True,
            ))["status"], "conflict")
            auth.primary_db[(std_zone, "bolt")] = auth.secondary_db[(std_zone, "bolt")] = "unrelated=record"
            self.assertEqual(auth.publish(dict(
                name="bolt", host="daemon.satspath.com", rail="ark", address=ARK_B,
                checkOnly=True, mustExist=True, previous=ARK_B, enabled=False, previousEnabled=False,
                split=True, compat=True,
            ))["status"], "conflict")

    def test_unified_independent_rail_combinations(self):
        auth = FakeAuthority({}, split_hosts=("satspath.com", "daemon.satspath.com"))
        uri_full = f"bitcoin:{BTC_A}?lno=lno1{'a' * 100}&ark={ARK_A}"
        uri_no_btc = f"bitcoin:?lno=lno1{'a' * 100}&ark={ARK_A}"
        uri_no_ark = f"bitcoin:{BTC_A}?lno=lno1{'a' * 100}"
        uri_no_ln = f"bitcoin:{BTC_A}?ark={ARK_A}"
        std_zone = "user._bitcoin-payment.satspath.com"
        compat_owner = "indep.user._bitcoin-payment"
        with patch("authority.dns.query.tcp", side_effect=lambda update, *a, **kw: auth.apply_update(update)):
            # Plain bitcoin:?ark=... cannot use unified field
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=True, mustExist=False, previous=None, unified=f"bitcoin:?ark={ARK_A}",
            ))["status"], "conflict")
            # Create full unified + compat
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=False, previous=None, unified=uri_full,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=False, previous=None, split=True, compat=True,
            ))["status"], "ok")
            # Disable on-chain -> bitcoin:?lno=...&ark=...
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, unified=uri_no_btc, previousUnified=uri_full,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, split=True, compat=True,
            ))["status"], "ok")
            # Disable Ark -> bitcoin:<btc>?lno=... and compat disabled marker
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, unified=uri_no_ark, previousUnified=uri_no_btc,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, enabled=False, previousEnabled=True,
                split=True, compat=True,
            ))["status"], "ok")
            self.assertEqual(auth.secondary_db[("ark.satspath.com", compat_owner)], disabled_marker("ark", ARK_A))
            # Re-enable Ark from bitcoin:<btc>?lno=...
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=True, mustExist=True, previous=ARK_A, enabled=True, previousEnabled=False,
                split=True, compat=True,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, unified=uri_no_ln, previousUnified=uri_no_ark,
            ))["status"], "ok")
            self.assertEqual(auth.publish(dict(
                name="indep", host="satspath.com", rail="ark", address=ARK_A,
                checkOnly=False, mustExist=True, previous=ARK_A, enabled=True, previousEnabled=False,
                split=True, compat=True,
            ))["status"], "ok")
            # Foreign standard records still fail compat check
            for bad in ("unrelated=record", "bitcoin:1BoatSLRHtKNngkdXEeobR76b53LETtpyT"):
                auth.primary_db[(std_zone, "indep")] = auth.secondary_db[(std_zone, "indep")] = bad
                self.assertEqual(auth.publish(dict(
                    name="indep", host="satspath.com", rail="ark", address=ARK_A,
                    checkOnly=True, mustExist=True, previous=ARK_A, split=True, compat=True,
                ))["status"], "conflict")

    def test_nsec_closest_encloser_helpers(self):
        origin = dns.name.from_text("ark.satspath.test.")
        alice_root = dns.name.from_text("alice.user._bitcoin-payment.ark.satspath.test.")
        bob_daemon = dns.name.from_text("bob.user._bitcoin-payment.daemon.ark.satspath.test.")
        alice_daemon = dns.name.from_text("alice.user._bitcoin-payment.daemon.ark.satspath.test.")
        # Empty zone wrap-around
        self.assertTrue(nsec_covers(origin, origin, origin, alice_daemon))
        # Sibling gap covers target and closest-encloser wildcard
        self.assertTrue(nsec_covers(alice_root, bob_daemon, origin, alice_daemon))
        ce = closest_encloser(alice_daemon, origin, alice_root, bob_daemon)
        self.assertEqual(ce, dns.name.from_text("user._bitcoin-payment.daemon.ark.satspath.test."))
        self.assertTrue(nsec_covers(alice_root, bob_daemon, origin, dns.name.from_text("*", ce)))
        # ENT detection: next name is a subdomain of daemon.ark.satspath.test.
        ent = dns.name.from_text("daemon.ark.satspath.test.")
        self.assertTrue(bob_daemon.is_subdomain(ent))
        # Live wildcard at closest encloser is not covered
        self.assertFalse(nsec_covers(alice_root, dns.name.from_text("*", ce), origin, dns.name.from_text("*", ce)))

    def test_replication_timeout_validation(self):
        hosts = {"satspath.com": "satspath.com"}
        self.assertEqual(Authority(("127.0.0.1", 53), ("127.0.0.2", 53), None, {}, hosts).replication_timeout, 14.0)
        for valid in (1, 1.0, 7.5, 15, 15.0):
            auth = Authority(("127.0.0.1", 53), ("127.0.0.2", 53), None, {}, hosts, replication_timeout=valid)
            self.assertEqual(auth.replication_timeout, float(valid))
            self.assertIsInstance(auth.replication_timeout, float)
        for invalid in (True, False, 0, 0.99, -1.0, 15.01, 30, float("nan"), float("inf"), float("-inf"), "14", None, 10**400):
            with self.assertRaises(ValueError, msg=repr(invalid)):
                Authority(("127.0.0.1", 53), ("127.0.0.2", 53), None, {}, hosts, replication_timeout=invalid)

    def test_read_uses_wan_tcp_timeout(self):
        reply = FakeReply(rcode=dns.rcode.REFUSED)
        reply.flags = 0
        with patch("authority.dns.query.tcp", return_value=reply) as mock_tcp:
            with self.assertRaisesRegex(RuntimeError, "authority unavailable"):
                Authority.read(self.auth, ("192.0.2.1", 53), self.ark_zone, "alice")
        self.assertEqual(mock_tcp.call_args.kwargs["timeout"], 2.5)

    def test_replication_loop_polls_only_secondary_after_primary_verified(self):
        target = f"bitcoin:?ark={ARK_B}"
        calls = []
        primary_reads = 0
        secondary_reads = 0

        def fake_read(endpoint, zone, name):
            nonlocal primary_reads, secondary_reads
            calls.append(endpoint)
            if endpoint == self.auth.primary:
                primary_reads += 1
                # Call 1 is pre-write read; call 2 is first post-write check.
                return f"bitcoin:?ark={ARK_A}" if primary_reads == 1 else target
            secondary_reads += 1
            return f"bitcoin:?ark={ARK_A}" if secondary_reads < 3 else target

        sleeps = []
        clock = [100.0]

        def fake_monotonic():
            return clock[0]

        def fake_sleep(duration):
            sleeps.append(duration)
            clock[0] += duration

        with patch.object(self.auth, "read", side_effect=fake_read), \
             patch("authority.dns.query.tcp", return_value=FakeReply()), \
             patch("authority.time.monotonic", side_effect=fake_monotonic), \
             patch("authority.time.sleep", side_effect=fake_sleep):
            res = self.auth.publish(dict(
                name="alice", host="satspath.com", rail="ark", address=ARK_B,
                previous=ARK_A, mustExist=True, checkOnly=False,
            ))
        self.assertEqual(res["status"], "ok")
        self.assertEqual(calls, [
            self.auth.primary,    # pre-write read
            self.auth.primary,    # post-write primary verified
            self.auth.secondary,  # stale 1
            self.auth.secondary,  # stale 2
            self.auth.secondary,  # verified
        ])
        self.assertEqual(len(sleeps), 2)
        self.assertAlmostEqual(sleeps[0], 0.15)
        self.assertAlmostEqual(sleeps[1], 0.24)

    def test_replication_backoff_cap_clamping_and_timeout(self):
        self.auth.replication_timeout = 4.0
        target = f"bitcoin:?ark={ARK_B}"
        sleeps = []
        clock = [10.0]

        def fake_read(endpoint, zone, name):
            if endpoint == self.auth.primary:
                return f"bitcoin:?ark={ARK_A}" if fake_read.calls == 0 else target
            return f"bitcoin:?ark={ARK_A}"

        fake_read.calls = 0

        def tracking_read(endpoint, zone, name):
            val = fake_read(endpoint, zone, name)
            fake_read.calls += 1
            return val

        def fake_monotonic():
            return clock[0]

        def fake_sleep(duration):
            sleeps.append(duration)
            clock[0] += duration

        with patch.object(self.auth, "read", side_effect=tracking_read), \
             patch("authority.dns.query.tcp", return_value=FakeReply()), \
             patch("authority.time.monotonic", side_effect=fake_monotonic), \
             patch("authority.time.sleep", side_effect=fake_sleep):
            with self.assertRaisesRegex(RuntimeError, "^replication pending$"):
                self.auth.publish(dict(
                    name="alice", host="satspath.com", rail="ark", address=ARK_B,
                    previous=ARK_A, mustExist=True, checkOnly=False,
                ))
        expected = [0.15, 0.24, 0.384, 0.6144, 0.98304, 1.0, 4.0 - (0.15 + 0.24 + 0.384 + 0.6144 + 0.98304 + 1.0)]
        self.assertEqual(len(sleeps), len(expected))
        for actual, exp in zip(sleeps, expected):
            self.assertAlmostEqual(actual, exp, places=6)


if __name__ == "__main__":
    unittest.main()
