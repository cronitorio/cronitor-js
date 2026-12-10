const capture = require('./capture');
const scope = require('./scope');
const { sdkConsole } = require('./breadcrumbs');

const FILTERED_VALUE = '[Filtered]';
const FILTERED_LARGE_BODY = '[Filtered: body too large]';
const MAX_BODY_BYTES = 10 * 1024;
const MAX_BODY_PARSE_BYTES = 1024 * 1024;
const MAX_BODY_DEPTH = 20;
const MAX_SENSITIVE_KEY_LEN = 128;

const SENSITIVE_KEY_SUBSTRING_RE = /passw|passphrase|secret|token(?!izer)|key|identity|sso|saml|jwt|bearer|session|sessid|csrf|xsrf|cookie|private|credential|credit_?card|cards?_?num(?:ber)?|cc_?num(?:ber)?|cvv|cvc|security_?code|social_?security|pincode/;
const SENSITIVE_KEY_TOKEN_RE = /(?:^|_)(?:pass|pwd|sess|pan|pin|ssn|otp|totp|card_no|cc_no)\d*(?:_|$)|sid\d*(?:_|$)/;
const BODY_SENSITIVE_KEY_SUBSTRING_RE = /passw|passphrase|secret|token(?!izer)|(?:api|access|auth|signing|encryption|master|license|ingest|client|ssh|pass)_?key|jwt|bearer|session|sessid|csrf|xsrf|cookie|private|credential|credit_?card(?!_?(?:holder|brand|type|name|network|issuer))|cards?_?num(?:ber)?|cc_?num(?:ber)?|cvv|cvc|security_?code|social_?security|pincode/;
const BODY_SENSITIVE_KEY_TOKEN_RE = /(?:^|_)(?:pass|pwd|sess|pan|pin|ssn|otp|totp|card_no|cc_no|sso|saml)\d*(?:_|$)|^identity$|sid\d*(?:_|$)/;
// "code" is the authorization code of an OAuth sign-in or a one-time code when it is a query
// parameter. In a body or a header it is an ordinary field, so it is on the query list only.
const QUERY_ONLY_SENSITIVE_KEYS = new Set(['code']);
const JOINED_BODY_KEY_RE = /(?:^|_)(?:(?:api|access|auth|signing|encryption|master|license|ingest|client|ssh|pass)_?key|cards?_?num(?:ber)?|cards?_?no|cc_?num(?:ber)?|cc_?no|security_?code|social_?security)(?:_|$)/;
const JOINED_CREDIT_CARD_RE = /(?:^|_)credit_?card$/;
const SENSITIVE_COOKIE_PREFIX_RE = /^__(?:secure|host)-/i;
const SENSITIVE_COOKIE_EXTRA_RE = /remember|nonce|pkce|verifier|oidc|cognito|aws(?:alb|elb)|stripe_(?:mid|sid)|cf_clearance|(?:^|_)(?:state|mfa|otp|login|signin|ticket)(?:_|$)/;

const STRICT_CARD_ANCESTOR_RE = /^(?:card|cards|cc)(?:_|$)|_(?:card|cards|cc)$/;
const PAYMENT_ANCESTOR_RE = /^(?:source|payment|credit)(?:_|$)|_(?:source|payment|credit)$/;
const CARD_LEAF_KEY_RE = /^(?:number|num|no|pan|cvc\d*|cvv\d*|exp(?:(?:iry|iration)?(?:_month|_year)?)?)$/;

const BODY_EXEMPT_EXACT = new Set([
    'is_private',
    'authorized',
    'authenticated',
    'is_authorized',
    'is_authenticated',
    'cookie_consent',
    'cookies_accepted',
]);
const BODY_EXEMPT_COUNT_RE = /(?:^|_)(?:tokens|sessions)$|(?:_count|_counts|_used)$/;
const BODY_EXEMPT_BOOL_RE = /^(?:pin$|is_|has_)|_enabled$/;

const SENSITIVE_HEADER_EXACT = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'x-api-key',
    'x-auth-token',
    'x-csrf-token',
    'x-xsrf-token',
]);

// Headers that carry the address of the client or of the proxies in between: x-forwarded-for,
// forwarded, x-real-ip, cf-connecting-ip, true-client-ip, x-azure-clientip, via and the like. Proxies
// and CDNs each have their own, so the name is matched by its parts and not against a list.
const CLIENT_ADDRESS_HEADER_RE = /(?:^|-)(?:forwarded|via|remote|addr|address|ip(?:s|v4|v6|addr|address|country)?|[a-z]*(?:client|socket|remote|real|user)ip)(?:-|$)/;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const configuredApps = new WeakSet();
const matchedRoutes = new WeakMap();
const cachedRequestIps = new WeakMap();
const layerIndicesRegexCache = new WeakMap();
const regexpMountCache = new WeakMap();
const layerArrayMatchersCache = new WeakMap();
const noop = () => {};

// Cookies, the client address and the request body are personal data: they are sent only when the
// client has sendDefaultPii on, or when requestData asks for them by name. requestData wins in both
// directions. The values of a query string follow sendDefaultPii alone (queryValues): requestData
// has no name for them.
function normalizeRequestDataOptions(option, sendDefaultPii = false) {
    if (option === false) {
        return { headers: false, cookies: false, query: false, queryValues: false, body: false, ip: false, autoIp: false };
    }
    const given = option && typeof option === 'object' ? option : {};
    const pick = (name, fallback) => (given[name] !== undefined ? Boolean(given[name]) : fallback);
    const pii = sendDefaultPii === true;
    return {
        headers: pick('headers', true),
        cookies: pick('cookies', pii),
        query: pick('query', true),
        queryValues: pii,
        body: pick('body', pii),
        ip: pick('ip', pii),
        // An application that sets user.ip_address to '{{auto}}' asks for the address itself.
        autoIp: pick('ip', true),
    };
}

function boundKeyTail(key) {
    const str = String(key);
    if (str.length <= MAX_SENSITIVE_KEY_LEN) {
        return str;
    }
    const start = str.length - MAX_SENSITIVE_KEY_LEN;
    const tail = str.slice(start);
    const prevChar = str[start - 1];
    if (prevChar !== '[' && prevChar !== ']' && prevChar !== '.') {
        const delimIdx = tail.search(/[\[\].]/);
        if (delimIdx !== -1 && delimIdx < tail.length - 1) {
            const afterDelim = tail.slice(delimIdx + 1);
            if (/[a-zA-Z0-9]/.test(afterDelim)) {
                return afterDelim;
            }
        }
    }
    return tail;
}

