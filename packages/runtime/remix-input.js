const privateKey = /(?:api.?key|secret|password|authorization|credential|cookie|access.?token|refresh.?token|session|consent|approval|billing|payment|entitlement|credit|budget|spend|account|owner|character.?ids?|project.?id|site.?id|release.?id|job.?id|invocation.?id|attachment.?id|storage.?key|signed.?url|private.?path|source.?path|reference.?images?|source.?image|source.?video|source.?audio|input.?video|input.?audio|template.?file|project.?file|project.?dir|cv.?file|out.?dir|state.?dir|cwd|argv|shell|command)/i;
const unsafeText = /(?:file:\/\/|^(?:~[/\\]|[A-Za-z]:[/\\]|\/)|\/(?:Users|work|home|private|tmp|var)\/|(?:api[_-]?key|secret[_-]?key|authorization|password)\s*["']?\s*[:=]\s*["'][^"']+["']|\b(?:sk-or-v1-|sk_live_|sk_test_|ghp_|gho_)[A-Za-z0-9_-]+|[?&](?:token|key|signature|authorization)=)/i;
export function reusableFieldName(key) {
    return /^[a-zA-Z][a-zA-Z0-9_-]{0,79}$/.test(key) && !privateKey.test(key) && !['__proto__', 'constructor', 'prototype'].includes(key);
}
export function validateReusableValue(value, depth = 0) {
    if (depth > 6)
        throw new Error('REMIX_INPUT_TOO_DEEP');
    if (value === null)
        return null;
    if (typeof value === 'boolean')
        return value;
    if (typeof value === 'number' && Number.isFinite(value))
        return value;
    if (typeof value === 'string' && value.length <= 8000 && !unsafeText.test(value))
        return value;
    if (Array.isArray(value) && value.length <= 50)
        return value.map(item => validateReusableValue(item, depth + 1));
    if (value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype) {
        const entries = Object.entries(value);
        if (entries.length > 50 || entries.some(([key]) => !reusableFieldName(key)))
            throw new Error('REMIX_INPUT_PRIVATE_FIELD');
        return Object.fromEntries(entries.map(([key, item]) => [key, validateReusableValue(item, depth + 1)]));
    }
    throw new Error('REMIX_INPUT_PRIVATE_OR_INVALID');
}
export function validateReusableInput(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error('REMIX_INPUT_INVALID');
    const checked = validateReusableValue(value);
    if (JSON.stringify(checked).length > 16000)
        throw new Error('REMIX_INPUT_TOO_LARGE');
    return checked;
}
/** Drop an unsafe whole field; never publish a partly stripped nested setup. */
export function captureReusableInput(value, excluded = new Set()) {
    const captured = {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return captured;
    for (const [key, item] of Object.entries(value).slice(0, 50)) {
        if (excluded.has(key) || !reusableFieldName(key))
            continue;
        try {
            const safe = validateReusableValue(item);
            if (JSON.stringify({ ...captured, [key]: safe }).length <= 16000)
                captured[key] = safe;
        }
        catch { /* Resources and account authority are handled through owned bindings/connections. */ }
    }
    return captured;
}
export function sameRemixValue(a, b) {
    const stable = (value) => Array.isArray(value) ? value.map(stable)
        : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, stable(item)])) : value;
    return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}
