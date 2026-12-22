import { test } from 'node:test';
import assert from 'node:assert/strict';
import { targets } from './media-smoke.mjs';

const site = 'https://meet.example.test:18443';
const path = '/meeting/QS-TEST-ABCD-1234/preview';
const link = site + path + '?guest=' + 'x'.repeat(32);

test('isolates host and guest credentials on the expected TLS origin and port', () => {
    assert.deepEqual(targets(site + '/', link), { host: site + path, guest: link });
});

test('rejects stale or unsafe links before starting a browser', () => {
    for (const bad of [link.replace(site, 'https://localhost'), link.replace(':18443', ''),
        link.replace('https:', 'http:'), link.replace('meet.', 'a@meet.'), link + '&guest=x',
        link.replace(path, '/admin'), link.slice(0, -1), link + '#fragment']) {
        assert.throws(() => targets(site, bad));
    }
});
