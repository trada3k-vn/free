const https = require('https');
const crypto = require('crypto');
const {
    SHARE_COOKIE_SLOTS,
    readShareById,
    sanitizeShareCookies,
    updateShareCookies,
    rotateShareCookies
} = require('./_getlink-share-store');
const {
    createSheetImportState,
    normalizeSheetImportState,
    runSheetImportChunk,
    buildSheetImportResult,
    normalizeSheetSlots
} = require('./_getlink-sheet-cookie-import');
const { isSheetAccessEnabled, readWarningConfig } = require('./_getlink-warning-config-store');
const { normalizeFixMode, recordSuccessfulFix, assertFixLimitAllowed } = require('./_getlink-fix-history-store');

const FIREBASE_PROJECT_ID = 'trada3k-c402a';
const FIREBASE_API_KEY = 'AIzaSyAVV-3HxGFpT_eiAri1SGPWGwu3EL8On58';
const COLL_GETLINK_OPERATIONS = 'settings/getlink_operations/items';
const COLL_GETLINK_ACTIVE_OPERATIONS = 'settings/getlink_active_operations/items';
const COOKIE_SLOT_WRITE_RETRIES = 2;
const OPERATION_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const ACTIVE_OPERATION_STALE_MS = Math.max(60 * 1000, Number(process.env.GETLINK_ACTIVE_OPERATION_STALE_MS || 15 * 60 * 1000));

function httpRequest(options, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(options, (res) => {
            let data = '';
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => resolve({ statusCode: res.statusCode || 0, body: data }));
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });
}

function firestoreDocPath(docPath) {
    return `/v1/projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${docPath}?key=${FIREBASE_API_KEY}`;
}

function buildOperationDocPath(operationId = '') {
    return `${COLL_GETLINK_OPERATIONS}/${encodeURIComponent(String(operationId || '').trim())}`;
}

function buildActiveOperationDocPath(shareId = '') {
    return `${COLL_GETLINK_ACTIVE_OPERATIONS}/${encodeURIComponent(String(shareId || '').trim())}`;
}

function toStringValue(value = '') {
    return { stringValue: String(value || '') };
}

function toTimestampValue(value = '') {
    const ms = Date.parse(String(value || ''));
    return { timestampValue: new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString() };
}

function parseFirestoreString(valueObj = null) {
    if (!valueObj || typeof valueObj !== 'object') return '';
    if (typeof valueObj.stringValue === 'string') return valueObj.stringValue;
    return '';
}

function parseFirestoreTimestamp(valueObj = null) {
    if (!valueObj || typeof valueObj !== 'object') return '';
    return typeof valueObj.timestampValue === 'string' ? valueObj.timestampValue : '';
}

async function readDoc(docPath) {
    const response = await httpRequest({
        hostname: 'firestore.googleapis.com',
        port: 443,
        path: firestoreDocPath(docPath),
        method: 'GET'
    });
    if (response.statusCode === 404) return null;
    if (response.statusCode < 200 || response.statusCode >= 300) {
        const err = new Error('Failed to read getlink operation doc');
        err.httpStatus = response.statusCode || 500;
        throw err;
    }
    try {
        return JSON.parse(response.body || '{}');
    } catch (error) {
        return null;
    }
}

async function patchDoc(docPath, fields) {
    const payload = JSON.stringify({ fields });
    const response = await httpRequest({
        hostname: 'firestore.googleapis.com',
        port: 443,
        path: firestoreDocPath(docPath),
        method: 'PATCH',
        headers: {
            'Content-Type': 'application/json',
            'Content-Length': Buffer.byteLength(payload)
        }
    }, payload);
    return response.statusCode >= 200 && response.statusCode < 300;
}

async function deleteDoc(docPath) {
    const response = await httpRequest({
        hostname: 'firestore.googleapis.com', port: 443,
        path: firestoreDocPath(docPath), method: 'DELETE'
    });
    return response.statusCode === 404 || (response.statusCode >= 200 && response.statusCode < 300);
}

async function clearActiveOperationPointer(shareId = '', operationId = '') {
    const doc = await readDoc(buildActiveOperationDocPath(shareId));
    const pointedId = doc && doc.fields ? parseFirestoreString(doc.fields.operationId) : '';
    if (pointedId && pointedId === String(operationId || '').trim()) {
        await deleteDoc(buildActiveOperationDocPath(shareId));
    }
}

function generateOperationId() {
    return crypto.randomBytes(12).toString('base64url').slice(0, 18);
}

function generateOperationToken() {
    return crypto.randomBytes(18).toString('base64url');
}

function parseOperationState(raw = '') {
    const text = String(raw || '').trim();
    if (!text) return {};
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
        return {};
    }
}

