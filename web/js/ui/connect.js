/**
 * The "In your GitHub repository" half of the Your work dialog.
 *
 * The views are: not connected, asking for a code, showing the code, waiting to
 * be approved, needing a repository, connected, and an error. Nothing here knows
 * about GitHub internals: it calls the `Sync` object and renders what comes back.
 *
 * Every piece of remote data (the user code, the login, the repository name) is
 * written with `textContent`, never `innerHTML`.
 */

const VERIFICATION_FALLBACK = 'https://github.com/login/device';

/**
 * Subscribe to sync status changes when the implementation offers it.
 *
 * @param {object | null | undefined} sync
 * @param {() => void} listener
 * @returns {() => void}
 */
function subscribe(sync, listener) {
    if (!sync || typeof sync.onStatus !== 'function') {
        return () => {};
    }

    try {
        const off = sync.onStatus(listener);
        if (typeof off === 'function') {
            return off;
        }
        if (off && typeof off.unsubscribe === 'function') {
            return () => off.unsubscribe();
        }
    } catch {
        // The panel still works from `update()`.
    }

    return () => {};
}

/**
 * @param {string} tag
 * @param {string} [className]
 * @param {string} [text]
 * @returns {HTMLElement}
 */
function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text !== undefined) {
        node.textContent = text;
    }
    return node;
}

/**
 * A real button, so it is reachable and operable by keyboard.
 *
 * @param {string} label
 * @param {'primary' | 'quiet' | 'danger'} variant
 * @param {() => void} onClick
 * @param {{ disabled?: boolean }} [options]
 * @returns {HTMLButtonElement}
 */
function button(label, variant, onClick, { disabled = false } = {}) {
    const node = el('button', `sync-btn sync-btn-${variant}`, label);
    node.type = 'button';
    node.disabled = Boolean(disabled);
    node.addEventListener('click', onClick);
    return node;
}

/**
 * Normalise GitHub's code to ABCD-EFGH for display.
 *
 * @param {unknown} value
 * @returns {string}
 */
function formatUserCode(value) {
    const clean = String(value ?? '')
        .replace(/[^A-Za-z0-9]/g, '')
        .toUpperCase()
        .slice(0, 8);

    if (clean.length <= 4) {
        return clean;
    }
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
}

/**
 * Only follow an https github.com link; otherwise fall back to the known page.
 *
 * @param {unknown} value
 * @returns {string}
 */
function verificationHref(value) {
    try {
        const url = new URL(String(value ?? ''), VERIFICATION_FALLBACK);
        if (url.protocol === 'https:' && /(^|\.)github\.com$/i.test(url.hostname)) {
            return url.href;
        }
    } catch {
        // Fall through to the fixed address.
    }
    return VERIFICATION_FALLBACK;
}

/**
 * @param {number} seconds
 * @returns {string} `m:ss`
 */
