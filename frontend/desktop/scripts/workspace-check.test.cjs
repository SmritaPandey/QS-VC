'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { workspaceError } = require('../dist/workspace-check.js');

const workspace = new URL('https://10.20.1.50:8443');
test('checks the QS-VC API on the private IP and selected port without following redirects', async () => {
    const result = await workspaceError(workspace, async (url, { redirect }) => {
        assert.equal(url, 'https://10.20.1.50:8443/api/auth/sso/personal/providers');
        assert.equal(redirect, 'manual');
        return Response.json({ providers: [] });
    });
    assert.equal(result, null);
});

test('rejects unrelated HTTPS services and redirects on a shared server', async () => {
    const responses = [
        new Response('<html>Gateway</html>', { headers: { 'content-type': 'text/html' } }),
        Response.json({ status: 'ok' }),
        new Response(null, { status: 302 }),
    ];
    for (const response of responses) {
        assert.match(await workspaceError(workspace, async () => response), /did not return the QS-VC workspace/);
    }
});

test('reports an IP certificate mismatch separately from DNS, timeout and connection failure', async () => {
    for (const [code, message] of [
        ['ERR_CERT_COMMON_NAME_INVALID', /does not cover/],
        ['ERR_CERT_AUTHORITY_INVALID', /trusts its certificate authority/],
        ['ERR_NAME_NOT_RESOLVED', /private DNS/],
        ['ERR_TIMED_OUT', /did not respond in time/],
        ['ERR_CONNECTION_REFUSED', /could not connect/],
    ]) {
        assert.match(await workspaceError(workspace, async () => { throw new Error(code); }), message);
    }
});

test('checks the same base path used by sign-in', async () => {
    const prefixed = new URL('/workspace/', workspace);
    assert.equal(await workspaceError(prefixed, async url => {
        assert.equal(url, 'https://10.20.1.50:8443/workspace/api/auth/sso/personal/providers');
        return Response.json({ providers: [] });
    }), null);
});

test('reports an on-prem activation failure instead of routing advice', async () => {
    for (const [status, code, message] of [
        [403, 'ONPREM_TRIAL_EXPIRED', /needs activation/],
        [503, 'ONPREM_TRIAL_UNAVAILABLE', /could not verify activation/],
    ]) {
        assert.match(await workspaceError(workspace, async () => Response.json({ code }, { status })), message);
    }
});
