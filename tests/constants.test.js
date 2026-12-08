import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { REPO_NAME } from '../web/js/sync.js';
import { MAIN_FILE, LEGACY_PREFIX } from '../web/js/program-storage.js';

test('the repository, marker and file names are the tphysics ones', async () => {
    assert.equal(REPO_NAME, 'tphysics-workspace');
    assert.equal(MAIN_FILE, 'main.py');
    assert.equal(LEGACY_PREFIX, 'tphysics_file_');

    const sync = await readFile('web/js/sync.js', 'utf8');
    assert.match(sync, /WORKSPACE_MARKER = 'tphysics\.json'/);
    assert.match(sync, /KIND_ROOTS = \{ work: 'work' \}/);

    const fs = await readFile('web/js/vault/fs.js', 'utf8');
    assert.match(fs, /KIND_DIRS = \{ work: '' \}/);
    assert.match(fs, /DB_NAME = 'tphysics'/);

    const tokens = await readFile('web/js/vault/tokens.js', 'utf8');
    assert.match(tokens, /DB_NAME = 'tphysics'/);
});