function mapOperationFieldsToRecord(fields = {}) {
    return {
        id: parseFirestoreString(fields.id),
        token: parseFirestoreString(fields.token),
        type: parseFirestoreString(fields.type),
        status: parseFirestoreString(fields.status) || 'pending',
        scope: parseFirestoreString(fields.scope),
        shareId: parseFirestoreString(fields.shareId),
        phase: parseFirestoreString(fields.phase),
        message: parseFirestoreString(fields.message),
        lastError: parseFirestoreString(fields.lastError),
        errorCode: parseFirestoreString(fields.errorCode),
        errorHttpStatus: Math.max(0, Number(parseFirestoreString(fields.errorHttpStatus) || 0) || 0),
        errorSlot: parseFirestoreString(fields.errorSlot),
        errorAttempts: Math.max(0, Number(parseFirestoreString(fields.errorAttempts) || 0) || 0),
        createdAt: parseFirestoreString(fields.createdAt),
        updatedAt: parseFirestoreString(fields.updatedAt),
        operationExpiresAt: parseFirestoreTimestamp(fields.operationExpiresAt),
        state: parseOperationState(parseFirestoreString(fields.stateJson))
    };
}

function mapOperationRecordToFields(record = {}) {
    return {
        id: toStringValue(record.id || ''),
        token: toStringValue(record.token || ''),
        type: toStringValue(record.type || ''),
        status: toStringValue(record.status || 'pending'),
        scope: toStringValue(record.scope || ''),
        shareId: toStringValue(record.shareId || ''),
        phase: toStringValue(record.phase || ''),
        message: toStringValue(record.message || ''),
        lastError: toStringValue(record.lastError || ''),
        errorCode: toStringValue(record.errorCode || ''),
        errorHttpStatus: toStringValue(record.errorHttpStatus || ''),
        errorSlot: toStringValue(record.errorSlot || ''),
        errorAttempts: toStringValue(record.errorAttempts || ''),
        createdAt: toStringValue(record.createdAt || ''),
        updatedAt: toStringValue(record.updatedAt || ''),
        operationExpiresAt: toTimestampValue(record.operationExpiresAt || record.createdAt),
        stateJson: toStringValue(JSON.stringify(record.state && typeof record.state === 'object' ? record.state : {}))
    };
}

async function readGetlinkOperationById(operationId = '') {
    const id = String(operationId || '').trim();
    if (!id) return null;
    const doc = await readDoc(buildOperationDocPath(id));
    if (!doc || !doc.fields) return null;
    const mapped = mapOperationFieldsToRecord(doc.fields || {});
    if (!mapped.id) mapped.id = id;
    return mapped;
}

async function saveGetlinkOperation(record = {}) {
    const next = {
        ...record,
        updatedAt: new Date().toISOString()
    };
    if (!next.createdAt) next.createdAt = next.updatedAt;
    const ok = await patchDoc(buildOperationDocPath(next.id), mapOperationRecordToFields(next));
    if (!ok) {
        const err = new Error('Failed to save getlink operation');
        err.httpStatus = 500;
        throw err;
    }
    if (next.shareId && (next.type === 'auto_fix' || next.type === 'overload_fix')
        && (next.status === 'completed' || next.status === 'failed' || next.status === 'cancelled')) {
        await clearActiveOperationPointer(next.shareId, next.id);
    }
    return next;
}

async function cancelGetlinkOperation(operationInput = {}) {
    const operation = operationInput && typeof operationInput === 'object'
        ? { ...operationInput }
        : null;
    if (!operation || !operation.id) {
        const err = new Error('Getlink operation not found');
        err.httpStatus = 404;
        throw err;
    }
    if (operation.status === 'completed' || operation.status === 'failed' || operation.status === 'cancelled') {
        return operation;
    }
    operation.status = 'cancelled';
    operation.phase = 'cancelled';
    operation.message = operation.type === 'sheet_check'
        ? 'Da huy check Google Sheet.'
        : 'Da huy nhap tai khoan tu Google Sheet.';
    operation.lastError = '';
    operation.errorCode = '';
    operation.errorHttpStatus = 0;
    return saveGetlinkOperation(operation);
}

async function createGetlinkOperation(input = {}) {
    const type = String(input.type || '').trim();
    if (!type) {
        const err = new Error('Invalid getlink operation type');
        err.httpStatus = 400;
        throw err;
    }

    const createdAt = new Date().toISOString();
    const operation = {
        id: generateOperationId(),
        token: generateOperationToken(),
        type,
        status: 'pending',
        scope: String(input.scope || '').trim(),
        shareId: String(input.shareId || '').trim(),
        phase: 'pending',
        message: String(input.message || '').trim(),
        lastError: '',
        errorCode: '',
        errorHttpStatus: 0,
        errorSlot: '',
        errorAttempts: 0,
        createdAt,
        operationExpiresAt: new Date(Date.parse(createdAt) + OPERATION_RETENTION_MS).toISOString(),
        updatedAt: '',
        state: input.state && typeof input.state === 'object' ? input.state : {}
    };
    return saveGetlinkOperation(operation);
}

