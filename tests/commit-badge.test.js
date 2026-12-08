import { test } from 'node:test';
import assert from 'node:assert/strict';

import { commitBadge } from '../web/js/commit-badge.js';

test('shown when there is local work and GitHub is connected', () => {
    const badge = commitBadge({ signedIn: true, project: 'spiral', count: 2 });
    assert.equal(badge.visible, true);
    assert.equal(badge.count, 2);
    assert.match(badge.label, /^Commit 2 files to GitHub$/);
});

test('a single file is not "1 files"', () => {
    const badge = commitBadge({ signedIn: true, project: 'spiral', count: 1 });
    assert.match(badge.label, /^Commit 1 file to GitHub$/);
});

test('hidden when there is nothing to commit', () => {
    assert.equal(commitBadge({ signedIn: true, project: 'spiral', count: 0 }).visible, false);
});

test('hidden when signed out, because there is nowhere to commit to', () => {
    assert.equal(commitBadge({ signedIn: false, project: 'spiral', count: 3 }).visible, false);
});

test('hidden when no project is open', () => {
    assert.equal(commitBadge({ signedIn: true, project: null, count: 3 }).visible, false);
    assert.equal(commitBadge({ signedIn: true, project: '', count: 3 }).visible, false);
});

test('a count that is not a number hides it rather than showing "NaN"', () => {
    for (const count of [NaN, undefined, null, 'two']) {
        const badge = commitBadge({ signedIn: true, project: 'spiral', count });
        assert.equal(badge.visible, false);
        assert.equal(badge.count, 0);
    }
});

test('a fractional count is floored, not rounded or printed raw', () => {
    assert.equal(commitBadge({ signedIn: true, project: 'spiral', count: 2.9 }).count, 2);
});

