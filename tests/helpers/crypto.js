/**
 * Node 18 does not expose `crypto` as a global to ES modules, but the sync core
 * hashes blobs with `crypto.subtle`. Import this once in any suite that reaches
 * `sync.js`.
 */
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) {
    globalThis.crypto = webcrypto;
}
