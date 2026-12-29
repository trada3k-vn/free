const { parseBody } = require('./_nf-store');
const {
    createShare,
    readShareById,
    isValidShareId,
    isShareExpired,
    normalizeExpiryInput,
    getCookieListFromRecord,
    promoteShareCookieSlot,
    rotateShareCookies,
    SHARE_COOKIE_SLOTS
} = require('./_getlink-share-store');
const { evaluateGetlinkCookie } = require('./_getlink-cookie-health');
const {
    createAutoFixOperation,
    createOverloadFixOperation,
    advanceGetlinkOperation,
    shapeOperationPayload
} = require('./_getlink-operation-store');
const {
    isSheetAccessEnabled,
    readWarningConfig,
    isFixModeEnabled
} = require('./_getlink-warning-config-store');
const { normalizeFixMode, recordSuccessfulFix, assertFixLimitAllowed } = require('./_getlink-fix-history-store');
const { checkRateLimit, verifyFirebaseAdminRequest } = require('./_security');

// Coalesce identical health checks that arrive together (double click/multiple
// tabs). This is deliberately in-memory only: no stale share or cookie data is
// retained after the request has finished.
const inFlightShareHealth = new Map();

function getClientIp(req) {
    return String(req.headers && req.headers['x-forwarded-for'] || req.socket && req.socket.remoteAddress || 'unknown')
        .split(',')[0].trim() || 'unknown';
}

function assertGuestRequestLimit(req, shareId, action, limit, windowMs) {
    const result = checkRateLimit(`getlink:${action}:${shareId}:${getClientIp(req)}`, limit, windowMs);
    if (result.allowed) return;
    const error = new Error('Vui lòng chờ một lúc trước khi thử lại.');
    error.httpStatus = 429;
    error.code = 'GETLINK_RATE_LIMITED';
    error.retryAfterMs = result.retryAfterMs;
    throw error;
}

function readAndCheckShareHealth(req, shareId) {
    const existing = inFlightShareHealth.get(shareId);
    if (existing) return existing;
    assertGuestRequestLimit(req, shareId, 'health', 1, 20 * 1000);
    const promise = (async () => {
        const record = await readShareById(shareId);
        if (!record) {
            const error = new Error('Share link not found'); error.httpStatus = 404; throw error;
        }
        if (record.status !== 'active') {
            const error = new Error('Share link has been revoked'); error.httpStatus = 410; throw error;
        }
        if (isShareExpired(record)) {
            const error = new Error('Share link has expired'); error.httpStatus = 410; throw error;
        }
        return { record, health: await checkShareCookiesHealth(record) };
    })();
    inFlightShareHealth.set(shareId, promise);
    promise.finally(() => inFlightShareHealth.delete(shareId)).catch(() => {});
    return promise;
}

function setCors(res) {
    res.setHeader('Access-Control-Allow-Credentials', true);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
}

function getRequestOrigin(req) {
    const proto = String((req.headers && (req.headers['x-forwarded-proto'] || req.headers['X-Forwarded-Proto'])) || '').trim();
    const host = String((req.headers && req.headers.host) || '').trim();
    if (proto && host) return `${proto}://${host}`;
    const origin = String((req.headers && req.headers.origin) || '').trim();
    if (origin) return origin.replace(/\/+$/, '');
    if (host) return `http://${host}`;
    return 'http://localhost:3005';
}

function shareDto(record, req) {
    const origin = getRequestOrigin(req);
    return {
        id: record.id,
        status: record.status,
        createdAt: record.createdAt || '',
        updatedAt: record.updatedAt || '',
        revokedAt: record.revokedAt || '',
        expiresAt: record.expiresAt || '',
        desktopOnly: !!record.desktopOnly,
        sheetAutomationDisabled: !!record.sheetAutomationDisabled,
        shareUrl: `${origin}/getlink?s=${encodeURIComponent(record.id)}`
    };
}

async function resolveShareCookie(record) {
    const candidates = getCookieListFromRecord(record);
    const checks = [];

    for (const candidate of candidates) {
        if (!candidate.cookieRaw) {
            checks.push({ slot: candidate.slot, ok: false, error: 'Tài khoản trống.' });
            continue;
        }
        const result = await evaluateGetlinkCookie(candidate.cookieRaw);
        checks.push({
            slot: candidate.slot,
            ok: !!result.ok,
            error: String(result.error || '').trim(),
            summary: result.summary || null
        });
        if (!result.ok) continue;

        let promotedShare = record;
        if (candidate.slot !== 'primary') {
            promotedShare = await promoteShareCookieSlot(record.id, candidate.slot, 'guest-resolve');
        }

        return {
            ok: true,
            cookieStr: candidate.cookieRaw,
            slot: candidate.slot,
            checks,
            share: promotedShare
        };
    }

    return {
        ok: false,
        error: 'Het tai khoan hop le. Vui long lien he admin de duoc bao hanh.',
        checks
    };
}

