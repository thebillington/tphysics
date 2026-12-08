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
    // connect() could not adopt it, so there is no workspace to reuse, but the
    // session itself is still usable (the panel offers Create).
    assert.equal(sync.workspace, null);
    assert.equal(sync.status, 'connected');

    await assert.rejects(() => sync.createWorkspace(), /contains other work/);
});

test('a half-seeded scaffold is repaired rather than refused', async (t) => {
    const { sync, world } = await connected(
        t,
        { 'README.md': '# leftover seed\n' },
        { scaffold: false },
    );
    // Connect adopts a scaffold-only root and repairs it; createWorkspace is
    // not needed for a half-seeded first attempt.
    assert.ok(sync.workspace);
    assert.equal(world.requests.some((r) => r.path.includes('tphysics.json')), true);
});

test('a quiet pull from offline stays offline', async (t) => {
    const { sync, world } = await connected(t);
    world.offline(true);
    await sync.connect();
    assert.equal(sync.status, 'offline');

    await assert.rejects(() => sync.pull({ quiet: true }));
    assert.equal(sync.status, 'offline');
});

test('a quiet pull failure reports offline, not a lost session', async (t) => {
    const { sync, world } = await connected(t);
    world.offline(true);

    await assert.rejects(() => sync.pull({ quiet: true }));
    assert.equal(sync.status, 'offline');
    assert.ok(sync.workspace);
});

test('discard leaves a conflicted file alone', async (t) => {
    const { sync, world } = await connected(t);

    await sync.writeFiles('demo', 'main.py', 'print("base")\n');
    await sync.commit({ project: 'demo', paths: ['main.py'], message: 'Base' });
    world.commitElsewhere({ 'work/demo/main.py': 'print("theirs")\n' });
    await sync.writeFiles('demo', 'main.py', 'print("mine")\n');

    const preview = await sync.previewCommit('demo');
    assert.equal(preview.conflicts.length, 1);

    await sync.discard('demo');
    assert.equal((await sync.readProject('demo'))['main.py'], 'print("mine")\n');
});

test('a conflict found during an initial pull is not forgotten', async (t) => {
    const { sync, world } = await connected(t);

    await sync.writeFiles('demo', 'main.py', 'print("mine")\n');
    world.commitElsewhere({
        'work/demo/main.py': 'print("theirs")\n',
        'work/demo/other.py': 'print("other")\n',
    });

    await sync.pull();
    const preview = await sync.previewCommit('demo');
    assert.equal(preview.conflicts.length, 1, JSON.stringify(preview));
    assert.equal((await sync.readProject('demo'))['main.py'], 'print("mine")\n');
});

test('a 403 while checking the marker is not an adoption', async (t) => {
    const { sync, world } = await connected(
        t,
        { 'notes.txt': 'not ours\n' },
        { scaffold: false },
    );

    world.failNext(403, { message: 'Forbidden' }, {}, {
        match: (request) => request.path.includes('contents/tphysics.json'),
    });

    await assert.rejects(() => sync.createWorkspace());
    assert.equal(sync.workspace, null);
});

test('an empty repository is adopted and scaffolded', async (t) => {
    idb.reset();
    const world = installFakeGitHub({ owner: OWNER, repo: REPO_NAME, branch: 'main' });
    t.after(() => world.restore());
    await saveTokens({
        accessToken: 'test-token',
        expiresAt: Date.now() + 60 * 60 * 1000,
        scope: 'repo',
    });

    const sync = createSync();
    await sync.connect();
    assert.ok(sync.workspace);

    await sync.createWorkspace();
    assert.ok(sync.workspace);
});

test('deleting a committed program removes paths this device never saw', async (t) => {
    const { sync, world } = await connected(t);

    await sync.writeFiles('demo', 'main.py', 'print(1)\n');
    await sync.commit({ project: 'demo', paths: ['main.py'], message: 'Add demo' });
    world.commitElsewhere({ 'work/demo/stray.py': 'print("stray")\n' });

    await sync.deleteProject('demo');
    await sync.pull();
    assert.deepEqual(await sync.readProject('demo'), {});
});

test('the vault keeps only the work namespace', async () => {
    await assert.rejects(() => vault.listProjects('drawings'), /unknown kind/);
});