function normalizeKeyForSensitivity(key) {
    const bounded = boundKeyTail(key);
    return bounded
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

function looksLikeCardNumber(value) {
    let str;
    if (typeof value === 'string') {
        str = value.trim();
    } else if (typeof value === 'number' && Number.isFinite(value)) {
        str = String(value);
    } else {
        return false;
    }
    if (str.length < 13 || str.length > 37) {
        return false;
    }
    let digits = 0;
    for (let i = 0; i < str.length; i += 1) {
        const code = str.charCodeAt(i);
        if (code >= 48 && code <= 57) {
            digits += 1;
        } else if (code !== 32 && code !== 45) {
            return false;
        }
    }
    return digits >= 13 && digits <= 19;
}

function extractTailKeySegments(bounded) {
    const rawSegments = bounded.split(/[\[\].]+/).filter(Boolean);
    if (rawSegments.length === 0) {
        return null;
    }
    const normSegments = [];
    for (let i = 0; i < rawSegments.length; i += 1) {
        const norm = normalizeKeyForSensitivity(rawSegments[i]);
        if (norm) {
            normSegments.push({ rawLower: rawSegments[i].toLowerCase(), norm });
        }
    }
    return normSegments.length > 0 ? normSegments : null;
}

function isCardKeyPathSegments(normSegments, value, isBody) {
    if (!normSegments || normSegments.length < 2) {
        return false;
    }
    const leafNorm = normSegments[normSegments.length - 1].norm;
    if (!CARD_LEAF_KEY_RE.test(leafNorm)) {
        return false;
    }
    let hasPaymentAncestor = false;
    for (let i = 0; i < normSegments.length - 1; i += 1) {
        const segNorm = normSegments[i].norm;
        if (STRICT_CARD_ANCESTOR_RE.test(segNorm)) {
            return true;
        }
        if (PAYMENT_ANCESTOR_RE.test(segNorm)) {
            hasPaymentAncestor = true;
        }
    }
    if (hasPaymentAncestor) {
        return !isBody || looksLikeCardNumber(value);
    }
    return false;
}

function isSensitiveNormalizedKey(normalized, rawLower) {
    if (!normalized) {
        return false;
    }
    if (SENSITIVE_KEY_SUBSTRING_RE.test(normalized)
        || SENSITIVE_KEY_TOKEN_RE.test(normalized)
        || (rawLower && SENSITIVE_KEY_SUBSTRING_RE.test(rawLower))) {
        return true;
    }
    return normalized.replace(/author(?!iz)/g, '').includes('auth')
        || (rawLower ? rawLower.replace(/author(?!iz)/g, '').includes('auth') : false);
}

function isSensitiveBodyNormalizedKey(normalized, rawLower) {
    if (!normalized) {
        return false;
    }
    if (BODY_SENSITIVE_KEY_SUBSTRING_RE.test(normalized)
        || BODY_SENSITIVE_KEY_TOKEN_RE.test(normalized)
        || (rawLower && BODY_SENSITIVE_KEY_SUBSTRING_RE.test(rawLower))) {
        return true;
    }
    return normalized.replace(/author(?!iz)/g, '').includes('auth')
        || (rawLower ? rawLower.replace(/author(?!iz)/g, '').includes('auth') : false);
}

function isSensitiveBodyJoinedPath(joined, value) {
    if (!joined) {
        return false;
    }
    if (JOINED_BODY_KEY_RE.test(joined)) {
        return true;
    }
    return JOINED_CREDIT_CARD_RE.test(joined) && (typeof value !== 'object' || value === null);
}

function isSensitiveKey(key) {
    if (typeof key !== 'string' || !key) {
        return false;
    }
    const bounded = boundKeyTail(key);
    if (bounded.includes('[') || bounded.includes('.')) {
        const normSegments = extractTailKeySegments(bounded);
        if (normSegments) {
            if (isCardKeyPathSegments(normSegments, undefined, false)) {
                return true;
            }
            const tailStart = Math.max(0, normSegments.length - 3);
            for (let i = tailStart; i < normSegments.length; i += 1) {
                if (isSensitiveNormalizedKey(normSegments[i].norm, normSegments[i].rawLower)) {
                    return true;
                }
            }
            if (normSegments.length >= 2) {
                const last = normSegments[normSegments.length - 1].norm;
                const prev = normSegments[normSegments.length - 2].norm;
                const joined2 = `${prev}_${last}`;
                if (isSensitiveNormalizedKey(joined2, joined2)) {
                    return true;
                }
                if (normSegments.length >= 3) {
                    const prev2 = normSegments[normSegments.length - 3].norm;
                    const joined3 = `${prev2}_${joined2}`;
                    if (isSensitiveNormalizedKey(joined3, joined3)) {
                        return true;
                    }
                }
            }
            if (key.length <= MAX_SENSITIVE_KEY_LEN) {
                return isSensitiveNormalizedKey(normalizeKeyForSensitivity(bounded), bounded.toLowerCase());
            }
            return false;
        }
    }
    return isSensitiveNormalizedKey(normalizeKeyForSensitivity(bounded), bounded.toLowerCase());
}

function isSensitiveCookie(cookieName) {
    if (typeof cookieName !== 'string' || !cookieName) {
        return false;
    }
    if (SENSITIVE_COOKIE_PREFIX_RE.test(cookieName)) {
        return true;
    }
    const bounded = boundKeyTail(cookieName);
    const normalized = normalizeKeyForSensitivity(bounded);
    if (!normalized) {
        return false;
    }
    const lower = bounded.toLowerCase();
    if (SENSITIVE_COOKIE_EXTRA_RE.test(normalized) || SENSITIVE_COOKIE_EXTRA_RE.test(lower)) {
        return true;
    }
    return isSensitiveNormalizedKey(normalized, lower);
}

// A form has no numbers and no booleans: a counter arrives as "10" and a flag as "true" or "on".
const FORM_CONTENT_TYPE_RE = /^\s*(?:application\/x-www-form-urlencoded|multipart\/form-data)\s*(?:;|$)/i;
const FORM_COUNT_VALUE_RE = /^\d{1,10}$/;
const FORM_BOOL_VALUE_RE = /^(?:true|false|on|off|yes|no|0|1)$/i;

function isBodyKeyExempt(normalized, value, formValues) {
    if (BODY_EXEMPT_EXACT.has(normalized)) {
        return true;
    }
    const fromForm = formValues === true && typeof value === 'string';
    if ((typeof value === 'number' || (fromForm && FORM_COUNT_VALUE_RE.test(value))) && BODY_EXEMPT_COUNT_RE.test(normalized)) {
        return true;
    }
    if ((typeof value === 'boolean' || (fromForm && FORM_BOOL_VALUE_RE.test(value))) && BODY_EXEMPT_BOOL_RE.test(normalized)) {
        return true;
    }
    return false;
}

function isSensitiveBodyKey(rawKey, value, normalized, parentKeyNorm, grandparentKeyNorm, formValues = false) {
    const bounded = boundKeyTail(rawKey);
    if (bounded.includes('[') || bounded.includes('.')) {
        const normSegments = extractTailKeySegments(bounded);
        if (normSegments) {
            const leafNorm = normSegments[normSegments.length - 1].norm;
            if (isCardKeyPathSegments(normSegments, value, true)) {
                return true;
            }
            const tailStart = rawKey.length <= MAX_SENSITIVE_KEY_LEN ? 0 : Math.max(0, normSegments.length - 3);
            for (let i = tailStart; i < normSegments.length; i += 1) {
                if (BODY_EXEMPT_EXACT.has(normSegments[i].norm)) continue;
                if (i === normSegments.length - 1 && isBodyKeyExempt(leafNorm, value, formValues)) continue;
                if (isSensitiveBodyNormalizedKey(normSegments[i].norm, normSegments[i].rawLower)) {
                    return true;
                }
            }
            if (isBodyKeyExempt(leafNorm, value, formValues)) {
                const ancestors = parentKeyNorm
                    ? [{ norm: parentKeyNorm }, ...normSegments.slice(0, -1)]
                    : normSegments.slice(0, -1);
                if (ancestors.length >= 2) {
                    const ancestorPath = ancestors.map((a) => a.norm).join('_');
                    if (isSensitiveBodyJoinedPath(ancestorPath, {})) {
                        return true;
                    }
                }
                return false;
            }
            if (normSegments.length >= 2) {
                const prev = normSegments[normSegments.length - 2].norm;
                const joined2 = `${prev}_${leafNorm}`;
                if (isSensitiveBodyJoinedPath(joined2, value)) {
                    return true;
                }
                if (normSegments.length >= 3) {
                    const prev2 = normSegments[normSegments.length - 3].norm;
                    const joined3 = `${prev2}_${joined2}`;
                    if (isSensitiveBodyJoinedPath(joined3, value)) {
                        return true;
                    }
                }
            }
            if (parentKeyNorm && normalized && isSensitiveBodyJoinedPath(`${parentKeyNorm}_${normalized}`, value)) {
                return true;
            }
            return false;
        }
    }
    if (!normalized) {
        return false;
    }
    if (isBodyKeyExempt(normalized, value, formValues)) {
        return false;
    }
    if (isSensitiveBodyNormalizedKey(normalized, bounded.toLowerCase())) {
        return true;
    }
    if (parentKeyNorm) {
        const joined2 = `${parentKeyNorm}_${normalized}`;
        if (isSensitiveBodyJoinedPath(joined2, value)) {
            return true;
        }
        if (grandparentKeyNorm) {
            const joined3 = `${grandparentKeyNorm}_${joined2}`;
            if (isSensitiveBodyJoinedPath(joined3, value)) {
                return true;
            }
        }
    }
    return false;
}

function isSensitiveHeader(headerName) {
    if (typeof headerName !== 'string' || !headerName) {
        return false;
    }
    if (headerName.length <= MAX_SENSITIVE_KEY_LEN && SENSITIVE_HEADER_EXACT.has(headerName.toLowerCase())) {
        return true;
    }
    return isSensitiveKey(headerName);
}

function isQueryOnlySensitiveKey(key) {
    return key.length <= MAX_SENSITIVE_KEY_LEN && QUERY_ONLY_SENSITIVE_KEYS.has(normalizeKeyForSensitivity(key));
}

function decodeQueryKey(raw) {
    try {
        return decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch (_) {
        return raw;
    }
}

function filterQueryString(rawQuery, maxBytes, forBody = false) {
    if (typeof rawQuery !== 'string' || !rawQuery) {
        return '';
    }
    const bounded = typeof maxBytes === 'number' && maxBytes > 0;
    const out = [];
    let bytes = 0;
    let start = 0;
    let truncated = false;

    while (start <= rawQuery.length) {
        const ampIdx = rawQuery.indexOf('&', start);
        const pair = ampIdx === -1 ? rawQuery.slice(start) : rawQuery.slice(start, ampIdx);
        let filteredPair = pair;
        if (pair) {
            const eqIdx = pair.indexOf('=');
            const encodedKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
            const decodedKey = decodeQueryKey(encodedKey);
            let sensitive;
            if (forBody) {
                const rawVal = eqIdx === -1 ? '' : pair.slice(eqIdx + 1);
                const decodedVal = rawVal.length <= MAX_SENSITIVE_KEY_LEN
                    ? decodeQueryKey(rawVal)
                    : rawVal.slice(0, MAX_SENSITIVE_KEY_LEN);
                sensitive = isSensitiveBodyKey(decodedKey, decodedVal, normalizeKeyForSensitivity(decodedKey), '', '', true);
            } else {
                sensitive = isSensitiveKey(decodedKey) || isQueryOnlySensitiveKey(decodedKey);
            }
            if (sensitive) {
                filteredPair = `${encodedKey}=${FILTERED_VALUE}`;
            }
        }
        out.push(filteredPair);
        if (bounded) {
            bytes += Buffer.byteLength(filteredPair, 'utf8') + (out.length > 1 ? 1 : 0);
            if (bytes > maxBytes) {
                truncated = true;
                break;
            }
        }
        if (ampIdx === -1) {
            break;
        }
        start = ampIdx + 1;
    }

    const joined = out.join('&');
    return truncated ? truncateUtf8(joined, maxBytes) : joined;
}

// A query string without its "?": every value becomes [Filtered]. The names stay, and so does a
// parameter that has no value.
function filterAllQueryValues(rawQuery) {
    if (typeof rawQuery !== 'string' || !rawQuery) {
        return '';
    }
    const pairs = rawQuery.split('&');
    for (let i = 0; i < pairs.length; i += 1) {
        const eqIdx = pairs[i].indexOf('=');
        if (eqIdx !== -1 && eqIdx < pairs[i].length - 1) {
            pairs[i] = `${pairs[i].slice(0, eqIdx)}=${FILTERED_VALUE}`;
        }
    }
    return pairs.join('&');
}

// The filter for a query string of a request: by the name of each parameter when the client sends
// personal data, and every value when it does not.
function queryFilterFor(requestDataOpts) {
    return requestDataOpts && requestDataOpts.queryValues === true ? filterQueryString : filterAllQueryValues;
}

const URL_AUTHORITY_END = '/?# \t\r\n"\'<>';
const URL_END = ' \t\r\n"\'<>';

// Filters every URL in a text: the userinfo (user:password@) is removed, the query goes through
// filterQuery and the fragment is left out. A URL starts at "://" and ends at white space, a
// quote or an angle bracket. Each character is looked at a fixed number of times.
function filterUrlsInText(text, filterQuery) {
    let idx = text.indexOf('://');
    if (idx === -1) {
        return text;
    }
    const length = text.length;
    let out = '';
    let last = 0;
    while (idx !== -1) {
        const start = idx + 3;
        let pos = start;
        let at = -1;
        while (pos < length && !URL_AUTHORITY_END.includes(text[pos])) {
            if (text[pos] === '@') {
                at = pos;
            }
            pos += 1;
        }
        if (at !== -1) {
            out += text.slice(last, start);
            last = at + 1;
        }
        let queryStart = -1;
        let hashStart = -1;
        while (pos < length && !URL_END.includes(text[pos])) {
            if (hashStart === -1) {
                if (text[pos] === '#') {
                    hashStart = pos;
                } else if (text[pos] === '?' && queryStart === -1) {
                    queryStart = pos;
                }
            }
            pos += 1;
        }
        const queryEnd = hashStart !== -1 ? hashStart : pos;
        if (queryStart !== -1) {
            out += text.slice(last, queryStart + 1) + filterQuery(text.slice(queryStart + 1, queryEnd));
            last = queryEnd;
        }
        if (hashStart !== -1) {
            out += text.slice(last, hashStart);
            last = pos;
        }
        idx = text.indexOf('://', pos);
    }
    return out + text.slice(last);
}

// A header can hold a URL (Referer, X-Original-URL), a path with a query (X-Rewrite-URL) or URLs
// inside other text (Link). They are found by the value, not by the name of the header.
function filterHeaderValue(value, filterQuery) {
    if (value.length > 0 && value[0] === '/' && !value.startsWith('//')) {
        const { base, query } = splitUrlParts(value);
        const filtered = query ? `${base}?${filterQuery(query)}` : base;
        return filtered.includes('://') ? filterUrlsInText(filtered, filterQuery) : filtered;
    }
    return value.includes('://') ? filterUrlsInText(value, filterQuery) : value;
}

function parseCookieHeader(rawHeader) {
    const raw = Array.isArray(rawHeader) ? rawHeader.join('; ') : rawHeader;
    if (typeof raw !== 'string' || !raw.trim()) {
        return null;
    }
    const cookies = {};
    let count = 0;
    for (const part of raw.split(';')) {
        const trimmed = part.trim();
        if (!trimmed) {
            continue;
        }
        const eqIdx = trimmed.indexOf('=');
        if (eqIdx <= 0) {
            continue;
        }
        const name = trimmed.slice(0, eqIdx).trim();
        if (!name || FORBIDDEN_KEYS.has(name) || Object.prototype.hasOwnProperty.call(cookies, name)) {
            continue;
        }
        let value = trimmed.slice(eqIdx + 1).trim();
        if (value.length >= 2 && value[0] === '"' && value[value.length - 1] === '"') {
            value = value.slice(1, -1);
        }
        try {
            value = decodeURIComponent(value);
        } catch (_) {
            // keep raw value when percent-encoding is malformed
        }
        cookies[name] = isSensitiveCookie(name) ? FILTERED_VALUE : value;
        count += 1;
    }
    return count > 0 ? cookies : null;
}

function extractCookies(req) {
    const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : null;
    if (headers && headers.cookie) {
        const parsed = parseCookieHeader(headers.cookie);
        if (parsed) {
            return parsed;
        }
    }
    const reqCookies = req && req.cookies;
    if (reqCookies && typeof reqCookies === 'object' && !Array.isArray(reqCookies)) {
        const out = {};
        let count = 0;
        for (const key of Object.keys(reqCookies)) {
            if (FORBIDDEN_KEYS.has(key)) {
                continue;
            }
            const val = reqCookies[key];
            if (val === undefined || val === null) {
                continue;
            }
            out[key] = isSensitiveCookie(key) ? FILTERED_VALUE : String(val);
            count += 1;
        }
        if (count > 0) {
            return out;
        }
    }
    return undefined;
}

function extractHeaders(req, requestDataOpts) {
    const rawHeaders = req && req.headers;
    if (!rawHeaders || typeof rawHeaders !== 'object') {
        return undefined;
    }
    const out = {};
    const filterQuery = queryFilterFor(requestDataOpts);
    let count = 0;
    for (const key of Object.keys(rawHeaders)) {
        if (key.startsWith(':')) {
            continue;
        }
        const val = rawHeaders[key];
        if (val === undefined || val === null) {
            continue;
        }
        const lower = key.toLowerCase();
        if (FORBIDDEN_KEYS.has(lower)) {
            continue;
        }
        if (!requestDataOpts.cookies && lower === 'cookie') {
            continue;
        }
        if (!requestDataOpts.ip && CLIENT_ADDRESS_HEADER_RE.test(lower)) {
            continue;
        }
        if (isSensitiveHeader(lower)) {
            out[lower] = FILTERED_VALUE;
            count += 1;
            continue;
        }
        if (typeof val === 'string') {
            out[lower] = filterHeaderValue(val, filterQuery);
            count += 1;
        } else if (typeof val === 'number') {
            out[lower] = String(val);
            count += 1;
        } else if (Array.isArray(val)) {
            const parts = val.filter((v) => v !== undefined && v !== null).map((v) => filterHeaderValue(String(v), filterQuery));
            if (parts.length > 0) {
                out[lower] = parts.join(', ');
                count += 1;
            }
        }
    }
    return count > 0 ? out : undefined;
}

function truncateUtf8(str, maxBytes = MAX_BODY_BYTES) {
    const full = Buffer.from(str, 'utf8');
    if (full.length <= maxBytes) {
        return str;
    }
    const suffix = '...';
    let end = maxBytes - suffix.length;
    if (end <= 0) {
        return suffix.slice(0, maxBytes);
    }
    if ((full[end] & 0xC0) === 0x80) {
        while (end > 0 && (full[end - 1] & 0xC0) === 0x80) {
            end -= 1;
        }
        if (end > 0) {
            end -= 1;
        }
    }
    return full.subarray(0, end).toString('utf8') + suffix;
}

const FILTERED_JSON = JSON.stringify(FILTERED_VALUE);

function hasOwnEnumerableKey(obj) {
    for (const key in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, key)) {
            return true;
        }
    }
    return false;
}

