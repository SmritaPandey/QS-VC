"""Verify a signed offline renewal against the installed key before atomic replacement."""
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time


def activate(source, directory, key, openssl):
    if not source.is_file() or source.stat().st_size > 16384:
        raise ValueError("Expected a small signed license file")
    raw = source.read_bytes()
    envelope = json.loads(raw)
    payload = envelope["payload"].encode()
    signature = base64.urlsafe_b64decode(envelope["signature"] + "===")
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        stage = Path(tmp)
        (stage / "payload").write_bytes(payload)
        (stage / "signature").write_bytes(signature)
        def verify(public_key):
            subprocess.run([openssl, "pkeyutl", "-verify", "-pubin", "-inkey", public_key,
                            "-rawin", "-in", stage / "payload", "-sigfile", stage / "signature"],
                           check=True, capture_output=True)

        try:
            verify(key)
        except subprocess.CalledProcessError:
            previous = Path(key).with_name("license-public-previous.pem")
            if not previous.is_file() or previous.is_symlink():
                raise
            verify(previous)
        license_data = json.loads(payload)
        expiry = license_data["expiresAt"]
        if (license_data["purpose"] != "qsvc-onprem-extension-v1"
                or license_data["installationId"] != (directory / "installation-id").read_text().strip()
                or type(expiry) is not int or not time.time() * 1000 < expiry <= 2**53 - 1):
            raise ValueError("License expired or issued for another installation")
        target = directory / "license.json"
        candidate = stage / "license.json"
        candidate.write_bytes(raw)
        candidate.chmod(0o644)
        if Path("/sys/fs/selinux/enforce").exists() or (
                shutil.which("selinuxenabled") and subprocess.run(["selinuxenabled"]).returncode == 0):
            subprocess.run(["chcon", "--reference", directory / "installation-id", candidate], check=True)
        if target.exists():
            if target.is_symlink() or not target.is_file():
                raise ValueError("Unexpected license path")
            if target.read_bytes() == raw:
                os.replace(candidate, target)
                return
            os.link(target, stage / "previous")
            os.replace(stage / "previous", directory / "license.previous")
        os.replace(candidate, target)


if __name__ == "__main__":
    activate(Path(sys.argv[1]), Path("/var/lib/qsvc/onprem-trial"),
             Path("/opt/qsvc/current/trial/license-public.pem"), "/usr/local/libexec/qsvc-release-openssl")
