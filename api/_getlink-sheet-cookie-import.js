const crypto = require('crypto');
const { extractNetflixIdsFromCookie } = require('./_nf-store');
const { callNfCheckerAccountInfo } = require('./_netflix-token-engine');
const { sanitizeCookieRaw } = require('./_getlink-share-store');
const { evaluateGetlinkCookie, decodeProfileEscapes } = require('./_getlink-cookie-health');
const { readSheetAppsScriptUrl } = require('./_getlink-warning-config-store');
const {
    resolveAppsScriptUrlOrThrow,
    requestAppsScriptJsonWithRetry
} = require('./_getlink-apps-script-client');
const { getSheetImportConfig, getSheetCheckWindow } = require('./_getlink-sheet-config');

const ENV_GETLINK_SHEET_APPS_SCRIPT_URL = String(process.env.GETLINK_SHEET_APPS_SCRIPT_URL || '').trim();
const GETLINK_SHEET_FETCH_LIMIT = Math.max(20, Math.min(5000, Number(process.env.GETLINK_SHEET_FETCH_LIMIT || 5000) || 5000));
const GETLINK_SHEET_BATCH_SIZE = Math.max(20, Math.min(500, Number(process.env.GETLINK_SHEET_BATCH_SIZE || 100) || 100));
const {
    candidateBatch: GETLINK_SHEET_CANDIDATE_BATCH,
    checkConcurrency: GETLINK_SHEET_CHECK_CONCURRENCY
} = getSheetImportConfig();
const GETLINK_SHEET_HTTP_TIMEOUT_MS = Math.max(5000, Math.min(300000, Number(process.env.GETLINK_SHEET_HTTP_TIMEOUT_MS || 300000) || 300000));
const GETLINK_COOKIE_CHECK_TIMEOUT_MS = Math.max(5000, Math.min(120000, Number(process.env.GETLINK_COOKIE_CHECK_TIMEOUT_MS || 25000) || 25000));
const ALLOWED_SHEET_SLOTS = new Set(['primary', 'backup1', 'backup2']);
const MAX_SHEET_DEBUG_SAMPLES = 8;

function withTimeout(promise, timeoutMs, message) {
    const safeTimeout = Math.max(1, Number(timeoutMs || 0) || 1);
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            const error = new Error(String(message || 'Request timed out').trim() || 'Request timed out');
            error.httpStatus = 504;
            reject(error);
        }, safeTimeout);

        Promise.resolve(promise)
            .then((value) => {
                clearTimeout(timer);
                resolve(value);
            })
            .catch((error) => {
                clearTimeout(timer);
                reject(error);
            });
    });
}

async function getConfiguredAppsScriptUrl(overrideUrl = '') {
    const override = String(overrideUrl || '').trim();
    if (override) return resolveAppsScriptUrlOrThrow(override);
    const adminUrl = await readSheetAppsScriptUrl();
    return resolveAppsScriptUrlOrThrow(adminUrl || ENV_GETLINK_SHEET_APPS_SCRIPT_URL);
}

function normalizeSheetSlots(input) {
    const source = Array.isArray(input) ? input : [];
    const seen = new Set();
    const slots = [];
    source.forEach((item) => {
        const normalized = String(item || '').trim().toLowerCase();
        if (!ALLOWED_SHEET_SLOTS.has(normalized) || seen.has(normalized)) return;
        seen.add(normalized);
        slots.push(normalized);
    });
    return slots;
}

function normalizeSheetRow(item = {}) {
    const rowNumber = Number(item && item.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber <= 0) return null;
    return {
        rowNumber,
        cookie: sanitizeCookieRaw(item && item.cookie ? item.cookie : ''),
        mark: String(item && item.mark !== undefined && item.mark !== null ? item.mark : '').trim()
    };
}

function cloneSheetRow(item = {}) {
    return normalizeSheetRow(item) || null;
}

function isSheetRowEligible(_mark = '') {
    return true;
}

function mapSheetFailReason(reason = '') {
    const normalized = String(reason || '').trim().toLowerCase();
    if (!normalized) return 'token_error';
    if (normalized === 'sbd_blocked') return 'sbd';
    if (normalized === 'missing_account_info') return 'missing_info';
    if (normalized === 'invalid_cookie') return 'invalid_cookie';
    if (normalized === 'dead') return 'dead';
    if (normalized === 'payment_hold') return 'payment_hold';
    if (normalized === 'unknown_plan') return 'unknown_plan';
    return 'token_error';
}

