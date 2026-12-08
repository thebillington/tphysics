/**
 * The corrections tphysics makes to pydle's sync core.
 *
 * These are the paths that are easy to port without noticing they are wrong:
 * snapshots after a pull, deleting a committed program, and adopting an existing
 * repository. Each runs against the in-memory vault and GitHub, with no network.
 */
import './helpers/crypto.js';
import test from 'node:test';
import assert from 'node:assert/strict';

import { install as installIdb } from './fake/idb.js';
import { installFakeGitHub, TPHYSICS_JSON } from './fake/github.js';
import { REPO_NAME, createSync } from '../web/js/sync.js';
import { saveTokens } from '../web/js/vault/tokens.js';
import * as vault from '../web/js/vault/fs.js';

const OWNER = 'octocat';
const idb = installIdb();

function workspaceFiles(extra = {}) {
    return {
        'tphysics.json': TPHYSICS_JSON,
        'work/.gitkeep': '',
        ...extra,
    };
}

async function connected(t, files = {}, { scaffold = true } = {}) {
    idb.reset();
    const world = installFakeGitHub({ owner: OWNER, repo: REPO_NAME, branch: 'main' });
    t.after(() => world.restore());
    world.seed(scaffold ? workspaceFiles(files) : files);

    await saveTokens({
        accessToken: 'test-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scope: 'repo offline_access',
    });

    const sync = createSync();
    await sync.connect();
    assert.equal(sync.status, 'connected');
    return { sync, world };
}

test('a pulled file is restored as text, never as its blob hash', async (t) => {
    const { sync } = await connected(t, {
        'work/demo/main.py': 'print(1)\n',
    });

    await sync.pull();
    assert.equal(await sync.readProject('demo').then((f) => f['main.py']), 'print(1)\n');

    await sync.writeFiles('demo', 'main.py', 'print(2)\n');
    const preview = await sync.previewCommit('demo');
    assert.equal(preview.paths.length, 1);
    assert.equal(preview.paths[0].before, 'print(1)\n');
    assert.notEqual(preview.paths[0].before.length, 40);

    await sync.discard('demo', { paths: ['main.py'] });
    const files = await sync.readProject('demo');
    assert.equal(files['main.py'], 'print(1)\n');
});

test('an untouched committed program keeps its content through another pull', async (t) => {
    const { sync } = await connected(t, {
        'work/demo/main.py': 'print(1)\n',
        'work/old/main.py': 'print("old")\n',
    });

    await sync.pull();
    await sync.writeFiles('demo', 'main.py', 'print(2)\n');
    await sync.discard('demo', { paths: ['main.py'] });

    // The snapshot write for demo must not have flattened old/main.py to a hash.
    await sync.writeFiles('old', 'main.py', 'print("old2")\n');
    const preview = await sync.previewCommit('old');
    assert.equal(preview.paths[0].before, 'print("old")\n');

    await sync.discard('old', { paths: ['main.py'] });
    assert.equal((await sync.readProject('old'))['main.py'], 'print("old")\n');
});

test('deleting a committed program is refused when its remote delete fails', async (t) => {
    const { sync, world } = await connected(t);

    await sync.writeFiles('demo', 'main.py', 'print(1)\n');
    await sync.commit({ project: 'demo', paths: ['main.py'], message: 'Add demo' });

    world.offline(true);
    await assert.rejects(() => sync.deleteProject('demo'));
    assert.equal((await sync.readProject('demo'))['main.py'], 'print(1)\n');

    world.offline(false);
    await sync.deleteProject('demo');
    assert.deepEqual(await sync.readProject('demo'), {});
});

test('a committed program is not deleted while signed out', async (t) => {
    const { sync } = await connected(t);

    await sync.writeFiles('demo', 'main.py', 'print(1)\n');
    await sync.commit({ project: 'demo', paths: ['main.py'], message: 'Add demo' });
    await sync.disconnect();

    await assert.rejects(() => sync.deleteProject('demo'), /Connect to GitHub/);
    assert.equal((await sync.readProject('demo'))['main.py'], 'print(1)\n');
});

test('a never-committed program deletes locally with no network', async (t) => {
    const { sync, world } = await connected(t);
    await sync.writeFiles('scratch', 'main.py', 'print(1)\n');

    world.offline(true);
    await sync.deleteProject('scratch');
    assert.deepEqual(await sync.readProject('scratch'), {});
});

test('an existing repository with foreign work is refused', async (t) => {
    const { sync } = await connected(
        t,
        { 'notes.txt': 'not ours\n' },
        { scaffold: false },
    );
    // connect() could not adopt it, so there is no workspace to reuse.
    assert.equal(sync.workspace, null);

    await assert.rejects(() => sync.createWorkspace(), /contains other work/);
});

test('a half-seeded scaffold is repaired rather than refused', async (t) => {
    const { sync, world } = await connected(
        t,
        { 'README.md': '# leftover seed\n' },
        { scaffold: false },
    );
    assert.equal(sync.workspace, null);

    await sync.createWorkspace();
    assert.ok(sync.workspace);
    assert.equal(world.requests.some((r) => r.path.includes('tphysics.json')), true);
});

test('a pull failure reported quietly leaves a good connection alone', async (t) => {
    const { sync, world } = await connected(t);
    world.offline(true);

    await assert.rejects(() => sync.pull({ quiet: true }));
    assert.equal(sync.status, 'connected');
});

test('the vault keeps only the work namespace', async () => {
    await assert.rejects(() => vault.listProjects('drawings'), /unknown kind/);
});
