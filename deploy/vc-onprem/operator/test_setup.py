import importlib.util
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

SETUP_PY = Path(__file__).resolve().parent / "setup.py"
spec = importlib.util.spec_from_file_location("qsvc_operator_setup", SETUP_PY)
assert spec and spec.loader
operator_setup = importlib.util.module_from_spec(spec)
spec.loader.exec_module(operator_setup)


class OperatorSetupTests(unittest.TestCase):
    def test_license_transfer_and_cleanup_on_failure(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "renewal.json"
            source.write_text("{}")
            stage = "/tmp/qsvc-deploy.12345678"
            with patch("sys.argv", ["setup.py", "--ssh", "ops@10.1.1.2", "--activate", str(source)]), \
                 patch.object(operator_setup, "run") as run, patch.object(subprocess, "run") as cleanup:
                run.side_effect = [subprocess.CompletedProcess([], 0, stage), None, RuntimeError("invalid license")]
                with self.assertRaisesRegex(RuntimeError, "invalid license"):
                    operator_setup.main()
                self.assertEqual(run.call_args_list[1].args[-1], f"ops@10.1.1.2:{stage}/license.json")
                self.assertEqual(run.call_args.args[-1], f"sudo /usr/local/sbin/qsvc-native activate {stage}/license.json")
                self.assertIn(f"rm -f -- {stage}/license.json", cleanup.call_args.args[0][-1])

    def _create_fake_release(self, root: Path, include_ca_fail=False):
        run_path = root / "qsvc-server-setup-1.2.0.run"
        for suffix in ("", ".sha256", ".sha256.ed25519.sig", ".sha256.ml-dsa-65.sig"):
            (root / f"{run_path.name}{suffix}").write_bytes(b"payload")
        keys = root / "keys"
        keys.mkdir()
        (keys / "Ed25519.pub").write_bytes(b"ed-pub")
        (keys / "ML-DSA-65.pub").write_bytes(b"ml-pub")
        verifier = root / "trusted-openssl"
        verifier.write_bytes(b"\x7fELF" + b"\x00" * 14 + b"\x3e\x00" + b"\x00" * 16)
        return run_path, keys, verifier

    def test_discovers_latest_installer_keys_and_linux_x86_64_elf_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "qsvc-server-setup-1.0.0.run").write_bytes(b"old")
            (root / "qsvc-server-setup-1.2.3.run").write_bytes(b"new")
            keys = root / "keys"
            keys.mkdir()
            (keys / "Ed25519.pub").write_bytes(b"ed")
            (keys / "ML-DSA-65.pub").write_bytes(b"ml")
            bin_dir = root / "bin"
            bin_dir.mkdir()
            # macOS Mach-O must be ignored by verifier auto-discovery
            (bin_dir / "openssl").write_bytes(b"\xcf\xfa\xed\xfe" + b"\x00" * 20)
            elf = bin_dir / "trusted-openssl"
            elf.write_bytes(b"\x7fELF" + b"\x00" * 14 + b"\x3e\x00" + b"\x00" * 16)

            found = operator_setup.discover_assets(root, cwd=root)
            self.assertEqual(found["installer"].name, "qsvc-server-setup-1.2.3.run")
            self.assertEqual(found["keys"], keys)
            self.assertEqual(found["verifier_openssl"], elf)

    def test_missing_args_fail_cleanly_in_non_interactive_mode(self):
        with patch("sys.argv", ["setup.py"]), patch("sys.stdin.isatty", return_value=False):
            with self.assertRaises(SystemExit) as ctx:
                operator_setup.main()
            self.assertEqual(ctx.exception.code, 2)

    def test_stage_runs_in_var_tmp_with_ca_autofetch_when_noexec_tmp(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_path, keys, verifier = self._create_fake_release(root)
            ca_out = root / "downloaded-ca.crt"
            commands = []
            curl_calls = []

            def fake_subproc(cmd, **kwargs):
                commands.append(cmd)
                if cmd[0] == "ssh":
                    remote_cmd = cmd[-1]
                    if "bash -s -- 10.10.1.20" in remote_cmd:
                        return subprocess.CompletedProcess(cmd, 0, stdout="Filesystem\n/var/tmp/qsvc-deploy.abcd1234\n", stderr="")
                    if "cat /opt/qsvc-native/downloads/QS-VC-Root-CA.crt" in remote_cmd:
                        return subprocess.CompletedProcess(cmd, 0, stdout="-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n", stderr="")
                    return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")
                if cmd[0] == "curl":
                    curl_calls.append(cmd)
                    code = "200" if "--cacert" in cmd else "000"
                    return subprocess.CompletedProcess(cmd, 0, stdout=code, stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with patch("sys.argv", [
                "setup.py",
                "--ssh", "operator@10.10.1.20",
                "--server-ip", "10.10.1.20",
                "--url", "https://10.10.1.20",
                "--installer", str(run_path),
                "--keys", str(keys),
                "--verifier-openssl", str(verifier),
                "--save-ca", str(ca_out),
            ]), patch("shutil.which", return_value="/usr/bin/mock"), \
                    patch("subprocess.run", side_effect=fake_subproc):
                operator_setup.main()

            setup_calls = [c[-1] for c in commands if c[0] == "ssh" and "-t" in c]
            self.assertEqual(len(setup_calls), 1)
            self.assertIn("sudo env TMPDIR=/var/tmp bash /var/tmp/qsvc-deploy.abcd1234/qsvc-server-setup-1.2.0.run", setup_calls[0])
            self.assertTrue(ca_out.is_file())
            self.assertEqual(len(curl_calls), 2)
            self.assertIn(str(ca_out.resolve()), curl_calls[1])

    def test_diagnose_mode_runs_readonly_inspection(self):
        calls = []

        def fake_subproc(cmd, **kwargs):
            calls.append((cmd, kwargs.get("input", "")))
            return subprocess.CompletedProcess(cmd, 0, stdout="ok", stderr="")

        with patch("sys.argv", ["setup.py", "--ssh", "operator@10.10.1.20", "--diagnose"]), \
                patch("shutil.which", return_value="/usr/bin/ssh"), \
                patch("subprocess.run", side_effect=fake_subproc):
            operator_setup.main()

        self.assertEqual(len(calls), 1)
        self.assertIn("qsvc-native-*.service", calls[0][0][-1])
        self.assertIn("qsvc-native health", calls[0][0][-1])

    def test_setup_failure_collects_remote_diagnostics(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_path, keys, verifier = self._create_fake_release(root)
            diag_inputs = []

            def fake_subproc(cmd, **kwargs):
                if cmd[0] == "ssh" and "bash -s -- 10.10.1.20" in cmd[-1]:
                    return subprocess.CompletedProcess(cmd, 0, stdout="/tmp/qsvc-deploy.xyz98765\n", stderr="")
                if cmd[0] == "ssh" and "sudo bash -c " in cmd[-1]:
                    diag_inputs.append(cmd[-1])
                elif cmd[0] == "ssh" and "-t" in cmd:
                    raise subprocess.CalledProcessError(1, cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with patch("sys.argv", [
                "setup.py",
                "--ssh", "operator@10.10.1.20",
                "--server-ip", "10.10.1.20",
                "--url", "https://10.10.1.20",
                "--installer", str(run_path),
                "--keys", str(keys),
                "--verifier-openssl", str(verifier),
            ]), patch("shutil.which", return_value="/usr/bin/mock"), \
                    patch("subprocess.run", side_effect=fake_subproc):
                with self.assertRaises(subprocess.CalledProcessError):
                    operator_setup.main()

            self.assertEqual(len(diag_inputs), 1)
            self.assertIn("/var/log/qsvc-setup.log", diag_inputs[0])

    def test_explicit_cli_flags_never_prompt_even_on_tty(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_path, keys, verifier = self._create_fake_release(root)

            def fake_subproc(cmd, **kwargs):
                if cmd[0] == "ssh" and "bash -s -- 10.10.1.20" in cmd[-1]:
                    return subprocess.CompletedProcess(cmd, 0, stdout="/tmp/qsvc-deploy.abc12345\n", stderr="")
                if cmd[0] == "curl":
                    return subprocess.CompletedProcess(cmd, 0, stdout="200", stderr="")
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            with patch("sys.argv", [
                "setup.py",
                "--ssh", "operator@10.10.1.20",
                "--server-ip", "10.10.1.20",
                "--url", "https://10.10.1.20",
                "--installer", str(run_path),
                "--keys", str(keys),
                "--verifier-openssl", str(verifier),
            ]), patch("sys.stdin.isatty", return_value=True), \
                    patch("builtins.input", side_effect=AssertionError("should not prompt")), \
                    patch("shutil.which", return_value="/usr/bin/mock"), \
                    patch("subprocess.run", side_effect=fake_subproc):
                operator_setup.main()

    def test_interactive_wizard_prompts_and_infers_defaults_when_flags_omitted(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            run_path, keys, verifier = self._create_fake_release(root)
            answers = iter(["operator@10.10.1.20", "", "", str(run_path), str(keys), str(verifier), "", ""])

            with patch("sys.argv", ["setup.py"]), \
                    patch("sys.stdin.isatty", return_value=True), \
                    patch("builtins.input", side_effect=lambda _prompt="": next(answers)):
                parsed_ns = operator_setup.argparse.Namespace(
                    ssh=None, server_ip=None, url=None, installer=None,
                    keys=None, verifier_openssl=None, answers=None, ca=None,
                    save_ca=Path("QS-VC-Root-CA.crt"), diagnose=False,
                )
                import argparse
                resolved = operator_setup.resolve_inputs(parsed_ns, argparse.ArgumentParser(), root)
                self.assertEqual(resolved.ssh, "operator@10.10.1.20")
                self.assertEqual(str(resolved.server_ip), "10.10.1.20")
                self.assertEqual(resolved.url, "https://10.10.1.20")
                self.assertEqual(resolved.installer, run_path)


if __name__ == "__main__":
    unittest.main()
