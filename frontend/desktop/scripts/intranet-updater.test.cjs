'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const updater = require('../dist/intranet-updater.js');

describe('Intranet desktop offline updater', () => {
    it('compares semantic versions and chooses installer over portable for current OS/arch', () => {
        assert.equal(updater.compareVersions('1.2.0', '1.1.0'), 1);
        assert.equal(updater.compareVersions('1.1.0', '1.1.0'), 0);
        assert.equal(updater.compareVersions('1.1.0-pilot', '1.1.0'), -1);

        const manifest = {
            schema: 1,
            bundleType: 'desktop',
            version: '1.2.0',
            severity: 'high',
            cves: ['CVE-2026-1111'],
            artifacts: [
                { filename: 'QS-VC-Windows-x64.zip', platform: 'win32', arch: 'x64', kind: 'portable', size: 100, sha256: 'a'.repeat(64) },
                { filename: 'QS-VC-Setup-1.2.0-x64.exe', platform: 'win32', arch: 'x64', kind: 'installer', size: 120, sha256: 'b'.repeat(64) },
            ],
        };
        assert.equal(updater.selectArtifactForHost(manifest, 'win32', 'x64').filename, 'QS-VC-Setup-1.2.0-x64.exe');
        assert.equal(updater.selectArtifactForHost(manifest, 'darwin', 'arm64'), undefined);
    });

    it('verifies Ed25519 + ML-DSA-65 signatures against pinned Intranet keys and blocks tampering', async () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qsvc-desk-upd-'));
        try {
            const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
            const edPubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
            const payloadBytes = Buffer.from('hello-intranet-installer');
            const payloadHash = crypto.createHash('sha256').update(payloadBytes).digest('hex');

            const manifestObj = {
                schema: 1,
                bundleType: 'desktop',
                version: '1.2.0',
                severity: 'critical',
                advisoryId: 'QSVC-DESKTOP-2026-09',
                cves: ['CVE-2026-9000'],
                releaseNotes: 'Critical LAN patch.',
                artifacts: [
                    { filename: 'QS-VC-Setup-1.2.0-x64.exe', platform: 'win32', arch: 'x64', kind: 'installer', size: payloadBytes.length, sha256: payloadHash },
                ],
            };
            const manifestBuf = Buffer.from(JSON.stringify(manifestObj));
            const edSigBuf = crypto.sign(null, manifestBuf, privateKey);

            // Real ML-DSA-65 signature check if host OpenSSL supports it.
            let mlSigBuf = Buffer.from('placeholder-pq-sig');
            let mlPubPath;
            let opensslPath;
            try {
                const algos = execFileSync('openssl', ['list', '-signature-algorithms'], { encoding: 'utf8' });
                if (algos.includes('ML-DSA-65')) {
                    const mlKey = path.join(tmp, 'ML-DSA-65.key');
                    mlPubPath = path.join(tmp, 'ML-DSA-65.pub');
                    const mFile = path.join(tmp, 'm.json');
                    const sFile = path.join(tmp, 'm.sig');
                    execFileSync('openssl', ['genpkey', '-algorithm', 'ML-DSA-65', '-out', mlKey]);
                    execFileSync('openssl', ['pkey', '-in', mlKey, '-pubout', '-out', mlPubPath]);
                    fs.writeFileSync(mFile, manifestBuf);
                    execFileSync('openssl', ['pkeyutl', '-sign', '-inkey', mlKey, '-rawin', '-in', mFile, '-out', sFile]);
                    mlSigBuf = fs.readFileSync(sFile);
                    opensslPath = 'openssl';
                }
            } catch { /* fall back to Ed25519-only check */ }

            const makeFetch = (mBuf, eBuf, pqBuf, artBuf) => async (url) => {
                if (url.endsWith('/desktop-manifest.json')) return { ok: true, status: 200, arrayBuffer: async () => mBuf };
                if (url.endsWith('/desktop-manifest.ed25519.sig')) return { ok: true, status: 200, arrayBuffer: async () => eBuf };
                if (url.endsWith('/desktop-manifest.ml-dsa-65.sig')) return { ok: true, status: 200, arrayBuffer: async () => pqBuf };
                if (url.endsWith('/QS-VC-Setup-1.2.0-x64.exe')) return { ok: true, status: 200, arrayBuffer: async () => artBuf };
                return { ok: false, status: 404, arrayBuffer: async () => Buffer.alloc(0) };
            };

            const workspace = new URL('https://vc.bank.internal/');
            const okRes = await updater.checkIntranetUpdates({
                workspace,
                currentVersion: '1.1.0',
                platform: 'win32',
                arch: 'x64',
                keys: { ed25519PubPem: edPubPem, mlDsa65PubPath: mlPubPath, opensslPath },
                fetchImpl: makeFetch(manifestBuf, edSigBuf, mlSigBuf, payloadBytes),
                tempDir: path.join(tmp, 'verify'),
            });
            assert.equal(okRes.status, 'update_available');
            assert.equal(okRes.latestVersion, '1.2.0');
            assert.equal(okRes.severity, 'critical');
            if (opensslPath) assert.equal(okRes.postQuantumVerified, true);

            // Download & SHA-256 verification succeeds.
            const dlOk = await updater.downloadAndVerifyArtifact({
                workspace,
                version: '1.2.0',
                artifact: manifestObj.artifacts[0],
                destDir: path.join(tmp, 'dl'),
                fetchImpl: makeFetch(manifestBuf, edSigBuf, mlSigBuf, payloadBytes),
            });
            assert.equal(dlOk.ok, true);

            // Corrupted artifact bytes fail closed.
            const dlBad = await updater.downloadAndVerifyArtifact({
                workspace,
                version: '1.2.0',
                artifact: manifestObj.artifacts[0],
                destDir: path.join(tmp, 'dl-bad'),
                fetchImpl: makeFetch(manifestBuf, edSigBuf, mlSigBuf, Buffer.from('corrupted-intranet-bytes')),
            });
            assert.equal(dlBad.ok, false);

            // Tampered manifest fails Ed25519 signature verification.
            const tampered = Buffer.from(JSON.stringify({ ...manifestObj, version: '9.9.9' }));
            const badSig = await updater.checkIntranetUpdates({
                workspace,
                currentVersion: '1.1.0',
                platform: 'win32',
                arch: 'x64',
                keys: { ed25519PubPem: edPubPem },
                fetchImpl: makeFetch(tampered, edSigBuf, mlSigBuf, payloadBytes),
                tempDir: path.join(tmp, 'verify-bad'),
            });
            assert.equal(badSig.status, 'signature_invalid');

            // Missing pinned key fails closed.
            const noKey = await updater.checkIntranetUpdates({
                workspace,
                currentVersion: '1.1.0',
                platform: 'win32',
                arch: 'x64',
                keys: null,
                fetchImpl: makeFetch(manifestBuf, edSigBuf, mlSigBuf, payloadBytes),
                tempDir: path.join(tmp, 'verify-nokey'),
            });
            assert.equal(noKey.status, 'key_missing');

            // Feed URLs always stay strictly on the connected Intranet origin.
            const urls = updater.buildFeedUrls(workspace, 'QS-VC-Setup-1.2.0-x64.exe', '1.2.0');
            assert.equal(new URL(urls.manifestUrl).origin, workspace.origin);
            assert.equal(new URL(urls.artifactUrl).origin, workspace.origin);
        } finally {
            fs.rmSync(tmp, { recursive: true, force: true });
        }
    });
});
