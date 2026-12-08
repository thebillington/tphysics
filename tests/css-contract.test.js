import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const FILES = ['web/css/program-list.css', 'web/css/commit.css', 'web/css/sync.css', 'web/css/conflict.css'];

test('the program list rules survived the port', async () => {
    const css = await readFile('web/css/program-list.css', 'utf8');
    for (const name of [
        '.programs-list',
        '.programs-items',
        '.program-item',
        '.program-open',
        '.program-name',
        '.program-when',
        '.program-delete',
        '.programs-empty',
        '.programs-empty-text',
        '.programs-empty-hint',
        '.programs-notice',
        '.programs-check',
        '.legacy-saves',
    ]) {
        assert.ok(css.includes(name + ' '), `${name} has no rule`);
    }
});

test('each stylesheet starts with a real selector, not a stray declaration', async () => {
    for (const file of FILES) {
        const css = (await readFile(file, 'utf8')).trimStart();
        assert.doesNotMatch(css, /^[a-z-]+\s*:/, `${file} begins with a declaration`);
    }
});