function serializeSanitizedBody(value, maxBytes = MAX_BODY_BYTES, formValues = false) {
    const chunks = [];
    const seen = new Set();
    let bytes = 0;
    let truncated = false;

    function push(str) {
        if (truncated || !str) {
            return;
        }
        chunks.push(str);
        bytes += Buffer.byteLength(str, 'utf8');
        if (bytes > maxBytes) {
            truncated = true;
        }
    }

    function writeString(str) {
        if (truncated) {
            return;
        }
        const remaining = maxBytes - bytes;
        if (str.length > remaining + 4) {
            let cut = Math.max(0, remaining + 4);
            if (cut > 0 && cut < str.length) {
                const code = str.charCodeAt(cut - 1);
                if (code >= 0xD800 && code <= 0xDBFF) {
                    cut -= 1;
                }
            }
            push(JSON.stringify(str.slice(0, cut)));
            truncated = true;
            return;
        }
        push(JSON.stringify(str));
    }

    function writeValue(val, depth, inStrictCard, inPaymentAncestor, parentKeyNorm, grandparentKeyNorm) {
        if (truncated) {
            return;
        }
        if (val === null) {
            push('null');
            return;
        }
        const type = typeof val;
        if (type === 'string') {
            writeString(val);
            return;
        }
        if (type === 'boolean') {
            push(val ? 'true' : 'false');
            return;
        }
        if (type === 'number') {
            push(Number.isFinite(val) ? String(val) : JSON.stringify(String(val)));
            return;
        }
        if (type === 'undefined') {
            push('null');
            return;
        }
        if (type === 'bigint' || type === 'symbol' || type === 'function') {
            try {
                writeString(String(val));
            } catch (_) {
                writeString('<unrepresentable>');
            }
            return;
        }
        if (Buffer.isBuffer(val)) {
            const remaining = Math.max(0, maxBytes - bytes);
            const sliceLen = Math.min(val.length, remaining + 16);
            writeString(val.subarray(0, sliceLen).toString('utf8'));
            if (val.length > sliceLen) {
                truncated = true;
            }
            return;
        }
        if (val instanceof Date) {
            writeString(Number.isNaN(val.getTime()) ? 'Invalid Date' : val.toISOString());
            return;
        }
        if (seen.has(val)) {
            push('"[Circular]"');
            return;
        }
        if (depth >= MAX_BODY_DEPTH) {
            push('"[MaxDepth]"');
            return;
        }
        seen.add(val);
        try {
            if (Array.isArray(val)) {
                push('[');
                for (let i = 0; i < val.length; i += 1) {
                    if (truncated) {
                        break;
                    }
                    if (i > 0) {
                        push(',');
                    }
                    writeValue(val[i], depth + 1, inStrictCard, inPaymentAncestor, parentKeyNorm, grandparentKeyNorm);
                }
                if (!truncated) {
                    push(']');
                }
                return;
            }
            push('{');
            let first = true;
            for (const key in val) {
                if (truncated) {
                    break;
                }
                if (!Object.prototype.hasOwnProperty.call(val, key) || FORBIDDEN_KEYS.has(key)) {
                    continue;
                }
                let prop;
                let threw = false;
                try {
                    prop = val[key];
                } catch (_) {
                    threw = true;
                }
                if (!threw && (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol')) {
                    continue;
                }
                if (!first) {
                    push(',');
                }
                first = false;
                writeString(key);
                push(':');
                if (threw) {
                    writeString('<unrepresentable>');
                    continue;
                }
                const keyNorm = normalizeKeyForSensitivity(key);
                const isCardField = CARD_LEAF_KEY_RE.test(keyNorm)
                    && (inStrictCard || (inPaymentAncestor && looksLikeCardNumber(prop)));
                if (isCardField || isSensitiveBodyKey(key, prop, keyNorm, parentKeyNorm, grandparentKeyNorm, formValues)) {
                    push(FILTERED_JSON);
                } else {
                    const nextInStrictCard = inStrictCard || STRICT_CARD_ANCESTOR_RE.test(keyNorm);
                    const nextInPayment = inPaymentAncestor || PAYMENT_ANCESTOR_RE.test(keyNorm);
                    writeValue(prop, depth + 1, nextInStrictCard, nextInPayment, keyNorm, parentKeyNorm);
                }
            }
            if (!truncated) {
                push('}');
            }
        } finally {
            seen.delete(val);
        }
    }

    writeValue(value, 0, false, false, '', '');
    const out = chunks.join('');
    return truncated ? truncateUtf8(out, maxBytes) : out;
}

function filterRawTextBody(text, contentType) {
    const trimmed = text.trim();
    if (!trimmed) {
        return undefined;
    }
    if (trimmed[0] === '{' || trimmed[0] === '[') {
        try {
            const parsed = JSON.parse(trimmed);
            if (parsed !== null && typeof parsed === 'object') {
                return serializeSanitizedBody(parsed);
            }
        } catch (_) {
            // not valid JSON; fall through
        }
    }
    if (typeof contentType === 'string' && contentType.toLowerCase().includes('application/x-www-form-urlencoded')) {
        return filterQueryString(text, MAX_BODY_BYTES, true);
    }
    return truncateUtf8(text);
}

function isBodylessRequest(req) {
    const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' && method !== 'DELETE') {
        return false;
    }
    const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
    const len = headers['content-length'];
    const te = headers['transfer-encoding'];
    return !te && (len === undefined || len === '0' || len === 0);
}

