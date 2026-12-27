"""Root-only receiver for reviewed source sent over the admin SSH connection."""
import copy
import fcntl
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile

GATEWAY = Path('/opt/satspath/dns-gateway')
REFERENCE = Path('/etc/satspath-backup/approved-builds.json')
CONTAINER = 'satspath-dns-gateway-prod'
FILES = ('authority.py', 'gateway.py')


def candidate(reference, current, sources):
    if current != reference or set(sources) != set(FILES):
        raise ValueError('Unexpected build drift or gateway file set')
    expected = copy.deepcopy(reference)
    for name in FILES:
        key = 'opt/satspath/dns-gateway/' + name
        expected['artifacts'][key] = hashlib.sha256(sources[name]).hexdigest()
    return expected


def replace(path, data, mode):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
        try:
            out.write(data)
            out.flush()
            os.fchmod(out.fileno(), mode)
            os.fsync(out.fileno())
            os.replace(out.name, path)
        finally:
            Path(out.name).unlink(missing_ok=True)


def restart():
    subprocess.run(['docker', 'restart', CONTAINER], check=True, stdout=subprocess.DEVNULL, timeout=60)


def deploy(sources, builds):
    reference = json.loads(REFERENCE.read_bytes())
    expected = candidate(reference, builds(), sources)
    original = {name: (GATEWAY / name).read_bytes() for name in FILES}
    changed = original != sources
    try:
        if changed:
            for name in FILES:
                replace(GATEWAY / name, sources[name], 0o644)
        subprocess.run(['docker', 'exec', CONTAINER, 'python3', '-B', '/app/dns/gw/gateway.py',
                        '--check-config', '--live'], check=True, timeout=90,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        if changed:
            restart()
            subprocess.run(['docker', 'exec', CONTAINER, 'python3', '-c',
                            'import socket,time; time.sleep(3); socket.create_connection(("127.0.0.1", 8053), 2)'],
                           check=True, timeout=15)
        if builds() != expected or json.loads(REFERENCE.read_bytes()) != reference:
            raise RuntimeError('Build or reference changed during deployment')
        if changed:
            replace(REFERENCE, json.dumps(expected, indent=2).encode(), 0o600)
    except BaseException:
        if changed:
            for name in FILES:
                replace(GATEWAY / name, original[name], 0o644)
            restart()
        raise


if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    import backup
    sources = {name: data.encode() for name, data in json.load(sys.stdin).items()}
    with open('/run/satspath-backup.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        deploy(sources, backup.builds)
    subprocess.run(['systemctl', 'start', 'satspath-dns-backup.service'], check=True)
    print('Gateway checked and backup verified')