function getNextSheetUsageMark(mark = '') {
    const current = String(mark || '').trim();
    const count = /^\d+$/.test(current) ? Number(current) : 0;
    return String(count + 1);
}

function getSheetCheckUpdate(row = {}, cookieResult = {}) {
    if (cookieResult && cookieResult.ok) return null;
    const rowNumber = Number(row && row.rowNumber);
    if (!Number.isInteger(rowNumber) || rowNumber <= 0) return null;
    return {
        rowNumber,
        mark: mapSheetFailReason(cookieResult && cookieResult.reason ? cookieResult.reason : '')
    };
}

async function callGetlinkSheetScript(action, payload = {}, options = {}) {
    const response = await requestAppsScriptJsonWithRetry(
        await getConfiguredAppsScriptUrl(options.appsScriptUrl),
        {
            action,
            payload,
            timeoutMs: GETLINK_SHEET_HTTP_TIMEOUT_MS
        }
    );
    return response.data;
}

function normalizeCookieAccountEmail(rawEmail = '') {
    const decoded = decodeProfileEscapes(String(rawEmail || '')).replace(/\\x40/gi, '@').trim().toLowerCase();
    if (!decoded || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(decoded)) return '';
    return decoded;
}

async function resolveEmailFromCookie(cookieRaw = '', providedEmail = '') {
    const directEmail = normalizeCookieAccountEmail(providedEmail);
    if (directEmail) return directEmail;

    const finalCookie = sanitizeCookieRaw(cookieRaw);
    if (!finalCookie) {
        const error = new Error('O tai khoan dang de trong.');
        error.httpStatus = 400;
        throw error;
    }

    const evaluated = await evaluateGetlinkCookie(finalCookie);
    const evaluatedEmail = normalizeCookieAccountEmail(evaluated && evaluated.accountInfo && evaluated.accountInfo.email);
    if (evaluatedEmail) return evaluatedEmail;

    const ids = extractNetflixIdsFromCookie(finalCookie);
    if (!ids.netflixId) {
        const error = new Error('Khong tim thay NetflixId hop le trong cookie.');
        error.httpStatus = 400;
        throw error;
    }

    const fallbackInfo = await callNfCheckerAccountInfo(ids.netflixId, ids.secureNetflixId || '');
    const fallbackEmail = normalizeCookieAccountEmail(fallbackInfo && fallbackInfo.accountInfo && fallbackInfo.accountInfo.email);
    if (fallbackEmail) return fallbackEmail;

    const error = new Error('Khong lay duoc email tu cookie nay.');
    error.httpStatus = 400;
    throw error;
}

function normalizeDecrementByEmailResponse(response = {}, fallbackEmail = '') {
    const email = normalizeCookieAccountEmail(response && response.email) || normalizeCookieAccountEmail(fallbackEmail);
    const matchedCount = Math.max(0, Number(response && response.matchedCount || 0) || 0);
    const updatedCount = Math.max(0, Number(response && response.updatedCount || 0) || 0);
    const unchangedCount = Math.max(0, Number(response && response.unchangedCount || 0) || 0);
    const rawRowNumber = Number(response && response.rowNumber);
    const rowNumber = Number.isInteger(rawRowNumber) && rawRowNumber > 0 ? rawRowNumber : null;
    return {
        email,
        matchedCount,
        updatedCount,
        unchangedCount,
        rowNumber,
        previousValue: String(response && response.previousValue !== undefined && response.previousValue !== null ? response.previousValue : '').trim(),
        newValue: String(response && response.newValue !== undefined && response.newValue !== null ? response.newValue : '').trim(),
        alreadyZero: response && response.alreadyZero === true,
        cleared: response && response.cleared === true,
        skippedReason: String(response && response.skippedReason ? response.skippedReason : '').trim()
    };
}

