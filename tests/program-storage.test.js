/**
 * Local persistence without the GitHub layer.
 *
 * The editor must be able to save, open, list and delete a program while
 * `sync.js` is not loaded at all. These tests import only the vault and the
 * local program service.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { install as installIdb } from './fake/idb.js';
import * as vault from '../web/js/vault/fs.js';
import { createPrograms, LEGACY_PREFIX, MAIN_FILE } from '../web/js/program-storage.js';

const idb = installIdb();

function fakeStorage(initial = {}) {
    const map = new Map(Object.entries(initial));
    return {
        getItem: (key) => (map.has(key) ? map.get(key) : null),
        setItem: (key, value) => map.set(key, String(value)),
        removeItem: (key) => map.delete(key),
        key: (index) => [...map.keys()][index] ?? null,
        get length() {
            return map.size;
        },
        has: (key) => map.has(key),
    };
}

test('a program saves, lists and reads with no sync layer', async () => {
    idb.reset();
    const programs = createPrograms();

    await programs.save('my_game', 'print(1)\n');

    assert.deepEqual(
        (await programs.list()).map((entry) => entry.name),
        ['my_game'],
    );
    assert.equal(await programs.read('my_game'), 'print(1)\n');
    assert.equal(MAIN_FILE, 'main.py');
});

test('removing a never-committed program deletes it locally', async () => {
    idb.reset();
    const programs = createPrograms();
    await programs.save('scratch', 'print(1)\n');

    await programs.remove('scratch');
    assert.equal(await programs.read('scratch'), null);
});

test('removing a committed program is refused without the GitHub layer', async () => {
    idb.reset();
    const programs = createPrograms();
    await programs.save('kept', 'print(1)\n');
    await vault.writeCommitSnapshot('kept', {
        sha: 'abc',
        files: { 'main.py': { hash: 'h', content: 'print(1)\n' } },
    });

    await assert.rejects(() => programs.remove('kept'), /Connect to GitHub/);
    assert.equal(await programs.read('kept'), 'print(1)\n');
});

test('an empty snapshot does not count as committed', async () => {
    idb.reset();
    const programs = createPrograms();
    await programs.save('blank', 'print(1)\n');
    await vault.writeCommitSnapshot('blank', { sha: 'abc', files: {} });

    assert.equal(await programs.committed('blank'), false);
});

test('legacy saves are imported once and vanish from the old list', async () => {
    idb.reset();
    globalThis.localStorage = fakeStorage({
        [`${LEGACY_PREFIX}old_game`]: 'print("old")\n',
        'unrelated': 'keep me',
    });

    const programs = createPrograms();
    const report = await programs.migrate();

    assert.deepEqual(report.imported, ['old_game']);
    assert.equal(report.writeFailed, false);
    assert.equal(await programs.read('old_game'), 'print("old")\n');
    assert.equal(globalThis.localStorage.has(`${LEGACY_PREFIX}old_game`), false);
    assert.equal(globalThis.localStorage.has('unrelated'), true);
    assert.equal(globalThis.localStorage.getItem('tphysics_migrated_v1'), 'done');

    const second = await programs.migrate();
    assert.deepEqual(second.imported, []);
});

test('an existing vault program is skipped and its old key retained', async () => {
    idb.reset();
    globalThis.localStorage = fakeStorage({
        [`${LEGACY_PREFIX}the_same`]: 'print("legacy")\n',
    });
    const programs = createPrograms();
    await programs.save('the_same', 'print("vault")\n');

    const report = await programs.migrate();
    assert.deepEqual(report.skipped, ['the_same']);
    assert.equal(globalThis.localStorage.has(`${LEGACY_PREFIX}the_same`), true);
    assert.equal(await programs.read('the_same'), 'print("vault")\n');
});

test('an unusable legacy name is kept and reported', async () => {
    idb.reset();
    globalThis.localStorage = fakeStorage({
        [`${LEGACY_PREFIX}!!!`]: 'print(1)\n',
    });
    const programs = createPrograms();

    const report = await programs.migrate();
    assert.equal(report.failed.some((entry) => entry.reason === 'unusable name'), true);
    assert.equal(globalThis.localStorage.has(`${LEGACY_PREFIX}!!!`), true);
});