async function createOrReuseShareOperation(input = {}) {
    const shareId = String(input.shareId || '').trim();
    if (!shareId) throw new Error('Missing shareId for getlink operation');
    const activeDoc = await readDoc(buildActiveOperationDocPath(shareId));
    const activeId = activeDoc && activeDoc.fields ? parseFirestoreString(activeDoc.fields.operationId) : '';
    if (activeId) {
        const existing = await readGetlinkOperationById(activeId);
        if (existing && (existing.status === 'pending' || existing.status === 'running')) {
            const updatedMs = Date.parse(existing.updatedAt || existing.createdAt || '');
            if (Number.isFinite(updatedMs) && Date.now() - updatedMs <= ACTIVE_OPERATION_STALE_MS) {
                return { ...existing, reused: true };
            }
            // A crashed Vercel request cannot update this operation again.
            // Mark it stale before releasing the link for a fresh operation.
            await saveGetlinkOperation({
                ...existing,
                status: 'failed', phase: 'stale',
                message: 'Getlink operation expired before completion.',
                lastError: 'Getlink operation expired before completion.',
                errorCode: 'OPERATION_STALE', errorHttpStatus: 504
            });
        }
        await deleteDoc(buildActiveOperationDocPath(shareId));
    }
    const operation = await createGetlinkOperation(input);
    const pointerSaved = await patchDoc(buildActiveOperationDocPath(shareId), {
        operationId: toStringValue(operation.id),
        updatedAt: toStringValue(operation.updatedAt || operation.createdAt)
    });
    if (!pointerSaved) {
        const error = new Error('Failed to reserve getlink operation');
        error.httpStatus = 500;
        throw error;
    }
    return operation;
}

function normalizeOperationResultTimings(result = {}) {
    const source = result && typeof result === 'object' ? result.timings : null;
    return source && typeof source === 'object'
        ? {
            sheetFetchMs: Math.max(0, Number(source.sheetFetchMs || 0) || 0),
            cookieCheckMs: Math.max(0, Number(source.cookieCheckMs || 0) || 0),
            sheetUpdateMs: Math.max(0, Number(source.sheetUpdateMs || 0) || 0),
            shareUpdateMs: Math.max(0, Number(source.shareUpdateMs || 0) || 0),
            totalMs: Math.max(0, Number(source.totalMs || 0) || 0)
        }
        : {
            sheetFetchMs: 0,
            cookieCheckMs: 0,
            sheetUpdateMs: 0,
            shareUpdateMs: 0,
            totalMs: 0
        };
}

function getGetlinkOperationErrorCode(error = null) {
    const existing = String(error && error.code ? error.code : '').trim();
    if (existing) return existing;
    const message = String(error && error.message ? error.message : '').trim().toLowerCase();
    if (message.includes('timeout') || message.includes('timed out')) return 'APPS_SCRIPT_TIMEOUT';
    if (message.includes('apps script') || message.includes('google sheet')) return 'APPS_SCRIPT_ERROR';
    if (message.includes('cookie')) return 'COOKIE_CHECK_FAILED';
    if (message.includes('configured') || message.includes('cau hinh')) return 'SHEET_CONFIG_ERROR';
    return 'GETLINK_OPERATION_FAILED';
}

function buildAutoFixCookies(assigned = []) {
    const nextCookies = {};
    (Array.isArray(assigned) ? assigned : []).forEach((item) => {
        const slot = String(item && item.slot ? item.slot : '').trim();
        if (slot !== 'primary') return;
        nextCookies[slot] = String(item && item.cookie ? item.cookie : '').trim();
    });
    return nextCookies;
}

function buildAssignedSlotCookies(assigned = []) {
    const nextCookies = {};
    (Array.isArray(assigned) ? assigned : []).forEach((item) => {
        const slot = String(item && item.slot ? item.slot : '').trim();
        if (!slot || !SHARE_COOKIE_SLOTS.includes(slot)) return;
        nextCookies[slot] = String(item && item.cookie ? item.cookie : '').trim();
    });
    return nextCookies;
}

function countNonEmptyShareCookieSlots(record = null) {
    const cookies = sanitizeShareCookies(record && record.cookies ? record.cookies : {});
    return SHARE_COOKIE_SLOTS.filter((slot) => !!cookies[slot]).length;
}

function createCookieSlotError(code, message, details = {}) {
    const error = new Error(String(message || 'Tai khoan slot write failed').trim());
    error.code = String(code || 'COOKIE_SLOT_WRITE_FAILED').trim();
    error.httpStatus = 409;
    error.cookieSlotDetails = {
        slot: String(details.slot || '').trim(),
        attempts: Math.max(0, Number(details.attempts || 0) || 0),
        cookieLength: Math.max(0, Number(details.cookieLength || 0) || 0),
        nonEmptyBefore: Math.max(0, Number(details.nonEmptyBefore || 0) || 0),
        nonEmptyAfter: Math.max(0, Number(details.nonEmptyAfter || 0) || 0)
    };
    return error;
}

