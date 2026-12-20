import io
import tarfile
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

from receive import apply


def package(sha, extra=None):
    files = {
        "index.html": b'<script src="/assets/index-test.js"></script>',
        "assets/index-test.js": sha[:8].encode(),
        "assets/verifier.wasm": b"wasm",
        "satspath-compiler.js": b"compiler",
        "wallet-service-worker.mjs": b"service",
        "manifest.json": b"{}",
        "_headers": b"headers",
        **(extra or {}),
    }
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w:gz") as archive:
        for name, body in files.items():
            entry = tarfile.TarInfo(name)
            if body is None:
                entry.type = tarfile.SYMTYPE
                entry.linkname = "/etc/passwd"
                archive.addfile(entry)
            else:
                entry.size = len(body)
                archive.addfile(entry, io.BytesIO(body))
    data.seek(0)
    return data


class ReleaseTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / "releases").mkdir()
        self.current = self.root / "current"
        self.first = "1" * 40
        self.second = "2" * 40
        self.run_deploy(self.first)

    def run_deploy(self, sha, extra=None):
        apply(self.root, "deploy " + sha, package(sha, extra), b"headers")

    def test_install_retry_and_guarded_rollback(self):
        self.run_deploy(self.second)
        self.run_deploy(self.second)
        self.assertEqual(self.current.resolve().name, self.second)
        with self.assertRaises(ValueError):
            apply(self.root, "rollback " + self.first, None, None)
        apply(self.root, "rollback " + self.second, None, None)
        self.assertEqual(self.current.resolve().name, self.first)

    @patch("receive.subprocess.run")
    @patch("receive.http.client.HTTPConnection")
    def test_verify_live_revision_and_bridge(self, http, services):
        response = http.return_value.getresponse.return_value
        response.status = 200
        response.read.return_value = b'{"ok":true,"network":"mainnet"}'
        apply(self.root, "verify " + self.first, None, None)
        self.assertEqual(services.call_count, 2)
        http.return_value.request.assert_called_once_with("GET", "/api/satspath/health")
        with self.assertRaises(ValueError):
            apply(self.root, "verify " + self.second, None, None)
        response.read.return_value = b'{"ok":true,"network":"regtest"}'
        with self.assertRaisesRegex(ValueError, "wrong network"):
            apply(self.root, "verify " + self.first, None, None)
        (self.current / "assets/index-test.js").write_text("bad")
        with self.assertRaisesRegex(ValueError, "digest mismatch"):
            apply(self.root, "verify " + self.first, None, None)

    def test_untrusted_inputs_never_replace_live_files(self):
        for bad in ({"../bad": b"x"}, {"assets/link.js": None}, {".env": b"x"},
                    {"main.js.map": b"x"}, {"assets/index-test.js": b"wrong"}, {"_headers": b"invalid"}):
            with self.assertRaises(ValueError):
                self.run_deploy(self.second, bad)
            self.assertEqual(self.current.resolve().name, self.first)
        with self.assertRaises(ValueError):
            apply(self.root, "deploy " + self.first + " && echo", None, None)