async function decrementGetlinkSheetByEmail(email = '', options = {}) {
    const normalizedEmail = normalizeCookieAccountEmail(email);
    if (!normalizedEmail) {
        const error = new Error('Email khong hop le.');
        error.httpStatus = 400;
        throw error;
    }

    const response = await callGetlinkSheetScript('decrementByEmail', {
        email: normalizedEmail
    }, options);
    return normalizeDecrementByEmailResponse(response, normalizedEmail);
}

async function listGetlinkSheetRows(options = {}) {
    const startRow = Math.max(1, Number(options.startRow || 1) || 1);
    const limit = Math.max(1, Math.min(GETLINK_SHEET_BATCH_SIZE, Number(options.limit || GETLINK_SHEET_CANDIDATE_BATCH) || GETLINK_SHEET_CANDIDATE_BATCH));
    const response = await callGetlinkSheetScript('pullRows', { startRow, limit }, {
        appsScriptUrl: options.appsScriptUrl
    });
    const rows = Array.isArray(response.items) ? response.items.map(normalizeSheetRow).filter(Boolean) : [];
    rows.sort((a, b) => a.rowNumber - b.rowNumber);
    const nextStartRow = Math.max(startRow, Number(response.nextStartRow || (rows.length > 0 ? rows[rows.length - 1].rowNumber + 1 : startRow)) || startRow);
    const scannedUntilRow = Math.max(startRow - 1, Number(response.scannedUntilRow || (rows.length > 0 ? rows[rows.length - 1].rowNumber : startRow - 1)) || (startRow - 1));
    const hasMore = response && response.hasMore !== undefined
        ? Boolean(response.hasMore)
        : scannedUntilRow >= startRow && nextStartRow > scannedUntilRow;
    return {
        rows,
        nextStartRow,
        scannedUntilRow,
        hasMore
    };
}

function normalizeSheetUpdates(updates = []) {
    return Array.isArray(updates)
        ? updates
            .map((item) => {
                const normalized = {
                    rowNumber: Number(item && item.rowNumber)
                };
                if (item && Object.prototype.hasOwnProperty.call(item, 'mark')) {
                    normalized.mark = String(item.mark !== undefined && item.mark !== null ? item.mark : '').trim();
                }
                if (item && Object.prototype.hasOwnProperty.call(item, 'maxStreams')) {
                    normalized.maxStreams = String(item.maxStreams !== undefined && item.maxStreams !== null ? item.maxStreams : '').trim();
                }
                return normalized;
            })
            .filter((item) => Number.isInteger(item.rowNumber)
                && item.rowNumber > 0
                && (Object.prototype.hasOwnProperty.call(item, 'mark') || Object.prototype.hasOwnProperty.call(item, 'maxStreams')))
        : [];
}

function assertMaxStreamsUpdateSupport(response = {}, expectedCount = 0) {
    const expected = Math.max(0, Number(expectedCount || 0) || 0);
    if (expected === 0) return;
    const actual = Number(response && response.maxStreamsUpdatedCount);
    if (!Number.isInteger(actual) || actual < expected) {
        const error = new Error('Apps Script hien tai chua ho tro ghi Max Streams vao cot M. Hay cap nhat ma Apps Script va deploy lai Web App.');
        error.httpStatus = 502;
        throw error;
    }
}

async function updateGetlinkSheetRows(updates = [], options = {}) {
    const normalized = normalizeSheetUpdates(updates);

    if (normalized.length === 0) return;

    const response = await callGetlinkSheetScript('updateRows', {
        updates: JSON.stringify(normalized)
    }, { appsScriptUrl: options.appsScriptUrl });
    assertMaxStreamsUpdateSupport(
        response,
        normalized.filter((item) => Object.prototype.hasOwnProperty.call(item, 'maxStreams')).length
    );
    return response;
}

function normalizeTimings(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    return {
        sheetFetchMs: Math.max(0, Number(source.sheetFetchMs || 0) || 0),
        cookieCheckMs: Math.max(0, Number(source.cookieCheckMs || 0) || 0),
        sheetUpdateMs: Math.max(0, Number(source.sheetUpdateMs || 0) || 0),
        shareUpdateMs: Math.max(0, Number(source.shareUpdateMs || 0) || 0),
        totalMs: Math.max(0, Number(source.totalMs || 0) || 0)
    };
}

