import argparse
import importlib.util
from pathlib import Path
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch

BASE = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('native_config', BASE / 'native-linux/configure.py')
cfg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cfg)


class NativeConfigurationTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.here = self.root / 'native-linux'
        self.here.mkdir()
        shutil.copy(BASE / 'installer/site-address.sh', self.here)
        self.args = argparse.Namespace(output=self.root / 'settings', answers=self.root / 'answers',
                                       silent=True, keys=None, workspace=['10.2.3.4', 'vc.example.net', '8443'])
        self.answers = 'QSVC_ACCEPT_EULA=yes\nQSVC_ADMIN_EMAIL=ops@example.net\nQSVC_ADMIN_PASSWORD_FILE=/root/admin\n'
        previous = os.umask(0o077)
        self.addCleanup(os.umask, previous)

    def run_config(self, answers):
        with patch.object(cfg, 'HERE', self.here), patch.object(cfg, 'PKI', self.root / 'pki'), \
             patch.object(cfg, 'private_file', side_effect=[answers, 'example-password-only']):
            cfg.configure(self.args)

    def test_guided_ip_setup(self):
        self.args.silent = False
        self.args.answers = None
        self.args.workspace = ['10.2.3.4', '10.2.3.4', '443']
        (self.here / 'EULA.txt').write_text('Fixture licence')
        with patch('sys.stdin.isatty', return_value=True), \
             patch('builtins.input', side_effect=['yes', '', '', 'yes', 'ops@example.net', '']), \
             patch.object(cfg.getpass, 'getpass', return_value='fixture-password'):
            self.run_config('')
        settings = self.args.output.read_text()
        self.assertIn('QSVC_TLS_MODE=internal', settings)
        self.assertIn('QSVC_DOMAIN=10.2.3.4', settings)
        self.assertIn('QSVC_INSTALL_PACKAGES=yes', settings)
        self.assertEqual((self.root / 'admin.password').stat().st_mode & 0o777, 0o600)
        self.assertNotIn('fixture-password', settings)

    def test_native_answers_and_tls(self):
        (self.root / 'packages').mkdir()
        (self.root / 'packages/a.rpm').touch()
        marker = self.root / 'unsafe'
        self.run_config(self.answers + 'QSVC_ORG_NAME=$(touch ' + str(marker) + ')\n')
        self.assertFalse(marker.exists())
        self.assertEqual(self.args.output.stat().st_mode & 0o777, 0o600)
        self.assertNotIn('example-password-only', self.args.output.read_text())
        result = subprocess.check_output(['bash', '-ec', '. "$1"; echo "$QSVC_DATABASE_MODE $QSVC_INSTALL_PACKAGES $QSVC_APPLY_MIGRATIONS $QSVC_HTTPS_PORT $SFU_ANNOUNCED_IP"', 'test', self.args.output], text=True)
        self.assertEqual(result.strip(), 'local yes yes 8443 10.2.3.4')
        self.assertFalse(marker.exists())
        ca = self.root / 'pki/ca.pem'
        first = ca.read_bytes()
        cfg.internal_tls('10.2.3.4', 'vc.example.net', ca.parent)
        self.assertEqual(first, ca.read_bytes())
        with self.assertRaises(subprocess.CalledProcessError):
            cfg.internal_tls('10.2.3.5', 'vc.example.net', ca.parent)

    def test_reject_invalid_answers_without_writing_settings(self):
        for extra in ['PATH=/tmp', 'QSVC_ADMIN_EMAIL=duplicate@example.net', 'QSVC_DOMAIN=other',
                      'QSVC_SERVER_IP=10.2.3.5', 'QSVC_TRUST_FINGERPRINTS=incorrect',
                      'QSVC_EXPOSURE=public', 'QSVC_INSTALL_PACKAGES=maybe']:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                self.run_config(self.answers + extra)
        with self.assertRaises(ValueError):
            self.run_config(self.answers.replace('yes', 'no'))
        self.assertFalse(self.args.output.exists())

    def test_supplied_tls_does_not_create_ca(self):
        cert = self.root / 'chain.pem'
        key = self.root / 'key.pem'
        cert.touch()
        key.touch()
        self.run_config(self.answers + f'QSVC_TLS_MODE=organisation\nQSVC_TLS_KEY={key}\nQSVC_TLS_CERT={cert}')
        self.assertFalse((self.root / 'pki').exists())
        self.assertIn(f'QSVC_TLS_KEY={key}', self.args.output.read_text())

    def test_reject_symlink_or_unprotected_answers(self):
        plain = self.root / 'site'
        plain.touch(mode=0o644)
        plain.chmod(0o644)
        link = self.root / 'link'
        link.symlink_to(plain)
        for path in [plain, link]:
            with self.assertRaises(ValueError):
                cfg.private_file(path)