async function writeAndVerifyOverloadCookieSlot(shareId = '', assigned = [], options = {}) {
    const cookiesToWrite = buildAssignedSlotCookies(assigned);
    const targetSlot = Object.keys(cookiesToWrite)[0] || '';
    const expectedCookie = targetSlot ? String(cookiesToWrite[targetSlot] || '').trim() : '';
    const requireTwoCookies = options.requireTwoCookies !== false;
    if (!targetSlot || !expectedCookie) {
        throw createCookieSlotError('COOKIE_SLOT_WRITE_FAILED', 'Khong co tai khoan hop le de ghi vao slot chet.', {
            slot: targetSlot,
            attempts: 0,
            cookieLength: expectedCookie.length
        });
    }

    const beforeRecord = await readShareById(shareId);
    const nonEmptyBefore = countNonEmptyShareCookieSlots(beforeRecord);
    let lastRecord = beforeRecord;
    let lastNonEmptyAfter = nonEmptyBefore;

    for (let attempt = 1; attempt <= COOKIE_SLOT_WRITE_RETRIES + 1; attempt += 1) {
        try {
            lastRecord = await updateShareCookies(shareId, cookiesToWrite, 'guest-overload-fix-refill');
        } catch (error) {
            console.warn('[getlink overload fix] cookie slot write failed', {
                shareId,
                slot: targetSlot,
                attempt,
                maxAttempts: COOKIE_SLOT_WRITE_RETRIES + 1,
                cookieLength: expectedCookie.length,
                nonEmptyBefore
            });
            if (attempt > COOKIE_SLOT_WRITE_RETRIES) {
                throw createCookieSlotError('COOKIE_SLOT_WRITE_FAILED', 'Khong ghi duoc tai khoan vao slot chet.', {
                    slot: targetSlot,
                    attempts: attempt,
                    cookieLength: expectedCookie.length,
                    nonEmptyBefore,
                    nonEmptyAfter: lastNonEmptyAfter
                });
            }
            continue;
        }

        let readBack = null;
        try {
            readBack = await readShareById(shareId);
        } catch (error) {
            console.warn('[getlink overload fix] cookie slot read-back failed', {
                shareId,
                slot: targetSlot,
                attempt,
                maxAttempts: COOKIE_SLOT_WRITE_RETRIES + 1,
                cookieLength: expectedCookie.length,
                nonEmptyBefore,
                errorStatus: Math.max(0, Number(error && (error.httpStatus || error.statusCode) || 0) || 0)
            });
            if (attempt > COOKIE_SLOT_WRITE_RETRIES) {
                throw createCookieSlotError('COOKIE_SLOT_WRITE_FAILED', 'Khong doc lai duoc slot tai khoan sau khi ghi.', {
                    slot: targetSlot,
                    attempts: attempt,
                    cookieLength: expectedCookie.length,
                    nonEmptyBefore,
                    nonEmptyAfter: lastNonEmptyAfter
                });
            }
            continue;
        }
        lastRecord = readBack || lastRecord;
        const readBackCookies = sanitizeShareCookies(lastRecord && lastRecord.cookies ? lastRecord.cookies : {});
        lastNonEmptyAfter = countNonEmptyShareCookieSlots(lastRecord);
        const slotMatches = readBackCookies[targetSlot] === expectedCookie;
        const hasTwoCookies = lastNonEmptyAfter >= 2;

        console.info('[getlink overload fix] cookie slot write verification', {
            shareId,
            slot: targetSlot,
            attempt,
            maxAttempts: COOKIE_SLOT_WRITE_RETRIES + 1,
            cookieLength: expectedCookie.length,
            nonEmptyBefore,
            nonEmptyAfter: lastNonEmptyAfter,
            slotMatches,
            hasTwoCookies
        });

        if (slotMatches && (!requireTwoCookies || hasTwoCookies)) {
            return lastRecord;
        }

        if (attempt <= COOKIE_SLOT_WRITE_RETRIES) continue;

        if (!slotMatches) {
            throw createCookieSlotError('COOKIE_SLOT_WRITE_FAILED', `Khong xac nhan duoc tai khoan da ghi vao ${targetSlot}.`, {
                slot: targetSlot,
                attempts: attempt,
                cookieLength: expectedCookie.length,
                nonEmptyBefore,
                nonEmptyAfter: lastNonEmptyAfter
            });
        }

        throw createCookieSlotError('BACKUP_COOKIE_MISSING', `Da ghi tai khoan vao ${targetSlot} nhung link van chua du 2 slot tai khoan.`, {
            slot: targetSlot,
            attempts: attempt,
            cookieLength: expectedCookie.length,
            nonEmptyBefore,
            nonEmptyAfter: lastNonEmptyAfter
        });
    }

    throw createCookieSlotError('COOKIE_SLOT_WRITE_FAILED', 'Khong xac nhan duoc tai khoan da ghi vao slot chet.', {
        slot: targetSlot,
        attempts: COOKIE_SLOT_WRITE_RETRIES + 1,
        cookieLength: expectedCookie.length,
        nonEmptyBefore,
        nonEmptyAfter: lastNonEmptyAfter
    });
}

function getExistingShareCookies(record = null) {
    if (!record || typeof record !== 'object') return [];
    const cookies = sanitizeShareCookies(record.cookies || {});
    return SHARE_COOKIE_SLOTS.map((slot) => cookies[slot]).filter(Boolean);
}

async function getExistingShareCookiesById(shareId = '') {
    const record = await readShareById(shareId);
    return getExistingShareCookies(record);
}

function buildOperationShareSnapshot(record = null) {
    if (!record || typeof record !== 'object') return null;
    return {
        id: String(record.id || '').trim(),
        status: String(record.status || '').trim(),
        desktopOnly: !!record.desktopOnly,
        createdAt: String(record.createdAt || '').trim(),
        updatedAt: String(record.updatedAt || '').trim(),
        revokedAt: String(record.revokedAt || '').trim(),
        expiresAt: String(record.expiresAt || '').trim()
    };
}