function normalizeSheetImportDebug(input = {}) {
    const source = input && typeof input === 'object' ? input : {};
    const samples = Array.isArray(source.debugSamples)
        ? source.debugSamples
            .map((item) => ({
                rowNumber: Number(item && item.rowNumber),
                hasCookie: !!(item && item.hasCookie),
                mark: String(item && item.mark !== undefined && item.mark !== null ? item.mark : '').trim(),
                reason: String(item && item.reason ? item.reason : '').trim()
            }))
            .filter((item) => Number.isInteger(item.rowNumber) && item.rowNumber > 0 && item.reason)
            .slice(0, MAX_SHEET_DEBUG_SAMPLES)
        : [];

    return {
        fetchCalls: Math.max(0, Number(source.fetchCalls || 0) || 0),
        lastFetchStartRow: Math.max(0, Number(source.lastFetchStartRow || 0) || 0),
        lastScannedUntilRow: Math.max(0, Number(source.lastScannedUntilRow || 0) || 0),
        visibleRowsSeen: Math.max(0, Number(source.visibleRowsSeen || 0) || 0),
        eligibleRowsSeen: Math.max(0, Number(source.eligibleRowsSeen || 0) || 0),
        rejectedByMark: Math.max(0, Number(source.rejectedByMark || 0) || 0),
        rejectedByEmptyCookie: Math.max(0, Number(source.rejectedByEmptyCookie || 0) || 0),
        rejectedByDuplicate: Math.max(0, Number(source.rejectedByDuplicate || 0) || 0),
        emptyVisibleBatches: Math.max(0, Number(source.emptyVisibleBatches || 0) || 0),
        lastEmptyBatchStartRow: Math.max(0, Number(source.lastEmptyBatchStartRow || 0) || 0),
        lastEmptyBatchEndRow: Math.max(0, Number(source.lastEmptyBatchEndRow || 0) || 0),
        scanStoppedAtRow: Math.max(0, Number(source.scanStoppedAtRow || 0) || 0),
        scannedPhysicalRows: Math.max(0, Number(source.scannedPhysicalRows || 0) || 0),
        hasMoreAtLastFetch: source.hasMoreAtLastFetch !== undefined ? Boolean(source.hasMoreAtLastFetch) : true,
        debugSamples: samples
    };
}

function pushSheetDebugSample(debug = {}, row = {}, reason = '') {
    if (!debug || !Array.isArray(debug.debugSamples) || debug.debugSamples.length >= MAX_SHEET_DEBUG_SAMPLES) return;
    debug.debugSamples.push({
        rowNumber: Number(row && row.rowNumber),
        hasCookie: !!(row && row.cookie),
        mark: String(row && row.mark !== undefined && row.mark !== null ? row.mark : '').trim(),
        reason: String(reason || '').trim()
    });
}

function buildEmptyQueueDebugMessage(state = {}) {
    const debug = normalizeSheetImportDebug(state.debug);
    const stoppedAtRow = Math.max(debug.lastScannedUntilRow, debug.scanStoppedAtRow, 0);
    return `Da quet den row ${stoppedAtRow}. Visible ${debug.visibleRowsSeen}, eligible ${debug.eligibleRowsSeen}, empty tai khoan ${debug.rejectedByEmptyCookie}, duplicate ${debug.rejectedByDuplicate}.`;
}

function buildEmptyVisibleBatchMessage(state = {}) {
    const debug = normalizeSheetImportDebug(state.debug);
    const startRow = Math.max(0, Number(debug.lastEmptyBatchStartRow || debug.lastFetchStartRow || 0) || 0);
    const endRow = Math.max(startRow, Number(debug.lastEmptyBatchEndRow || debug.lastScannedUntilRow || startRow) || startRow);
    return `Block ${startRow}-${endRow} khong co visible row, dang quet tiep...`;
}

function normalizeSeenCookies(input = []) {
    return Array.from(new Set((Array.isArray(input) ? input : []).map((value) => sanitizeCookieRaw(value)).filter(Boolean)));
}

function getCookieFingerprint(cookieRaw = '') {
    return crypto.createHash('sha256').update(sanitizeCookieRaw(cookieRaw)).digest('base64url').slice(0, 24);
}

