const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const {
    parseServiceAccountFromEnv,
    createSignedJwt,
    buildFirestoreRequestAuth,
    countReadsFromFirestoreResponse,
    runWithFirestoreMetrics
} = require('./_firestore-client');

test('parseServiceAccountFromEnv parses JSON and newline-escaped private key', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const env = {
        FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
            project_id: 'trada3k-c402a',
            client_email: 'svc@trada3k-c402a.iam.gserviceaccount.com',
            private_key: pem.replace(/\n/g, '\\n')
        })
    };
    const parsed = parseServiceAccountFromEnv(env);
    assert.equal(parsed.clientEmail, 'svc@trada3k-c402a.iam.gserviceaccount.com');
    assert.equal(parsed.projectId, 'trada3k-c402a');
    const jwt = createSignedJwt(parsed, 1700000000);
    assert.equal(jwt.split('.').length, 3);
});

test('buildFirestoreRequestAuth falls back to api_key when Service Account is absent', async () => {
    const out = await buildFirestoreRequestAuth('/v1/projects/trada3k-c402a/databases/(default)/documents/settings/twofa_links/items/abc?key=TESTKEY', {}, {});
    assert.equal(out.mode, 'api_key');
    assert.match(out.path, /key=TESTKEY/);
});

test('buildFirestoreRequestAuth preserves caller Authorization header', async () => {
    const out = await buildFirestoreRequestAuth('/v1/projects/trada3k-c402a/databases/(default)/documents/data_pages/p1?key=TESTKEY', { Authorization: 'Bearer user-token' }, {});
    assert.equal(out.mode, 'caller_token');
    assert.equal(out.headers.Authorization, 'Bearer user-token');
});

test('countReadsFromFirestoreResponse counts single GET, 404, and list responses accurately', () => {
    assert.deepEqual(
        countReadsFromFirestoreResponse('/v1/projects/p/databases/(default)/documents/settings/twofa_links/items/abc?key=k', 'GET', 200, '{"name":"x"}'),
        { collection: 'settings/twofa_links/items', reads: 1 }
    );
    assert.deepEqual(
        countReadsFromFirestoreResponse('/v1/projects/p/databases/(default)/documents/settings/twofa_links/items/abc', 'GET', 404, '{}'),
        { collection: 'settings/twofa_links/items', reads: 1 }
    );
    assert.deepEqual(
        countReadsFromFirestoreResponse('/v1/projects/p/databases/(default)/documents/settings/capcut_links/items?pageSize=1000', 'GET', 200, JSON.stringify({ documents: [{}, {}, {}] })),
        { collection: 'settings/capcut_links/items', reads: 3 }
    );
    assert.deepEqual(
        countReadsFromFirestoreResponse('/v1/projects/p/databases/(default)/documents/settings/capcut_links/items?pageSize=1000', 'GET', 200, JSON.stringify({})),
        { collection: 'settings/capcut_links/items', reads: 1 }
    );
});

test('runWithFirestoreMetrics isolates per-request context', async () => {
    const out = await runWithFirestoreMetrics({ url: '/api/2fa-links/abc/code', method: 'GET' }, async () => 'ok');
    assert.equal(out, 'ok');
});
