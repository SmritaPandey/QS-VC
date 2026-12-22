import base64
import json
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from activate import activate


class LicenseTests(unittest.TestCase):
    def test_verified_atomic_replacement(self):
        with tempfile.TemporaryDirectory() as tmp:
            d = Path(tmp)
            def openssl(*args):
                return subprocess.check_output(['openssl', *args], cwd=d, stderr=subprocess.PIPE)
            openssl('genpkey', '-algorithm', 'Ed25519', '-out', 'private')
            openssl('pkey', '-in', 'private', '-pubout', '-out', 'public')
            (d/'installation-id').write_text('site-a')
            current = d/'license.json'
            current.write_text('expired')
            def issue(site, expiry, tamper=False):
                payload = json.dumps(dict(purpose='qsvc-onprem-extension-v1', installationId=site, expiresAt=expiry))
                (d/'payload').write_text(payload)
                sig = openssl('pkeyutl','-sign','-rawin','-inkey','private','-in','payload')
                (d/'candidate').write_text(json.dumps(dict(payload=payload+(' ' if tamper else ''), signature=base64.urlsafe_b64encode(sig).decode())))
                activate(d/'candidate', d, d/'public', 'openssl')
            future = int(time.time()*1000)+60000
            for args in [('site-b',future), ('site-a',1), ('site-a',future,True)]:
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    issue(*args)
                self.assertEqual(current.read_text(),'expired')
            issue('site-a',future)
            issue('site-a',future)
            self.assertEqual((d/'license.previous').read_text(),'expired')
            self.assertEqual(current.read_bytes(),(d/'candidate').read_bytes())
            (d/'public').rename(d/'license-public-previous.pem')
            openssl('genpkey', '-algorithm', 'Ed25519', '-out', 'new-private')
            openssl('pkey', '-in', 'new-private', '-pubout', '-out', 'public')
            issue('site-a', future + 1)
            renewed = current.read_bytes()
            with self.assertRaises(subprocess.CalledProcessError):
                issue('site-a', future + 2, True)
            self.assertEqual(current.read_bytes(), renewed)