function extractBody(req) {
    if (!req || typeof req !== 'object' || req.body === undefined || req.body === null) {
        return undefined;
    }
    const body = req.body;
    const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
    const contentType = typeof headers['content-type'] === 'string' ? headers['content-type'] : '';

    if (Buffer.isBuffer(body)) {
        if (body.length === 0) {
            return undefined;
        }
        if (body.length > MAX_BODY_PARSE_BYTES) {
            return FILTERED_LARGE_BODY;
        }
        return filterRawTextBody(body.toString('utf8'), contentType);
    }
    if (typeof body === 'string') {
        if (!body) {
            return undefined;
        }
        if (body.length > MAX_BODY_PARSE_BYTES
            || (body.length > MAX_BODY_PARSE_BYTES / 4 && Buffer.byteLength(body, 'utf8') > MAX_BODY_PARSE_BYTES)) {
            return FILTERED_LARGE_BODY;
        }
        return filterRawTextBody(body, contentType);
    }
    if (typeof body === 'object') {
        if (!Array.isArray(body) && isBodylessRequest(req) && !hasOwnEnumerableKey(body)) {
            return undefined;
        }
        return serializeSanitizedBody(body, MAX_BODY_BYTES, FORM_CONTENT_TYPE_RE.test(contentType));
    }
    if (typeof body === 'number' || typeof body === 'boolean') {
        return JSON.stringify(body);
    }
    return undefined;
}