async function getOverloadFixPreview(record, resolved) {
    // A direct overload repair rotates backup1 into primary. The primary
    // cookie was already checked above, so this adds no Firestore read.
    if (!resolved || resolved.slot !== 'primary') return null;
    const backup1 = getCookieListFromRecord(record).find((candidate) => candidate.slot === 'backup1');
    if (!backup1 || !backup1.cookieRaw) return null;

    try {
        const result = await evaluateGetlinkCookie(backup1.cookieRaw);
        const profiles = result && result.summary ? String(result.summary.profiles || '').trim() : '';
        return result && result.ok && profiles ? { profiles } : null;
    } catch (_error) {
        return null;
    }
}

async function checkShareCookiesHealth(record) {
    const candidates = getCookieListFromRecord(record);
    const checks = [];

    for (const candidate of candidates) {
        if (!candidate.cookieRaw) {
            checks.push({ slot: candidate.slot, ok: false, error: 'Tài khoản trống.', summary: null });
            continue;
        }
        const result = await evaluateGetlinkCookie(candidate.cookieRaw);
        checks.push({
            slot: candidate.slot,
            ok: !!result.ok,
            error: String(result.error || '').trim(),
            summary: result.summary || null
        });
    }

    return {
        checks,
        liveCount: checks.filter((item) => item && item.ok).length
    };
}

async function assertPrimaryCookieAllowsOverloadFix(record) {
    const primaryCookie = getCookieListFromRecord(record)
        .find((candidate) => candidate.slot === 'primary');
    if (!primaryCookie || !primaryCookie.cookieRaw) return;

    const result = await evaluateGetlinkCookie(primaryCookie.cookieRaw);
    const maxStreams = String(result && result.summary && result.summary.maxStreams || '').trim();
    if (maxStreams !== '1' && maxStreams !== '2') return;

    const error = new Error(`Tai khoan ${maxStreams} thiet bi khong the su dung sua loi qua tai.`);
    error.code = maxStreams === '1' ? 'PRIMARY_MAX_STREAMS_ONE' : 'PRIMARY_MAX_STREAMS_TWO';
    error.httpStatus = 403;
    throw error;
}

function getDeadSlotsFromHealth(checks = []) {
    const failedSlots = Array.isArray(checks)
        ? checks
            .filter((item) => item && item.ok === false && SHARE_COOKIE_SLOTS.includes(item.slot))
            .map((item) => item.slot)
        : [];
    const seen = new Set(failedSlots);
    SHARE_COOKIE_SLOTS.forEach((slot) => {
        if (seen.size >= 2) return;
        if (!seen.has(slot)) {
            const matched = Array.isArray(checks) ? checks.find((item) => item && item.slot === slot) : null;
            if (!matched || matched.ok !== true) {
                seen.add(slot);
            }
        }
    });
    return Array.from(seen).slice(0, 2);
}

