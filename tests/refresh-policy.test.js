import test from 'node:test';
import assert from 'node:assert/strict';

import { refreshOutcome } from '../web/js/refresh-policy.js';

test('a network failure keeps the session', () => {
    const error = new TypeError('Failed to fetch');
    assert.equal(refreshOutcome(error), 'network');
});

test('a 5xx or unreachable relay keeps the session', () => {
    assert.equal(refreshOutcome({ status: 0 }), 'network');
    assert.equal(refreshOutcome({ status: 502 }), 'network');
    assert.equal(refreshOutcome({ status: 503 }), 'network');
});

test('a rate-limit body does not sign the student out', () => {
    assert.equal(refreshOutcome({ code: 'slow_down', status: 429 }), 'network');
});

test('a rejected refresh signs out', () => {
    // This is the shape refreshAccessToken really throws for a 200-with-error
    // body: a DeviceFlowError carrying the OAuth code and no HTTP status.
    assert.equal(refreshOutcome({ code: 'bad_refresh_token', status: 0 }), 'auth');
    assert.equal(refreshOutcome({ code: 'expired_token', status: 0 }), 'auth');
    assert.equal(refreshOutcome({ status: 401 }), 'auth');
});

test('the real refresh error shape is classified as auth', async () => {
    const { refreshAccessToken } = await import('../web/js/github/device-flow.js');
    const original = globalThis.fetch;
    globalThis.fetch = async () => ({
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ error: 'bad_refresh_token' }),
    });
    try {
        await assert.rejects(
            () =>
                refreshAccessToken({
                    clientId: 'client',
                    refreshToken: 'refresh',
                    shimBase: 'https://relay.example',
                }),
            (error) => {
                assert.equal(error.code, 'bad_refresh_token');
                assert.equal(refreshOutcome(error), 'auth');
                return true;
            },
        );
    } finally {
        globalThis.fetch = original;
    }
});