function appTrustsProxy(app, req) {
    const targetApp = (req && req.app) || app;
    if (!targetApp || typeof targetApp.get !== 'function') {
        return false;
    }
    try {
        const trustFn = targetApp.get('trust proxy fn');
        if (typeof trustFn === 'function') {
            const remoteAddr = req && req.socket ? req.socket.remoteAddress : undefined;
            return Boolean(trustFn(remoteAddr, 0));
        }
        return Boolean(targetApp.get('trust proxy'));
    } catch (_) {
        return false;
    }
}

function getProtocol(req, app) {
    try {
        if (req && typeof req.protocol === 'string' && req.protocol) {
            return req.protocol.replace(/:$/, '');
        }
    } catch (_) {
        // fall through when req.protocol getter cannot read socket/app
    }
    const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : {};
    if (appTrustsProxy(app, req)) {
        const xfp = headers['x-forwarded-proto'];
        if (typeof xfp === 'string' && xfp.trim()) {
            const first = xfp.split(',')[0].trim();
            if (first) {
                return first.replace(/:$/, '');
            }
        }
    }
    const encrypted = Boolean((req && req.socket && req.socket.encrypted) || (req && req.connection && req.connection.encrypted));
    return encrypted ? 'https' : 'http';
}

function getHost(req, app) {
    const headers = req && req.headers && typeof req.headers === 'object' ? req.headers : {};
    if (appTrustsProxy(app, req)) {
        const xfh = headers['x-forwarded-host'];
        if (typeof xfh === 'string' && xfh.trim()) {
            const first = xfh.split(',')[0].trim();
            if (first) {
                return first;
            }
        }
    }
    const host = headers.host || headers[':authority'];
    return typeof host === 'string' && host.trim() ? host.trim() : '';
}

function splitUrlParts(rawUrl) {
    const hashIdx = rawUrl.indexOf('#');
    const beforeHash = hashIdx !== -1 ? rawUrl.slice(0, hashIdx) : rawUrl;
    const qIdx = beforeHash.indexOf('?');
    if (qIdx === -1) {
        return { base: beforeHash, query: '' };
    }
    return {
        base: beforeHash.slice(0, qIdx),
        query: beforeHash.slice(qIdx + 1),
    };
}

function extractRawPathname(req) {
    const rawUrl = (typeof req.originalUrl === 'string' && req.originalUrl)
        || (typeof req.url === 'string' && req.url)
        || '/';
    const { base } = splitUrlParts(rawUrl);
    if (/^https?:\/\//i.test(base)) {
        try {
            return new URL(base).pathname || '/';
        } catch (_) {
            return base;
        }
    }
    return base || '/';
}

function getAppRouter(app) {
    if (!app || (typeof app !== 'function' && typeof app !== 'object')) {
        return null;
    }
    if (app._router && Array.isArray(app._router.stack)) {
        return app._router;
    }
    try {
        const router = app.router;
        if (router && Array.isArray(router.stack)) {
            return router;
        }
    } catch (_) {
        return null;
    }
    return null;
}

function safeDecodeSegment(segment) {
    if (!segment || !segment.includes('%')) {
        return segment;
    }
    try {
        return decodeURIComponent(segment);
    } catch (_) {
        return segment;
    }
}

function reconstructMountTemplate(consumed, params) {
    if (!consumed || !params || typeof params !== 'object') {
        return consumed || '';
    }
    const entries = Object.entries(params).filter(([name]) => !/^\d+$/.test(name));
    if (entries.length === 0) {
        return consumed;
    }
    const segments = consumed.split('/');
    let cursor = 1;
    for (const [name, val] of entries) {
        if (typeof val === 'string' && val.length > 0) {
            for (let i = cursor; i < segments.length; i += 1) {
                if (segments[i] === val || safeDecodeSegment(segments[i]) === val) {
                    segments[i] = `:${name}`;
                    cursor = i + 1;
                    break;
                }
            }
        } else if (Array.isArray(val) && val.length > 0) {
            const len = val.length;
            for (let i = cursor; i <= segments.length - len; i += 1) {
                let allMatch = true;
                for (let j = 0; j < len; j += 1) {
                    const expected = String(val[j]);
                    if (segments[i + j] !== expected && safeDecodeSegment(segments[i + j]) !== expected) {
                        allMatch = false;
                        break;
                    }
                }
                if (allMatch) {
                    segments.splice(i, len, `*${name}`);
                    cursor = i + 1;
                    break;
                }
            }
        }
    }
    return segments.join('/');
}