function normalizeOverloadFixState(input = {}, slotsFallback = []) {
    const baseState = normalizeSheetImportState(input, slotsFallback);
    const source = input && typeof input === 'object' ? input : {};
    return {
        ...baseState,
        fixMode: normalizeFixMode(source.fixMode),
        recoveryMode: String(source.recoveryMode || '').trim(),
        liveCountPrecheck: Math.max(0, Number(source.liveCountPrecheck || 0) || 0),
        shareValidated: source.shareValidated === true,
        configSnapshot: source.configSnapshot && typeof source.configSnapshot === 'object' ? { ...source.configSnapshot } : {},
        shareUpdated: source.shareUpdated === true,
        rotated: source.rotated === true,
        recovered: source.recovered === true,
        historyRecorded: source.historyRecorded === true,
        finalCookieStr: String(source.finalCookieStr || '').trim(),
        finalShare: buildOperationShareSnapshot(source.finalShare)
    };
}

function resolveOperationState(operation = {}) {
    if (!operation || typeof operation !== 'object') {
        return normalizeSheetImportState({}, []);
    }
    if (operation.type === 'auto_fix') {
        return normalizeSheetImportState(operation.state, SHARE_COOKIE_SLOTS);
    }
    if (operation.type === 'overload_fix') {
        return normalizeOverloadFixState(operation.state, normalizeSheetSlots(operation.state && operation.state.targetSlots));
    }
    return normalizeSheetImportState(operation.state, normalizeSheetSlots(operation.state && operation.state.targetSlots));
}

function shapeOperationPayload(operation = {}) {
    const state = resolveOperationState(operation);
    const result = buildSheetImportResult(state);
    const resultDebug = result && result.debug && typeof result.debug === 'object' ? result.debug : {};
    const payload = {
        success: operation.status !== 'failed',
        status: operation.status,
        reused: operation.reused === true,
        operationId: operation.id,
        operationToken: operation.token,
        phase: operation.phase || result.phase || '',
        message: operation.message || result.message || '',
        errorCode: String(operation.errorCode || '').trim(),
        errorHttpStatus: Math.max(0, Number(operation.errorHttpStatus || 0) || 0),
        errorSlot: String(operation.errorSlot || '').trim(),
        errorAttempts: Math.max(0, Number(operation.errorAttempts || 0) || 0),
        errorPhase: operation.status === 'failed' ? String(operation.phase || '').trim() : '',
        timings: normalizeOperationResultTimings(result),
        debug: {
            ...resultDebug,
            sheetAttempted: Number(resultDebug.fetchCalls || 0) > 0,
            rowsScanned: Math.max(0, Number(resultDebug.scannedPhysicalRows || 0) || 0),
            cookieChecks: (Array.isArray(result.assigned) ? result.assigned.length : 0)
                + (Array.isArray(result.skipped) ? result.skipped.length : 0),
            passFound: Array.isArray(result.assigned) ? result.assigned.length : 0
        }
    };

    if (operation.type === 'sheet_import') {
        payload.assigned = Array.isArray(result.assigned) ? result.assigned : [];
        payload.skipped = Array.isArray(result.skipped) ? result.skipped : [];
        payload.unfilledSlots = Array.isArray(result.unfilledSlots) ? result.unfilledSlots : [];
        return payload;
    }

    if (operation.type === 'sheet_check') {
        payload.checkOnly = true;
        payload.passCount = Math.max(0, Number(result.passCount || 0) || 0);
        payload.failCount = Math.max(0, Number(result.failCount || 0) || 0);
        payload.updatedCount = Math.max(0, Number(result.updatedCount || 0) || 0);
        payload.checkedCount = Math.max(0, Number(result.checkedCount || 0) || 0);
        payload.debug.cookieChecks = payload.checkedCount;
        payload.debug.passFound = payload.passCount;
        return payload;
    }

    if (operation.type === 'overload_fix') {
        const overloadState = normalizeOverloadFixState(state, normalizeSheetSlots(state && state.targetSlots));
        payload.assigned = Array.isArray(result.assigned) ? result.assigned : [];
        payload.assignedCount = payload.assigned.length;
        payload.unfilledSlots = Array.isArray(result.unfilledSlots) ? result.unfilledSlots : [];
        payload.shareId = String(operation.shareId || '').trim();
        payload.liveCount = Math.max(0, Number(overloadState.liveCountPrecheck || 0) || 0);
        payload.recoveryMode = overloadState.recoveryMode;
        payload.recovered = overloadState.recovered;
        payload.cookieStr = String(overloadState.finalCookieStr || '').trim();
        if (overloadState.finalShare) {
            payload.share = overloadState.finalShare;
        }
        return payload;
    }

    payload.assigned = Array.isArray(result.assigned) ? result.assigned : [];
    payload.assignedCount = payload.assigned.length;
    payload.unfilledSlots = Array.isArray(result.unfilledSlots) ? result.unfilledSlots : [];
    payload.shareId = String(operation.shareId || '').trim();
    return payload;
}

