/**
 * Deployment configuration.
 *
 * `clientId` is the public client id of the tphysics GitHub OAuth App. It is not
 * a secret. The App must have "Enable Device Flow" ticked or every request comes
 * back with `device_flow_disabled`.
 *
 * `shimBase` is the Cloudflare relay in `relay/` that adds CORS to GitHub's two
 * device-flow endpoints. Both values are empty until the owner creates the app
 * and deploys the relay; the connection control stays hidden until they are set.
 */
export const CONFIG = {
    clientId: '',
    shimBase: '',
    apiBase: 'https://api.github.com',
    apiVersion: '2026-03-10',
    scopes: ['repo', 'offline_access'],
};

/**
 * Whether this copy has the two public values GitHub sign-in needs.
 *
 * Pure so the rule can be tested without a browser.
 *
 * @param {{ clientId?: unknown, shimBase?: unknown }} [config]
 * @returns {boolean}
 */
export function githubConfigured(config = CONFIG) {
    return Boolean(
        config &&
            typeof config.clientId === 'string' &&
            config.clientId !== '' &&
            typeof config.shimBase === 'string' &&
            config.shimBase !== '',
    );
}

/**
 * Whether the connection control should be shown at all.
 *
 * A configured copy always shows it. An unconfigured copy still shows it when
 * this device holds a session, so "Forget this device" cannot become
 * unreachable just because the owner emptied the config.
 *
 * @param {{ configured: boolean, status?: string, hasIdentity?: boolean }} input
 * @returns {boolean}
 */
export function showSyncControl({ configured, status, hasIdentity } = {}) {
    if (configured) {
        return true;
    }
    if (hasIdentity) {
        return true;
    }
    return status === 'connected' || status === 'offline' || status === 'error';
}
