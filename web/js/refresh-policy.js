/*
 * What a failed token refresh means.
 *
 * An expired access token is refreshed every eight hours when `offline_access`
 * is in effect. A refresh that cannot reach the relay is not an expiry: keeping
 * the token and reporting `offline` lets the next request retry. Only GitHub
 * rejecting the refresh token should make the student sign in again.
 *
 * Pure so the classification can be tested without a network.
 */

/**
 * @param {unknown} error
 * @returns {'network' | 'auth'}
 */
export function refreshOutcome(error) {
    if (!error) {
        return 'auth';
    }
    if (error.name === 'TypeError') {
        // fetch rejects with TypeError when the request cannot be made.
        return 'network';
    }
    // A 200-with-error body has no HTTP status but does carry GitHub's OAuth
    // code. `bad_refresh_token`/`expired_token`/`access_denied` mean the grant
    // is gone and the student has to sign in again.
    if (
        typeof error.code === 'string' &&
        error.code !== '' &&
        error.code !== 'http_error' &&
        error.code !== 'unknown_error'
    ) {
        return 'auth';
    }
    if (typeof error.status === 'number') {
        if (error.status === 0 || error.status >= 500) {
            return 'network';
        }
        if (error.status === 403 || error.status === 429) {
            // GitHub is busy or the relay is refusing; not proof of expiry.
            return 'network';
        }
    }
    return 'auth';
}
