/**
 * The GitHub layer, mounted on top of working local persistence.
 *
 * It creates the Sync service, mounts the connection and commit dialogs, adds
 * the commit/discard controls, and owns the background catch-up. `boot-local.js`
 * has already made Save and Open work, so a failure in this file costs only
 * GitHub features, never the student's local work.
 */

import { createSync } from './sync.js';
import { commitBadge } from './commit-badge.js';
import { discardCopy } from './discard-copy.js';
import { confirmAction, notify } from './ui/dialog.js';
import { mountCommit } from './ui/commit.js';
import { mountConnect } from './ui/connect.js';
import { mountStatus } from './ui/status.js';
import { shouldPull } from './pull-trigger.js';

/**
 * @param {object} host
 * @param {object} local The object returned by boot-local's mountLocal.
 */
export async function mountSync(host, local) {
    const sync = createSync();

    const statusEl = document.getElementById('sync-status');
    const noticeEl = document.getElementById('sync-notice');
    const connectPanel = document.getElementById('connect-panel');
    const commitRoot = document.getElementById('commit-root');
    const syncOverlay = document.getElementById('sync-overlay');
    const closeSyncBtn = document.getElementById('close-sync');
    const pullNote = document.getElementById('sync-pull-note');

    const saveBtn = document.getElementById('save-btn');
    const saveCount = document.getElementById('save-count');
    const commitBtn = document.getElementById('commit-btn');
    const commitCount = document.getElementById('commit-count');
    const discardBtn = document.getElementById('discard-btn');

    if (
        !statusEl ||
        !connectPanel ||
        !commitRoot ||
        !syncOverlay ||
        !saveBtn ||
        !commitBtn ||
        !discardBtn
    ) {
        throw new Error('the GitHub controls are missing from the page');
    }

    let uncommittedNow = false;
    let commitStateToken = 0;
    let conflictedNames = new Set();

    /* ---- Badge -------------------------------------------------------- */

    function signedIn() {
        return (
            Boolean(sync.workspace) &&
            (sync.status === 'connected' || sync.status === 'offline')
        );
    }

    function paintCommitState(count) {
        const safe = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
        uncommittedNow = safe > 0;
        host.setUncommitted(safe > 0 && Boolean(sync.workspace));

        const badge = commitBadge({
            signedIn: signedIn(),
            project: host.getName(),
            count: safe,
        });

        host.setIndicatorNote(signedIn() && safe === 0 ? 'in GitHub' : 'not in GitHub yet');

        saveBtn.classList.toggle('has-uncommitted', badge.visible);
        saveBtn.classList.toggle('has-count', badge.visible);
        if (saveCount) {
            saveCount.hidden = !badge.visible;
            saveCount.textContent = badge.visible ? String(badge.count) : '';
        }

        const base = 'Save on this device (Ctrl+S)';
        const label =
            safe === 0
                ? base
                : base + ': ' + safe + (safe === 1 ? ' file' : ' files') + ' not in GitHub yet';
        saveBtn.title = label;
        saveBtn.setAttribute('aria-label', label);

        commitBtn.hidden = !badge.visible;
        discardBtn.hidden = !badge.visible;
        if (badge.visible) {
            const needsDecision =
                host.getName() !== null && conflictedNames.has(host.getName());
            const title = needsDecision
                ? 'Commit \u2014 this program changed in two places; decide which copy to keep'
                : badge.title;
            commitBtn.title = title;
            commitBtn.setAttribute('aria-label', needsDecision ? 'Commit \u2014 needs a decision' : badge.label);
            if (commitCount) {
                commitCount.textContent = String(badge.count);
            }
        }
    }

    async function refreshCommitState() {
        const token = ++commitStateToken;
        const name = host.getName();
        if (name === null) {
            paintCommitState(0);
            return;
        }
        let report = { count: 0 };
        try {
            report = await sync.dirty(name, 'work');
        } catch {
            report = { count: 0 };
        }
        if (token !== commitStateToken || host.getName() !== name) {
            return;
        }
        paintCommitState(report.count);
    }

    // The local layer already owns onStateChange; chain rather than replace.
    const localStateChange = host.onStateChange;
    host.onStateChange = () => {
        if (typeof localStateChange === 'function') {
            localStateChange();
        }
        if (local.list && typeof local.list.setCurrent === 'function') {
            local.list.setCurrent();
        }
        void refreshCommitState();
    };

    /* ---- Notices ------------------------------------------------------ */

    function setNotice(text, tone = '') {
        if (!noticeEl) {
            return;
        }
        noticeEl.textContent = text;
        noticeEl.className = 'sync-notice' + (tone ? ' sync-notice-' + tone : '');
        noticeEl.hidden = text === '';
    }

    function setPullNote(text, tone = '') {
        if (!pullNote) {
            return;
        }
        pullNote.textContent = text;
        pullNote.className = 'sync-pull-note' + (tone ? ' sync-pull-note-' + tone : '');
        pullNote.hidden = text === '';
    }

    function showConflictNotice() {
        local.list?.setConflicted([...conflictedNames]);
        if (conflictedNames.size === 0) {
            setNotice('');
            local.list?.setNotice('');
            return;
        }
        const message =
            conflictedNames.size +
            (conflictedNames.size === 1 ? ' program needs' : ' programs need') +
            ' a decision. Open it and commit to choose which copy to keep.';
        setNotice(message, 'error');
        local.list?.setNotice(message);
    }

    /* ---- Pull --------------------------------------------------------- */

    let lastStatus = sync.status;
    let lastWorkspaceKey = '';
    let pulledFor = null;
    let pulling = false;

    function workspaceKey() {
        const workspace = sync.workspace;
        if (!workspace || typeof workspace.owner !== 'string' || typeof workspace.repo !== 'string') {
            return '';
        }
        return workspace.owner + '/' + workspace.repo;
    }

    /**
     * @param {boolean} manual
     * @param {string} [key]
     */
    async function catchUp(manual, key = workspaceKey()) {
        if (pulling || key === '') {
            return;
        }
        if (!manual && pulledFor === key) {
            return;
        }

        pulling = true;
        local.list?.setBusy('Checking GitHub\u2026');
        setNotice('Checking GitHub\u2026');

        try {
            const report = await sync.pull({ quiet: true });
            pulledFor = key;
            const applied = report && Number.isFinite(report.applied) ? report.applied : 0;
            const conflicts = report && Array.isArray(report.conflicts) ? report.conflicts : [];
            conflictedNames = new Set(
                conflicts
                    .map((conflict) => (conflict && typeof conflict.project === 'string' ? conflict.project : ''))
                    .filter(Boolean),
            );
            local.list?.setConflicted([...conflictedNames]);

            if (applied > 0) {
                await local.refreshList();
            }

            if (conflicts.length > 0) {
                const message =
                    conflictedNames.size +
                    (conflictedNames.size === 1 ? ' program needs' : ' programs need') +
                    ' a decision. Open it and commit to choose which copy to keep.';
                setNotice(message, 'error');
                local.list?.setNotice(message);
                setPullNote(message, 'warn');
            } else if (applied > 0) {
                const message =
                    applied + (applied === 1 ? ' file updated' : ' files updated') + ' from GitHub.';
                setNotice(message);
                local.list?.setNotice(message);
                setPullNote(message, 'ok');
            } else {
                setNotice('');
                local.list?.setNotice('');
                setPullNote('');
            }
            await refreshCommitState();
        } catch {
            if (!manual) {
                pulledFor = null;
            }
            const message =
                'Could not check GitHub just now. Your programs are safe on this device.';
            setNotice("Couldn't check GitHub \u2014 try Check GitHub", 'error');
            local.list?.setNotice(message);
            setPullNote(message, 'warn');
        } finally {
            pulling = false;
            local.list?.setBusy('');
        }
    }

    function onStatusChange() {
        const status = sync.status;
        const key = workspaceKey();

        if (key === '') {
            pulledFor = null;
        }

        const entered = shouldPull({
            status,
            previousStatus: lastStatus,
            workspaceKey: key,
            previousWorkspaceKey: lastWorkspaceKey,
            pulledFor,
        });

        lastStatus = status;
        lastWorkspaceKey = key;

        if (status === 'signed-out') {
            setNotice('');
        }

        void refreshCommitState();
        local.list?.setCurrent();

        if (entered) {
            void catchUp(false, key);
        }
    }

    sync.onStatus(onStatusChange);

    /* ---- Save / commit / discard / leave ------------------------------ */

    async function saveBeforeAction() {
        const ok = await host.runAction('save');
        return ok !== false;
    }

    async function commitProgram() {
        const name = host.getName();
        if (name === null) {
            return;
        }
        if (!(await saveBeforeAction())) {
            host.showStatus('That could not be saved, so nothing was sent to GitHub', 'error');
            return;
        }
        host.stopIfRunning();
        await commitDialog.open(name);
        await refreshCommitState();
    }

    async function discardProgram() {
        const name = host.getName();
        if (name === null) {
            return;
        }
        if (!(await saveBeforeAction())) {
            return;
        }
        host.stopIfRunning();

        let preview = null;
        try {
            preview = await sync.previewCommit(name, 'work');
        } catch {
            preview = null;
        }
        if (preview === null) {
            host.showStatus('Could not work out what would be discarded', 'error');
            return;
        }

        const conflicts = Array.isArray(preview.conflicts)
            ? preview.conflicts.map((entry) => entry.path)
            : [];
        const copy = discardCopy({
            paths: Array.isArray(preview.paths) ? preview.paths : [],
            conflicts,
            subject: name,
            noun: 'program',
        });
        const paths = copy.paths;

        if (paths.length === 0) {
            await notify({
                title: 'Nothing to discard',
                message:
                    conflicts.length > 0
                        ? 'The other copy is in GitHub and was changed there too. Open Commit and decide which copy to keep.'
                        : 'This program already matches GitHub.',
                variant: 'info',
            });
            return;
        }

        let message = copy.message;
        if (preview.unverified) {
            message = message
                .replace(/the version in GitHub/g, 'the last commit saved on this device')
                .replace(/not in GitHub/g, 'not in the last commit saved on this device');
            message += ' GitHub was not checked.';
        }
        const ok = await confirmAction({
            title: copy.title,
            message,
            confirmLabel: 'Discard',
            danger: true,
        });
        if (!ok) {
            return;
        }

        let result;
        try {
            result = await sync.discard(name, { paths, kind: 'work' });
        } catch {
            host.showStatus('Could not discard those changes', 'error');
            return;
        }

        if (host.getName() === name) {
            const code = await local.programs.read(name);
            if (typeof code === 'string') {
                host.setCode(code);
                host.markSaved(code);
            } else if (Array.isArray(result.removed) && result.removed.length > 0) {
                host.setCode('');
                host.setName(null);
                host.markSaved('');
            }
        }

        if (!Array.isArray(result.conflicts) || result.conflicts.length === 0) {
            conflictedNames.delete(name);
        }
        showConflictNotice();
        await refreshCommitState();
        await local.refreshList();
        const count = result.restored.length + result.removed.length;
        host.showStatus(
            'Discarded ' + count + (count === 1 ? ' change' : ' changes') + '.',
            'ready',
        );
    }

    async function confirmLeave() {
        const name = host.getName();
        if (name === null) {
            return local.confirmLeave();
        }

        const hadUnsavedEdits = host.isDirty();
        if (!(await local.flush())) {
            return false;
        }

        if (!sync.workspace) {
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

        let uncommitted = uncommittedNow;
        try {
            uncommitted = await sync.hasUncommitted(name);
        } catch {
            // Fall back to what the toolbar last showed.
        }
        if (!uncommitted) {
            return true;
        }

        const outcome = await commitDialog.open(name, { leaving: true });
        return outcome !== 'cancelled';
    }

    /* ---- Delete ------------------------------------------------------- */

    async function deleteProgram(name) {
        const committed = await local.programs.committed(name);
        if (!committed) {
            return local.deleteProgram(name);
        }

        if (!signedIn()) {
            await notify({
                title: 'This program is in GitHub',
                message:
                    'Connect to GitHub to delete a program that was committed. Nothing has been changed.',
                variant: 'info',
            });
            return;
        }

        const ok = await confirmAction({
            title: 'Delete this program?',
            message:
                'Any changes you have not committed will be lost. \u201c' +
                name +
                '\u201d is also deleted from GitHub. This cannot be undone.',
            confirmLabel: 'Delete program',
            danger: true,
        });
        if (!ok) {
            return;
        }

        try {
            await sync.deleteProject(name, 'work');
        } catch (failure) {
            await notify({
                title: 'Could not delete this program',
                message:
                    (failure && typeof failure.message === 'string' && failure.message) ||
                    'GitHub did not accept the deletion, so the program was kept. Nothing was changed.',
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
        await local.refreshList();
        await refreshCommitState();
    }

    async function checkGitHub() {
        if (!sync.workspace && !sync.identity) {
            setNotice('Connect GitHub before checking for programs.', 'error');
            return;
        }
        if (pulling) {
            setNotice('Already checking GitHub\u2026');
            return;
        }
        if (sync.status === 'offline' || sync.status === 'error') {
            try {
                await sync.connect();
            } catch {
                // The check below reports the failure.
            }
        }
        await catchUp(true);
    }

    /* ---- Dialogs ------------------------------------------------------ */

    const commitDialog = mountCommit(commitRoot, sync, {
        onCommitted: (result) => {
            const count = Array.isArray(result.paths) ? result.paths.length : 1;
            host.showStatus(
                'Committed ' + count + (count === 1 ? ' file' : ' files') + ' to GitHub',
                'ready',
            );
            if (result.project) {
                conflictedNames.delete(result.project);
                showConflictNotice();
            }
            void refreshCommitState();
        },
        onClose: () => {
            void refreshCommitState();
        },
    });

    mountConnect(connectPanel, sync);
    mountStatus(statusEl, sync);
    local.list?.setCheck(() => checkGitHub());

    host.registerActions({
        commit: () => commitProgram(),
        discard: () => discardProgram(),
        confirmLeave: () => confirmLeave(),
        deleteProgram: (name) => deleteProgram(name),
        checkGitHub: () => checkGitHub(),
    });

    commitBtn.addEventListener('click', () => {
        void commitProgram();
    });
    discardBtn.addEventListener('click', () => {
        void discardProgram();
    });

    /* ---- GitHub dialog shell ------------------------------------------ */

    let syncReturnFocus = null;

    function openSyncOverlay() {
        syncReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        syncOverlay.classList.remove('hidden');
        closeSyncBtn?.focus({ preventScroll: true });
    }

    function closeSyncOverlay() {
        syncOverlay.classList.add('hidden');
        if (syncReturnFocus && syncReturnFocus.isConnected) {
            syncReturnFocus.focus({ preventScroll: true });
        }
    }

    document.addEventListener('tphysics:open-sync', openSyncOverlay);
    closeSyncBtn?.addEventListener('click', closeSyncOverlay);
    syncOverlay.addEventListener('click', (event) => {
        if (
            event.target === syncOverlay ||
            (event.target instanceof Element && event.target.classList.contains('overlay-backdrop'))
        ) {
            closeSyncOverlay();
        }
    });
    document.addEventListener('keydown', (event) => {
        if (syncOverlay.classList.contains('hidden')) {
            return;
        }
        if (event.key === 'Escape') {
            closeSyncOverlay();
            return;
        }
        if (event.key !== 'Tab') {
            return;
        }
        const focusables = [
            ...syncOverlay.querySelectorAll(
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

    /* ---- Start -------------------------------------------------------- */

    paintCommitState(0);
    try {
        await sync.connect();
    } catch {
        // The connection control explains what happened; the editor keeps going.
    }
    await refreshCommitState();
}
