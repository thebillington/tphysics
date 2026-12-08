/**
 * Local persistence for the editor: Save, Open, Delete and the one-time import
 * from the old `localStorage` keys.
 *
 * This module deliberately imports no GitHub code. It is mounted before the sync
 * layer and keeps working if that layer fails, so a broken sync module can never
 * cost a student local Save or Load. The GitHub layer upgrades the leave guard
 * and replaces the delete handler afterwards.
 */

import { confirmAction, notify, promptText } from './ui/dialog.js';
import { mountProgramList } from './ui/program-list.js';
import { createPrograms, normalizeName } from './program-storage.js';

/**
 * @typedef {{
 *   getCode: () => string,
 *   setCode: (code: string) => void,
 *   getName: () => string | null,
 *   setName: (name: string | null) => void,
 *   isDirty: () => boolean,
 *   markSaved: (code: string) => void,
 *   showStatus: (text: string, type?: string) => void,
 *   clearConsole: () => void,
 *   stopIfRunning: () => void,
 *   registerActions: (actions: object) => void,
 *   onStateChange: (() => void) | null,
 * }} Host
 */

/**
 * Mount local persistence.
 *
 * @param {Host} host
 * @returns {Promise<{
 *   programs: ReturnType<typeof createPrograms>,
 *   refreshList: () => Promise<void>,
 *   legacy: { report: object | null, retry: () => Promise<void> },
 * }>}
 */
