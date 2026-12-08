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

test('a rejected refresh signs out', () => {
    assert.equal(refreshOutcome({ code: 'bad_refresh_token', status: 200 }), 'auth');
    assert.equal(refreshOutcome({ status: 401 }), 'auth');
});