function createSheetImportState(slots = [], options = {}) {
    const targetSlots = normalizeSheetSlots(slots);
    if (targetSlots.length === 0) {
        const error = new Error('Vui long chon it nhat 1 slot tai khoan.');
        error.httpStatus = 400;
        throw error;
    }
    const source = options && typeof options === 'object' ? options : {};

    const checkOnly = source.checkOnly === true;
    return {
        targetSlots,
        checkOnly,
        passCount: 0,
        failCount: 0,
        updatedCount: 0,
        checkedCount: 0,
        assigned: [],
        skipped: [],
        seenCookies: normalizeSeenCookies(source.seenCookies),
        queuedRows: [],
        nextStartRow: 1,
        scannedPhysicalRows: 0,
        hasMore: true,
        phase: 'pending',
        message: `Dang chuan bi quet Google Sheet cho ${targetSlots.length} tai khoan...`,
        timings: normalizeTimings(),
        debug: normalizeSheetImportDebug()
    };
}

function normalizeSheetImportState(input = {}, slotsFallback = []) {
    const source = input && typeof input === 'object' ? input : {};
    const targetSlots = normalizeSheetSlots(source.targetSlots && source.targetSlots.length ? source.targetSlots : slotsFallback);
    if (targetSlots.length === 0) {
        const error = new Error('Vui long chon it nhat 1 slot tai khoan.');
        error.httpStatus = 400;
        throw error;
    }

    return {
        targetSlots,
        checkOnly: source.checkOnly === true,
        passCount: Math.max(0, Number(source.passCount || 0) || 0),
        failCount: Math.max(0, Number(source.failCount || 0) || 0),
        updatedCount: Math.max(0, Number(source.updatedCount || 0) || 0),
        checkedCount: Math.max(0, Number(source.checkedCount || 0) || 0),
        assigned: Array.isArray(source.assigned) ? source.assigned.map((item) => ({
            slot: String(item && item.slot ? item.slot : '').trim(),
            rowNumber: Number(item && item.rowNumber),
            cookie: sanitizeCookieRaw(item && item.cookie ? item.cookie : ''),
            previousMark: String(item && item.previousMark ? item.previousMark : '').trim(),
            newMark: String(item && item.newMark ? item.newMark : '').trim(),
            result: item && typeof item.result === 'object' ? item.result : {}
        })).filter((item) => item.slot && Number.isInteger(item.rowNumber) && item.rowNumber > 0 && item.cookie) : [],
        skipped: Array.isArray(source.skipped) ? source.skipped.map((item) => ({
            rowNumber: Number(item && item.rowNumber),
            reason: String(item && item.reason ? item.reason : '').trim()
        })).filter((item) => Number.isInteger(item.rowNumber) && item.rowNumber > 0 && item.reason) : [],
        seenCookies: normalizeSeenCookies(source.seenCookies),
        queuedRows: Array.isArray(source.queuedRows) ? source.queuedRows.map(cloneSheetRow).filter(Boolean) : [],
        nextStartRow: Math.max(1, Number(source.nextStartRow || 1) || 1),
        scannedPhysicalRows: Math.max(0, Number(source.scannedPhysicalRows || 0) || 0),
        hasMore: source.hasMore !== undefined ? Boolean(source.hasMore) : true,
        // Stored by getlink operations so a share preflight is not repeated
        // for every Google Sheet chunk.
        shareValidated: source.shareValidated === true,
        configSnapshot: source.configSnapshot && typeof source.configSnapshot === 'object'
            ? { ...source.configSnapshot }
            : {},
        historyRecorded: source.historyRecorded === true,
        phase: String(source.phase || 'pending').trim() || 'pending',
        message: String(source.message || '').trim(),
        timings: normalizeTimings(source.timings),
        debug: normalizeSheetImportDebug({
            ...(source.debug && typeof source.debug === 'object' ? source.debug : {}),
            scannedPhysicalRows: source.debug && typeof source.debug === 'object' && source.debug.scannedPhysicalRows !== undefined
                ? source.debug.scannedPhysicalRows
                : source.scannedPhysicalRows
        })
    };
}

function getUnfilledSlots(state = {}) {
    const filled = new Set((Array.isArray(state.assigned) ? state.assigned : []).map((item) => item.slot));
    return (Array.isArray(state.targetSlots) ? state.targetSlots : []).filter((slot) => !filled.has(slot));
}

