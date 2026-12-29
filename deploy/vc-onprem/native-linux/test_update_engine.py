"""End-to-end tests for QS-VC air-gapped update, incremental patch, rollback & desktop feed engine."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
RELEASE_DIR = HERE.parent / "release"
sys.path.insert(0, str(HERE))
import update_engine as engine  # noqa: E402


def generate_pq_keys(keys_dir: Path) -> None:
    keys_dir.mkdir(parents=True, exist_ok=True)
    for algo in ("Ed25519", "ML-DSA-65"):
        key = keys_dir / f"{algo}.key"
        pub = keys_dir / f"{algo}.pub"
        subprocess.run(["openssl", "genpkey", "-algorithm", algo, "-out", str(key)], check=True, capture_output=True)
        subprocess.run(["openssl", "pkey", "-in", str(key), "-pubout", "-out", str(pub)], check=True, capture_output=True)


def make_release(root: Path, version: str, auth_js: str, web_html: str, target: str = "el9-x86_64") -> None:
    (root / "services" / "auth" / "dist").mkdir(parents=True, exist_ok=True)
    (root / "frontend" / "web" / "dist").mkdir(parents=True, exist_ok=True)
    (root / "bin").mkdir(parents=True, exist_ok=True)
    (root / "VERSION").write_text(f"{version}\n", encoding="utf-8")
    (root / "TARGET").write_text(f"{target}\n", encoding="utf-8")
    (root / "services" / "auth" / "dist" / "index.js").write_text(auth_js, encoding="utf-8")
    (root / "frontend" / "web" / "dist" / "index.html").write_text(web_html, encoding="utf-8")
    # Provide an old file that a patch can remove cleanly.
    (root / "frontend" / "web" / "dist" / "legacy.txt").write_text("old", encoding="utf-8")


class AirgappedUpdateEngineTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        res = subprocess.run(["openssl", "list", "-signature-algorithms"], capture_output=True, text=True)
        if "ML-DSA-65" not in res.stdout:
            raise unittest.SkipTest("Host OpenSSL does not support ML-DSA-65")

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="qsvc-airgap-test-"))
        self.keys = self.tmp / "keys"
        generate_pq_keys(self.keys)
        self.prefix = self.tmp / "opt" / "qsvc-native"
        self.etc = self.tmp / "etc" / "qsvc" / "native"
        self.state = self.tmp / "var" / "lib" / "qsvc-native"
        self.lock = self.tmp / "update.lock"
        (self.prefix / "releases").mkdir(parents=True)
        (self.etc / "release-keys").mkdir(parents=True)
        (self.state / "audit").mkdir(parents=True)
        shutil.copy2(self.keys / "Ed25519.pub", self.etc / "release-keys" / "Ed25519.pub")
        shutil.copy2(self.keys / "ML-DSA-65.pub", self.etc / "release-keys" / "ML-DSA-65.pub")
        engine.write_json_atomic(self.etc / "airgap.json", {"schema": 1, "airgapMode": True, "outboundDisabled": True})
        engine.write_json_atomic(self.etc / "update-policy.json", {"schema": 1, "channel": "security", "allowDowngrade": False})

        self.rel_v1 = self.prefix / "releases" / "0.1.1-pilot"
        make_release(self.rel_v1, "0.1.1-pilot", "console.log('v1');\n", "<h1>v1</h1>\n")
        os.symlink(str(self.rel_v1), str(self.prefix / "current"))

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _build_patch(self, new_rel: Path, patch_id: str, severity: str = "critical", cves: str = "CVE-2026-9999") -> Path:
        out_dir = self.tmp / "patches"
        subprocess.run([
            sys.executable, str(RELEASE_DIR / "build-patch.py"),
            "--old-release", str(self.rel_v1),
            "--new-release", str(new_rel),
            "--patch-id", patch_id,
            "--severity", severity,
            "--advisory-id", patch_id,
            "--cves", cves,
            "--notes", "Security fix for auth validation.",
            "--ed25519-key", str(self.keys / "Ed25519.key"),
            "--ml-dsa-65-key", str(self.keys / "ML-DSA-65.key"),
            "--out-dir", str(out_dir),
        ], check=True, capture_output=True, text=True)
        return next(out_dir.glob(f"qsvc-patch-*-{patch_id}.tar.gz"))

    def test_incremental_patch_apply_selective_restart_and_rollback(self) -> None:
        new_rel = self.tmp / "staged-v2"
        make_release(new_rel, "0.1.2-sec", "console.log('v2-patched');\n", "<h1>v2</h1>\n")
        (new_rel / "frontend" / "web" / "dist" / "legacy.txt").unlink()
        bundle = self._build_patch(new_rel, "QSVC-SA-2026-001")

        # Dry run passes and infers only auth restart (not full stack).
        dry = engine.apply_server_update(
            bundle,
            prefix=self.prefix, etc=self.etc, state=self.state, lock_path=self.lock,
            openssl_bin="openssl", dry_run=True, chown_root=False,
        )
        self.assertTrue(dry["verified"])
        self.assertEqual(dry["requiresRestart"], ["qsvc-native-auth"])
        self.assertEqual(dry["deletedCount"], 1)
        self.assertEqual(dry["cves"], ["CVE-2026-9999"])

        restarted = []
        applied = engine.apply_server_update(
            bundle,
            prefix=self.prefix, etc=self.etc, state=self.state, lock_path=self.lock,
            openssl_bin="openssl", chown_root=False,
            restart_fn=lambda units: restarted.append(list(units)),
            doctor_fn=lambda: True,
        )
        self.assertEqual(applied["status"], "APPLIED")
        self.assertEqual(restarted, [["qsvc-native-auth"]])
        active_dir = (self.prefix / "current").resolve()
        self.assertEqual((active_dir / "VERSION").read_text(encoding="utf-8").strip(), "0.1.2-sec")
        self.assertFalse((active_dir / "frontend" / "web" / "dist" / "legacy.txt").exists())

        status = engine.read_json_safe(self.prefix / "updates" / "status.json")
        self.assertEqual(status["serverVersion"], "0.1.2-sec")
        self.assertEqual(status["patchLevel"], 1)
        self.assertEqual(status["previousRelease"], "0.1.1-pilot")

        # Replay of the same patch must be rejected.
        with self.assertRaises(engine.UpdateError):
            engine.apply_server_update(
                bundle,
                prefix=self.prefix, etc=self.etc, state=self.state, lock_path=self.lock,
                openssl_bin="openssl", chown_root=False,
                restart_fn=lambda units: None, doctor_fn=lambda: True,
            )

        # Manual rollback restores v1.
        rb = engine.rollback_release(
            prefix=self.prefix, etc=self.etc, state=self.state, lock_path=self.lock,
            restart_fn=lambda units: None, doctor_fn=lambda: True,
        )
        self.assertEqual(rb["status"], "ROLLED_BACK")
        self.assertEqual(((self.prefix / "current").resolve() / "VERSION").read_text(encoding="utf-8").strip(), "0.1.1-pilot")

    def test_auto_rollback_when_health_check_fails(self) -> None:
        new_rel = self.tmp / "staged-bad"
        make_release(new_rel, "0.1.2-bad", "throw new Error('boom');\n", "<h1>bad</h1>\n")
        bundle = self._build_patch(new_rel, "QSVC-SA-2026-BAD")

        with self.assertRaises(engine.UpdateError):
            engine.apply_server_update(
                bundle,
                prefix=self.prefix, etc=self.etc, state=self.state, lock_path=self.lock,
                openssl_bin="openssl", chown_root=False,
                restart_fn=lambda units: None,
                doctor_fn=lambda: False,
            )
        # Symlink must be automatically reverted to 0.1.1-pilot.
        self.assertEqual((self.prefix / "current").resolve(), self.rel_v1.resolve())
        audit = engine.read_recent_audit(self.state / "audit" / "updates.jsonl", limit=5)
        self.assertEqual(audit[0]["status"], "ROLLED_BACK")

    def test_tampered_ml_dsa_signature_is_rejected(self) -> None:
        new_rel = self.tmp / "staged-tamper"
        make_release(new_rel, "0.1.2-tamper", "console.log('tamper');\n", "<h1>t</h1>\n")
        bundle = self._build_patch(new_rel, "QSVC-SA-2026-TAMPER")
        unpack = self.tmp / "tamper-unpack"
        unpack.mkdir()
        with tarfile.open(str(bundle), "r:gz") as tf:
            tf.extractall(str(unpack))
        sig_path = unpack / "update.ml-dsa-65.sig"
        sig_bytes = bytearray(sig_path.read_bytes())
        sig_bytes[0] ^= 0xFF
        sig_path.write_bytes(bytes(sig_bytes))
        tampered = self.tmp / "tampered.tar.gz"
        with tarfile.open(str(tampered), "w:gz") as tf:
            for item in sorted(unpack.rglob("*")):
                if item.is_file():
                    tf.add(str(item), arcname=item.relative_to(unpack).as_posix())
        with self.assertRaisesRegex(engine.UpdateError, "ML-DSA-65"):
            engine.apply_server_update(
                tampered,
                prefix=self.prefix, etc=self.etc, state=self.state, lock_path=self.lock,
                openssl_bin="openssl", dry_run=True, chown_root=False,
            )

    def test_desktop_bundle_publish_updates_feed_and_downloads(self) -> None:
        clients = self.tmp / "clients"
        clients.mkdir()
        (clients / "QS-VC-Setup-1.2.0-x64.exe").write_bytes(b"fake-win-installer-bytes")
        (clients / "QS-VC-macOS-arm64.zip").write_bytes(b"fake-mac-zip-bytes")
        out_dir = self.tmp / "desktop-out"
        subprocess.run([
            sys.executable, str(RELEASE_DIR / "build-desktop-bundle.py"),
            "--clients-dir", str(clients),
            "--version", "1.2.0",
            "--min-server-version", "0.1.1-pilot",
            "--severity", "high",
            "--advisory-id", "QSVC-DESKTOP-2026-01",
            "--cves", "CVE-2026-4444",
            "--notes", "Desktop intranet patch.",
            "--ed25519-key", str(self.keys / "Ed25519.key"),
            "--ml-dsa-65-key", str(self.keys / "ML-DSA-65.key"),
            "--out-dir", str(out_dir),
        ], check=True, capture_output=True, text=True)
        bundle = out_dir / "qsvc-desktop-1.2.0.tar.gz"
        res = engine.publish_desktop_bundle(
            bundle, prefix=self.prefix, etc=self.etc, state=self.state, openssl_bin="openssl",
        )
        self.assertEqual(res["status"], "PUBLISHED")
        self.assertTrue((self.prefix / "updates" / "desktop" / "desktop-manifest.json").is_file())
        self.assertTrue((self.prefix / "updates" / "desktop" / "1.2.0" / "QS-VC-Setup-1.2.0-x64.exe").is_file())
        self.assertTrue((self.prefix / "downloads" / "QS-VC-Setup-1.2.0-x64.exe").is_file())
        snap = engine.read_json_safe(self.prefix / "updates" / "status.json")
        self.assertEqual(snap["desktopFeed"]["version"], "1.2.0")
        self.assertEqual(snap["desktopFeed"]["severity"], "high")
        self.assertEqual(snap["desktopFeed"]["cves"], ["CVE-2026-4444"])

    def test_forbidden_paths_and_downgrades_blocked(self) -> None:
        self.assertFalse(engine.is_allowed_payload_path("services/auth/.env"))
        self.assertFalse(engine.is_allowed_payload_path("etc/qsvc/native/key.pem"))
        self.assertFalse(engine.is_allowed_payload_path("bin/server.key"))
        self.assertFalse(engine.is_allowed_payload_path("../escape.txt"))
        self.assertFalse(engine.is_allowed_payload_path("services/auth/disk.qcow2"))
        self.assertTrue(engine.is_allowed_payload_path("trial/license-public.pem"))
        self.assertTrue(engine.is_allowed_payload_path("services/auth/dist/index.js"))
        self.assertEqual(engine.compare_semver("0.1.1-pilot", "0.1.1"), -1)
        self.assertEqual(engine.compare_semver("0.1.2", "0.1.1-pilot"), 1)


if __name__ == "__main__":
    unittest.main()
