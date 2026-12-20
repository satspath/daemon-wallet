"""Forced SSH command for the unprivileged wallet-deploy account."""

import fcntl
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tarfile
import tempfile

ROOT = Path("/srv/daemon-wallet")
MAX_ARCHIVE = 32 * 1024 * 1024
MAX_BYTES = 64 * 1024 * 1024
ASSET = re.compile(r"(?:assets/|fonts/|brand/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*\.(?:html|txt|json|js|mjs|css|woff2|wasm|png|svg|jpg|ico)")
REVISION = re.compile(r"[a-f0-9]{40}")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def unpack(stream, stage, revision, headers):
    data = stream.read(MAX_ARCHIVE + 1)
    require(0 < len(data) <= MAX_ARCHIVE, "invalid archive size")
    size = 0
    with tarfile.open(fileobj=io.BytesIO(data), mode="r|gz") as archive:
        for count, member in enumerate(archive):
            size += member.size
            require(count < 500 and 0 <= member.size and size <= MAX_BYTES, "oversized release")
            name = member.name.removeprefix("./")
            if member.isdir() and name in (".", "assets", "fonts", "brand"):
                continue
            require(member.isfile() and not member.sparse, "unexpected archive entry")
            if name == "_headers":
                require(archive.extractfile(member).read() == headers, "review CSP change before deploying")
                headers = None
                continue
            require(ASSET.fullmatch(name) and ".." not in name and name != "release.json", "invalid public path")
            target = stage / name
            target.parent.mkdir(exist_ok=True)
            with archive.extractfile(member) as src, target.open("xb") as dest:
                shutil.copyfileobj(src, dest)
    require(headers is None, "missing header policy")
    index = (stage / "index.html").read_text()
    scripts = re.findall(r'src="/(assets/index-[\w-]+\.js)"', index)
    require(len(scripts) == 1, "missing app entry")
    script = (stage / scripts[0]).read_bytes()
    require(revision[:8].encode() in script and (revision[:8] + "-dirty").encode() not in script, "revision mismatch")
    for name in ["satspath-compiler.js", "wallet-service-worker.mjs", "manifest.json"]:
        require((stage / name).stat().st_size > 0, "empty application asset")
    require(any(stage.glob("assets/*.wasm")), "missing verifier")
    (stage / "release.json").write_text(json.dumps({
        "commit": revision, "entry": scripts[0], "sha256": hashlib.sha256(script).hexdigest()
    }))


def point(root, link, target):
    pending = root / (link + ".new")
    pending.unlink(missing_ok=True)
    pending.symlink_to(target)
    pending.replace(root / link)


def apply(root, command, stream, headers):
    match = re.fullmatch(r"(deploy|rollback) ([0-9a-f]{40})", command)
    require(match, "expected deploy or rollback and a Git revision")
    action, revision = match.groups()
    releases = root / "releases"
    current, previous = root / "current", root / "previous"
    with (root / "lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if action == "rollback":
            require(current.resolve().name == revision and previous.is_dir(), "no matching release to roll back")
            point(root, "current", previous.readlink())
            print("Restored", current.resolve().name)
            return
        stage = Path(tempfile.mkdtemp(dir=releases))
        try:
            unpack(stream, stage, revision, headers)
            stage.chmod(0o755)
            release = releases / revision
            if release.exists():
                require((stage / "release.json").read_bytes() == (release / "release.json").read_bytes(),
                        "immutable release already exists with different assets")
            else:
                stage.rename(release)
        finally:
            if stage.exists():
                shutil.rmtree(stage)
        if current.is_dir() and current.resolve() != release:
            point(root, "previous", current.readlink())
        point(root, "current", release)
        keep = {current.resolve(), previous.resolve()}
        for old in releases.iterdir():
            if REVISION.fullmatch(old.name) and old not in keep:
                shutil.rmtree(old)
        print("Active", revision)


if __name__ == "__main__":
    os.umask(0o022)
    apply(ROOT, os.environ.get("SSH_ORIGINAL_COMMAND", ""), sys.stdin.buffer,
          Path("/etc/daemon-wallet/headers").read_bytes())