function buildSheetImportResult(state = {}) {
    const normalized = normalizeSheetImportState(state);
    const queueEmpty = normalized.queuedRows.length === 0;
    const scanFinished = (!normalized.hasMore || normalized.scannedPhysicalRows >= GETLINK_SHEET_FETCH_LIMIT) && queueEmpty;
    return {
        success: true,
        status: (normalized.checkOnly ? scanFinished : getUnfilledSlots(normalized).length === 0 || scanFinished)
            ? 'completed'
            : 'pending',
        phase: normalized.phase || 'pending',
        message: normalized.message || '',
        assigned: normalized.assigned,
        skipped: normalized.skipped,
        unfilledSlots: getUnfilledSlots(normalized),
        checkOnly: normalized.checkOnly,
        passCount: normalized.passCount,
        failCount: normalized.failCount,
        updatedCount: normalized.updatedCount,
        checkedCount: normalized.checkedCount,
        timings: normalizeTimings(normalized.timings),
        debug: normalizeSheetImportDebug({
            ...(normalized.debug && typeof normalized.debug === 'object' ? normalized.debug : {}),
            scanStoppedAtRow: Math.max(
                Number(normalized.debug && normalized.debug.scanStoppedAtRow ? normalized.debug.scanStoppedAtRow : 0) || 0,
                Number(normalized.debug && normalized.debug.lastScannedUntilRow ? normalized.debug.lastScannedUntilRow : 0) || 0
            ),
            scannedPhysicalRows: normalized.scannedPhysicalRows,
            hasMoreAtLastFetch: normalized.hasMore
        })
    };
}

function completeSheetImportState(state = {}, message = '') {
    const next = normalizeSheetImportState(state);
    next.phase = 'completed';
    next.message = String(message || '').trim() || (next.assigned.length > 0
        ? `Da tim thay ${next.assigned.length}/${next.targetSlots.length} tai khoan PASS.`
        : 'Da quet xong Google Sheet.');
    next.hasMore = false;
    next.queuedRows = [];
    next.debug = normalizeSheetImportDebug({
        ...(next.debug && typeof next.debug === 'object' ? next.debug : {}),
        scanStoppedAtRow: Math.max(
            Number(next.debug && next.debug.scanStoppedAtRow ? next.debug.scanStoppedAtRow : 0) || 0,
            Number(next.debug && next.debug.lastScannedUntilRow ? next.debug.lastScannedUntilRow : 0) || 0
        ),
        scannedPhysicalRows: next.scannedPhysicalRows,
        hasMoreAtLastFetch: next.hasMore
    });
    return next;
}