function matchMountLayerRegexp(layer, path) {
    if (!layer.regexp) {
        return null;
    }
    if (layer.regexp.fast_slash) {
        return { consumed: '', template: '' };
    }
    let re = layerIndicesRegexCache.get(layer);
    if (!re) {
        try {
            const flags = layer.regexp.flags.includes('d') ? layer.regexp.flags : `${layer.regexp.flags}d`;
            re = new RegExp(layer.regexp.source, flags);
        } catch (_) {
            re = layer.regexp;
        }
        layerIndicesRegexCache.set(layer, re);
    }
    const match = re.exec(path);
    if (!match) {
        return null;
    }
    const consumed = match[0];
    if (consumed) {
        if (!path.startsWith(consumed)) {
            return null;
        }
        const nextChar = path[consumed.length];
        if (nextChar && nextChar !== '/' && nextChar !== '.' && !consumed.endsWith('/')) {
            return null;
        }
    }

    const keys = Array.isArray(layer.keys) ? layer.keys : [];
    let template = templateFromGroups(consumed, match, keys.map((key) => key && key.name));
    if (template.length > 1 && template.endsWith('/')) {
        template = template.slice(0, -1);
    }
    return { consumed, template };
}

// The text that a mount pattern matched, with what each capture group matched replaced by the name
// Express gives that group in req.params: ":org" for (?<org>...) and ":0", ":1" for groups without a
// name. Without this, the IDs in the path of a RegExp mount would be part of the transaction name.
function templateFromGroups(consumed, match, names) {
    const replacements = [];
    if (match.indices) {
        for (let i = 1; i < match.length; i += 1) {
            const span = match.indices[i];
            const name = names[i - 1];
            if (span && (typeof name === 'string' || typeof name === 'number')) {
                replacements.push({ start: span[0], end: span[1], param: `:${name}` });
            }
        }
    }
    replacements.sort((a, b) => a.start - b.start);
    let template = '';
    let pos = 0;
    for (const rep of replacements) {
        if (rep.start < pos) {
            continue;
        }
        template += consumed.slice(pos, rep.start) + rep.param;
        pos = rep.end;
    }
    return template + consumed.slice(pos);
}

