/**
 * The seam between the local vault and GitHub.
 *
 * This is the only module that knows both sides, so it owns the mapping between
 * them: vault project `spiral`, file `main.py`, is repo path `work/spiral/main.py`.
 * Nothing else in the app needs to know that, and the UI never imports from
 * `js/github/` or `js/vault/` directly.
 *
 * The rule that matters: the browser is the source of truth. Editing writes to the
 * local vault immediately and never waits on the network. Committing to GitHub is a
 * separate, deliberate act: nothing reaches GitHub until the user commits, with a
 * message and a chosen set of files.
 */
import { CONFIG } from './config.js';
import { DeviceFlowError, pollForToken, refreshAccessToken, startDeviceFlow } from './github/device-flow.js';
import { GitHubError, ghFetch } from './github/http.js';
import { createRepo, getRef, getRepo, getUser } from './github/git-data.js';
import { bootstrapRepo } from './github/scaffold.js';
import { ConflictError, commitFiles } from './github/commit.js';
import {
    clearTokens,
    clearWorkspace,
    loadTokens,
    loadWorkspace,
    saveTokens,
    saveWorkspace,
} from './vault/tokens.js';
import * as vault from './vault/fs.js';
import { normalizeProjectName, safeJoin } from './vault/paths.js';
import { planMerge } from './reconcile.js';
import { missingFromSnapshot, snapshotContents, snapshotMatchesHead } from './preview.js';
import { describeChange } from './commit-status.js';
import { refreshOutcome } from './refresh-policy.js';

/**
 * The hash half of a stored snapshot entry.
 *
 * A snapshot used to record a bare hash per file. It now records the content as
 * well, so the commit dialog can show a diff without needing the network, but
 * snapshots written by the earlier shape still exist on devices and must keep
 * working.
 *
 * @param {string | { hash?: string } | null | undefined} entry
 * @returns {string | null}
 */
function snapshotHash(entry) {
    if (typeof entry === 'string') {
        return entry;
    }
    if (entry && typeof entry === 'object' && typeof entry.hash === 'string') {
        return entry.hash;
    }
    return null;
}

/**
 * The content half of a snapshot entry, when it was recorded.
 *
 * @param {string | { content?: string } | null | undefined} entry
 * @returns {string | null}
 */
function snapshotContent(entry) {
    if (entry && typeof entry === 'object' && typeof entry.content === 'string') {
        return entry.content;
    }
    return null;
}

/**
 * A snapshot's files exactly as stored, whatever shape they are in.
 *
 * @param {{ files?: Record<string, unknown> } | null} snapshot
 * @returns {Record<string, unknown>}
 */
function snapshotHashEntries(snapshot) {
    return snapshot && snapshot.files ? snapshot.files : {};
}

/**
 * A snapshot's files as `{ path: hash }`, which is what the merge planner wants.
 *
 * @param {{ files?: Record<string, unknown> } | null} snapshot
 * @returns {Record<string, string>}
 */
function snapshotHashes(snapshot) {
    /** @type {Record<string, string>} */
    const hashes = {};
    const files = snapshot && snapshot.files ? snapshot.files : {};
    for (const [path, entry] of Object.entries(files)) {
        const hash = snapshotHash(entry);
        if (hash !== null) {
            hashes[path] = hash;
        }
    }
    return hashes;
}

/**
 * Validate a stored project name without rewriting it.
 *
 * Names arrive from `listProjects`, or from the Home dialogue, which has already
 * normalised them on creation. Re-normalising here would map a pre-snake_case
 * project such as `old-name` onto `old_name`, so reads, commits and deletes would
 * hit a different project. The vault enforces the same rule.
 *
 * @param {string} name
 * @returns {string}
 * @throws {SyncError} When the name is not a plain project name.
 */
function storedProjectName(name) {
    const bad =
        typeof name !== 'string' ||
        name === '' ||
        name === '.' ||
        name === '..' ||
        name.includes('/') ||
        name.includes('\\') ||
        /[\u0000-\u001f]/.test(name);

    if (bad) {
        throw new SyncError('config', 'That project does not exist.');
    }
    return name;
}

/**
 * Repository name inside the user's own account. One workspace per person.
 *
 * Deliberately not `tphysics`: a GitHub account is very likely to already contain a
 * repository with the project's own name, and adopting that would commit into
 * somebody's source repository. `tphysics-workspace` says what it is, and collides
 * with nothing.
 */
export const REPO_NAME = 'tphysics-workspace';

/** Marker file that proves a repository is a tphysics workspace. */
const WORKSPACE_MARKER = 'tphysics.json';

/** Directory inside the repo that holds program projects. */
const WORK_ROOT = 'work';

/**
 * Repository root per kind.
 *
 * tphysics has one kind: programs live under `work/` in the repository, while the
 * vault keeps them at the namespace root.
 */
const KIND_ROOTS = { work: 'work' };

/**
 * @param {string} [kind]
 * @returns {string}
 */
function repoRoot(kind = 'work') {
    const root = KIND_ROOTS[kind];
    if (typeof root !== 'string') {
        throw new SyncError('config', 'Unknown project type.');
    }
    return root;
}

/** Refresh a little before expiry rather than waiting for a 401. */
const EXPIRY_SKEW_MS = 60_000;

/**
 * An error the UI can turn into a sentence.
 *
 * `kind` decides the recovery offered, not the wording:
 * - `auth`      reconnect; the token is gone or rejected
 * - `network`   retry later; local work is safe
 * - `conflict`  another device wrote first; nothing was lost
 * - `config`    a setup problem the user cannot fix (no client id, no repo)
 */
export class SyncError extends Error {
    /**
     * @param {'auth' | 'network' | 'conflict' | 'config'} kind
     * @param {string} message
     * @param {{ cause?: Error }} [details]
     */
    constructor(kind, message, { cause } = {}) {
        super(message);
        this.name = 'SyncError';
        this.kind = kind;
        if (cause) {
            this.cause = cause;
        }
    }
}

/**
 * Wrap anything thrown by the modules below as a SyncError.
 *
 * @param {unknown} error
 * @returns {SyncError}
 */
function asSyncError(error) {
    if (error instanceof SyncError) {
        return error;
    }
    if (error instanceof ConflictError) {
        return new SyncError('conflict', error.message, { cause: error });
    }
    if (error instanceof GitHubError) {
        if (error.rateLimited) {
            // Not a sign-in problem and not a configuration problem: GitHub is
            // asking us to wait, and saying so is the whole message.
            return new SyncError('busy', error.message, { cause: error });
        }
        if (error.isAuthError) {
            return new SyncError('auth', 'GitHub rejected the sign-in. Please reconnect.', { cause: error });
        }
        if (error.status === 0 || error.status >= 500) {
            return new SyncError('network', 'Could not reach GitHub. Your work is saved on this device.', { cause: error });
        }
        if (error.status === 403) {
            // SAML, a token restriction or an ambiguous secondary limit. It is
            // not proof that the repository is somebody else's, so it must not
            // produce destructive advice or forget a working workspace.
            return new SyncError(
                'network',
                'GitHub would not allow that request just now. Nothing was changed.',
                { cause: error },
            );
        }
        return new SyncError('config', error.message, { cause: error });
    }
    if (error instanceof DeviceFlowError) {
        if (error.status === 403 || error.status === 429) {
            return new SyncError('busy', 'GitHub is busy. Try again in a few minutes.', { cause: error });
        }
        return new SyncError('auth', error.message, { cause: error });
    }
    if (error instanceof TypeError) {
        // fetch rejects with TypeError when the network is unreachable.
        return new SyncError('network', 'Could not reach GitHub. Your work is saved on this device.', { cause: error });
    }
    return new SyncError('network', error instanceof Error ? error.message : String(error), {
        cause: error instanceof Error ? error : undefined,
    });
}

/**
 * Decode a base64 blob from the Git Data API.
 *
 * @param {string} base64
 * @returns {string}
 */
function decodeBase64(base64) {
    const binary = atob(base64.replace(/\s/g, ''));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
        bytes[index] = binary.charCodeAt(index);
    }
    return new TextDecoder().decode(bytes);
}