module.exports = async function (req, res) {
    setCors(res);
    if (req.method === 'OPTIONS') return res.status(200).end();

    try {
        const pathname = String((req.url || '').split('?')[0] || '').trim();

        if (req.method === 'POST' && pathname === '/api/getlink-shares') {
            const adminUser = await verifyFirebaseAdminRequest(req);
            if (!adminUser) {
                return res.status(401).json({ error: 'Cần đăng nhập admin để tạo link share.' });
            }
            const body = parseBody(req.body);
            const expiresAt = body.expiresAt !== undefined ? normalizeExpiryInput(body.expiresAt) : '';
            const created = await createShare(
                '',
                'guest',
                expiresAt,
                body.desktopOnly === true,
                body.note || '',
                body.sheetAutomationDisabled === true
            );
            const dto = shareDto(created, req);
            return res.status(200).json({ success: true, ...dto, share: dto });
        }

        if (req.method === 'GET' && pathname.startsWith('/api/getlink-shares/')) {
            const shareId = decodeURIComponent(pathname.slice('/api/getlink-shares/'.length));
            if (!isValidShareId(shareId)) return res.status(400).json({ error: 'Invalid share id' });

            const record = await readShareById(shareId);
            if (!record) return res.status(404).json({ error: 'Share link not found' });
            if (record.status !== 'active') {
                return res.status(410).json({ error: 'Share link has been revoked' });
            }
            if (isShareExpired(record)) {
                return res.status(410).json({ error: 'Share link has expired' });
            }

            const resolved = await resolveShareCookie(record);
            if (!resolved.ok) {
                return res.status(410).json({
                    error: resolved.error,
                    checks: resolved.checks || [],
                    sheetAutomationDisabled: !!record.sheetAutomationDisabled,
                    share: shareDto(record, req)
                });
            }

            const overloadFixPreview = await getOverloadFixPreview(record, resolved);

            return res.status(200).json({
                success: true,
                id: record.id,
                cookieStr: resolved.cookieStr,
                resolvedSlot: resolved.slot,
                desktopOnly: !!(resolved.share || record).desktopOnly,
                sheetAutomationDisabled: !!(resolved.share || record).sheetAutomationDisabled,
                checks: resolved.checks || [],
                ...(overloadFixPreview ? { overloadFixPreview } : {}),
                share: shareDto(resolved.share || record, req)
            });
        }

        if (req.method === 'POST') {
            const checkHealthMatch = pathname.match(/^\/api\/getlink-shares\/([^/]+)\/check-cookies-health$/);
            if (checkHealthMatch) {
                const shareId = decodeURIComponent(checkHealthMatch[1] || '');
                if (!isValidShareId(shareId)) return res.status(400).json({ error: 'Invalid share id' });
                const { record, health } = await readAndCheckShareHealth(req, shareId);
                return res.status(200).json({
                    success: true,
                    id: record.id,
                    liveCount: health.liveCount,
                    checks: health.checks
                });
            }

            const rotateMatch = pathname.match(/^\/api\/getlink-shares\/([^/]+)\/rotate-cookie$/);
            if (rotateMatch) {
                const shareId = decodeURIComponent(rotateMatch[1] || '');
                if (!isValidShareId(shareId)) return res.status(400).json({ error: 'Invalid share id' });

                const record = await readShareById(shareId);
                if (!record) return res.status(404).json({ error: 'Share link not found' });
                if (record.status !== 'active') {
                    return res.status(410).json({ error: 'Share link has been revoked' });
                }
                if (isShareExpired(record)) {
                    return res.status(410).json({ error: 'Share link has expired' });
                }
                if (record.sheetAutomationDisabled) {
                    return res.status(403).json({ error: 'Link này đã tắt tự động lấy cookie và sửa lỗi.' });
                }

                await assertPrimaryCookieAllowsOverloadFix(record);
                const fixStartedAt = new Date().toISOString();
                const warningConfig = await readWarningConfig();
                await assertFixLimitAllowed(shareId, {
                    limitEnabled: warningConfig.overloadFixLimitEnabled !== false,
                    cooldownEnabled: warningConfig.overloadFixCooldownEnabled !== false
                });
                const rotated = await rotateShareCookies(shareId, 'guest-overload-fix');
                await recordSuccessfulFix({
                    shareId,
                    fixMode: 'overload',
                    sheetImported: false,
                    operationId: `legacy-${Date.now()}`,
                    startedAt: fixStartedAt,
                    completedAt: new Date().toISOString(),
                    actor: 'guest'
                });
                return res.status(200).json({
                    success: true,
                    id: rotated.id,
                    status: 'completed',
                    rotatedToSlot: 'backup1',
                    cookieStr: rotated.cookieRaw || '',
                    share: shareDto(rotated, req)
                });
            }

            const overloadFixMatch = pathname.match(/^\/api\/getlink-shares\/([^/]+)\/overload-fix$/);
            if (overloadFixMatch) {
                const shareId = decodeURIComponent(overloadFixMatch[1] || '');
                if (!isValidShareId(shareId)) return res.status(400).json({ error: 'Invalid share id' });
                const body = parseBody(req.body);
                const fixMode = normalizeFixMode(body && body.fixMode);
                const warningConfig = await readWarningConfig();
                if (!isFixModeEnabled(warningConfig, fixMode)) {
                    return res.status(403).json({ error: 'Tính năng sửa lỗi này đang được tắt trong admin.' });
                }

                const record = await readShareById(shareId);
                if (!record) return res.status(404).json({ error: 'Share link not found' });
                if (record.status !== 'active') {
                    return res.status(410).json({ error: 'Share link has been revoked' });
                }
                if (isShareExpired(record)) {
                    return res.status(410).json({ error: 'Share link has expired' });
                }
                if (record.sheetAutomationDisabled) {
                    return res.status(403).json({ error: 'Link này đã tắt tự động lấy cookie và sửa lỗi.' });
                }

                if (fixMode === 'overload') {
                    await assertPrimaryCookieAllowsOverloadFix(record);
                    await assertFixLimitAllowed(shareId, {
                        limitEnabled: warningConfig.overloadFixLimitEnabled !== false,
                        cooldownEnabled: warningConfig.overloadFixCooldownEnabled !== false
                    });
                }
                const health = await checkShareCookiesHealth(record);

                if (health.liveCount >= 2) {
                    const fixStartedAt = new Date().toISOString();
                    const rotated = await rotateShareCookies(shareId, 'guest-overload-fix-direct');
                    try {
                        await recordSuccessfulFix({
                            shareId,
                            fixMode,
                            sheetImported: false,
                            operationId: `direct-${Date.now()}`,
                            startedAt: fixStartedAt,
                            completedAt: new Date().toISOString(),
                            actor: 'guest'
                        });
                    } catch (_historyError) {
                        // Cookie rotation is the user-facing fix; history is best-effort.
                    }
                    return res.status(200).json({
                        success: true,
                        status: 'completed',
                        id: rotated.id,
                        liveCount: health.liveCount,
                        assigned: [],
                        assignedCount: 0,
                        unfilledSlots: [],
                        cookieStr: rotated.cookieRaw || '',
                        share: shareDto(rotated, req),
                        timings: {
                            sheetFetchMs: 0,
                            cookieCheckMs: 0,
                            sheetUpdateMs: 0,
                            shareUpdateMs: 0,
                            totalMs: 0
                        }
                    });
                }

                const deadSlots = getDeadSlotsFromHealth(health.checks);
                if (deadSlots.length < 1) {
                    return res.status(422).json({
                        error: `Khong du tai khoan song truoc khi rotate. liveCount=${health.liveCount}`,
                        code: 'NO_LIVE_COOKIE',
                        liveCount: health.liveCount,
                        checks: health.checks
                    });
                }

                if (!(await isSheetAccessEnabled())) {
                    return res.status(403).json({
                        error: 'Truy cap Google Sheet dang duoc tat trong admin.',
                        code: health.liveCount <= 0 ? 'NO_LIVE_COOKIE' : 'SHEET_ACCESS_DISABLED',
                        liveCount: health.liveCount,
                        checks: health.checks
                    });
                }

                const recoveryMode = health.liveCount <= 0 ? 'zero-live' : '';
                const refillSlots = recoveryMode === 'zero-live' ? ['primary'] : deadSlots.slice(0, 1);
                const operation = await createOverloadFixOperation(
                    shareId,
                    refillSlots,
                    health.liveCount,
                    fixMode,
                    recoveryMode,
                    record,
                    warningConfig
                );
                const advanced = operation.reused ? operation : await advanceGetlinkOperation(operation);
                const payload = shapeOperationPayload(advanced);
                if (advanced.status === 'failed') {
                    const failureStatus = Number(advanced.errorHttpStatus || 0) || 422;
                    return res.status(failureStatus).json({
                        ...payload,
                        error: String(advanced.lastError || advanced.message || 'Khong the sua loi qua tai tu dong.').trim() || 'Khong the sua loi qua tai tu dong.'
                    });
                }
                return res.status(200).json(payload);
            }

            const autoFixMatch = pathname.match(/^\/api\/getlink-shares\/([^/]+)\/auto-fix-cookies$/);
            if (autoFixMatch) {
                const shareId = decodeURIComponent(autoFixMatch[1] || '');
                if (!isValidShareId(shareId)) return res.status(400).json({ error: 'Invalid share id' });
                assertGuestRequestLimit(req, shareId, 'auto-fix', 1, 60 * 1000);

                const record = await readShareById(shareId);
                if (!record) return res.status(404).json({ error: 'Share link not found' });
                if (record.status !== 'active') {
                    return res.status(410).json({ error: 'Share link has been revoked' });
                }
                if (isShareExpired(record)) {
                    return res.status(410).json({ error: 'Share link has expired' });
                }
                if (record.sheetAutomationDisabled) {
                    return res.status(403).json({ error: 'Link này đã tắt tự động lấy cookie và sửa lỗi.' });
                }
                if (!(await isSheetAccessEnabled())) {
                    return res.status(403).json({ error: 'Truy cap Google Sheet dang duoc tat trong admin.' });
                }

                const operation = await createAutoFixOperation(shareId, record, await readWarningConfig());
                const advanced = operation.reused ? operation : await advanceGetlinkOperation(operation);
                const payload = shapeOperationPayload(advanced);
                if (advanced.status === 'failed') {
                    const failureStatus = Number(advanced.errorHttpStatus || 0) || 422;
                    return res.status(failureStatus).json({
                        ...payload,
                        error: String(advanced.lastError || advanced.message || 'Khong lay duoc tai khoan PASS nao tu Google Sheet.').trim() || 'Khong lay duoc tai khoan PASS nao tu Google Sheet.'
                    });
                }
                return res.status(200).json(payload);
            }
        }

        return res.status(404).json({ error: 'Not found' });
    } catch (error) {
        const payload = { error: error.message || 'Internal server error' };
        if (error.code) payload.code = error.code;
        if (error.limit) payload.limit = error.limit;
        return res.status(error.httpStatus || 500).json(payload);
    }
};