async function createSheetImportOperation(slots = [], scope = '', options = {}) {
    const excludeCookies = Array.isArray(options && options.excludeCookies) ? options.excludeCookies : [];
    const state = createSheetImportState(slots, { seenCookies: excludeCookies });
    return createGetlinkOperation({
        type: 'sheet_import',
        scope,
        message: state.message,
        state
    });
}

async function createSheetCheckOperation() {
    const state = createSheetImportState(['primary'], { checkOnly: true });
    state.message = 'Dang chuan bi check toan bo Google Sheet...';
    return createGetlinkOperation({
        type: 'sheet_check',
        scope: 'admin-sheet-check',
        message: state.message,
        state
    });
}

async function createAutoFixOperation(shareId = '', shareRecord = null, configSnapshot = {}) {
    const state = createSheetImportState(['primary'], {
        seenCookies: shareRecord ? getExistingShareCookies(shareRecord) : await getExistingShareCookiesById(shareId)
    });
    state.shareValidated = true;
    state.configSnapshot = configSnapshot;
    return createOrReuseShareOperation({
        type: 'auto_fix',
        shareId,
        message: state.message,
        state
    });
}

async function createOverloadFixOperation(shareId = '', slots = [], liveCountPrecheck = 0, fixMode = 'overload', recoveryMode = '', shareRecord = null, configSnapshot = {}) {
    const state = normalizeOverloadFixState({
        ...createSheetImportState(slots, {
            seenCookies: shareRecord ? getExistingShareCookies(shareRecord) : await getExistingShareCookiesById(shareId)
        }),
        liveCountPrecheck,
        fixMode,
        recoveryMode,
        shareValidated: true,
        configSnapshot
    }, normalizeSheetSlots(slots));
    return createOrReuseShareOperation({
        type: 'overload_fix',
        shareId,
        message: state.message,
        state
    });
}

