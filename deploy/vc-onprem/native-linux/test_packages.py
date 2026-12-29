"""Exercise both release wrappers with disposable keys, without installing host services."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest

BASE = Path(__file__).resolve().parents[1]


class Packages(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.stage = self.root / 'payload'
        self.archive = self.root / 'QS-VC-On-prem-Installer.tar.gz'
        self.keys = self.root / 'keys'
        self.keys.mkdir()
        for alg in ['Ed25519', 'ML-DSA-65']:
            self.call('openssl', 'genpkey', '-algorithm', alg, '-out', self.keys / (alg + '.key'))
            self.call('openssl', 'pkey', '-in', self.keys / (alg + '.key'), '-pubout', '-out', self.keys / (alg + '.pub'))
        for path in ['bin', 'trial', 'frontend/web/dist', 'shared', 'db', 'node_modules/pg']:
            (self.stage / path).mkdir(parents=True)
        node = self.stage / 'bin/node'
        node.write_text('#!/bin/sh\nprintf 22\\n\n')
        node.chmod(0o755)
        for service in ['sfu', 'signaling', 'auth', 'meeting', 'recording']:
            dist = self.stage / 'services' / service / 'dist'
            dist.mkdir(parents=True)
            (dist / 'index.js').write_text('throw Error("fixture only")')
        for path in ['CHANGELOG.md','frontend/web/dist/index.html','shared/database.cjs','db/migrate.js','node_modules/pg/package.json']:
            (self.stage / path).write_text('fixture')
        for path in ['state.cjs','gateway.cjs','stop-at-expiry.cjs']:
            shutil.copy(BASE / 'stack/trial' / path, self.stage / 'trial')
        shutil.copy(self.keys / 'Ed25519.pub', self.stage / 'trial/license-public.pem')
        shutil.copy(self.keys / 'Ed25519.pub', self.stage / 'trial/license-public-previous.pem')
        (self.stage / 'native-linux').mkdir()
        for path in ['setup.sh','configure.py','qsvc-native','create-admin.cjs','site-address.sh','activate.py','EULA.txt','update_engine.py']:
            source = BASE / 'native-linux' / path
            shutil.copy(source if source.exists() else BASE / 'installer' / path, self.stage / 'native-linux')
        shutil.copy(shutil.which('openssl'), self.stage / 'bin/openssl')
        (self.stage / 'VERSION').write_text('1.2.3')
        (self.stage / 'TARGET').write_text('el9-x86_64')
        self.call('bash', BASE / 'release/sign.sh', self.stage, self.keys / 'Ed25519.key', self.keys / 'ML-DSA-65.key')
        self.pack()

    def pack(self):
        with tarfile.open(self.archive, 'w:gz') as out:
            out.add(self.stage, arcname='.')

    def call(self, *args, ok=True):
        env = dict(os.environ, QSVC_RELEASE_KEY_DIR=str(self.keys), QSVC_VERIFIER_OPENSSL=str(self.stage / 'bin/openssl'))
        proc = subprocess.run(args, env=env, capture_output=True, text=True, timeout=100)
        self.assertEqual(proc.returncode == 0, ok, proc.stdout + proc.stderr)
        return proc.stdout

    def verify(self, dest, ok=True):
        return self.call('bash', BASE / 'scripts/install-archive.sh', self.archive, self.root / dest, '-',
                         self.keys / 'Ed25519.pub', self.keys / 'ML-DSA-65.pub', '--verify-only', ok=ok)

    def test_archive(self):
        self.assertIn('both signatures verified', self.verify('valid'))
        (self.root / 'downloads').mkdir()
        staged_name = 'QS-VC-On-prem-Installer-1.2.3.tar.gz'
        self.call('bash', BASE / 'scripts/stage-server-package.sh', self.archive, self.root / 'downloads',
                  self.keys / 'Ed25519.pub', self.keys / 'ML-DSA-65.pub', staged_name)
        self.assertTrue((self.root / 'downloads' / staged_name).is_file())
        digest, signed_name = (self.root / 'downloads' / (staged_name + '.sha256')).read_text().split()
        self.assertEqual((digest, signed_name), (hashlib.sha256(self.archive.read_bytes()).hexdigest(), staged_name))
        for name in ['manifest.ed25519.sig', 'manifest.ml-dsa-65.sig', 'native-linux/setup.sh', 'trial/license-public-previous.pem']:
            path = self.stage / name
            original = path.read_bytes()
            path.write_bytes(b'corrupt')
            self.pack()
            self.verify(path.name, False)
            path.write_bytes(original)
        with tarfile.open(self.archive, 'w:gz') as out:
            out.addfile(tarfile.TarInfo('../outside'))
        self.verify('unsafe', False)
        self.assertFalse((self.root / 'outside').exists())

    def test_run(self):
        dest = self.root / 'out'
        self.call('bash', BASE / 'installer/build-run.sh', self.archive, self.keys, dest)
        run = dest / 'qsvc-server-setup-1.2.3.run'
        self.assertIn('both signatures verified', self.call('bash', run, '--', '--verify-only'))
        self.assertIn('Verified update ready', self.call('bash', BASE / 'installer/verify-update.sh', run, self.keys, 'openssl'))
        listing = self.call('bash', run, '--list')
        self.assertIn('./scripts/install-archive.sh', listing)
        self.assertIn('./native-linux/validate.sh', listing)
        self.assertNotIn('docker-compose', listing)
        with run.open('ab') as output:
            output.write(b'corrupt')
        self.call('bash', BASE / 'installer/verify-update.sh', run, self.keys, 'openssl', ok=False)