function clock(seconds) {
    const total = Math.max(0, Math.floor(seconds));
    const minutes = Math.floor(total / 60);
    const rest = total % 60;
    return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/**
 * Turn any thrown value into an Error without leaking a stack trace into the DOM.
 *
 * @param {unknown} value
 * @returns {Error}
 */
function toError(value) {
    if (value instanceof Error) {
        return value;
    }
    if (value && typeof value === 'object' && typeof value.message === 'string') {
        const error = new Error(value.message);
        if (typeof value.kind === 'string') {
            error.kind = value.kind;
        }
        if (typeof value.code === 'string') {
            error.code = value.code;
        }
        return error;
    }
    return new Error('Unknown error');
}

/**
 * Mount the sign-in panel.
 *
 * @param {HTMLElement} element Container supplied by the caller.
 * @param {object} sync The `Sync` object from `js/sync.js`.
 * @returns {{ update: () => void, destroy: () => void }}
 */
export function mountConnect(element, sync) {
    if (!element) {
        throw new TypeError('mountConnect needs a container element.');
    }

    const root = document.createElement('div');
    root.className = 'sync-panel';
    root.tabIndex = -1;
    element.replaceChildren(root);

    let destroyed = false;
    let busy = false;
    /** @type {null | { userCode: string, verificationUri: string, expiresIn: number }} */
    let code = null;
    /** @type {number | null} */
    let remaining = null;
    /** @type {Error | null} */
    let localError = null;
    /** @type {'signin' | 'connect' | 'workspace' | null} */
    let errorSource = null;
    let awaitingWorkspace = false;
    let idleOverride = false;
    /** @type {AbortController | null} */
    let controller = null;
    /** @type {HTMLElement | null} */
    let countdown = null;
    let lastView = '';

    /**
     * Which of the six views should be on screen.
     *
     * @returns {string}
     */
    function currentView() {
        if (localError) {
            return 'error';
        }
        if (busy && !code) {
            // Between pressing a button and the answer arriving, show one calm
            // state rather than whatever the last status happened to be.
            return 'working';
        }
        if (code) {
            return 'waiting';
        }
        if (idleOverride) {
            return 'idle';
        }
        if (awaitingWorkspace) {
            return 'workspace';
        }

        const status = typeof sync?.status === 'string' ? sync.status : 'signed-out';
        const signedIn = Boolean(sync?.identity);

        if (status === 'connected' || (status === 'offline' && signedIn)) {
            return sync?.workspace ? 'connected' : 'workspace';
        }
        if (status === 'connecting') {
            return 'connecting';
        }
        if (status === 'error') {
            return 'error';
        }
        return 'idle';
    }

    /**
     * @returns {string}
     */
    function countdownText() {
        if (remaining === null) {
            return 'Code expires in 15:00';
        }
        return `Code expires in ${clock(remaining)}`;
    }

    /**
     * @param {number} seconds
     */
    function setRemaining(seconds) {
        remaining = seconds;
        if (countdown && countdown.isConnected) {
            countdown.textContent = countdownText();
        }
    }

    /** @type {ReturnType<typeof setInterval> | null} */
    let countdownTimer = null;

    /**
     * Run the countdown from a local timer.
     *
     * It must not depend on the polling loop: that only ticks while it is waiting
     * between requests, so a slow request froze the clock and the student saw a
     * code apparently never expiring.
     *
     * @param {number} seconds
     */
    function startCountdown(seconds) {
        stopCountdown();
        setRemaining(seconds);
        countdownTimer = setInterval(() => {
            setRemaining(Math.max(0, remaining === null ? 0 : remaining - 1));
            if (remaining === 0) {
                stopCountdown();
            }
        }, 1000);
    }

    function stopCountdown() {
        if (countdownTimer !== null) {
            clearInterval(countdownTimer);
            countdownTimer = null;
        }
    }

    /**
     * Update just the countdown, so ticks never move focus or re-create buttons.
     *
     * @param {{ elapsed?: number, remaining?: number }} [tick]
     */
    function onTick(tick) {
        if (destroyed) {
            return;
        }
        // The local timer is authoritative. Trust the server only when it disagrees
        // by several seconds, which means the clock drifted.
        const left = Number(tick?.remaining);
        if (Number.isFinite(left)) {
            const rounded = Math.max(0, Math.round(left));
            if (remaining === null || Math.abs(rounded - remaining) > 3) {
                remaining = rounded;
            }
        }
    }

    /**
     * Clear the local flow state before a new attempt.
     */
    function resetFlow() {
        stopCountdown();
        code = null;
        remaining = null;
        localError = null;
        errorSource = null;
        awaitingWorkspace = false;
        idleOverride = false;
    }

    async function startSignIn() {
        if (busy || destroyed) {
            return;
        }
        if (typeof sync?.beginSignIn !== 'function') {
            localError = new Error('Sign-in is not available.');
            errorSource = 'signin';
            render();
            return;
        }

        busy = true;
        resetFlow();
        controller = new AbortController();
        render();

        try {
            await sync.beginSignIn({
                onCode(payload) {
                    if (destroyed) {
                        return;
                    }
                    const expiresIn = Number(payload?.expiresIn);
                    code = {
                        userCode: formatUserCode(payload?.userCode),
                        verificationUri: verificationHref(payload?.verificationUri),
                        expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 900,
                    };
                    idleOverride = false;
                    startCountdown(code.expiresIn);
                    render();
                },
                onTick,
                signal: controller.signal,
            });

            if (destroyed) {
                return;
            }
            code = null;
            remaining = null;
            if (!sync?.workspace) {
                awaitingWorkspace = true;
            }
        } catch (error) {
            if (destroyed) {
                return;
            }
            if (error && error.name === 'AbortError') {
                idleOverride = true;
            } else {
                localError = toError(error);
                errorSource = 'signin';
                code = null;
                remaining = null;
            }
        } finally {
            busy = false;
            controller = null;
            if (!destroyed) {
                code = null;
                remaining = null;
                render();
            }
        }
    }

    function cancelSignIn() {
        stopCountdown();
        idleOverride = true;
        code = null;
        remaining = null;
        const active = controller;
        controller = null;
        if (typeof sync?.cancelSignIn === 'function') {
            try {
                sync.cancelSignIn();
            } catch {
                // The view has already returned to the welcome state.
            }
        }
        if (active) {
            active.abort();
        }
        render();
    }

    async function createWorkspace() {
        if (busy || destroyed) {
            return;
        }
        if (typeof sync?.createWorkspace !== 'function') {
            localError = new Error('Creating a workspace is not available.');
            errorSource = 'workspace';
            render();
            return;
        }

        busy = true;
        localError = null;
        errorSource = null;
        idleOverride = false;
        awaitingWorkspace = true;
        render();

        try {
            await sync.createWorkspace();
            awaitingWorkspace = !sync?.workspace;
        } catch (error) {
            if (destroyed) {
                return;
            }
            localError = toError(error);
            errorSource = 'workspace';
        } finally {
            busy = false;
            if (!destroyed) {
                render();
            }
        }
    }

    async function retryConnect() {
        if (busy || destroyed) {
            return;
        }
        if (typeof sync?.connect !== 'function') {
            localError = new Error('Connecting is not available.');
            errorSource = 'connect';
            render();
            return;
        }

        busy = true;
        localError = null;
        errorSource = null;
        idleOverride = false;
        render();

        try {
            await sync.connect();
            awaitingWorkspace = !sync?.workspace;
        } catch (error) {
            if (destroyed) {
                return;
            }
            localError = toError(error);
            errorSource = 'connect';
        } finally {
            busy = false;
            if (!destroyed) {
                render();
            }
        }
    }

    function disconnect() {
        if (busy) {
            return;
        }
        try {
            sync?.disconnect?.();
        } catch {
            // Fall through and re-render whatever state sync reports.
        }
        resetFlow();
        render();
    }

    /**
     * Choose the message and the one action offered in the error view.
     *
     * @returns {{ message: string, label: string, run: () => void }}
     */
    /** @type {string} */
    let lastLoggedSignature = '';

    function errorPlan() {
        const error = localError || (sync && sync.error) || null;
        const kind = error && typeof error.kind === 'string' ? error.kind : '';
        const codeName = error && typeof error.code === 'string' ? error.code : '';

        if (codeName === 'expired_token') {
            return {
                message: 'That code expired before it was approved.',
                label: 'Get a new code',
                run: startSignIn,
            };
        }
        if (codeName === 'access_denied') {
            return {
                message: 'The sign-in was cancelled on GitHub. Nothing changed.',
                label: 'Try again',
                run: startSignIn,
            };
        }
        if (errorSource === 'workspace' || awaitingWorkspace) {
            return {
                message:
                    kind === 'network'
                        ? 'Could not reach GitHub to create the repository. Nothing was changed.'
                        : 'The repository could not be created. Nothing was changed.',
                label: 'Try again',
                run: createWorkspace,
            };
        }
        if (errorSource === 'signin') {
            if (kind === 'network') {
                return {
                    message:
                        'Could not reach the sign-in service. Your school network may block it. ' +
                        'Everything else still works.',
                    label: 'Try again',
                    run: startSignIn,
                };
            }
            if (kind === 'busy') {
                return {
                    message: 'GitHub is busy. Try again in a few minutes.',
                    label: 'Try again',
                    run: startSignIn,
                };
            }
            if (kind === 'config' && error && typeof error.message === 'string' && error.message !== '') {
                return { message: error.message, label: 'Try again', run: startSignIn };
            }
            return {
                message: 'GitHub needs you to sign in again.',
                label: 'Sign in with GitHub',
                run: startSignIn,
            };
        }
        if (kind === 'busy') {
            return {
                message: 'GitHub is busy. Try again in a few minutes.',
                label: 'Try again',
                run: retryConnect,
            };
        }
        if (kind === 'network') {
            return {
                message:
                    'Could not reach GitHub. Your programs are safe on this device. ' +
                    'Try again when you are online.',
                label: 'Try again',
                run: retryConnect,
            };
        }
        if (kind === 'auth') {
            return {
                message: 'GitHub needs you to sign in again.',
                label: 'Sign in with GitHub',
                run: startSignIn,
            };
        }
        if (kind === 'config' && error && typeof error.message === 'string' && error.message !== '') {
            return { message: error.message, label: 'Try again', run: retryConnect };
        }
        return {
            message:
                error && typeof error.message === 'string' && error.message !== ''
                    ? error.message
                    : 'Something went wrong while signing in.',
            label: 'Try again',
            run: retryConnect,
        };
    }

    /**
     * The longer explanation, behind a disclosure so the panel rests quietly.
     *
     * @returns {HTMLDetailsElement}
     */
    function howItWorks() {
        const details = el('details', 'sync-details');
        details.append(el('summary', '', 'How this works'));

        const body = el('div', 'sync-details-body');

        const about = el('p');
        about.append(
            el('strong', '', 'What connecting does. '),
            document.createTextNode(
                'GitHub will ask you to allow read and write access to all your repositories. This editor only uses the one repository it creates, but the permission GitHub gives is wider than that. If you would rather not, everything still works without signing in.',
            ),
        );

        const owns = el('p');
        owns.append(
            el('strong', '', 'The repository is yours. '),
            document.createTextNode(
                'It sits in your GitHub account, under your name. You can open it, download it, share it or delete it without asking us, and it stays yours even if tphysics is not around.',
            ),
        );

        const sees = el('p');
        sees.append(
            el('strong', '', 'What tphysics can see. '),
            document.createTextNode(
                "GitHub\'s permission covers all your repositories, but this editor only ever touches the one it creates. It never sees your GitHub password, your email or your profile.",
            ),
        );

        const offline = el('p');
        offline.append(
            el('strong', '', 'Your work stays usable offline. '),
            document.createTextNode(
                'Every program is kept on this device as well. You can write and run code with no internet at all; GitHub is only updated when you commit.',
            ),
        );

        const steps = el('ol', 'sync-steps');
        const stepOne = el('li');
        stepOne.append(
            document.createTextNode('Press '),
            el('strong', '', 'Sign in with GitHub'),
            document.createTextNode(' and tphysics shows you an eight-character code.'),
        );
        const stepTwo = el('li');
        stepTwo.append(
            document.createTextNode('Open '),
            el('code', '', 'github.com/login/device'),
            document.createTextNode(' on any device where you are signed in, type the code, and press Continue.'),
        );
        const stepThree = el('li');
        stepThree.append(
            document.createTextNode('Check that the page names tphysics, then press Authorize.'),
        );
        steps.append(stepOne, stepTwo, stepThree);

        const approve = el('p');
        approve.append(
            el('strong', '', 'To approve a code, '),
            document.createTextNode('follow these three steps.'),
        );

        body.append(about, owns, sees, offline, approve, steps);
        details.append(body);
        return details;
    }

    function blockedGitHub() {
        cancelSignIn();
        const error = new Error(
            'Sign-in needs github.com, which this network may block. Everything else still works.',
        );
        error.kind = 'network';
        localError = error;
        errorSource = 'signin';
        render();
    }

    function renderIdle() {
        root.append(
            el('p', 'sync-lede', 'Keep your work in a repository that belongs to you.'),
            el(
                'p',
                'sync-text',
                'Sign in with GitHub and you can commit a program to your own private repository. Your work also stays on this device, so you can keep going without a connection.',
            ),
        );

        const actions = el('div', 'sync-actions');
        actions.append(button('Sign in with GitHub', 'primary', startSignIn, { disabled: busy }));
        root.append(actions);

        root.append(
            el(
                'p',
                'sync-meta',
                'You need a GitHub account. GitHub accounts are for people aged 13 and over, so ask your teacher or a parent before you sign in. You can keep using the editor without one.',
            ),
            howItWorks(),
        );
    }

    function renderConnecting() {
        root.append(
            el('p', 'sync-lede', 'Asking GitHub for a code.'),
            el('p', 'sync-text', 'This usually takes a moment.'),
        );

        const actions = el('div', 'sync-actions');
        actions.append(button('Cancel', 'quiet', cancelSignIn));
        root.append(actions);
    }

    /**
     * A single state for anything in flight, with a spinner so the wait is visible.
     */
    function renderWorking() {
        const row = el('div', 'sync-working');
        const spinner = el('span', 'sync-spinner');
        spinner.setAttribute('aria-hidden', 'true');

        const text = el(
            'p',
            'sync-working-text',
            awaitingWorkspace ? 'Creating your repository\u2026' : 'Talking to GitHub\u2026',
        );
        text.setAttribute('role', 'status');
        text.setAttribute('aria-live', 'polite');

        row.append(spinner, text);
        root.append(row);

        if (awaitingWorkspace) {
            root.append(
                el('p', 'sync-meta', 'This happens once. It creates a private repository in your account.'),
            );
        }

        root.append(el('p', 'sync-meta', 'Your work is safe on this device while we wait.'));
    }

    function renderCode() {
        if (!code) {
            renderConnecting();
            return;
        }

        root.append(
            el('p', 'sync-lede', 'Enter this code on GitHub.'),
            el(
                'p',
                'sync-text',
                'Open the page below, sign in if you need to, and type the code. It lasts fifteen minutes.',
            ),
        );

        const codeRow = el('div', 'sync-code-row');
        const codeNode = el('code', 'sync-code', code.userCode || '----');
        codeNode.setAttribute('aria-label', 'Your sign-in code');
        const copyMessage = el('span', 'sync-copy-message');
        copyMessage.setAttribute('aria-live', 'polite');

        const copy = button('Copy code', 'quiet', () => {
            copyCode(codeNode, copyMessage);
        }, { disabled: !code.userCode });

        codeRow.append(codeNode, copy);
        root.append(codeRow, copyMessage);

        const link = el('a', 'sync-btn sync-btn-primary', 'Open github.com/login/device');
        link.href = code.verificationUri;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const linkRow = el('div', 'sync-actions');
        linkRow.append(link);
        root.append(linkRow);

        root.append(
            el(
                'p',
                'sync-meta',
                'Never type a code someone else gives you. Only type it on a GitHub page you opened yourself.',
            ),
        );

        countdown = el('span', 'sync-countdown', countdownText());
        countdown.setAttribute('aria-live', 'polite');

        const waiting = el('span', 'sync-waiting', 'Waiting for you to approve');
        waiting.setAttribute('aria-live', 'polite');

        const right = el('span', 'sync-actions-group');
        right.append(countdown, button('Cancel', 'quiet', cancelSignIn));

        const actions = el('div', 'sync-actions sync-actions-between');
        actions.append(waiting, right);
        root.append(actions);

        const escape = el('div', 'sync-actions');
        escape.append(button('Can\'t open GitHub?', 'quiet', blockedGitHub));
        root.append(escape);
    }

    function renderWorkspace() {
        const login = typeof sync?.identity?.login === 'string' ? sync.identity.login : '';

        root.append(
            el('p', 'sync-lede', 'One more step: tphysics needs somewhere to keep your programs.'),
            el(
                'p',
                'sync-text',
                'There is no repository called tphysics-workspace in your account yet. tphysics can create one for you. It is private, so only you can see it, and you can delete it whenever you like. If one already exists with other work in it, rename it on GitHub first.',
            ),
        );

        if (login) {
            root.append(el('p', 'sync-repo-account', `Signed in as ${login}`));
        }

        const actions = el('div', 'sync-actions');
        actions.append(
            button(busy ? 'Creating…' : 'Create my repository', 'primary', createWorkspace, {
                disabled: busy,
            }),
        );
        root.append(actions);
    }

    /**
     * Only build a repository link from names that are safe in a URL.
     *
     * @param {unknown} owner
     * @param {unknown} repo
     * @returns {string}
     */
    function repoHref(owner, repo) {
        const clean = /^[A-Za-z0-9._-]+$/;
        if (
            typeof owner === 'string' &&
            typeof repo === 'string' &&
            clean.test(owner) &&
            clean.test(repo)
        ) {
            return `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
        }
        return '';
    }

    function renderConnected() {
        const workspace = sync?.workspace;
        const owner = workspace && typeof workspace.owner === 'string' ? workspace.owner : '';
        const repo = workspace && typeof workspace.repo === 'string' ? workspace.repo : '';
        const login = typeof sync?.identity?.login === 'string' ? sync.identity.login : '';
        const offline = sync?.status === 'offline';

        root.append(el('p', 'sync-lede', 'Your commits go to your GitHub repository. Your programs are also on this device.'));

        const summary = el('div', 'sync-repo');
        summary.append(el('p', 'sync-repo-name', owner && repo ? `${owner}/${repo}` : 'Your repository'));
        if (login) {
            summary.append(el('p', 'sync-repo-account', `Signed in as ${login}`));
        }
        root.append(summary);

        if (offline) {
            root.append(
                el(
                    'p',
                    'sync-note',
                    'You are offline. Your programs are still here; commit and check GitHub again when the connection returns.',
                ),
            );
        } else {
            root.append(
                el(
                    'p',
                    'sync-text',
                    'Your programs are also saved on this device, so you can keep working with no connection.',
                ),
            );
        }

        const actions = el('div', 'sync-actions sync-actions-between');
        const href = repoHref(owner, repo);
        if (href) {
            const open = el('a', 'sync-btn sync-btn-primary', 'Open on GitHub');
            open.href = href;
            open.target = '_blank';
            open.rel = 'noopener noreferrer';
            actions.append(open);
        }
        actions.append(button('Forget this device', 'quiet', disconnect, { disabled: busy }));
        root.append(actions);

        root.append(
            el(
                'p',
                'sync-meta',
                'Forgetting this device removes the sign-in from this browser. It does not remove the permission from your GitHub account (revoke it at github.com/settings/applications) and it does not delete the programs saved on this device.',
            ),
        );
    }

    function renderError() {
        const plan = errorPlan();

        const error = localError || (sync && sync.error) || null;
        const signature = error
            ? [error.name, error.kind, error.code, error.status, error.message].join('|')
            : 'none';
        if (signature !== lastLoggedSignature) {
            lastLoggedSignature = signature;
            // The panel shows a sentence a person can act on; the console keeps the
            // detail, which is the only way to diagnose a failure reported second-hand.
            console.error('[tphysics] sync error:', error);
        }

        root.append(
            el('p', 'sync-lede', 'Sign-in did not finish.'),
        );

        const notice = el('div', 'sync-note sync-note-error', plan.message);
        notice.setAttribute('role', 'alert');
        root.append(notice);

        root.append(el('p', 'sync-meta', 'Your work is still on this device. Nothing was lost.'));

        const actions = el('div', 'sync-actions');
        actions.append(button(plan.label, 'primary', plan.run, { disabled: busy }));
        root.append(actions);
    }

    /**
     * Replace the panel body from current state.
     */
    function render() {
        if (destroyed) {
            return;
        }

        countdown = null;

        if (awaitingWorkspace && sync?.workspace) {
            awaitingWorkspace = false;
        }
        if (sync?.status === 'signed-out') {
            awaitingWorkspace = false;
        }

        const view = currentView();
        const focusWasHere = root.contains(document.activeElement) || document.activeElement === document.body;

        root.dataset.view = view;
        root.replaceChildren();

        switch (view) {
            case 'working':
                renderWorking();
                break;
            case 'waiting':
                renderCode();
                break;
            case 'connecting':
                renderConnecting();
                break;
            case 'workspace':
                renderWorkspace();
                break;
            case 'connected':
                renderConnected();
                break;
            case 'error':
                renderError();
                break;
            case 'idle':
            default:
                renderIdle();
                break;
        }

        if (view !== lastView && focusWasHere && lastView !== '') {
            root.focus({ preventScroll: true });
        }
        lastView = view;
    }

    const unsubscribe = subscribe(sync, render);

    render();

    return {
        update() {
            render();
        },
        destroy() {
            if (destroyed) {
                return;
            }
            destroyed = true;
            unsubscribe();
            if (controller) {
                controller.abort();
                controller = null;
            }
            element.replaceChildren();
        },
    };
}

/**
 * Copy the code, with a selectable fallback when the clipboard is unavailable.
 *
 * @param {HTMLElement} codeNode
 * @param {HTMLElement} message
 */
async function copyCode(codeNode, message) {
    const text = codeNode.textContent || '';

    try {
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
            throw new Error('Clipboard unavailable');
        }
        await navigator.clipboard.writeText(text);
        message.textContent = 'Copied.';
        return;
    } catch {
        // Select the code so the user can copy it with the keyboard.
    }

    try {
        const range = document.createRange();
        range.selectNodeContents(codeNode);
        const selection = window.getSelection();
        if (selection) {
            selection.removeAllRanges();
            selection.addRange(range);
        }
        message.textContent = 'Selected. Copy it with your keyboard.';
    } catch {
        message.textContent = 'Select the code and copy it.';
    }
}