async function runSheetImportChunk(stateInput = {}) {
    const state = normalizeSheetImportState(stateInput);
    const chunkStartedAt = Date.now();

    const finish = (nextState, message = '') => {
        const completedState = completeSheetImportState(nextState, message);
        completedState.timings.totalMs += Date.now() - chunkStartedAt;
        return completedState;
    };

    if (!state.checkOnly && state.assigned.length >= state.targetSlots.length) {
        return finish(state, `Da tim thay du ${state.assigned.length}/${state.targetSlots.length} tai khoan PASS.`);
    }

    if (state.queuedRows.length === 0 && (!state.hasMore || state.scannedPhysicalRows >= GETLINK_SHEET_FETCH_LIMIT)) {
        return finish(state, state.checkOnly
            ? `Da check xong ${state.checkedCount} tai khoan trong Google Sheet.`
            : state.assigned.length > 0
            ? `Da quet xong va tim thay ${state.assigned.length}/${state.targetSlots.length} tai khoan PASS.`
            : 'Da quet xong Google Sheet nhung khong tim thay tai khoan PASS nao.');
    }

    if (state.queuedRows.length === 0) {
        state.phase = 'pulling_sheet';
        state.message = `Dang quet Google Sheet tu dong ${state.nextStartRow}...`;
        const fetchStartRow = state.nextStartRow;
        const fetchStartedAt = Date.now();
        const batch = await listGetlinkSheetRows({
            startRow: fetchStartRow,
            limit: Math.max(GETLINK_SHEET_CANDIDATE_BATCH, state.targetSlots.length)
        });
        state.timings.sheetFetchMs += Date.now() - fetchStartedAt;
        state.debug.fetchCalls += 1;
        state.debug.lastFetchStartRow = fetchStartRow;
        state.debug.lastScannedUntilRow = Math.max(0, Number(batch.scannedUntilRow || 0) || 0);

        state.nextStartRow = Math.max(batch.nextStartRow, state.nextStartRow + 1);
        state.scannedPhysicalRows += Math.max(0, batch.scannedUntilRow - fetchStartRow + 1);
        state.hasMore = !!batch.hasMore;
        state.debug.scannedPhysicalRows = state.scannedPhysicalRows;
        state.debug.hasMoreAtLastFetch = state.hasMore;
        state.debug.scanStoppedAtRow = Math.max(state.debug.scanStoppedAtRow, state.debug.lastScannedUntilRow);

        if (batch.rows.length > 0) {
            const seenSet = new Set(state.seenCookies);
            const nextQueue = [];
            batch.rows.forEach((row) => {
                if (!row) return;
                state.debug.visibleRowsSeen += 1;
                if (!row.cookie) {
                    state.debug.rejectedByEmptyCookie += 1;
                    pushSheetDebugSample(state.debug, row, 'empty_cookie');
                    return;
                }
                const seenKey = state.checkOnly ? getCookieFingerprint(row.cookie) : row.cookie;
                if (seenSet.has(seenKey)) {
                    state.debug.rejectedByDuplicate += 1;
                    pushSheetDebugSample(state.debug, row, 'duplicate_cookie');
                    return;
                }
                seenSet.add(seenKey);
                state.debug.eligibleRowsSeen += 1;
                nextQueue.push(row);
            });
            state.seenCookies = Array.from(seenSet);
            state.queuedRows = nextQueue;
        }

        if (batch.rows.length === 0 && state.queuedRows.length === 0) {
            if (!state.hasMore || state.scannedPhysicalRows >= GETLINK_SHEET_FETCH_LIMIT) {
                return finish(state, state.checkOnly
                    ? `Da check xong ${state.checkedCount} tai khoan trong Google Sheet.`
                    : state.assigned.length > 0
                    ? `Da tim thay ${state.assigned.length}/${state.targetSlots.length} tai khoan PASS.`
                    : 'Da quet xong Google Sheet nhung khong tim thay tai khoan PASS nao.');
            }

            state.debug.emptyVisibleBatches += 1;
            state.debug.lastEmptyBatchStartRow = fetchStartRow;
            state.debug.lastEmptyBatchEndRow = Math.max(fetchStartRow, Number(batch.scannedUntilRow || fetchStartRow) || fetchStartRow);
            state.phase = 'pulling_sheet';
            state.message = `${buildEmptyVisibleBatchMessage(state)} ${buildEmptyQueueDebugMessage(state)}`;
            state.timings.totalMs += Date.now() - chunkStartedAt;
            return state;
        }
    }

    if (state.queuedRows.length === 0) {
        state.phase = 'pulling_sheet';
        state.message = state.hasMore
            ? `${buildEmptyQueueDebugMessage(state)} Dang tiep tuc quet Google Sheet...`
            : buildEmptyQueueDebugMessage(state);
        state.timings.totalMs += Date.now() - chunkStartedAt;
        return state;
    }

    const windowRows = getSheetCheckWindow(state.queuedRows, 0, GETLINK_SHEET_CHECK_CONCURRENCY);
    state.phase = 'checking_candidates';
    state.message = `Dang check ${windowRows.length} tai khoan tu Google Sheet...`;
    const checkStartedAt = Date.now();
    const windowResults = await withTimeout(
        Promise.all(windowRows.map(async (row) => ({
            row,
            cookieResult: await withTimeout(
                evaluateGetlinkCookie(row.cookie),
                GETLINK_COOKIE_CHECK_TIMEOUT_MS,
                `Check tai khoan timeout sau ${GETLINK_COOKIE_CHECK_TIMEOUT_MS}ms.`
            )
        }))),
        GETLINK_COOKIE_CHECK_TIMEOUT_MS + 1000,
        `Check tai khoan timeout sau ${GETLINK_COOKIE_CHECK_TIMEOUT_MS}ms.`
    );
    state.timings.cookieCheckMs += Date.now() - checkStartedAt;

    const pendingUpdates = [];
    for (const { row, cookieResult } of windowResults) {
        if (!state.checkOnly && state.assigned.length >= state.targetSlots.length) break;

        if (state.checkOnly) {
            state.checkedCount += 1;
            if (cookieResult.ok) {
                state.passCount += 1;
                continue;
            }
            const update = getSheetCheckUpdate(row, cookieResult);
            if (update) {
                pendingUpdates.push(update);
                state.failCount += 1;
                state.updatedCount += 1;
            }
            continue;
        }

        if (!cookieResult.ok) {
            const update = getSheetCheckUpdate(row, cookieResult);
            const failReason = update ? update.mark : mapSheetFailReason(cookieResult.reason || '');
            if (update) pendingUpdates.push(update);
            state.skipped.push({
                rowNumber: row.rowNumber,
                reason: failReason
            });
            continue;
        }

        const slot = state.targetSlots[state.assigned.length];
        const nextMark = getNextSheetUsageMark(row.mark);
        pendingUpdates.push({
            rowNumber: row.rowNumber,
            mark: nextMark
        });
        state.assigned.push({
            slot,
            rowNumber: row.rowNumber,
            cookie: row.cookie,
            previousMark: String(row.mark || '').trim(),
            newMark: nextMark,
            result: {
                slot,
                ok: true,
                error: '',
                summary: cookieResult.summary || {},
                accountInfo: cookieResult.accountInfo || null,
                overloadOutcome: cookieResult.overloadOutcome || '',
                overloadSignal: cookieResult.overloadSignal || '',
                overloadMessage: cookieResult.overloadMessage || ''
            }
        });
    }

    state.queuedRows = state.queuedRows.slice(windowRows.length);

    if (pendingUpdates.length > 0) {
        state.phase = 'writing_marks';
        state.message = `Dang cap nhat ${pendingUpdates.length} dong trong Google Sheet...`;
        const updateStartedAt = Date.now();
        await updateGetlinkSheetRows(pendingUpdates);
        state.timings.sheetUpdateMs += Date.now() - updateStartedAt;
    }

    if (!state.checkOnly && state.assigned.length >= state.targetSlots.length) {
        return finish(state, `Da tim thay du ${state.assigned.length}/${state.targetSlots.length} tai khoan PASS.`);
    }

    if (state.queuedRows.length === 0 && (!state.hasMore || state.scannedPhysicalRows >= GETLINK_SHEET_FETCH_LIMIT)) {
        return finish(state, state.checkOnly
            ? `Da check xong ${state.checkedCount} tai khoan: ${state.passCount} PASS, ${state.failCount} loi.`
            : state.assigned.length > 0
            ? `Da tim thay ${state.assigned.length}/${state.targetSlots.length} tai khoan PASS.`
            : 'Da quet xong Google Sheet nhung khong tim thay tai khoan PASS nao.');
    }

    state.phase = state.queuedRows.length > 0 ? 'checking_candidates' : 'pulling_sheet';
    state.message = state.queuedRows.length > 0
        ? `Da check xong mot nhom, con ${state.queuedRows.length} tai khoan dang cho check.`
        : `Da quet xong mot luot. Dang tiep tuc tu dong ${state.nextStartRow}...`;
    state.timings.totalMs += Date.now() - chunkStartedAt;
    return state;
}

async function allocateCookiesFromSheetForSlots(slots = []) {
    let state = createSheetImportState(slots);
    while (true) {
        state = await runSheetImportChunk(state);
        const result = buildSheetImportResult(state);
        if (result.status === 'completed') {
            return result;
        }
    }
}

module.exports = {
    normalizeSheetSlots,
    getSheetCheckUpdate,
    getCookieFingerprint,
    listGetlinkSheetRows,
    normalizeSheetUpdates,
    assertMaxStreamsUpdateSupport,
    updateGetlinkSheetRows,
    normalizeCookieAccountEmail,
    resolveEmailFromCookie,
    normalizeDecrementByEmailResponse,
    decrementGetlinkSheetByEmail,
    createSheetImportState,
    normalizeSheetImportState,
    runSheetImportChunk,
    buildSheetImportResult,
    allocateCookiesFromSheetForSlots
};
