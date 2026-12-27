import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import deploy_gateway as gateway


class Deployment(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ref = self.root / 'approved.json'
        self.old = {name: b'old' for name in gateway.FILES}
        self.new = {name: b'new' for name in gateway.FILES}
        for name, data in self.old.items():
            (self.root / name).write_bytes(data)
        base = {'artifacts': {'daemon': 'original'}, 'images': {'gateway': 'pinned'}}
        self.build = gateway.candidate(base, base, self.old)
        self.ref.write_text(json.dumps(self.build))
        for mock in [patch.object(gateway, 'REFERENCE', self.ref),
                     patch.object(gateway, 'GATEWAY', self.root),
                     patch.object(gateway.subprocess, 'run')]:
            self.run_command = mock.start()
            self.addCleanup(mock.stop)

    def test_only_gateway_changes(self):
        expected = gateway.candidate(self.build, self.build, self.new)
        builds = iter([self.build, expected])
        gateway.deploy(self.new, lambda: next(builds))
        self.assertEqual(json.loads(self.ref.read_text()), expected)
        self.assertEqual(expected['images'], self.build['images'])
        self.assertEqual(expected['artifacts']['daemon'], 'original')
        self.assertEqual(self.ref.stat().st_mode & 0o777, 0o600)

    def test_reject_drift_and_extra_files(self):
        with self.assertRaises(ValueError):
            gateway.deploy(self.new, lambda: dict(self.build, images={}))
        with self.assertRaises(ValueError):
            gateway.deploy(dict(self.new, extra=b''), lambda: self.build)
        self.run_command.assert_not_called()

    def test_rollback_after_failed_health_check(self):
        self.run_command.side_effect = [None, None, RuntimeError(), None]
        with self.assertRaises(RuntimeError):
            gateway.deploy(self.new, lambda: self.build)
        self.assertEqual(json.loads(self.ref.read_text()), self.build)
        for name in gateway.FILES:
            self.assertEqual((self.root / name).read_bytes(), b'old')

    def test_same_release_does_not_restart(self):
        gateway.deploy(self.old, lambda: self.build)
        self.assertEqual(self.run_command.call_count, 1)
        self.assertIn('--live', self.run_command.call_args.args[0])
