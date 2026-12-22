const { test } = require('node:test');
const assert = require('node:assert/strict');
const { generateKeyPairSync, sign } = require('node:crypto');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { licenseActive, trialState } = require('./state.cjs');

test('native trial directory preserves active, expired and fail-closed checks', () => {
    const directory = mkdtempSync(join(tmpdir(), 'qsvc-native-trial-'));
    const previous = process.env.QSVC_TRIAL_DIR;
    process.env.QSVC_TRIAL_DIR = directory;
    try {
        assert.equal(trialState(), 'unavailable');
        const now = Date.now();
        writeFileSync(join(directory, 'installed-at'), String(now));
        assert.equal(trialState(undefined, now), 'active');
        assert.equal(trialState(undefined, now - 1), 'unavailable');
        assert.equal(trialState(undefined, now + 14 * 86400000), 'expired');
        writeFileSync(join(directory, 'installed-at'), 'invalid');
        assert.equal(trialState(), 'unavailable');
    } finally {
        if (previous === undefined) delete process.env.QSVC_TRIAL_DIR;
        else process.env.QSVC_TRIAL_DIR = previous;
        rmSync(directory, { recursive: true, force: true });
    }
});

test('native installations accept licenses from the current and previous signing key', () => {
    const directory = mkdtempSync(join(tmpdir(), 'qsvc-license-rotation-'));
    try {
        const installationId = 'b23a21e8-b268-4a03-a80c-ace7833d87b9';
        const payload = JSON.stringify({ purpose: 'qsvc-onprem-extension-v1', installationId, expiresAt: Date.now() + 86400000 });
        const current = generateKeyPairSync('ed25519');
        const previous = generateKeyPairSync('ed25519');
        const currentPath = join(directory, 'current.pem');
        const previousPath = join(directory, 'previous.pem');
        writeFileSync(join(directory, 'installation-id'), installationId);
        writeFileSync(currentPath, current.publicKey.export({ type: 'spki', format: 'pem' }));
        writeFileSync(previousPath, previous.publicKey.export({ type: 'spki', format: 'pem' }));
        for (const pair of [current, previous]) {
            const signature = sign(null, Buffer.from(payload), pair.privateKey).toString('base64url');
            writeFileSync(join(directory, 'license.json'), JSON.stringify({ payload, signature }));
            assert.equal(licenseActive(directory, Date.now(), [currentPath, previousPath]), true);
        }
        writeFileSync(join(directory, 'license.json'), JSON.stringify({ payload, signature: 'invalid' }));
        assert.equal(licenseActive(directory, Date.now(), [currentPath, previousPath]), false);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});
