import test from 'node:test';
import assert from 'node:assert/strict';

import { shouldPull } from '../web/js/pull-trigger.js';

test('entering connected with a workspace pulls', () => {
    assert.equal(
        shouldPull({
            status: 'connected',
            previousStatus: 'connecting',
            workspaceKey: 'octocat/tphysics-workspace',
            previousWorkspaceKey: '',
            pulledFor: null,
        }),
        true,
    );
});

test('a workspace appearing while already connected pulls', () => {
    assert.equal(
        shouldPull({
            status: 'connected',
            previousStatus: 'connected',
            workspaceKey: 'octocat/tphysics-workspace',
            previousWorkspaceKey: '',
            pulledFor: null,
        }),
        true,
    );
});

test('offline never pulls', () => {
    assert.equal(
        shouldPull({
            status: 'offline',
            previousStatus: 'connected',
            workspaceKey: 'octocat/tphysics-workspace',
            previousWorkspaceKey: 'octocat/tphysics-workspace',
            pulledFor: null,
        }),
        false,
    );
});

test('a success for this workspace is remembered', () => {
    assert.equal(
        shouldPull({
            status: 'connected',
            previousStatus: 'connected',
            workspaceKey: 'octocat/tphysics-workspace',
            previousWorkspaceKey: 'octocat/tphysics-workspace',
            pulledFor: 'octocat/tphysics-workspace',
        }),
        false,
    );
});

test('a different workspace or a reconnect pulls again', () => {
    assert.equal(
        shouldPull({
            status: 'connected',
            previousStatus: 'connected',
            workspaceKey: 'second/tphysics-workspace',
            previousWorkspaceKey: 'octocat/tphysics-workspace',
            pulledFor: 'octocat/tphysics-workspace',
        }),
        true,
    );
    assert.equal(
        shouldPull({
            status: 'connected',
            previousStatus: 'offline',
            workspaceKey: 'octocat/tphysics-workspace',
            previousWorkspaceKey: 'octocat/tphysics-workspace',
            pulledFor: null,
        }),
        true,
    );
});

test('no workspace means no pull', () => {
    assert.equal(
        shouldPull({
            status: 'connected',
            previousStatus: 'connecting',
            workspaceKey: '',
            previousWorkspaceKey: '',
            pulledFor: null,
        }),
        false,
    );
});
