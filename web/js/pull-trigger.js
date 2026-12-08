/*
 * When background catch-up should pull.
 *
 * Pure, so the rule can be tested without a browser or GitHub. The important
 * parts are that `offline` never triggers (there is no network to pull with), a
 * success is remembered per workspace, and a workspace change or reconnect is a
 * fresh reason to pull.
 */

/**
 * @param {{
 *   status?: string,
 *   previousStatus?: string,
 *   workspaceKey?: string,
 *   previousWorkspaceKey?: string,
 *   pulledFor?: string | null,
 * }} input
 * @returns {boolean}
 */
export function shouldPull({
    status,
    previousStatus,
    workspaceKey,
    previousWorkspaceKey,
    pulledFor = null,
} = {}) {
    if (status !== 'connected') {
        return false;
    }
    if (typeof workspaceKey !== 'string' || workspaceKey === '') {
        return false;
    }
    if (pulledFor === workspaceKey) {
        return false;
    }
    return status !== previousStatus || workspaceKey !== previousWorkspaceKey;
}
