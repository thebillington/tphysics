import test from 'node:test';
import assert from 'node:assert/strict';

import { CONFIG, githubConfigured, showSyncControl } from '../web/js/config.js';

test('an unconfigured copy does not offer sign-in', () => {
    assert.equal(githubConfigured({ clientId: '', shimBase: '' }), false);
    assert.equal(githubConfigured({ clientId: 'abc', shimBase: '' }), false);
    assert.equal(githubConfigured({ clientId: 'abc', shimBase: 'https://auth.example' }), true);
});

test('the shipped config is deliberately unconfigured', () => {
    assert.equal(githubConfigured(CONFIG), false);
});

test('a stored session remains reachable without a client id', () => {
    assert.equal(
        showSyncControl({ configured: false, status: 'connected', hasIdentity: true }),
        true,
    );
    assert.equal(
        showSyncControl({ configured: false, status: 'signed-out', hasIdentity: false }),
        false,
    );
    assert.equal(
        showSyncControl({ configured: false, status: 'offline', hasIdentity: false }),
        true,
    );
    assert.equal(
        showSyncControl({ configured: true, status: 'signed-out', hasIdentity: false }),
        true,
    );
});