/**
 * Build the commit identity from the signed-in user.
 *
 * The noreply address keeps a real email out of the history while still linking
 * commits to the profile, so the repo stays a portfolio the student owns.
 *
 * @param {{ login: string, id: number, name?: string | null }} user
 * @returns {{ name: string, email: string }}
 */
export function identityFor(user) {
    return {
        name: user.name || user.login,
        email: `${user.id}+${user.login}@users.noreply.github.com`,
    };
}

/**
 * Create the sync service.
 *
 * @param {{ onChange?: (sync: any) => void }} [options]
 */
export function createSync({ onChange } = {}) {
    /** @type {'signed-out' | 'connecting' | 'connected' | 'offline' | 'error'} */
    let status = 'signed-out';
    /** @type {{ accessToken: string, refreshToken?: string, expiresAt?: number, scope?: string } | null} */
    let tokens = null;
    /** @type {{ login: string, id: number, name?: string | null } | null} */
    let user = null;
    /** @type {{ owner: string, repo: string, branch: string } | null} */
    let workspace = null;
    /** @type {SyncError | null} */
    let lastError = null;
    /** @type {AbortController | null} */
    let signInController = null;

    /** Set while a commit is in flight, so two prompts cannot race. */
    let committing = false;
    /**
     * In-flight refresh. GitHub rotates refresh tokens, so two callers refreshing
     * at once means the loser is rejected and the winner is the only usable token.
     */
    let refreshInFlight = null;
    /** In-flight connect, so a second caller joins the first instead of racing it. */
    let connectInFlight = null;
    /** In-flight pull, so Check and the automatic catch-up share one request. */
    let pullInFlight = null;

    /** Incremented on sign-out so a late token response cannot resurrect a session. */
    let authGeneration = 0;

    const listeners = new Set();
    if (typeof onChange === 'function') {
        listeners.add(onChange);
    }

    function snapshot() {
        return {
            status,
            identity: user ? { login: user.login, name: user.name || user.login } : null,
            workspace: workspace ? { owner: workspace.owner, repo: workspace.repo } : null,
            error: lastError,
            committing,
        };
    }

    function emit() {
        const state = snapshot();
        for (const listener of listeners) {
            try {
                listener(state);
            } catch {
                // A broken listener must not break syncing.
            }
        }
    }

    function setStatus(next, error = null) {
        status = next;
        lastError = error;
        emit();
    }

    /**
     * Subscribe to state changes.
     *
     * @param {(state: any) => void} listener
     * @returns {() => void} unsubscribe
     */
    function subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
    }

    /* -------------------------------------------------------------- */
    /* Tokens                                                          */
    /* -------------------------------------------------------------- */

    function tokenExpired() {
        if (!tokens) {
            return true;
        }
        if (!tokens.expiresAt) {
            return false;
        }
        return Date.now() >= tokens.expiresAt - EXPIRY_SKEW_MS;
    }

    async function storeTokenResponse(response, generation = authGeneration) {
        if (generation !== authGeneration) {
            return;
        }
        const expiresAt = response.expiresIn ? Date.now() + response.expiresIn * 1000 : undefined;
        tokens = {
            accessToken: response.accessToken,
            refreshToken: response.refreshToken,
            expiresAt,
            scope: response.scope,
        };
        await saveTokens({
            accessToken: response.accessToken,
            refreshToken: response.refreshToken,
            expiresAt,
            scope: response.scope,
        });
    }

    /**
     * Ensure `tokens.accessToken` is usable, refreshing when it is stale.
     *
     * @returns {Promise<string>}
     */
    async function ensureToken() {
        if (!tokens) {
            throw new SyncError('auth', 'Not signed in.');
        }
        if (!tokenExpired()) {
            return tokens.accessToken;
        }
        if (!tokens.refreshToken) {
            throw new SyncError('auth', 'The sign-in has expired. Please reconnect.');
        }
        if (refreshInFlight) {
            return refreshInFlight;
        }

        refreshInFlight = (async () => {
            const generation = authGeneration;
            try {
                const refreshed = await refreshAccessToken({
                    clientId: CONFIG.clientId,
                    refreshToken: tokens.refreshToken,
                    shimBase: CONFIG.shimBase,
                });
                await storeTokenResponse(refreshed, generation);
                if (generation !== authGeneration || !tokens) {
                    throw new SyncError('auth', 'Not signed in.');
                }
                return tokens.accessToken;
            } catch (error) {
                // Another tab may have rotated the refresh token after this page
                // read it. Reload the stored record and try once more before
                // asking the student to sign in again.
                if (error && error.code === 'bad_refresh_token') {
                    const latest = await loadTokens();
                    if (
                        latest &&
                        latest.refreshToken &&
                        latest.refreshToken !== tokens.refreshToken
                    ) {
                        tokens = latest;
                        try {
                            const refreshed = await refreshAccessToken({
                                clientId: CONFIG.clientId,
                                refreshToken: latest.refreshToken,
                                shimBase: CONFIG.shimBase,
                            });
                            await storeTokenResponse(refreshed, generation);
                            if (generation !== authGeneration || !tokens) {
                                throw new SyncError('auth', 'Not signed in.');
                            }
                            return tokens.accessToken;
                        } catch (retryError) {
                            error = retryError;
                        }
                    }
                }

                // A blocked network or relay is not an expiry. Keep the token and
                // let the next request retry; only a rejected refresh signs out.
                if (refreshOutcome(error) === 'network') {
                    throw new SyncError(
                        'network',
                        'Could not refresh the GitHub sign-in. You are offline; your work is safe on this device.',
                        { cause: error },
                    );
                }

                throw new SyncError('auth', 'The sign-in has expired. Please reconnect.', {
                    cause: error,
                });
            } finally {
                refreshInFlight = null;
            }
        })();

        return refreshInFlight;
    }

    /**
     * Run an API call, refreshing once and retrying if it comes back 401.
     *
     * @template T
     * @param {(token: string) => Promise<T>} call
     * @returns {Promise<T>}
     */
    /**
     * When GitHub's rate limit is known to be in force, until when.
     *
     * Kept here so that a burst of previews, saves and status refreshes does not
     * keep asking a service that has already said no. Asking again cannot succeed
     * early, and it is what turned one 403 into a wall of them.
     *
     * @type {number}
     */
    let limitedUntil = 0;

    /** @type {SyncError | null} */
    let limitedError = null;

    async function withToken(call) {
        if (limitedUntil > Date.now() && limitedError) {
            throw limitedError;
        }

        const token = await ensureToken();
        try {
            return await call(token);
        } catch (error) {
            if (error instanceof GitHubError && error.isAuthError && tokens && tokens.refreshToken) {
                tokens.expiresAt = 0;
                const retryToken = await ensureToken();
                return await call(retryToken);
            }
            if (error instanceof GitHubError && error.rateLimited) {
                limitedUntil = error.resetAt || Date.now() + 60000;
                limitedError = asSyncError(error);
            }
            throw error;
        }
    }

    /* -------------------------------------------------------------- */
    /* Sign in                                                         */
    /* -------------------------------------------------------------- */

    /**
     * Start the device flow and resolve once GitHub has issued a token.
     *
     * @param {{ onCode?: (code: { userCode: string, verificationUri: string, expiresIn: number }) => void, onTick?: (tick: { elapsed: number, remaining: number }) => void, signal?: AbortSignal }} [options]
     * @returns {Promise<void>}
     */
    async function beginSignIn({ onCode, onTick, signal } = {}) {
        if (!CONFIG.clientId) {
            throw new SyncError('config', 'This copy of tphysics has no GitHub app configured.');
        }

        const generation = authGeneration;
        signInController = new AbortController();
        const combined = signal
            ? AbortSignal.any
                ? AbortSignal.any([signal, signInController.signal])
                : signInController.signal
            : signInController.signal;

        setStatus('connecting');

        try {
            const flow = await startDeviceFlow({
                clientId: CONFIG.clientId,
                scopes: CONFIG.scopes,
                shimBase: CONFIG.shimBase,
            });

            if (typeof onCode === 'function') {
                onCode({
                    userCode: flow.userCode,
                    verificationUri: flow.verificationUri,
                    expiresIn: flow.expiresIn,
                });
            }

            const response = await pollForToken({
                clientId: CONFIG.clientId,
                deviceCode: flow.deviceCode,
                interval: flow.interval,
                expiresIn: flow.expiresIn,
                shimBase: CONFIG.shimBase,
                signal: combined,
                onTick,
            });

            await storeTokenResponse(response, generation);
            await connect();
        } catch (error) {
            if (error && error.name === 'AbortError') {
                setStatus('signed-out');
                return;
            }
            const syncError = error instanceof DeviceFlowError && error.code === 'expired_token'
                ? new SyncError('auth', 'That code expired. Press Connect to get a new one.', { cause: error })
                : asSyncError(error);
            setStatus('error', syncError);
            throw syncError;
        } finally {
            signInController = null;
        }
    }

    /** Abandon an in-flight sign-in. */
    function cancelSignIn() {
        if (signInController) {
            signInController.abort();
        }
    }

    /* -------------------------------------------------------------- */
    /* Connection                                                      */
    /* -------------------------------------------------------------- */

    /**
     * Load a saved token, identify the user and find the workspace.
     *
     * A missing workspace is not an error: the UI offers to create one.
     *
     * @returns {Promise<void>}
     */
    /**
     * Connect, joining an in-flight attempt rather than starting a second one.
     *
     * Two callers run on page load (the page's own bootstrap and the panel), and
     * both would otherwise refresh the token and then fight over the rotated
     * result, which showed as a failed connection that a retry fixed.
     *
     * @returns {Promise<void>}
     */
    function connect() {
        if (connectInFlight) {
            return connectInFlight;
        }
        connectInFlight = doConnect().finally(() => {
            connectInFlight = null;
        });
        return connectInFlight;
    }

    async function doConnect() {
        try {
            if (!tokens) {
                tokens = await loadTokens();
            }

            // One line per connect attempt. Distinguishes "this device has no saved
            // sign-in" from "the saved sign-in was rejected", which look identical
            // in the panel but have nothing in common.
            console.info(
                '[tphysics] connect: ' +
                    JSON.stringify({
                        token: Boolean(tokens && tokens.accessToken),
                        refresh: Boolean(tokens && tokens.refreshToken),
                        expiresAt: tokens && tokens.expiresAt ? new Date(tokens.expiresAt).toISOString() : null,
                        expired: tokenExpired(),
                    }),
            );

            if (!tokens || !tokens.accessToken) {
                setStatus('signed-out');
                return;
            }

            // Optimistic, from the last successful connection. It is corrected
            // below if the repository has gone, but it means a boot that cannot
            // reach GitHub keeps the workspace instead of looking signed out.
            if (!workspace) {
                try {
                    const remembered = await loadWorkspace();
                    if (remembered) {
                        workspace = remembered;
                    }
                } catch {
                    // No stored workspace: the network check below decides.
                }
            }

            user = await withToken((token) => getUser({ token }));
            console.info('[tphysics] connect: signed in as', user.login);

            try {
                const repo = await withToken((token) =>
                    getRepo({ token, owner: user.login, repo: REPO_NAME }),
                );

                if (!repo) {
                    workspace = null;
                    await clearWorkspace();
                } else {
                    const usable = await withToken((token) =>
                        workspaceUsable(token, user.login, REPO_NAME, repo.default_branch),
                    );

                    if (!usable) {
                        workspace = null;
                        await clearWorkspace();
                    } else {
                        workspace = {
                            owner: user.login,
                            repo: REPO_NAME,
                            branch: repo.default_branch,
                        };
                        // Finish an unfinished workspace. bootstrapRepo is idempotent
                        // now, so this does nothing once the branch exists.
                        await withToken((token) =>
                            scaffoldWithRetry({
                                token,
                                owner: workspace.owner,
                                repo: workspace.repo,
                                branch: workspace.branch,
                            }),
                        );
                        await saveWorkspace(workspace);
                    }
                }
            } catch (error) {
                const syncError = asSyncError(error);
                if (syncError.kind === 'auth') {
                    throw syncError;
                }
                if (syncError.kind === 'config') {
                    // A definitive "not ours" answer. Do not keep a remembered
                    // workspace pointing at somebody else's repository.
                    workspace = null;
                    await clearWorkspace();
                    setStatus('connected');
                    return;
                }
                // A network, rate-limit or 403 answer is inconclusive. Let the
                // outer catch report offline rather than claiming a connection
                // that could not be checked.
                throw syncError;
            }

            setStatus('connected');
        } catch (error) {
            const syncError = asSyncError(error);
            console.warn(
                '[tphysics] connect failed: ' + JSON.stringify({ kind: syncError.kind, message: syncError.message }),
            );
            const offline = syncError.kind !== 'auth' && Boolean(tokens && tokens.accessToken && workspace);
            setStatus(
                syncError.kind === 'auth' ? 'signed-out' : offline ? 'offline' : 'error',
                syncError,
            );
            if (syncError.kind === 'auth') {
                throw syncError;
            }
        }
    }

    /**
     * Write the scaffold commit, retrying while a fresh repository settles.
     *
     * GitHub can answer 409 ("Git Repository is empty") or 422 from the git data
     * API for a second or two after a repository is created. Without this, creating
     * a workspace failed intermittently and only worked when tried again later.
     *
     * @param {{ token: string, owner: string, repo: string, branch: string }} options
     * @returns {Promise<void>}
     */
    async function scaffoldWithRetry({ token, owner, repo, branch }) {
        const delays = [0, 500, 1000, 2000, 3000];
        let lastError = null;

        for (const delay of delays) {
            if (delay > 0) {
                await new Promise((resolve) => setTimeout(resolve, delay));
            }
            try {
                await bootstrapRepo({ token, owner, repo, branch, identity: identityFor(user) });
                return;
            } catch (error) {
                lastError = error;
                const retryable =
                    error instanceof GitHubError && (error.status === 409 || error.status === 422);
                if (!retryable) {
                    throw error;
                }
            }
        }

        throw lastError;
    }

    /**
     * Whether a repository is a tphysics workspace.
     *
     * A repository that merely shares the name is not one, and adopting it would
     * write `work/` into somebody else's project. The marker file decides, and an
     * empty repository counts as fair game because it holds nothing to damage.
     *
     * An existing repository is usable when it is empty (no branch), carries
     * the marker, or its root is exactly the scaffold a half-finished first
     * attempt would have left. `repo.size` is deliberately not consulted:
     * GitHub calculates it hourly and a brand-new non-empty repository can
     * report 0, which would adopt somebody else's work.
     *
     * @param {string} token
     * @param {string} owner
     * @param {string} repo
     * @param {string} branch
     * @returns {Promise<boolean>}
     */
    async function workspaceUsable(token, owner, repo, branch) {
        let head;
        try {
            head = await getRef({ token, owner, repo, branch });
        } catch (error) {
            if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) {
                return true;
            }
            throw error;
        }
        if (!head) {
            return true;
        }
        if (await markerPresent(token, owner, repo, branch)) {
            return true;
        }
        return rootIsScaffoldOnly(token, owner, repo, branch, head);
    }

    /**
     * Whether the marker exists at HEAD.
     *
     * Only 404 means "no marker". A 403 can be SAML, a token restriction or a
     * secondary limit, and must not be turned into "this is not ours".
     *
     * @returns {Promise<boolean>}
     */
    async function markerPresent(token, owner, repo, branch) {
        try {
            await ghFetch(
                `/repos/${owner}/${repo}/contents/${WORKSPACE_MARKER}` +
                    `?ref=${encodeURIComponent(branch)}`,
                { token },
            );
            return true;
        } catch (error) {
            if (error instanceof GitHubError && error.status === 404) {
                return false;
            }
            throw error;
        }
    }

    /**
     * Whether a repository root is only what the scaffold would have written.
     *
     * This is the repair path for a workspace whose first scaffold failed after
     * seeding `README.md`: it lets the app finish its own half-made work without
     * adopting a repository that contains anything else.
     *
     * @returns {Promise<boolean>}
     */
    async function rootIsScaffoldOnly(token, owner, repo, branch, knownHead = null) {
        let head = knownHead;
        if (!head) {
            try {
                head = await getRef({ token, owner, repo, branch });
            } catch (error) {
                if (error instanceof GitHubError && (error.status === 404 || error.status === 409)) {
                    return true;
                }
                throw error;
            }
        }
        if (!head) {
            return true;
        }

        const tree = await ghFetch(
            `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(head.sha)}`,
            { token },
        );
        const entries = Array.isArray(tree && tree.tree) ? tree.tree : [];
        const allowed = new Set(['README.md', 'work', WORKSPACE_MARKER]);
        const roots = new Set(
            entries
                .filter((entry) => entry && typeof entry.path === 'string')
                .map((entry) => entry.path.split('/')[0]),
        );
        return [...roots].every((name) => allowed.has(name));
    }

    /**
     * Create the workspace repo and write the scaffold commit.
     *
     * @returns {Promise<void>}
     */
    async function createWorkspace() {
        if (!user) {
            await connect();
        }
        if (!user) {
            throw new SyncError('auth', 'Sign in first.');
        }

        try {
            let repo = await withToken((token) =>
                getRepo({ token, owner: user.login, repo: REPO_NAME }),
            );

            if (!repo) {
                try {
                    repo = await withToken((token) => createRepo({ token, name: REPO_NAME }));
                } catch (error) {
                    if (error instanceof GitHubError && error.status === 422) {
                        throw new SyncError(
                            'config',
                            `Your GitHub account already has a repository called ${REPO_NAME}, and it is not a tphysics workspace. Rename or delete it, then try again.`,
                            { cause: error },
                        );
                    }
                    throw error;
                }
            } else {
                // An existing repository is adopted only when it is ours. An
                // empty repository is fine, the marker is fine, and a root that
                // is exactly the scaffold is a half-finished first attempt. A
                // repository with anything else is somebody's work: refuse.
                const ours = await withToken((token) =>
                    workspaceUsable(token, user.login, REPO_NAME, repo.default_branch),
                );

                if (!ours) {
                    throw new SyncError(
                        'config',
                        `Your GitHub account already has a repository called ${REPO_NAME}, and it contains other work. Rename or delete it in GitHub, then try again.`,
                    );
                }
            }

            workspace = { owner: user.login, repo: REPO_NAME, branch: repo.default_branch };

            // Idempotent: does nothing once the branch exists.
            await withToken((token) =>
                scaffoldWithRetry({
                    token,
                    owner: workspace.owner,
                    repo: workspace.repo,
                    branch: workspace.branch,
                }),
            );

            setStatus('connected');
        } catch (error) {
            const syncError = asSyncError(error);
            setStatus('error', syncError);
            throw syncError;
        }
    }

    /** Forget this device. Local work is untouched. */
    async function disconnect() {
        authGeneration += 1;
        await clearTokens();
        await clearWorkspace();
        // Do not let an in-flight attempt resurrect a token after signing out.
        refreshInFlight = null;
        connectInFlight = null;
        tokens = null;
        user = null;
        workspace = null;
        setStatus('signed-out');
    }

    /* -------------------------------------------------------------- */
    /* Pull                                                            */
    /* -------------------------------------------------------------- */

    /**
     * Copy remote files into the vault, but only where the local copy is unchanged.
     *
     * It never overwrites local work: a device that was offline is at least as
     * new as the server, and the cost of the other choice is a lost afternoon.
     *
     * @param {{ quiet?: boolean }} [options] Quiet pulls are background catch-up:
     *   a non-auth failure is reported by the caller and must not downgrade a
     *   good connection.
     * @returns {Promise<{ projects: number, applied: number, conflicts: Array<object> }>}
     */
    function pull({ quiet = false } = {}) {
        if (pullInFlight) {
            return pullInFlight;
        }
        pullInFlight = doPull({ quiet }).finally(() => {
            pullInFlight = null;
        });
        return pullInFlight;
    }

    async function doPull({ quiet }) {
        if (!workspace) {
            throw new SyncError('config', 'No workspace to pull from.');
        }

        try {
            const head = await withToken((token) =>
                getRef({ token, owner: workspace.owner, repo: workspace.repo, branch: workspace.branch }),
            );
            if (!head) {
                setStatus('connected');
                return { projects: 0, applied: 0, conflicts: [] };
            }

            const conflicts = [];
            let applied = 0;
            let count = 0;

            for (const kind of Object.keys(KIND_ROOTS)) {
                const projects = await remoteProjects(head.sha, kind);
                count += projects.length;

                for (const project of projects) {
                    // Reconcile rather than overwrite: a device that has been away
                    // gets the files only the repository changed, and keeps its own.
                    const result = await preflight(project, {}, kind);
                    applied += result.applied.length;
                    for (const conflict of result.conflicts) {
                        conflicts.push({ ...conflict, project, kind });
                    }
                }
            }

            setStatus('connected');
            emit();
            return { projects: count, applied, conflicts };
        } catch (error) {
            const syncError = asSyncError(error);
            if (syncError.kind === 'auth') {
                setStatus('signed-out', syncError);
            } else if (syncError.kind === 'network' && workspace) {
                setStatus('offline', syncError);
            }
            // A busy/conflict/config answer is about this request, not the
            // session: the caller shows it without hiding the controls.
            throw syncError;
        }
    }

    /* -------------------------------------------------------------- */
    /* Committing                                                      */
    /* -------------------------------------------------------------- */

    /**
     * The hash git itself would give this content as a blob.
     *
     * This matters: the repository's tree lists blob SHAs, so a local hash is only
     * comparable to a remote one if it is the same kind of hash. Git hashes
     * `blob <byte-length>\0<content>` with SHA-1, so do the same here rather than
     * inventing a second, incomparable digest.
     *
     * @param {string} text
     * @returns {Promise<string>}
     */
    async function gitBlobHash(text) {
        const body = new TextEncoder().encode(text);
        const header = new TextEncoder().encode(`blob ${body.length}\0`);
        const bytes = new Uint8Array(header.length + body.length);
        bytes.set(header, 0);
        bytes.set(body, header.length);
        const digest = await crypto.subtle.digest('SHA-1', bytes);
        return [...new Uint8Array(digest)]
            .map((byte) => byte.toString(16).padStart(2, '0'))
            .join('');
    }

    /* -------------------------------------------------------------- */
    /* Remote state and reconciliation                                  */
    /* -------------------------------------------------------------- */

    /**
     * Blob hashes for one project as the repository has them now.
     *
     * One tree fetch, no file downloads: enough to decide what changed.
     *
     * @param {string} project
     * @param {string} ref Branch or commit sha.
     * @returns {Promise<Record<string, string>>}
     */
    /** @type {Map<string, Array<{ type: string, path: string, sha: string }>>} */
    const treeCache = new Map();

    /**
     * The full tree for a commit, remembered by SHA.
     *
     * @param {string} ref
     * @returns {Promise<Array<{ type: string, path: string, sha: string }>>}
     */
    async function treeAt(ref) {
        if (treeCache.has(ref)) {
            return treeCache.get(ref);
        }
        const tree = await withToken((token) =>
            ghFetch(
                `/repos/${workspace.owner}/${workspace.repo}/git/trees/` +
                    `${encodeURIComponent(ref)}?recursive=1`,
                { token },
            ),
        );
        const entries = ((tree && tree.tree) || []).filter(
            (entry) => entry && typeof entry.path === 'string' && typeof entry.sha === 'string',
        );
        if (treeCache.size >= 20) {
            const oldest = treeCache.keys().next();
            if (!oldest.done) {
                treeCache.delete(oldest.value);
            }
        }
        treeCache.set(ref, entries);
        return entries;
    }

    async function remoteProjectHashes(project, ref, kind = 'work') {
        const prefix = `${repoRoot(kind)}/${project}/`;
        const hashes = {};
        for (const entry of await treeAt(ref)) {
            if (entry.type !== 'blob' || !entry.path.startsWith(prefix)) {
                continue;
            }
            hashes[entry.path.slice(prefix.length)] = entry.sha;
        }
        return hashes;
    }

    /**
     * Every project directory that exists in the repository.
     *
     * @param {string} ref
     * @returns {Promise<string[]>}
     */
    async function remoteProjects(ref, kind = 'work') {
        const projects = new Set();
        const prefix = `${repoRoot(kind)}/`;
        for (const entry of await treeAt(ref)) {
            if (!entry.path.startsWith(prefix)) {
                continue;
            }
            const rest = entry.path.slice(prefix.length);
            const slash = rest.indexOf('/');
            if (slash > 0) {
                projects.add(rest.slice(0, slash));
            }
        }
        return [...projects].sort();
    }

    /**
     * Fetch one blob's text.
     *
     * @param {string} sha
     * @returns {Promise<string>}
     */
    /**
     * Blob text by SHA.
     *
     * A blob's content cannot change for a given SHA, so this is safe to remember
     * for the session. Without it, every preview re-read the same files: the
     * commit window, the count on the save button and the commit itself each asked
     * for the whole project again, which is how a signed-in account reached
     * GitHub's 5000-requests-an-hour limit.
     *
     * @type {Map<string, string>}
     */
    const blobCache = new Map();

    /** Bound the cache so a long session cannot grow it without limit. */
    const BLOB_CACHE_LIMIT = 300;

    async function readBlobText(sha) {
        if (blobCache.has(sha)) {
            return blobCache.get(sha);
        }

        const blob = await withToken((token) =>
            ghFetch(`/repos/${workspace.owner}/${workspace.repo}/git/blobs/${sha}`, { token }),
        );
        const text =
            !blob || typeof blob.content !== 'string'
                ? ''
                : blob.encoding === 'base64'
                  ? decodeBase64(blob.content)
                  : blob.content;

        if (blobCache.size >= BLOB_CACHE_LIMIT) {
            const oldest = blobCache.keys().next();
            if (!oldest.done) {
                blobCache.delete(oldest.value);
            }
        }
        blobCache.set(sha, text);
        return text;
    }

    /**
     * Reconcile the local vault with the repository before committing.
     *
     * Safe changes are applied: anything only the repository changed is taken, and
     * anything only this device changed is left alone. Only files where both sides
     * moved differently are reported, never guessed at.
     *
     * @param {string} name
     * @param {{ [path: string]: 'local' | 'remote' }} [resolutions] Choices the user
     *   made for previously reported conflicts.
     * @returns {Promise<{ applied: string[], conflicts: Array<{ path: string, kind: string, remoteHash: string | null }>, headSha: string | null }>}
     */
    /**
     * Where HEAD is, read now.
     *
     * Deliberately not cached. A commit made on another device moments ago has to
     * be seen before this device commits over it; a remembered answer is how a
     * stale view of the branch turns into a lost change. The badge no longer asks
     * this question at all, so the traffic that made caching tempting is gone.
     *
     * @returns {Promise<string | null>}
     */
    async function currentHead() {
        const head = await withToken((token) =>
            getRef({ token, owner: workspace.owner, repo: workspace.repo, branch: workspace.branch }),
        );
        return head ? head.sha : null;
    }

    async function preflight(name, resolutions = {}, kind = 'work', knownHead = null) {
        if (!workspace) {
            throw new SyncError('auth', 'Sign in to GitHub first.');
        }

        let project;
        try {
            project = storedProjectName(name);
        } catch {
            throw new SyncError('config', 'That project does not exist.');
        }

        try {
            const head = knownHead
                ? { sha: knownHead }
                : await withToken((token) =>
                      getRef({
                          token,
                          owner: workspace.owner,
                          repo: workspace.repo,
                          branch: workspace.branch,
                      }),
                  );
            if (!head) {
                return { applied: [], conflicts: [], headSha: null };
            }

            const snapshot = await vault.readCommitSnapshot(project, { kind });

            // HEAD has not moved since the last commit this device saw, so the
            // snapshot already describes the repository: nothing to pull, nothing
            // to compare, and no reason to read the tree.
            if (snapshotMatchesHead(head.sha, snapshot)) {
                return { applied: [], conflicts: [], headSha: head.sha };
            }
            const base = snapshotHashes(snapshot);
            const remote = await remoteProjectHashes(project, head.sha, kind);

            const localFiles = await readProject(project, kind);
            const local = {};
            for (const [path, content] of Object.entries(localFiles)) {
                local[path] = await gitBlobHash(content);
            }

            const plan = planMerge(base, local, remote);

            const toApply = [...plan.apply];
            for (const conflict of plan.conflicts) {
                if (resolutions[conflict.path] === 'remote') {
                    toApply.push({
                        path: conflict.path,
                        remoteHash: conflict.remoteHash,
                        kind: conflict.remoteHash === null ? 'deleted' : 'updated',
                    });
                }
            }

            // Read the blobs concurrently, then write in order: the reads are the
            // slow part and are independent, while the vault writes are not.
            const contents = await mapLimit(toApply, 6, async (item) =>
                item.remoteHash === null ? null : await readBlobText(item.remoteHash),
            );

            const applied = [];
            for (let index = 0; index < toApply.length; index += 1) {
                const item = toApply[index];
                const content = contents[index];
                if (content === null) {
                    await vault.deleteFile(project, item.path, { kind });
                } else {
                    await vault.writeFile(project, item.path, content, { kind });
                }
                applied.push(item.path);
            }

            const remaining = plan.conflicts.filter(
                (conflict) => resolutions[conflict.path] !== 'remote' && resolutions[conflict.path] !== 'local',
            );

            if (toApply.length > 0 || remaining.length === 0) {
                // The snapshot's base moves forward for everything now agreed with
                // the repository. Files still in conflict keep their old base.
                //
                // Start from the stored entries, not from their hashes: every entry
                // carries its content so a later discard can restore real text
                // rather than writing a blob SHA into the file. Flattening an
                // untouched program to a bare hash here would corrupt it on the
                // next discard.
                const nextFiles = {
                    ...(snapshot && snapshot.files ? snapshot.files : {}),
                };
                for (let index = 0; index < toApply.length; index += 1) {
                    const item = toApply[index];
                    if (item.remoteHash === null) {
                        delete nextFiles[item.path];
                    } else {
                        nextFiles[item.path] = {
                            hash: item.remoteHash,
                            content: contents[index],
                        };
                    }
                }
                await vault.writeCommitSnapshot(
                    project,
                    {
                        // A conflict means the snapshot does not describe HEAD.
                        // Advancing sha here would make the next preview treat
                        // the repository as already seen and forget the clash.
                        sha:
                            remaining.length === 0
                                ? head.sha
                                : snapshot
                                  ? snapshot.sha
                                  : null,
                        files: nextFiles,
                    },
                    { kind },
                );
            }

            emit();
            return { applied, conflicts: remaining, headSha: head.sha };
        } catch (error) {
            throw asSyncError(error);
        }
    }

    /**
     * Files that differ from what was last committed.
     *
     * Answered from a snapshot on this device, so it works offline and without
     * asking GitHub. A project that has never been committed counts every file as
     * added, which is the honest answer.
     *
     * @param {string} name
     * @returns {Promise<{ paths: Array<{ path: string, status: 'added' | 'modified' | 'deleted', before: string | null, after: string | null }>, count: number, lastCommit: string | null }>}
     */
    async function dirty(name, kind = 'work') {
        let project;
        try {
            project = storedProjectName(name);
        } catch {
            return { paths: [], count: 0, lastCommit: null };
        }

        const files = await readProject(project, kind);
        const snapshot = await vault.readCommitSnapshot(project, { kind });
        const committed = snapshotHashEntries(snapshot);

        const paths = [];
        const onDisk = new Set(Object.keys(files));

        for (const [path, content] of Object.entries(files)) {
            const hash = await gitBlobHash(content);
            if (!Object.prototype.hasOwnProperty.call(committed, path)) {
                paths.push({ path, status: 'added', before: null, after: content });
            } else if (snapshotHash(committed[path]) !== hash) {
                paths.push({
                    path,
                    status: 'modified',
                    before: snapshotContent(committed[path]),
                    after: content,
                });
            }
        }
        for (const [path, entry] of Object.entries(committed)) {
            if (!onDisk.has(path)) {
                paths.push({
                    path,
                    status: 'deleted',
                    before: snapshotContent(entry),
                    after: null,
                });
            }
        }

        paths.sort((a, b) => a.path.localeCompare(b.path));
        return {
            paths,
            count: paths.length,
            lastCommit: snapshot ? snapshot.sha : null,
        };
    }

    /**
     * Commit the chosen files. This is the only way work reaches GitHub.
     *
     * Files that were left out of `paths` stay dirty: an unselected edit is never
     * silently recorded as committed.
     *
     * @param {{ project: string, paths: string[], message: string, resolutions?: { [path: string]: 'local' | 'remote' } }} options
     * @returns {Promise<{ sha: string, message: string }>}
     */
    async function commit({ project: name, paths, message, resolutions = {}, kind = 'work' }) {
        if (!workspace || !user) {
            throw new SyncError('auth', 'Sign in to GitHub before committing.');
        }
        if (committing) {
            throw new SyncError('config', 'A commit is already in progress.');
        }

        let project;
        try {
            project = storedProjectName(name);
        } catch {
            throw new SyncError('config', 'That project does not exist.');
        }

        const trimmedMessage = String(message || '').trim();
        if (trimmedMessage === '') {
            throw new SyncError('config', 'A commit needs a message.');
        }

        const selected = Array.isArray(paths) ? [...new Set(paths)] : [];
        if (selected.length === 0) {
            throw new SyncError('config', 'Choose at least one file to commit.');
        }

        committing = true;
        emit();

        try {
            // Reconcile first. If the repository moved while this device was away,
            // taking the safe changes is right, but overwriting a file both sides
            // changed is not, so that stops here and asks.
            const check = await preflight(project, resolutions, kind);
            if (check.conflicts.length > 0) {
                const clash = new SyncError(
                    'conflict',
                    'Some files were changed on another device as well. Choose which version to keep.',
                );
                clash.conflicts = check.conflicts;
                throw clash;
            }

            const files = await readProject(project, kind);
            const snapshot = await vault.readCommitSnapshot(project, { kind });
            const committed = snapshot && snapshot.files ? snapshot.files : {};

            const upserts = [];
            const deletes = [];

            for (const path of selected) {
                if (Object.prototype.hasOwnProperty.call(files, path)) {
                    upserts.push({
                        path: `${repoRoot(kind)}/${project}/${safeJoin(path)}`,
                        content: files[path],
                    });
                } else if (Object.prototype.hasOwnProperty.call(committed, path)) {
                    deletes.push(`${repoRoot(kind)}/${project}/${safeJoin(path)}`);
                }
            }

            if (upserts.length === 0 && deletes.length === 0) {
                throw new SyncError('config', 'Those files have not changed since the last commit.');
            }

            const result = await withToken((token) =>
                commitFiles({
                    token,
                    owner: workspace.owner,
                    repo: workspace.repo,
                    branch: workspace.branch,
                    files: upserts,
                    deletes,
                    message: trimmedMessage,
                    identity: identityFor(user),
                }),
            );

            const nextFiles = { ...committed };
            for (const path of selected) {
                if (Object.prototype.hasOwnProperty.call(files, path)) {
                    const content = files[path];
                    const hash = await gitBlobHash(content);
                    nextFiles[path] = { hash, content };
                    // The commit has just written this exact content as a blob, so
                    // remembering it by its SHA saves re-reading every file the next
                    // time the preview asks what the repository holds.
                    blobCache.set(hash, content);
                } else {
                    delete nextFiles[path];
                }
            }
            await vault.writeCommitSnapshot(project, { sha: result.sha, files: nextFiles }, { kind });

            setStatus('connected');
            return { sha: result.sha, message: trimmedMessage };
        } catch (error) {
            const syncError = asSyncError(error);
            if (syncError.kind === 'auth') {
                setStatus('signed-out', syncError);
            } else if (syncError.kind === 'network' && workspace) {
                setStatus('offline', syncError);
            }
            // conflict/config/busy belong to the dialog, not the connection.
            throw syncError;
        } finally {
            committing = false;
            emit();
        }
    }

    /* History ---------------------------------------------------------- */

    /**
     * Commits that touched a project, newest first.
     *
     * @param {string} name
     * @param {{ limit?: number }} [options]
     * @returns {Promise<Array<{ sha: string, message: string, date: string | null, author: string }>>}
     */
    async function listCommits(name, { limit = 30, kind = 'work' } = {}) {
        if (!workspace) {
            throw new SyncError('auth', 'Sign in to GitHub to see history.');
        }
        let project;
        try {
            project = storedProjectName(name);
        } catch {
            throw new SyncError('config', 'That project does not exist.');
        }

        const scope = `${repoRoot(kind)}/${project}`;
        try {
            const commits = await withToken((token) =>
                ghFetch(
                    `/repos/${workspace.owner}/${workspace.repo}/commits` +
                        `?path=${encodeURIComponent(scope)}&per_page=${Math.min(Math.max(limit, 1), 100)}`,
                    { token },
                ),
            );

            return (Array.isArray(commits) ? commits : []).map((entry) => ({
                sha: entry.sha,
                message: (entry.commit && entry.commit.message) || '',
                date: entry.commit && entry.commit.author ? entry.commit.author.date : null,
                author: entry.commit && entry.commit.author ? entry.commit.author.name : '',
            }));
        } catch (error) {
            throw asSyncError(error);
        }
    }

    /**
     * One commit with the patch for every file it touched.
     *
     * @param {string} sha
     * @returns {Promise<{ sha: string, message: string, date: string | null, author: string, files: Array<{ path: string, status: string, additions: number, deletions: number, patch: string }> }>}
     */
    async function getCommit(sha) {
        if (!workspace) {
            throw new SyncError('auth', 'Sign in to GitHub to see history.');
        }
        try {
            const detail = await withToken((token) =>
                ghFetch(`/repos/${workspace.owner}/${workspace.repo}/commits/${encodeURIComponent(sha)}`, {
                    token,
                }),
            );

            const files = (detail && detail.files ? detail.files : []).map((file) => ({
                // Strip the namespace root so the list reads as project paths.
                path: Object.values(KIND_ROOTS).reduce(
                    (acc, root) => (acc.startsWith(`${root}/`) ? acc.slice(root.length + 1) : acc),
                    file.filename,
                ),
                status: file.status || 'modified',
                additions: file.additions || 0,
                deletions: file.deletions || 0,
                patch: file.patch || '',
            }));

            return {
                sha: detail.sha || sha,
                message: (detail.commit && detail.commit.message) || '',
                date: detail.commit && detail.commit.author ? detail.commit.author.date : null,
                author: detail.commit && detail.commit.author ? detail.commit.author.name : '',
                files,
            };
        } catch (error) {
            throw asSyncError(error);
        }
    }

    /**
     * The contents of one file as it was at a given commit, or null.
     *
     * @param {string} sha
     * @param {string} path Path inside the project.
     * @param {string} project
     * @returns {Promise<string | null>}
     */
    async function fileAt(project, path, sha, kind = 'work') {
        if (!workspace) {
            throw new SyncError('auth', 'Sign in to GitHub to see history.');
        }
        let slug;
        let relative;
        try {
            slug = storedProjectName(project);
            relative = safeJoin(path);
        } catch {
            return null;
        }

        try {
            const blob = await withToken((token) =>
                ghFetch(
                    `/repos/${workspace.owner}/${workspace.repo}/contents/` +
                        `${encodeURIComponent(`${repoRoot(kind)}/${slug}/${relative}`)}` +
                        `?ref=${encodeURIComponent(sha)}`,
                    { token },
                ),
            );
            if (!blob || typeof blob.content !== 'string') {
                return null;
            }
            return blob.encoding === 'base64' ? decodeBase64(blob.content) : blob.content;
        } catch (error) {
            const syncError = asSyncError(error);
            if (syncError.kind === 'config') {
                return null;
            }
            throw syncError;
        }
    }

    /**
     * What a commit would contain, diffed against the repository rather than against
     * this device's memory of it.
     *
     * The repository is canonical, so this first reconciles: anything only the
     * repository changed is pulled into the vault, and anything changed on both
     * sides is returned as a conflict for the student to settle before they choose
     * files. Then the previous version of each changed file is read from the
     * repository at HEAD, so the diff shows what GitHub actually holds, not what
     * this device last saw.
     *
     * @param {string} name
     * @param {string} [kind]
     * @returns {Promise<{
     *   paths: Array<{ path: string, status: string, before: string | null, after: string | null, beforeFromRepo?: boolean }>,
     *   conflicts: Array<{ path: string, kind: string, remoteHash: string | null }>,
     *   pulled: string[],
     *   headSha: string | null,
     *   lastCommit: string | null,
     * }>}
     */
    /**
     * Run `work` over `items` with at most `limit` in flight, preserving order.
     *
     * The preview reads one blob per changed file. Done in series that is a round
     * trip per file, which is what made the commit window sit on "Checking for
     * changes" for a project with more than a handful of files.
     *
     * @template T, R
     * @param {T[]} items
     * @param {number} limit
     * @param {(item: T, index: number) => Promise<R>} work
     * @returns {Promise<R[]>}
     */
    async function mapLimit(items, limit, work) {
        const results = new Array(items.length);
        let next = 0;

        const worker = async () => {
            for (;;) {
                const index = next;
                next += 1;
                if (index >= items.length) {
                    return;
                }
                results[index] = await work(items[index], index);
            }
        };

        const runners = [];
        for (let i = 0; i < Math.min(limit, items.length); i += 1) {
            runners.push(worker());
        }
        await Promise.all(runners);
        return results;
    }

    async function previewCommit(name, kind = 'work', resolutions = {}) {
        let project;
        try {
            project = storedProjectName(name);
        } catch {
            throw new SyncError('config', 'That project does not exist.');
        }

        // No repository, or no connection: fall back to what this device knows, so
        // the dialog still works with nothing behind it.
        const localOnly = async () => {
            const only = await dirty(name, kind);
            return { ...only, count: only.paths.length, conflicts: [], pulled: [], headSha: null };
        };

        if (!workspace) {
            return localOnly();
        }

        const snapshotBefore = await vault.readCommitSnapshot(project, { kind });

        // Where the repository is *now*. A remembered answer would let this device
        // commit over a change made elsewhere, so it is always read.
        let headSha = null;
        let unverified = false;
        try {
            headSha = await currentHead();
        } catch (error) {
            const mapped = asSyncError(error);

            // Being told to wait, or to sign in, is not something to paper over.
            if (mapped.kind === 'busy' || mapped.kind === 'auth') {
                throw mapped;
            }

            // Offline, or GitHub unreachable. The dialog can still show what would
            // go if the repository has not moved, compared with the last commit
            // this device saw, as long as it does not pretend to be current.
            unverified = true;
            headSha = snapshotBefore && typeof snapshotBefore.sha === 'string' ? snapshotBefore.sha : null;
            if (headSha === null) {
                return localOnly();
            }
            console.warn('[tphysics] preview is unverified: GitHub could not be read', mapped);
        }

        // If HEAD is still the commit this device last saw, the snapshot already
        // describes the repository. There is nothing to reconcile and nothing to
        // fetch, which is the ordinary case by a wide margin.
        let reconciled = { applied: [], conflicts: [], headSha };
        if (!snapshotMatchesHead(headSha, snapshotBefore)) {
            try {
                reconciled = await preflight(project, resolutions, kind, headSha);
            } catch (error) {
                // A rate limit is not something to work around silently: the student
                // needs to know why nothing can be read, and hammering the API while
                // limited only extends it.
                if (error && (error.rateLimited || error.kind === 'busy')) {
                    throw asSyncError(error);
                }

                // Reconciling failed, but that does not mean the repository cannot
                // be read: HEAD was read a moment ago. Keep the diff measured
                // against it, and only fall back to this device if even that is
                // impossible.
                console.warn('[tphysics] preview could not reconcile', error);
                if (!headSha) {
                    return localOnly();
                }
                reconciled = { applied: [], conflicts: [], headSha };
            }
        }

        const list = await dirty(project, kind);

        // Where the repository has a copy, that is the version to compare with.
        // Fetched concurrently: six at a time is polite to the API and turns a long
        // project into a couple of round trips.
        const canonical = new Map();
        if (workspace && reconciled.headSha) {
            const snapshot = snapshotBefore;

            // When HEAD is still the commit this device last saw, the snapshot is
            // the repository. That is the common case, and it costs no request
            // beyond the ref lookup that said so.
            if (snapshotMatchesHead(reconciled.headSha, snapshot)) {
                for (const [path, content] of snapshotContents(snapshot)) {
                    canonical.set(path, content);
                }
            }

            // Anything the snapshot cannot answer for has to come from the tree.
            // Read it once, then the blobs it names: the tree is cached by commit
            // SHA and the blobs by blob SHA, both immutable.
            const wanted = missingFromSnapshot(
                list.paths.map((entry) => entry.path),
                canonical,
            );

            if (wanted.length > 0) {
                let remote = {};
                try {
                    remote = await remoteProjectHashes(project, reconciled.headSha, kind);
                } catch (error) {
                    if (error && (error.rateLimited || error.kind === 'busy')) {
                        throw asSyncError(error);
                    }
                    remote = {};
                }

                const present = wanted.filter((path) =>
                    Object.prototype.hasOwnProperty.call(remote, path),
                );

                const fetched = await mapLimit(present, 6, async (path) => {
                    try {
                        return await readBlobText(remote[path]);
                    } catch (error) {
                        if (error && (error.rateLimited || error.kind === 'busy')) {
                            throw asSyncError(error);
                        }
                        // Offline, or the file is gone upstream: the snapshot copy,
                        // if any, is still better than nothing.
                        return null;
                    }
                });

                present.forEach((path, index) => {
                    const content = fetched[index];
                    if (typeof content === 'string') {
                        canonical.set(path, content);
                    }
                });
            }
        }

        // Status comes from the two versions, not from this device's memory of the
        // last commit, so a file that already exists upstream is "modified" rather
        // than being announced as new.
        const refined = list.paths.map((entry) => {
            const before = canonical.has(entry.path) ? canonical.get(entry.path) : entry.before;
            return {
                ...entry,
                before,
                status: describeChange(before ?? null, entry.after ?? null),
                beforeFromRepo: canonical.has(entry.path),
            };
        });

        // A file identical on both sides is already up to date. Record that in the
        // snapshot, or it would be offered as changed for ever.
        const converged = refined.filter((entry) => entry.status === 'unchanged');
        if (converged.length > 0) {
            const snapshot = await vault.readCommitSnapshot(project, { kind });
            if (snapshot) {
                const files = { ...(snapshot.files || {}) };
                for (const entry of converged) {
                    if (typeof entry.after !== 'string') {
                        continue;
                    }
                    files[entry.path] = {
                        hash: await gitBlobHash(entry.after),
                        content: entry.after,
                    };
                }
                await vault.writeCommitSnapshot(project, { ...snapshot, files }, { kind });
            }
        }

        const changed = refined.filter((entry) => entry.status !== 'unchanged');

        return {
            paths: changed,
            // The same shape `dirty()` returns, because the callers that only want
            // a number should not have to know which of the two they are holding.
            count: changed.length,
            // True when GitHub could not be read and this is compared with the last
            // commit this device saw. The dialog says so rather than implying the
            // view is current.
            unverified,
            conflicts: reconciled.conflicts,
            pulled: reconciled.applied,
            headSha: reconciled.headSha,
            lastCommit: list.lastCommit,
        };
    }

    /**
     * Throw away this device's uncommitted changes, putting the project back to
     * what the repository holds.
     *
     * This is the destructive counterpart to committing, so it reconciles first:
     * anything only the repository changed is pulled in, and a file changed on both
     * sides is *not* silently thrown away. The caller is told about those conflicts
     * and can either settle them first or leave them alone.
     *
     * A file the repository does not have is deleted, because there is no earlier
     * version to go back to.
     *
     * @param {string} name
     * @param {{ paths?: string[] | null, kind?: string }} [options]
     * @returns {Promise<{ restored: string[], removed: string[], conflicts: Array<{ path: string, kind: string, remoteHash: string | null }> }>}
     */
    async function discard(name, { paths = null, kind = 'work' } = {}) {
        if (!workspace) {
            throw new SyncError('auth', 'Sign in to GitHub first.');
        }

        const preview = await previewCommit(name, kind);
        const project = storedProjectName(name);
        const wanted = Array.isArray(paths) ? new Set(paths) : null;
        const conflictPaths = new Set(
            (preview.conflicts || []).map((entry) => entry.path),
        );
        // A path changed on both sides is never written or deleted here. The
        // copy module filters conflicts before calling, but the destructive
        // function must not depend on its caller remembering to.
        const chosen = preview.paths.filter(
            (entry) =>
                !conflictPaths.has(entry.path) &&
                (wanted === null || wanted.has(entry.path)),
        );

        const snapshot = await vault.readCommitSnapshot(project, { kind });
        const committedFiles = (snapshot && snapshot.files) || {};

        const restored = [];
        const removed = [];

        for (const entry of chosen) {
            if (typeof entry.before === 'string') {
                await vault.writeFile(project, entry.path, entry.before, { kind });
                restored.push(entry.path);
            } else if (entry.before !== null) {
                // Not text and not absent: never write an unknown value into the
                // file. A hash here is the corruption this guard exists for.
                throw new SyncError(
                    'config',
                    'That earlier copy could not be read, so nothing was discarded.',
                );
            } else if (
                committedFiles[entry.path] &&
                snapshotHash(committedFiles[entry.path]) !== null
            ) {
                // The snapshot knows this path but its content is missing, so a
                // deletion could not be shown to be safe.
                throw new SyncError(
                    'config',
                    'That earlier copy could not be read, so nothing was discarded.',
                );
            } else {
                await vault.deleteFile(project, entry.path, { kind });
                removed.push(entry.path);
            }
        }

        // Record what the files now match, or the count on the save button would
        // still describe them as changed.
        const sha = preview.headSha || (snapshot && snapshot.sha) || null;
        if (sha) {
            const files = { ...((snapshot && snapshot.files) || {}) };
            for (const path of restored) {
                const entry = chosen.find((item) => item.path === path);
                files[path] = { hash: await gitBlobHash(entry.before), content: entry.before };
            }
            for (const path of removed) {
                delete files[path];
            }
            await vault.writeCommitSnapshot(project, { sha, files }, { kind });
        }

        emit();

        return {
            restored,
            removed,
            conflicts: preview.conflicts,
        };
    }

    /**
     * True when anything in a project is uncommitted. Used to decide whether to
     * warn before leaving.
     *
     * @param {string} name
     * @returns {Promise<boolean>}
     */
    async function hasUncommitted(name) {
        return (await dirty(name)).count > 0;
    }

    /* -------------------------------------------------------------- */
    /* Projects                                                        */
    /* -------------------------------------------------------------- */

    /**
     * Projects currently in the local vault, newest first.
     *
     * @returns {Promise<Array<{ name: string, updatedAt: number }>>}
     */
    async function listProjects(kind = 'work') {
        try {
            return await vault.listProjects(kind);
        } catch {
            return [];
        }
    }

    /**
     * Read one project's files.
     *
     * @param {string} name
     * @returns {Promise<Record<string, string>>}
     */
    async function readProject(name, kind = 'work') {
        try {
            return await vault.readProject(name, { kind });
        } catch {
            return {};
        }
    }

    /**
     * Write one file into a project. Local only: this never touches the network.
     *
     * This is the call the editor makes on save. Whether and when it becomes a
     * commit is the user's decision, made in the commit prompt.
     *
     * @param {string} name Project name.
     * @param {string} path Path relative to the project.
     * @param {string} content
     * @returns {Promise<void>}
     */
    async function writeFiles(name, path, content, { kind = 'work' } = {}) {
        await vault.writeFile(name, path, content, { kind });
        emit();
    }

    /**
     * Delete a file locally. Its removal from GitHub happens on the next commit,
     * where it shows up as a deleted file.
     *
     * @param {string} name
     * @param {string} path
     * @returns {Promise<void>}
     */
    async function deleteFile(name, path, { kind = 'work' } = {}) {
        await vault.deleteFile(name, path, { kind });
        emit();
    }

    /**
     * Delete a whole project, locally and on GitHub.
     *
     * @param {string} name
     * @returns {Promise<void>}
     */
    async function deleteProject(name, kind = 'work') {
        let project;
        try {
            project = storedProjectName(name);
        } catch {
            return;
        }

        // Deleting a project is a confirmed, destructive action. A program that
        // was committed is only deleted when the repository deletion succeeds:
        // swallowing a remote failure would leave the repository holding the
        // program, and the next pull would write it straight back.
        const snapshot = await vault.readCommitSnapshot(project, { kind });
        const committed = snapshot && snapshot.files ? Object.keys(snapshot.files) : [];

        if (committed.length > 0) {
            if (!workspace || !user) {
                throw new SyncError(
                    'auth',
                    'Connect to GitHub to delete a program that was committed.',
                );
            }

            // Delete every path the repository holds for this program, not just
            // the ones this device remembers. A file added elsewhere would
            // otherwise survive the delete and be pulled back as the program.
            try {
                const remotePaths = await withToken(async (token) => {
                    const head = await getRef({
                        token,
                        owner: workspace.owner,
                        repo: workspace.repo,
                        branch: workspace.branch,
                    });
                    if (!head) {
                        return committed;
                    }
                    const hashes = await remoteProjectHashes(project, head.sha, kind);
                    return Object.keys(hashes);
                });

                const toDelete = remotePaths.length > 0 ? remotePaths : committed;

                await withToken((token) =>
                    commitFiles({
                        token,
                        owner: workspace.owner,
                        repo: workspace.repo,
                        branch: workspace.branch,
                        files: [],
                        deletes: toDelete.map((path) => `${repoRoot(kind)}/${project}/${path}`),
                        message: `Delete ${project}`,
                        identity: identityFor(user),
                    }),
                );
            } catch (error) {
                throw asSyncError(error);
            }
        }

        await vault.deleteProject(project, { kind });
        emit();
    }

    /**
     * Rename a project on this device.
     *
     * A rename is local only, whether or not a workspace is connected. On
     * GitHub a rename is a delete and an add, which the next save of the
     * project expresses naturally; pretending otherwise would put a rename in
     * the history and a delete where the old name used to be.
     *
     * The vault directory and the commit snapshot move together, so the
     * project's history does not appear to vanish. `from` is the name the
     * project is stored under, exactly: startup uses this to bring a
     * hyphenated project onto the snake_case rule.
     *
     * Never throws. A failed rename leaves the project under its old name,
     * which is why the return value says whether it happened.
     *
     * @param {string} from The stored name.
     * @param {string} to The new name.
     * @param {string} [kind]
     * @returns {Promise<boolean>} True when the project now lives under `to`.
     */
    async function renameProject(from, to, kind = 'work') {
        let target;
        try {
            target = normalizeProjectName(to);
        } catch (error) {
            console.warn('[tphysics] rename', from, to, error);
            return false;
        }

        if (typeof from !== 'string' || from === '') {
            console.warn('[tphysics] rename', from, to);
            return false;
        }
        if (from === target) {
            return true;
        }

        try {
            await vault.renameProject(from, target, { kind });
        } catch (error) {
            console.warn('[tphysics] rename', from, target, error);
            return false;
        }

        try {
            await vault.renameCommitSnapshot(from, target, { kind });
        } catch (error) {
            // The files moved; only the record of what was last committed is
            // still under the old name. That costs a dirty check, not the work.
            console.warn('[tphysics] rename', from, target, error);
        }

        emit();
        return true;
    }

    return {
        get status() {
            return status;
        },
        get identity() {
            return user ? { login: user.login, name: user.name || user.login } : null;
        },
        get workspace() {
            return workspace ? { owner: workspace.owner, repo: workspace.repo } : null;
        },
        get error() {
            return lastError;
        },
        get committing() {
            return committing;
        },
        subscribe,
        onStatus: subscribe,
        beginSignIn,
        cancelSignIn,
        connect,
        createWorkspace,
        pull,
        listProjects,
        readProject,
        writeFiles,
        deleteFile,
        deleteProject,
        renameProject,
        dirty,
        previewCommit,
        discard,
        preflight,
        commit,
        hasUncommitted,
        listCommits,
        getCommit,
        fileAt,
        disconnect,
    };
}

export { REPO_NAME as DEFAULT_REPO_NAME };
export const WORK_DIR = WORK_ROOT;
export const constants = { WORK_ROOT, REPO_NAME };
