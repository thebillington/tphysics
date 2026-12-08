/**
 * Programs in the local vault.
 *
 * This is the editor's whole storage surface, and it deliberately knows nothing
 * about GitHub. A program is a vault project holding one file, `main.py`; local
 * Save, Load, Delete and the one-time import from the old `localStorage` keys all
 * go through here. The GitHub layer adds commit/discard on top and never owns
 * local persistence.
 *
 * Nothing in this module touches the network.
 */

import * as vault from './vault/fs.js';
import { importLegacyProjects, listLegacyProjects, readLegacyProject } from './vault/legacy.js';
import { normalizeProjectName } from './vault/paths.js';

/** Every program holds exactly this one file. */
export const MAIN_FILE = 'main.py';

/** The old per-program localStorage prefix. This is its single owner. */
export const LEGACY_PREFIX = 'tphysics_file_';

/** Set once the import has run cleanly enough not to need another attempt. */
export const MIGRATION_FLAG = 'tphysics_migrated_v1';

/**
 * A stored project name, validated without rewriting it.
 *
 * @param {unknown} name
 * @returns {string | null}
 */
function storedName(name) {
    if (typeof name !== 'string' || name === '' || name === '.' || name === '..') {
        return null;
    }
    if (name.includes('/') || name.includes('\\') || /[\u0000-\u001f]/.test(name)) {
        return null;
    }
    return name;
}

/**
 * The local program service.
 */
export function createPrograms() {
    /**
     * Programs on this device, newest first.
     *
     * @returns {Promise<Array<{ name: string, updatedAt: number }>>}
     */
    async function list() {
        try {
            const projects = await vault.listProjects('work');
            if (!Array.isArray(projects)) {
                return [];
            }
            return projects
                .filter((project) => project && typeof project.name === 'string')
                .map((project) => ({
                    name: project.name,
                    updatedAt: Number.isFinite(project.updatedAt) ? project.updatedAt : 0,
                }));
        } catch {
            return [];
        }
    }

    /**
     * Read one program's code, or null when there is nothing to open.
     *
     * @param {string} name
     * @returns {Promise<string | null>}
     */
    async function read(name) {
        const project = storedName(name);
        if (project === null) {
            return null;
        }
        try {
            const files = await vault.readProject(project, { kind: 'work' });
            return files && typeof files[MAIN_FILE] === 'string' ? files[MAIN_FILE] : null;
        } catch {
            return null;
        }
    }

    /**
     * Write the open buffer to the vault. Local only: no network.
     *
     * @param {string} name
     * @param {string} code
     * @returns {Promise<void>}
     */
    async function save(name, code) {
        const project = storedName(name);
        if (project === null) {
            throw new TypeError('program-storage: invalid program name');
        }
        await vault.writeFile(project, MAIN_FILE, code, { kind: 'work' });
    }

    /**
     * Remove a program locally.
     *
     * A committed program is refused here: deleting its local copy and snapshot
     * would let the next successful pull write it back from GitHub. The GitHub
     * layer replaces this handler when it is available.
     *
     * @param {string} name
     * @returns {Promise<void>}
     */
    async function remove(name) {
        const project = storedName(name);
        if (project === null) {
            return;
        }
        if (await committed(project)) {
            const error = new Error(
                'Connect to GitHub to delete a program that was committed.',
            );
            error.kind = 'auth';
            throw error;
        }
        await vault.deleteProject(project, { kind: 'work' });
    }

    /**
     * Whether this program has a commit snapshot with at least one file.
     *
     * A snapshot recording a completed remote deletion has no files and is not
     * "committed" for the purpose of refusing a local delete.
     *
     * @param {string} name
     * @returns {Promise<boolean>}
     */
    async function committed(name) {
        const project = storedName(name);
        if (project === null) {
            return false;
        }
        try {
            const snapshot = await vault.readCommitSnapshot(project, { kind: 'work' });
            return Boolean(
                snapshot &&
                    snapshot.files &&
                    typeof snapshot.files === 'object' &&
                    Object.keys(snapshot.files).length > 0,
            );
        } catch {
            return false;
        }
    }

    /**
     * Old saves that still live in `localStorage`.
     *
     * @returns {Array<{ name: string, code: string | null }>}
     */
    function legacySaves() {
        let names = [];
        try {
            names = listLegacyProjects(localStorage, LEGACY_PREFIX);
        } catch {
            return [];
        }
        return names.map((name) => ({
            name,
            code: readLegacyProject(localStorage, name, LEGACY_PREFIX),
        }));
    }

    /**
     * Copy the old `localStorage` saves into the vault, once.
     *
     * The flag is set only when no write failed. A storage error leaves it unset
     * so the next load retries; existing slugs are skipped, so a retry is safe.
     *
     * @returns {Promise<{ imported: string[], skipped: string[], failed: Array<{ name: string, reason: string }>, writeFailed: boolean }>}
     */
    async function migrate() {
        const result = {
            imported: [],
            skipped: [],
            failed: [],
            writeFailed: false,
        };

        let alreadyDone = false;
        try {
            alreadyDone = localStorage.getItem(MIGRATION_FLAG) === 'done';
        } catch {
            // Storage blocked: nothing to migrate and nowhere to record it.
            return result;
        }
        if (alreadyDone) {
            return result;
        }

        let report;
        try {
            report = await importLegacyProjects({
                storage: localStorage,
                writeFile: (name, path, text) => vault.writeFile(name, path, text, { kind: 'work' }),
                listProjects: () => vault.listProjects('work'),
                legacyPrefix: LEGACY_PREFIX,
            });
        } catch {
            return result;
        }

        result.imported = report.imported;
        result.skipped = report.skipped;
        result.failed = report.failed;
        result.writeFailed = report.failed.some(
            (entry) =>
                typeof entry.reason === 'string' &&
                (entry.reason.startsWith('write failed') ||
                    entry.reason.startsWith('vault listing failed')),
        );

        if (!result.writeFailed) {
            try {
                localStorage.setItem(MIGRATION_FLAG, 'done');
            } catch {
                // Without the flag the pass runs again next load; identical keys
                // are skipped, so that is harmless.
            }
        }

        return result;
    }

    return { list, read, save, remove, committed, legacySaves, migrate };
}

/**
 * Normalise a name typed into the Save prompt.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeName(raw) {
    if (typeof raw !== 'string') {
        return null;
    }
    try {
        return normalizeProjectName(raw);
    } catch {
        return null;
    }
}