export async function mountLocal(host) {
    const programs = createPrograms();

    const loadOverlay = document.getElementById('load-overlay');
    const closeLoadBtn = document.getElementById('close-load');
    const loadBody = document.getElementById('load-body');
    const legacyHost = document.getElementById('legacy-saves');

    if (!loadOverlay || !loadBody) {
        throw new Error('the Open dialog is missing');
    }

    let report = null;
    try {
        report = await programs.migrate();
    } catch {
        // Migration is best effort; Save and Open still work.
    }

    const list = mountProgramList(loadBody, {
        list: () => programs.list(),
        getCurrent: () => host.getName(),
        onOpen: (name) => openProgram(name),
        // Read the live action at click time: the GitHub layer replaces it.
        onDelete: (name) => host.runAction('deleteProgram', name),
        onCheck: null,
    });

    host.onStateChange = () => {
        list.setCurrent();
    };

    let loadReturnFocus = null;

    function closeLoadOverlay() {
        loadOverlay.classList.add('hidden');
        if (loadReturnFocus && loadReturnFocus.isConnected) {
            loadReturnFocus.focus({ preventScroll: true });
        }
    }

    function openLoadOverlay() {
        loadReturnFocus =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        list.setCurrent();
        void list.refresh();
        renderLegacy();
        loadOverlay.classList.remove('hidden');
        const close = document.getElementById('close-load');
        if (close) {
            close.focus({ preventScroll: true });
        }
    }

    function download(name, code) {
        const blob = new Blob([code], { type: 'text/x-python' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = (name || 'untitled') + '.py';
        link.click();
        URL.revokeObjectURL(url);
    }

    /**
     * Show old `localStorage` saves that could not be imported.
     *
     * Only a failed write (or a vault that could not be opened) is a reason to
     * offer a retry; keys skipped because a vault program already exists are
     * listed separately and never offered as a retry target.
     */
    function renderLegacy() {
        if (!legacyHost) {
            return;
        }
        const saves = programs.legacySaves();
        legacyHost.replaceChildren();
        legacyHost.hidden = saves.length === 0;
        if (saves.length === 0) {
            return;
        }

        const heading = document.createElement('h3');
        heading.className = 'legacy-heading';
        heading.textContent = 'Old saves in this browser';
        legacyHost.append(heading);

        const note = document.createElement('p');
        note.className = 'legacy-note';
        note.textContent =
            report && report.writeFailed
                ? 'These were kept in the old format and could not all be moved yet. ' +
                  'Open one and save it again, or download it before clearing site data.'
                : 'These are also kept in the old format. A program with the same name ' +
                  'above is the copy being used; download one before clearing site data.';
        legacyHost.append(note);

        for (const save of saves) {
            const row = document.createElement('div');
            row.className = 'legacy-row';

            const open = document.createElement('button');
            open.type = 'button';
            open.className = 'legacy-open';
            open.textContent = save.name;
            open.title = 'Open this old save';
            open.addEventListener('click', () => {
                if (typeof save.code !== 'string') {
                    return;
                }
                const slug = normalizeName(save.name);
                host.setCode(save.code);
                host.setName(slug);
                host.markSaved(save.code);
                host.clearConsole();
                closeLoadOverlay();
                host.showStatus('Opened an old save. Save it to move it onto this device.', 'ready');
            });

            const saveButton = document.createElement('button');
            saveButton.type = 'button';
            saveButton.className = 'legacy-download';
            saveButton.textContent = 'Download';
            saveButton.disabled = typeof save.code !== 'string';
            saveButton.addEventListener('click', () => {
                if (typeof save.code === 'string') {
                    download(save.name, save.code);
                }
            });

            row.append(open, saveButton);
            legacyHost.append(row);
        }

        if (report && report.writeFailed) {
            const retry = document.createElement('button');
            retry.type = 'button';
            retry.className = 'legacy-retry';
            retry.textContent = 'Try importing again';
            retry.addEventListener('click', async () => {
                retry.disabled = true;
                try {
                    report = await programs.migrate();
                } finally {
                    retry.disabled = false;
                    renderLegacy();
                    await list.refresh();
                }
            });
            legacyHost.append(retry);
        }
    }

    /**
     * Write the open buffer to this device, prompting for a name if needed.
     *
     * @returns {Promise<boolean>}
     */
    async function saveProgram() {
        const code = host.getCode();
        let name = host.getName();

        if (name === null) {
            const names = new Set((await programs.list()).map((program) => program.name));
            const entered = await promptText({
                title: 'Save your program',
                label: 'Name',
                value: 'my_game',
                confirmLabel: 'Save',
                hint: 'It is stored in lowercase with underscores, so my game (or my-game) becomes my_game. It is also the folder name in GitHub.',
                validate: (value) => {
                    const slug = normalizeName(value);
                    if (slug === null) {
                        return 'Use a name with at least one letter or number.';
                    }
                    if (names.has(slug)) {
                        return 'There is already a program called ' + slug + '.';
                    }
                    return null;
                },
            });
            if (entered === null) {
                return false;
            }
            name = normalizeName(entered);
            if (name === null) {
                host.showStatus('That name has no usable characters', 'error');
                return false;
            }
            host.setName(name);
        }

        try {
            await programs.save(name, code);
        } catch {
            await notify({
                title: 'Could not save this program',
                message:
                    'Could not save this program on this device. Your code is still in the editor ' +
                    '\u2014 Download or Copy it before trying again.',
                variant: 'error',
            });
            return false;
        }

        host.markSaved(code);
        host.showStatus('Saved on this device: ' + name, 'ready');
        await list.refresh();
        return true;
    }

    /**
     * Write the buffer if it has unsaved edits.
     *
     * @returns {Promise<boolean>} False when the vault refused the write.
     */
    async function flush() {
        const name = host.getName();
        if (name === null || !host.isDirty()) {
            return true;
        }
        const code = host.getCode();
        try {
            await programs.save(name, code);
        } catch {
            host.showStatus('Could not save ' + name + ' yet', 'error');
            return false;
        }
        host.markSaved(code);
        await list.refresh();
        return true;
    }

    /**
     * The local leave guard. The GitHub layer wraps this to offer a commit.
     *
     * @returns {Promise<boolean>}
     */
    async function confirmLeave() {
        if (host.getName() === null) {
            if (!host.isDirty()) {
                return true;
            }
            return confirmAction({
                title: 'Discard unsaved changes?',
                message:
                    'This program has changes that have not been saved. Opening another program will discard them.',
                confirmLabel: 'Discard changes',
                danger: true,
            });
        }

        const hadUnsavedEdits = host.isDirty();
        if (!(await flush())) {
            return false;
        }
        if (!hadUnsavedEdits) {
            return true;
        }
        return confirmAction({
            title: 'Leave this program?',
            message:
                'Your latest changes are saved on this device, so nothing is lost. ' +
                'They are not in GitHub yet.',
            confirmLabel: 'Leave',
        });
    }

    /**
     * Open one program into the editor.
     *
     * @param {string} name
     */
    async function openProgram(name) {
        if (name === host.getName()) {
            closeLoadOverlay();
            return;
        }
        const proceed = await host.runAction('confirmLeave');
        if (proceed === false) {
            return;
        }

        const code = await programs.read(name);
        if (code === null) {
            await notify({
                title: 'Could not open that program',
                message:
                    'The editor could not read this program on this device. It has not been changed.',
                variant: 'error',
            });
            return;
        }

        host.stopIfRunning();
        host.setCode(code);
        host.setName(name);
        host.markSaved(code);
        host.clearConsole();
        host.showStatus('Loaded: ' + name, 'ready');
        closeLoadOverlay();
    }

    /**
     * Delete a program locally, with the confirmation the local layer can make.
     *
     * @param {string} name
     */
    async function deleteProgram(name) {
        let committed = false;
        try {
            committed = await programs.committed(name);
        } catch {
            committed = false;
        }

        if (committed) {
            await notify({
                title: 'This program is in GitHub',
                message:
                    'Connect to GitHub to delete a program that was committed. ' +
                    'Nothing has been changed.',
                variant: 'info',
            });
            return;
        }

        const ok = await confirmAction({
            title: 'Delete this program?',
            message:
                '\u201c' + name + '\u201d has never been committed, so it is removed from this device only. ' +
                'This cannot be undone.',
            confirmLabel: 'Delete program',
            danger: true,
        });
        if (!ok) {
            return;
        }

        try {
            await programs.remove(name);
        } catch {
            await notify({
                title: 'Could not delete this program',
                message: 'The editor could not delete this program. Nothing was changed.',
                variant: 'error',
            });
            return;
        }

        if (host.getName() === name) {
            host.setCode('');
            host.setName(null);
            host.markSaved('');
        }
        host.showStatus('Deleted: ' + name, 'ready');
        await list.refresh();
    }

    closeLoadBtn?.addEventListener('click', closeLoadOverlay);
    loadOverlay.addEventListener('click', (event) => {
        if (
            event.target === loadOverlay ||
            (event.target instanceof Element && event.target.classList.contains('overlay-backdrop'))
        ) {
            closeLoadOverlay();
        }
    });
    document.addEventListener('keydown', (event) => {
        if (loadOverlay.classList.contains('hidden')) {
            return;
        }
        if (event.key === 'Escape') {
            closeLoadOverlay();
            return;
        }
        if (event.key !== 'Tab') {
            return;
        }
        const focusables = [
            ...loadOverlay.querySelectorAll(
                'button, a[href], input, textarea, [tabindex]:not([tabindex="-1"])',
            ),
        ].filter((node) => node instanceof HTMLElement && node.offsetParent !== null);
        if (focusables.length === 0) {
            return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    host.registerActions({
        save: () => saveProgram(),
        confirmLeave: () => confirmLeave(),
        openLoad: () => openLoadOverlay(),
        deleteProgram: (name) => deleteProgram(name),
    });

    await list.refresh();
    renderLegacy();

    return {
        programs,
        list,
        refreshList: () => list.refresh(),
        flush: () => flush(),
        confirmLeave: () => confirmLeave(),
        deleteProgram: (name) => deleteProgram(name),
        legacy: {
            report: report,
            retry: async () => {
                report = await programs.migrate();
                renderLegacy();
                await list.refresh();
            },
        },
    };
}