// Express 5 keeps the RegExp of a mount as it was given. The names are found the way its router finds
// them, and the match is repeated with the "d" flag to learn where each group matched.
const GROUP_START_RE = /\((?:\?<(.*?)>)?(?!\?)/g;

function regexpMountTemplate(pattern, path, consumed) {
    let prepared = regexpMountCache.get(pattern);
    if (!prepared) {
        const names = [];
        let unnamed = 0;
        for (const group of pattern.source.matchAll(GROUP_START_RE)) {
            names.push(group[1] || unnamed);
            if (!group[1]) {
                unnamed += 1;
            }
        }
        let re = null;
        try {
            re = new RegExp(pattern.source, pattern.flags.includes('d') ? pattern.flags : `${pattern.flags}d`);
        } catch (_) {
            re = null;
        }
        prepared = { re, names };
        regexpMountCache.set(pattern, prepared);
    }
    if (!prepared.re) {
        return consumed;
    }
    prepared.re.lastIndex = 0;
    const match = prepared.re.exec(path);
    if (!match || match.index !== 0 || match[0] !== consumed) {
        return consumed;
    }
    return templateFromGroups(consumed, match, prepared.names);
}

function matchMountLayer(layer, path) {
    if (Array.isArray(layer.matchers)) {
        if (layer.slash) {
            return { consumed: '', template: '' };
        }
        const rawPatterns = Array.isArray(layer.rawPath) ? layer.rawPath : null;
        for (let i = 0; i < layer.matchers.length; i += 1) {
            let match;
            try {
                match = layer.matchers[i](path);
            } catch (_) {
                continue;
            }
            if (!match) {
                continue;
            }
            const consumed = match.path || '';
            if (consumed) {
                if (!path.startsWith(consumed)) {
                    continue;
                }
                const nextChar = path[consumed.length];
                if (nextChar && nextChar !== '/' && !consumed.endsWith('/')) {
                    continue;
                }
            }
            const pattern = rawPatterns ? rawPatterns[i] : layer.rawPath;
            let template;
            if (typeof pattern === 'string') {
                template = pattern;
            } else if (pattern instanceof RegExp) {
                template = regexpMountTemplate(pattern, path, consumed);
            } else {
                template = reconstructMountTemplate(consumed, match.params);
            }
            if (template.length > 1 && template.endsWith('/')) {
                template = template.slice(0, -1);
            }
            return { consumed, template };
        }
        return null;
    }
    return matchMountLayerRegexp(layer, path);
}

function findRouteInRouter(router, remainingBase, appChain, appIndex, route, visited) {
    if (!router || !Array.isArray(router.stack) || visited.has(router)) {
        return null;
    }
    visited.add(router);
    try {
        for (const layer of router.stack) {
            if (layer.route === route) {
                if (!remainingBase || remainingBase === '/') {
                    return { templates: [], routeLayer: layer, router };
                }
                continue;
            }
            if (layer.route) {
                continue;
            }
            let childRouter = null;
            let nextAppIndex = appIndex;
            if (layer.handle && Array.isArray(layer.handle.stack)) {
                childRouter = layer.handle;
            } else if (layer.name === 'mounted_app' && appIndex + 1 < appChain.length) {
                const childApp = appChain[appIndex + 1];
                if (typeof layer.rawPath === 'string' && typeof childApp.mountpath === 'string'
                    && layer.rawPath !== childApp.mountpath) {
                    continue;
                }
                childRouter = getAppRouter(childApp);
                nextAppIndex = appIndex + 1;
            } else if (typeof layer.handle === 'function') {
                childRouter = getAppRouter(layer.handle);
                if (childRouter && appIndex + 1 < appChain.length && layer.handle === appChain[appIndex + 1]) {
                    nextAppIndex = appIndex + 1;
                }
            }
            if (!childRouter) {
                continue;
            }
            const match = matchMountLayer(layer, remainingBase || '/');
            if (!match) {
                continue;
            }
            let nextRemaining = remainingBase;
            if (match.consumed) {
                nextRemaining = remainingBase.slice(match.consumed.length);
                if (nextRemaining && !nextRemaining.startsWith('/')) {
                    nextRemaining = `/${nextRemaining}`;
                }
            }
            const found = findRouteInRouter(childRouter, nextRemaining, appChain, nextAppIndex, route, visited);
            if (found) {
                if (match.template && match.template !== '/') {
                    found.templates.unshift(match.template);
                }
                return found;
            }
        }
        return null;
    } finally {
        visited.delete(router);
    }
}

function resolveArrayRoutePath(layer, router, routePath, relPath) {
    if (!Array.isArray(routePath)) {
        return routePath;
    }
    if (layer && Array.isArray(layer.matchers)) {
        try {
            const patterns = Array.isArray(layer.rawPath) ? layer.rawPath : routePath;
            for (let i = 0; i < layer.matchers.length; i += 1) {
                const match = layer.matchers[i](relPath);
                if (match) {
                    if (i < patterns.length) {
                        const matched = patterns[i];
                        return Array.isArray(matched)
                            ? resolveArrayRoutePath(null, router, matched, relPath)
                            : matched;
                    }
                    break;
                }
            }
        } catch (_) {
            // fall through
        }
    }
    if (layer && typeof layer.constructor === 'function' && layer.regexp) {
        try {
            let entries = layerArrayMatchersCache.get(layer);
            if (!entries) {
                const opts = {
                    sensitive: router ? Boolean(router.caseSensitive) : !layer.regexp.ignoreCase,
                    strict: router ? Boolean(router.strict) : false,
                    end: true,
                };
                entries = routePath.flat(Infinity).map((pattern) => ({
                    pattern,
                    matcher: new layer.constructor(pattern, opts, noop),
                }));
                layerArrayMatchersCache.set(layer, entries);
            }
            for (const entry of entries) {
                if (entry.matcher.match(relPath)) {
                    return entry.pattern;
                }
            }
        } catch (_) {
            // fall through
        }
    }
    const cleanRel = relPath.length > 1 && relPath.endsWith('/') ? relPath.slice(0, -1) : relPath;
    for (const candidate of routePath.flat(Infinity)) {
        if (typeof candidate === 'string') {
            const cleanCandidate = candidate.length > 1 && candidate.endsWith('/') ? candidate.slice(0, -1) : candidate;
            if (cleanCandidate === cleanRel) {
                return candidate;
            }
        } else if (candidate instanceof RegExp && candidate.test(relPath)) {
            return candidate;
        }
    }
    return routePath.length > 0 ? routePath[0] : '';
}

function joinTemplateSegments(templates) {
    let base = '';
    for (const segment of templates) {
        if (!segment || segment === '/') {
            continue;
        }
        const cleanSeg = segment.startsWith('/') ? segment : `/${segment}`;
        base = base ? `${base.replace(/\/+$/, '')}${cleanSeg}` : cleanSeg;
    }
    return base;
}

function joinRoutePath(baseUrl, routePath) {
    const base = typeof baseUrl === 'string' ? baseUrl : '';
    let route = '';
    if (typeof routePath === 'string') {
        route = routePath;
    } else if (routePath instanceof RegExp) {
        route = routePath.toString();
    } else if (Array.isArray(routePath) && routePath.length > 0) {
        route = String(routePath[0]);
    }
    if (!route) {
        return base || '/';
    }
    if (!base) {
        return route.startsWith('/') ? route : `/${route}`;
    }
    const cleanBase = base.endsWith('/') ? base.slice(0, -1) : base;
    const cleanRoute = route.startsWith('/') ? route : `/${route}`;
    return `${cleanBase}${cleanRoute}`;
}

function getTransactionName(req, app) {
    if (!req || typeof req !== 'object') {
        return undefined;
    }
    const method = typeof req.method === 'string' && req.method ? req.method.toUpperCase() : '';
    const route = req.route;
    let pathPart;
    if (route && route.path !== undefined) {
        const tracked = matchedRoutes.get(req);
        const matchesTracked = Boolean(tracked && tracked.route === route);
        let baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
        if (!baseUrl && matchesTracked && tracked.baseUrl) {
            baseUrl = tracked.baseUrl;
        }
        const rawRouteUrl = (matchesTracked && tracked.routeUrl)
            || (typeof req.url === 'string' ? req.url : '');
        const relPath = splitUrlParts(rawRouteUrl).base || '/';

        let resolvedBase = baseUrl;
        let resolvedRoutePath = route.path;

        if (baseUrl || Array.isArray(route.path)) {
            const appChain = [];
            let cur = (matchesTracked && tracked.routeApp) || req.app || app || null;
            while (cur) {
                appChain.unshift(cur);
                cur = cur.parent;
            }
            let found = null;
            if (appChain.length > 0) {
                try {
                    found = findRouteInRouter(getAppRouter(appChain[0]), baseUrl, appChain, 0, route, new Set());
                } catch (_) {
                    found = null;
                }
            }
            if (!found && app && appChain[0] !== app) {
                const rootChain = [app, ...appChain];
                try {
                    found = findRouteInRouter(getAppRouter(app), baseUrl, rootChain, 0, route, new Set());
                } catch (_) {
                    found = null;
                }
            }
            if (found) {
                if (baseUrl) {
                    const tpl = joinTemplateSegments(found.templates);
                    if (tpl) {
                        resolvedBase = tpl;
                    }
                }
                if (Array.isArray(route.path)) {
                    resolvedRoutePath = resolveArrayRoutePath(found.routeLayer, found.router, route.path, relPath);
                }
            } else if (Array.isArray(route.path)) {
                resolvedRoutePath = resolveArrayRoutePath(null, null, route.path, relPath);
            }
        }
        pathPart = joinRoutePath(resolvedBase, resolvedRoutePath);
    } else {
        pathPart = extractRawPathname(req);
    }
    return method ? `${method} ${pathPart}` : pathPart;
}

function cacheClientIp(req) {
    if (!req || typeof req !== 'object') {
        return;
    }
    let entry = cachedRequestIps.get(req);
    if (!entry) {
        entry = { ip: undefined, remoteAddress: undefined };
        cachedRequestIps.set(req, entry);
    }
    if (!entry.remoteAddress) {
        try {
            const remote = (req.socket && req.socket.remoteAddress)
                || (req.connection && req.connection.remoteAddress);
            if (typeof remote === 'string' && remote.trim()) {
                entry.remoteAddress = remote.trim();
            }
        } catch (_) {
            // ignore socket read errors
        }
    }
    if (!entry.ip) {
        try {
            if (typeof req.ip === 'string' && req.ip.trim()) {
                entry.ip = req.ip.trim();
            }
        } catch (_) {
            // ignore until Express initializes req.ip
        }
    }
}

function getClientIp(req) {
    if (!req || typeof req !== 'object') {
        return undefined;
    }
    const cached = cachedRequestIps.get(req);
    try {
        if (typeof req.ip === 'string' && req.ip.trim()) {
            const ip = req.ip.trim();
            if (cached && !cached.ip) {
                cached.ip = ip;
            }
            return ip;
        }
    } catch (_) {
        // fall through to cached / socket address
    }
    if (cached && cached.ip) {
        return cached.ip;
    }
    const remoteAddress = (req.socket && req.socket.remoteAddress)
        || (req.connection && req.connection.remoteAddress);
    if (typeof remoteAddress === 'string' && remoteAddress.trim()) {
        return remoteAddress.trim();
    }
    if (cached && cached.remoteAddress) {
        return cached.remoteAddress;
    }
    return undefined;
}

function extractRequestData(req, app, requestDataOpts) {
    const request = {};

    if (typeof req.method === 'string' && req.method) {
        request.method = req.method.toUpperCase();
    }

    const rawUrl = (typeof req.originalUrl === 'string' && req.originalUrl)
        || (typeof req.url === 'string' && req.url)
        || '/';
    const { base, query } = splitUrlParts(rawUrl);
    const filterQuery = queryFilterFor(requestDataOpts);
    const filteredQuery = requestDataOpts.query && query ? filterQuery(query) : '';

    let absoluteBase = base;
    if (!/^https?:\/\//i.test(base)) {
        const host = getHost(req, app);
        if (host) {
            const protocol = getProtocol(req, app);
            const pathWithSlash = base.startsWith('/') ? base : `/${base}`;
            absoluteBase = `${protocol}://${host}${pathWithSlash}`;
        }
    }
    // An absolute-form request target (GET http://user:password@host/path) can hold a userinfo.
    if (absoluteBase.includes('://')) {
        absoluteBase = filterUrlsInText(absoluteBase, filterQuery);
    }
    request.url = filteredQuery ? `${absoluteBase}?${filteredQuery}` : absoluteBase;

    if (requestDataOpts.query && filteredQuery) {
        request.query_string = filteredQuery;
    }

    if (requestDataOpts.headers) {
        const headers = extractHeaders(req, requestDataOpts);
        if (headers) {
            request.headers = headers;
        }
    }

    if (requestDataOpts.cookies) {
        const cookies = extractCookies(req);
        if (cookies) {
            request.cookies = cookies;
        }
    }

    if (requestDataOpts.body) {
        const data = extractBody(req);
        if (data !== undefined) {
            request.data = data;
        }
    }

    return request;
}

function applyRequestToEvent(event, reqContext, options = {}) {
    if (!event || !reqContext || !reqContext.req) {
        return;
    }
    const { req, app, requestData } = reqContext;
    const extracted = extractRequestData(req, app, requestData);
    if (Object.keys(extracted).length > 0) {
        event.request = event.request
            ? Object.assign({}, extracted, event.request)
            : extracted;
    }

    if (!event.transaction) {
        const tx = getTransactionName(req, app);
        if (tx) {
            event.transaction = tx;
        }
    }

    if (!options.userExplicitlyNull) {
        const currentIp = event.user && event.user.ip_address;
        if (currentIp === '{{auto}}' ? requestData.autoIp : (!currentIp && requestData.ip)) {
            const clientIp = getClientIp(req);
            if (clientIp) {
                event.user = Object.assign({}, event.user, { ip_address: clientIp });
            }
        }
    }
}

function trackMatchedRoute(req) {
    if (!req || typeof req !== 'object' || matchedRoutes.has(req)) {
        return;
    }
    let currentRoute = req.route;
    const state = {
        route: currentRoute,
        baseUrl: typeof req.baseUrl === 'string' ? req.baseUrl : '',
        routeUrl: typeof req.url === 'string' ? req.url : '',
        routeApp: req.app || null,
    };
    matchedRoutes.set(req, state);

    const desc = Object.getOwnPropertyDescriptor(req, 'route');
    if (desc && !desc.configurable) {
        return;
    }
    Object.defineProperty(req, 'route', {
        configurable: true,
        enumerable: true,
        get() {
            return currentRoute;
        },
        set(value) {
            currentRoute = value;
            if (value) {
                state.route = value;
                state.baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
                state.routeUrl = typeof req.url === 'string' ? req.url : '';
                state.routeApp = req.app || null;
                cacheClientIp(req);
            }
        },
    });
}

function getErrorStatusCode(err) {
    if (!err || typeof err !== 'object') {
        return undefined;
    }
    try {
        const raw = err.status
            || err.statusCode
            || err.status_code
            || (err.output && typeof err.output === 'object' ? err.output.statusCode : undefined);
        if (raw === undefined || raw === null || raw === '') {
            return undefined;
        }
        const code = typeof raw === 'number' ? raw : parseInt(String(raw), 10);
        return Number.isFinite(code) ? code : undefined;
    } catch (_) {
        return undefined;
    }
}

function defaultShouldHandleError(err) {
    const status = getErrorStatusCode(err);
    return status === undefined || status >= 500;
}

// A timer, a connection pool or anything else that the application starts while it handles a request
// inherits the scope of that request and can outlive it by hours. The scope must then not keep the
// request object and its body in memory, and must not put that request on the events of later errors
// that have nothing to do with it. So the scope lets go of the request when the response has finished
// or the connection has closed. An error that Express passes to the error handler after that still
// has its request data, because Express hands over the request with it.
function releaseRequestWhenOver(requestContext, res) {
    if (!res || typeof res.once !== 'function') {
        return;
    }
    const release = () => { requestContext.req = null; };
    try {
        res.once('finish', release);
        res.once('close', release);
    } catch (_) {
        // never disrupt request handling
    }
}

function setupExpressErrorHandler(client, app, options = {}) {
    try {
        if (!app || typeof app.use !== 'function' || typeof app.handle !== 'function') {
            return;
        }
        if (!client || !client._transport || !client._transport._credentials()) {
            return;
        }
        if (configuredApps.has(app)) {
            return;
        }
        configuredApps.add(app);

        const opts = options && typeof options === 'object' ? options : {};
        const requestData = normalizeRequestDataOptions(opts.requestData, client._sendDefaultPii);
        const shouldHandleError = typeof opts.shouldHandleError === 'function'
            ? opts.shouldHandleError
            : defaultShouldHandleError;
        const scopeBreadcrumbOpts = client._scopeBreadcrumbOpts || null;

        const origHandle = app.handle;
        app.handle = function cronitorExpressHandle(req, res, next) {
            try {
                cacheClientIp(req);
                trackMatchedRoute(req);
            } catch (_) {
                // never disrupt request handling
            }

            let active = null;
            try {
                active = scope.getActiveScope();
            } catch (_) {
                active = null;
            }
            if (active && active._requestContext && active._requestContext.req === req) {
                return origHandle.call(this, req, res, next);
            }

            const self = this;
            const requestContext = {
                req,
                app: self,
                requestData,
                apply: applyRequestToEvent,
            };

            // The HTTP server layer has given this request a scope already, and runs the listeners of
            // 'data', 'end', 'finish' and 'close' in it. The request data goes on that scope: in a second
            // fork, those listeners would see neither it nor the tags and breadcrumbs of the handlers.
            let requestScope = null;
            try {
                requestScope = scope.getActiveRequestScope(req);
            } catch (_) {
                requestScope = null;
            }
            if (requestScope && !requestScope._requestContext) {
                requestScope._requestContext = requestContext;
                if (scopeBreadcrumbOpts) {
                    requestScope._options = scopeBreadcrumbOpts;
                }
                releaseRequestWhenOver(requestContext, res);
                return origHandle.call(self, req, res, next);
            }

            return scope.runWithScope((forked) => {
                forked._requestContext = requestContext;
                releaseRequestWhenOver(requestContext, res);
                return origHandle.call(self, req, res, next);
            }, scopeBreadcrumbOpts);
        };

        app.use(function cronitorExpressErrorHandler(err, req, res, next) {
            try {
                if (err !== undefined && err !== null && !capture.wasSent(err)) {
                    let captureIt = false;
                    try {
                        captureIt = Boolean(shouldHandleError(err));
                    } catch (hookErr) {
                        sdkConsole.warn('Cronitor shouldHandleError threw an error:', hookErr);
                        captureIt = defaultShouldHandleError(err);
                    }
                    if (captureIt) {
                        capture.captureException(client, err, {
                            level: 'error',
                            mechanism: 'auto.http.express',
                            handled: false,
                            _requestContext: {
                                req,
                                app,
                                requestData,
                                apply: applyRequestToEvent,
                            },
                        });
                    }
                }
            } catch (internalErr) {
                sdkConsole.warn('Cronitor Express error handler failed:', internalErr);
            }
            next(err);
        });
    } catch (err) {
        sdkConsole.warn('Cronitor setupExpressErrorHandler failed:', err);
    }
}

module.exports = {
    FILTERED_VALUE,
    MAX_BODY_BYTES,
    isSensitiveKey,
    isSensitiveHeader,
    parseCookieHeader,
    filterQueryString,
    extractRequestData,
    getTransactionName,
    getClientIp,
    getErrorStatusCode,
    defaultShouldHandleError,
    setupExpressErrorHandler,
};
