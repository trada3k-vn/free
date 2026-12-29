const https = require('https');
const crypto = require('crypto');
const { AsyncLocalStorage } = require('async_hooks');

const DEFAULT_PROJECT_ID = String(process.env.FIREBASE_PROJECT_ID || 'trada3k-c402a').trim();
const DEFAULT_API_KEY = String(process.env.FIREBASE_API_KEY || 'AIzaSyAVV-3HxGFpT_eiAri1SGPWGwu3EL8On58').trim();
const DATASTORE_SCOPE = 'https://www.googleapis.com/auth/datastore';
const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const TOKEN_REFRESH_MARGIN_MS = 60 * 1000;

const metricsStorage = new AsyncLocalStorage();
let cachedToken = null;
let inflightTokenPromise = null;

function base64UrlEncode(input) {
    return Buffer.from(input)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/g, '');
}

function parseServiceAccountFromEnv(env = process.env) {
    const rawJson = String(env.FIREBASE_SERVICE_ACCOUNT_JSON || env.GOOGLE_APPLICATION_CREDENTIALS_JSON || '').trim();
    if (rawJson) {
        let parsed = null;
        try {
            parsed = JSON.parse(rawJson);
        } catch (_err) {
            const decoded = Buffer.from(rawJson, 'base64').toString('utf8');
            parsed = JSON.parse(decoded);
        }
        const clientEmail = String(parsed && parsed.client_email || '').trim();
        const privateKey = String(parsed && parsed.private_key || '').replace(/\\n/g, '\n').trim();
        const projectId = String(parsed && parsed.project_id || DEFAULT_PROJECT_ID).trim();
        if (clientEmail && privateKey) {
            return { clientEmail, privateKey, projectId };
        }
    }

    const clientEmail = String(env.FIREBASE_CLIENT_EMAIL || '').trim();
    const privateKey = String(env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
    if (clientEmail && privateKey) {
        return { clientEmail, privateKey, projectId: DEFAULT_PROJECT_ID };
    }
    return null;
}

function createSignedJwt(serviceAccount, nowSec = Math.floor(Date.now() / 1000)) {
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const payload = base64UrlEncode(JSON.stringify({
        iss: serviceAccount.clientEmail,
        sub: serviceAccount.clientEmail,
        aud: OAUTH_TOKEN_URL,
        scope: DATASTORE_SCOPE,
        iat: nowSec,
        exp: nowSec + 3600
    }));
    const signingInput = `${header}.${payload}`;
    const signature = crypto.createSign('RSA-SHA256').update(signingInput).sign(serviceAccount.privateKey);
    return `${signingInput}.${base64UrlEncode(signature)}`;
}

function httpRequest(options, body = '') {
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ statusCode: Number(res.statusCode || 0), body: data }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

async function fetchServiceAccountAccessToken(serviceAccount) {
    if (cachedToken && cachedToken.clientEmail === serviceAccount.clientEmail && cachedToken.expiresAt > Date.now() + TOKEN_REFRESH_MARGIN_MS) {
        return cachedToken.accessToken;
    }
    if (inflightTokenPromise) return inflightTokenPromise;

    inflightTokenPromise = (async () => {
        const assertion = createSignedJwt(serviceAccount);
        const formBody = `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${encodeURIComponent(assertion)}`;
        const response = await httpRequest({
            hostname: 'oauth2.googleapis.com',
            port: 443,
            path: '/token',
            method: 'POST',
            headers: {
                'Content-Type': 'application/x-www-form-urlencoded',
                'Content-Length': Buffer.byteLength(formBody)
            }
        }, formBody);
        if (response.statusCode < 200 || response.statusCode >= 300) {
            throw new Error(`Failed to obtain Firebase Service Account token (${response.statusCode})`);
        }
        const parsed = JSON.parse(response.body || '{}');
        const accessToken = String(parsed.access_token || '').trim();
        const expiresIn = Math.max(60, Number(parsed.expires_in || 3600) || 3600);
        if (!accessToken) throw new Error('Empty access_token from Google OAuth2');
        cachedToken = {
            clientEmail: serviceAccount.clientEmail,
            accessToken,
            expiresAt: Date.now() + expiresIn * 1000
        };
        return accessToken;
    })();

    try {
        return await inflightTokenPromise;
    } finally {
        inflightTokenPromise = null;
    }
}

function stripKeyParam(rawPath = '') {
    const [pathname, rawQuery = ''] = String(rawPath || '').split('?');
    if (!rawQuery) return { pathname, query: '' };
    const params = new URLSearchParams(rawQuery);
    params.delete('key');
    const query = params.toString();
    return { pathname, query };
}

function extractCollectionFromPath(pathname = '') {
    const marker = '/documents/';
    const idx = pathname.indexOf(marker);
    if (idx < 0) return 'unknown';
    let rel = pathname.slice(idx + marker.length).split(':')[0].replace(/^\/+|\/+$/g, '');
    const parts = rel.split('/').filter(Boolean);
    // Even number of segments means document path (col/doc or col/doc/subcol/subdoc) -> strip last doc id
    if (parts.length >= 2 && parts.length % 2 === 0) {
        return parts.slice(0, -1).join('/');
    }
    return parts.join('/') || 'unknown';
}

function countReadsFromFirestoreResponse(rawPath = '', method = 'GET', statusCode = 0, body = '') {
    const upperMethod = String(method || 'GET').toUpperCase();
    const { pathname, query } = stripKeyParam(rawPath);
    const collection = extractCollectionFromPath(pathname);

    if (upperMethod === 'GET') {
        // List collection (pageSize or odd number of segments after /documents/)
        const marker = '/documents/';
        const idx = pathname.indexOf(marker);
        const rel = idx >= 0 ? pathname.slice(idx + marker.length).replace(/^\/+|\/+$/g, '') : '';
        const segments = rel.split('/').filter(Boolean);
        const isList = segments.length % 2 === 1 || /(?:^|&)pageSize=/.test(query);
        if (isList) {
            if (statusCode < 200 || statusCode >= 300) return { collection, reads: 0 };
            try {
                const parsed = JSON.parse(body || '{}');
                const docs = Array.isArray(parsed.documents) ? parsed.documents.length : 0;
                return { collection, reads: Math.max(1, docs) };
            } catch (_e) {
                return { collection, reads: 1 };
            }
        }
        // Single document GET: 200 or 404 both count as 1 read in Firestore
        if ((statusCode >= 200 && statusCode < 300) || statusCode === 404) {
            return { collection, reads: 1 };
        }
        return { collection, reads: 0 };
    }

    if (upperMethod === 'POST' && pathname.endsWith(':runQuery') && statusCode >= 200 && statusCode < 300) {
        try {
            const parsed = JSON.parse(body || '[]');
            const rows = Array.isArray(parsed) ? parsed.filter((r) => r && r.document).length : 0;
            return { collection, reads: Math.max(1, rows) };
        } catch (_e) {
            return { collection, reads: 1 };
        }
    }

    return { collection, reads: 0 };
}

function recordFirestoreMetric(rawPath, method, statusCode, body) {
    const store = metricsStorage.getStore();
    if (!store) return;
    const { collection, reads } = countReadsFromFirestoreResponse(rawPath, method, statusCode, body);
    if (reads <= 0) return;
    store.reads += reads;
    store.collections[collection] = (store.collections[collection] || 0) + reads;
}

async function runWithFirestoreMetrics(req, handler) {
    const route = String((req && req.url) || '/').split('?')[0];
    const method = String((req && req.method) || 'GET').toUpperCase();
    const store = { route, method, reads: 0, collections: Object.create(null) };
    return metricsStorage.run(store, async () => {
        try {
            return await handler();
        } finally {
            if (store.reads > 0) {
                console.info(JSON.stringify({
                    tag: 'fs_reads',
                    route: store.route,
                    method: store.method,
                    reads: store.reads,
                    collections: store.collections
                }));
            }
        }
    });
}

async function buildFirestoreRequestAuth(rawPath = '', customHeaders = {}, env = process.env) {
    const headers = { ...(customHeaders || {}) };
    const hasCallerAuth = Object.keys(headers).some((k) => k.toLowerCase() === 'authorization');
    const serviceAccount = !hasCallerAuth ? parseServiceAccountFromEnv(env) : null;

    if (serviceAccount) {
        const token = await fetchServiceAccountAccessToken(serviceAccount);
        const { pathname, query } = stripKeyParam(rawPath);
        headers.Authorization = `Bearer ${token}`;
        return {
            path: query ? `${pathname}?${query}` : pathname,
            headers,
            mode: 'service_account'
        };
    }

    if (!hasCallerAuth && !/[?&]key=/.test(rawPath)) {
        const sep = rawPath.includes('?') ? '&' : '?';
        return {
            path: `${rawPath}${sep}key=${encodeURIComponent(DEFAULT_API_KEY)}`,
            headers,
            mode: 'api_key'
        };
    }

    return { path: rawPath, headers, mode: hasCallerAuth ? 'caller_token' : 'api_key' };
}

async function firestoreRequest(options = {}, body = '') {
    const hostname = options.hostname || 'firestore.googleapis.com';
    const rawPath = String(options.path || '');
    const method = String(options.method || 'GET').toUpperCase();
    const isFirestore = hostname === 'firestore.googleapis.com';
    const authPrepared = isFirestore
        ? await buildFirestoreRequestAuth(rawPath, options.headers || {})
        : { path: rawPath, headers: { ...(options.headers || {}) }, mode: 'passthrough' };
    const reqOptions = {
        hostname,
        port: options.port || 443,
        path: authPrepared.path,
        method,
        headers: authPrepared.headers
    };
    const response = await httpRequest(reqOptions, body);
    if (isFirestore) {
        recordFirestoreMetric(authPrepared.path, method, response.statusCode, response.body);
    }
    return response;
}

function clearCachedTokenForTest() {
    cachedToken = null;
}

module.exports = {
    DEFAULT_PROJECT_ID,
    DEFAULT_API_KEY,
    parseServiceAccountFromEnv,
    createSignedJwt,
    buildFirestoreRequestAuth,
    countReadsFromFirestoreResponse,
    runWithFirestoreMetrics,
    firestoreRequest,
    clearCachedTokenForTest
};