async function advanceGetlinkOperation(operationInput = {}) {
    const operation = operationInput && typeof operationInput === 'object'
        ? { ...operationInput }
        : null;
    if (!operation || !operation.id) {
        const err = new Error('Getlink operation not found');
        err.httpStatus = 404;
        throw err;
    }

    if (operation.status === 'completed' || operation.status === 'failed' || operation.status === 'cancelled') {
        return operation;
    }

    try {
        // New operations validate the share while they are created.  Legacy
        // in-flight operations take this one-time preflight path instead.
        if (operation.shareId && operation.state && operation.state.shareValidated !== true && (operation.type === 'auto_fix' || operation.type === 'overload_fix')) {
            const share = await readShareById(operation.shareId);
            if (share && share.sheetAutomationDisabled) {
                operation.status = 'failed';
                operation.phase = 'blocked';
                operation.message = 'Link này đã tắt tự động lấy cookie và sửa lỗi.';
                operation.lastError = operation.message;
                operation.errorCode = 'SHEET_AUTOMATION_DISABLED';
                operation.errorHttpStatus = 403;
                return saveGetlinkOperation(operation);
            }
            operation.state = { ...operation.state, shareValidated: true };
        }

        if (!(await isSheetAccessEnabled())) {
            operation.status = 'failed';
            operation.phase = 'blocked';
            operation.message = 'Truy cap Google Sheet dang duoc tat trong admin.';
            operation.lastError = operation.message;
            return saveGetlinkOperation(operation);
        }

        operation.status = 'running';
        const currentState = resolveOperationState(operation);
        let nextState = await runSheetImportChunk(currentState);
        let nextResult = buildSheetImportResult(nextState);

        // Only validate the share once a completed chunk is about to update it.
        // Per-chunk validation previously multiplied reads on long operations.
        if (nextResult.status === 'completed' && operation.shareId && (operation.type === 'auto_fix' || operation.type === 'overload_fix')) {
            const shareAfterChunk = await readShareById(operation.shareId);
            if (shareAfterChunk && shareAfterChunk.sheetAutomationDisabled) {
                operation.status = 'failed';
                operation.phase = 'blocked';
                operation.message = 'Link này đã tắt tự động lấy cookie và sửa lỗi.';
                operation.lastError = operation.message;
                operation.errorCode = 'SHEET_AUTOMATION_DISABLED';
                operation.errorHttpStatus = 403;
                operation.state = currentState;
                return saveGetlinkOperation(operation);
            }
        }

        if (operation.type === 'auto_fix' && nextResult.status === 'completed' && nextState.shareUpdated !== true) {
            const latestBeforeShareUpdate = await readGetlinkOperationById(operation.id);
            if (latestBeforeShareUpdate && latestBeforeShareUpdate.status === 'cancelled') {
                return latestBeforeShareUpdate;
            }
            if ((Array.isArray(nextResult.assigned) ? nextResult.assigned.length : 0) === 0) {
                operation.status = 'failed';
                operation.phase = 'completed';
                operation.message = 'Khong lay duoc tai khoan PASS nao tu Google Sheet.';
                operation.lastError = operation.message;
                operation.errorCode = 'NO_PASS_COOKIE';
                operation.errorHttpStatus = 422;
                operation.state = nextState;
                return saveGetlinkOperation(operation);
            }

            operation.phase = 'updating_share';
            operation.message = 'Dang cap nhat tai khoan moi vao link...';
            const shareUpdateStartedAt = Date.now();
            await updateShareCookies(operation.shareId, buildAutoFixCookies(nextResult.assigned), 'guest-auto-fix');
            nextState.shareUpdated = true;
            nextState.timings = nextState.timings && typeof nextState.timings === 'object' ? nextState.timings : {};
            nextState.timings.shareUpdateMs = Math.max(0, Number(nextState.timings.shareUpdateMs || 0) || 0) + (Date.now() - shareUpdateStartedAt);
            nextState.timings.totalMs = Math.max(0, Number(nextState.timings.totalMs || 0) || 0) + (Date.now() - shareUpdateStartedAt);
            nextState.phase = 'completed';
            nextState.message = 'Da cap nhat 1 tai khoan hop le cho link.';
            nextResult = buildSheetImportResult(nextState);

            if (nextResult.status === 'completed'
                && nextState.shareUpdated === true
                && nextState.historyRecorded !== true) {
                operation.state = nextState;
                operation.phase = nextState.phase || nextResult.phase || '';
                operation.message = nextState.message || nextResult.message || '';
                operation.status = 'completed';
                try {
                    await recordSuccessfulFix({
                        shareId: operation.shareId,
                        fixMode: 'auto',
                        sheetImported: true,
                        operationId: operation.id,
                        startedAt: operation.createdAt,
                        completedAt: new Date().toISOString(),
                        actor: 'guest'
                    });
                    nextState.historyRecorded = true;
                } catch (_historyError) {
                    nextState.historyRecorded = false;
                }
            }
        }

        if (operation.type === 'overload_fix') {
            nextState = normalizeOverloadFixState({
                ...nextState,
                liveCountPrecheck: currentState && currentState.liveCountPrecheck,
                recoveryMode: currentState && currentState.recoveryMode
            }, normalizeSheetSlots(nextState && nextState.targetSlots));
            nextResult = buildSheetImportResult(nextState);

            if (nextResult.status === 'completed' && nextState.rotated !== true) {
                const latestBeforeShareUpdate = await readGetlinkOperationById(operation.id);
                if (latestBeforeShareUpdate && latestBeforeShareUpdate.status === 'cancelled') {
                    return latestBeforeShareUpdate;
                }
                const requiredCount = Array.isArray(nextState.targetSlots) ? nextState.targetSlots.length : 0;
                const assignedCount = Array.isArray(nextResult.assigned) ? nextResult.assigned.length : 0;
                if (assignedCount < requiredCount) {
                    operation.status = 'failed';
                    operation.phase = 'completed';
                    operation.message = `Khong lay du ${requiredCount} tai khoan PASS tu Google Sheet de sua loi qua tai.`;
                    operation.lastError = operation.message;
                    operation.errorCode = 'NO_PASS_COOKIE';
                    operation.errorHttpStatus = 422;
                    operation.state = nextState;
                    return saveGetlinkOperation(operation);
                }

                if (nextState.fixMode === 'overload') {
                    const warningConfig = currentState.configSnapshot && Object.keys(currentState.configSnapshot).length
                        ? currentState.configSnapshot
                        : await readWarningConfig();
                    await assertFixLimitAllowed(operation.shareId, {
                        limitEnabled: warningConfig.overloadFixLimitEnabled !== false,
                        cooldownEnabled: warningConfig.overloadFixCooldownEnabled !== false
                    });
                }

                operation.phase = 'updating_share';
                operation.message = nextState.recoveryMode === 'zero-live'
                    ? 'Dang ghi tai khoan moi vao slot primary de khoi phuc link...'
                    : `Dang bo sung ${requiredCount} tai khoan moi vao o da chet...`;
                const finalizeStartedAt = Date.now();
                const shareUpdateStartedAt = finalizeStartedAt;
                const recoveredShare = await writeAndVerifyOverloadCookieSlot(
                    operation.shareId,
                    nextResult.assigned,
                    { requireTwoCookies: nextState.recoveryMode !== 'zero-live' }
                );
                nextState.shareUpdated = true;
                nextState.timings = nextState.timings && typeof nextState.timings === 'object' ? nextState.timings : {};
                nextState.timings.shareUpdateMs = Math.max(0, Number(nextState.timings.shareUpdateMs || 0) || 0) + (Date.now() - shareUpdateStartedAt);

                if (nextState.recoveryMode === 'zero-live') {
                    nextState.recovered = true;
                    nextState.finalCookieStr = String(recoveredShare && recoveredShare.cookieRaw || '').trim();
                    nextState.finalShare = buildOperationShareSnapshot(recoveredShare);
                    nextState.timings.totalMs = Math.max(0, Number(nextState.timings.totalMs || 0) || 0) + (Date.now() - finalizeStartedAt);
                    nextState.phase = 'completed';
                    nextState.message = 'Da khoi phuc link bang tai khoan PASS moi tu Google Sheet.';
                    nextResult = buildSheetImportResult(nextState);
                } else {
                    operation.phase = 'rotating_cookie';
                    operation.message = 'Dang thay tai khoan chinh va hoan tat sua loi qua tai...';
                    const rotateStartedAt = Date.now();
                    let rotated;
                    try {
                        rotated = await rotateShareCookies(operation.shareId, 'guest-overload-fix');
                    } catch (error) {
                        error.code = 'ROTATE_FAILED';
                        throw error;
                    }
                    nextState.rotated = true;
                    nextState.finalCookieStr = String(rotated && rotated.cookieRaw ? rotated.cookieRaw : '').trim();
                    nextState.finalShare = buildOperationShareSnapshot(rotated);
                    nextState.timings.shareUpdateMs = Math.max(0, Number(nextState.timings.shareUpdateMs || 0) || 0) + (Date.now() - rotateStartedAt);
                    nextState.timings.totalMs = Math.max(0, Number(nextState.timings.totalMs || 0) || 0) + (Date.now() - finalizeStartedAt);
                    nextState.phase = 'completed';
                    nextState.message = `Da bo sung ${requiredCount} tai khoan moi va sua loi qua tai thanh cong.`;
                    nextResult = buildSheetImportResult(nextState);
                }
            }

            if (nextResult.status === 'completed'
                && (nextState.rotated === true || nextState.recovered === true)
                && nextState.historyRecorded !== true) {
                operation.state = nextState;
                operation.phase = nextState.phase || nextResult.phase || '';
                operation.message = nextState.message || nextResult.message || '';
                operation.status = 'completed';
                try {
                    await recordSuccessfulFix({
                        shareId: operation.shareId,
                        fixMode: nextState.fixMode,
                        sheetImported: true,
                        operationId: operation.id,
                        startedAt: operation.createdAt,
                        completedAt: new Date().toISOString(),
                        actor: 'guest'
                    });
                    nextState.historyRecorded = true;
                } catch (_historyError) {
                    nextState.historyRecorded = false;
                }
            }
        }

        operation.state = nextState;
        operation.phase = nextState.phase || nextResult.phase || '';
        operation.message = nextState.message || nextResult.message || '';
        operation.lastError = '';
        operation.errorCode = '';
        operation.errorHttpStatus = 0;
        operation.errorSlot = '';
        operation.errorAttempts = 0;
        operation.status = nextResult.status === 'completed' ? 'completed' : 'pending';
        try {
            const latestBeforeSave = await readGetlinkOperationById(operation.id);
            if (latestBeforeSave && latestBeforeSave.status === 'cancelled') {
                return latestBeforeSave;
            }
            return await saveGetlinkOperation(operation);
        } catch (error) {
            const successState = operation.type === 'overload_fix'
                ? normalizeOverloadFixState(operation.state, normalizeSheetSlots(operation.state && operation.state.targetSlots))
                : null;
            if (successState && successState.rotated === true && successState.finalCookieStr) {
                return {
                    ...operation,
                    status: 'completed',
                    phase: successState.phase || operation.phase || 'completed',
                    message: successState.message || operation.message || 'Da sua loi qua tai thanh cong.',
                    lastError: ''
                };
            }
            throw error;
        }
    } catch (error) {
        const latestAfterError = await readGetlinkOperationById(operation.id).catch(() => null);
        if (latestAfterError && latestAfterError.status === 'cancelled') {
            return latestAfterError;
        }
        const successState = operation && operation.type === 'overload_fix'
            ? normalizeOverloadFixState(operation.state, normalizeSheetSlots(operation.state && operation.state.targetSlots))
            : null;
        if (successState && successState.rotated === true && successState.finalCookieStr) {
            return {
                ...operation,
                status: 'completed',
                phase: successState.phase || operation.phase || 'completed',
                message: successState.message || operation.message || 'Da sua loi qua tai thanh cong.',
                lastError: ''
            };
        }
        operation.status = 'failed';
        operation.phase = operation.phase || 'failed';
        operation.message = String(error && error.message ? error.message : 'Getlink operation failed').trim() || 'Getlink operation failed';
        operation.lastError = operation.message;
        operation.errorCode = getGetlinkOperationErrorCode(error);
        operation.errorHttpStatus = Math.max(0, Number(error && (error.httpStatus || error.statusCode) || 0) || 0);
        operation.errorSlot = String(error && error.cookieSlotDetails && error.cookieSlotDetails.slot || '').trim();
        operation.errorAttempts = Math.max(0, Number(error && error.cookieSlotDetails && error.cookieSlotDetails.attempts || 0) || 0);
        return saveGetlinkOperation(operation);
    }
}

async function readAuthorizedGetlinkOperation(operationId = '', token = '') {
    const operation = await readGetlinkOperationById(operationId);
    if (!operation) return null;
    if (String(operation.token || '').trim() !== String(token || '').trim()) {
        const err = new Error('Invalid getlink operation token');
        err.httpStatus = 403;
        throw err;
    }
    return operation;
}

module.exports = {
    COLL_GETLINK_OPERATIONS,
    COLL_GETLINK_ACTIVE_OPERATIONS,
    createSheetImportOperation,
    createSheetCheckOperation,
    cancelGetlinkOperation,
    createAutoFixOperation,
    createOverloadFixOperation,
    readGetlinkOperationById,
    readAuthorizedGetlinkOperation,
    saveGetlinkOperation,
    advanceGetlinkOperation,
    shapeOperationPayload
};
