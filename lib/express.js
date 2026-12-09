const capture = require('./capture');
const scope = require('./scope');
const { sdkConsole } = require('./breadcrumbs');

const FILTERED_VALUE = '[Filtered]';
const MAX_BODY_BYTES = 10 * 1024;
const MAX_BODY_PARSE_BYTES = 1024 * 1024;
const MAX_BODY_DEPTH = 20;

const SENSITIVE_KEYS = [
    'password', 'passwd', 'pwd', 'pass', 'secret', 'token',
    'api_key', 'apikey', 'access_token', 'refresh_token', 'id_token',
    'auth', 'authorization', 'credentials', 'session', 'sessionid', 'sid',
    'csrf', 'xsrf', 'cookie', 'private_key',
    'card_number', 'cardnumber', 'cc_number', 'cvv', 'cvc', 'ssn',
];

const SENSITIVE_KEY_RE = new RegExp(`(?:^|_)(?:${SENSITIVE_KEYS.join('|')})(?:_|$)`);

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

const SENSITIVE_HEADER_SUBSTRING_RE = /token|secret|password|session/;

const IP_HEADERS = new Set([
    'x-forwarded-for',
    'x-real-ip',
    'true-client-ip',
    'cf-connecting-ip',
    'x-client-ip',
    'forwarded',
]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const configuredApps = new WeakSet();
const matchedRoutes = new WeakMap();

function normalizeRequestDataOptions(option) {
    if (option === false) {
        return { headers: false, cookies: false, query: false, body: false, ip: false };
    }
    if (option && typeof option === 'object') {
        return {
            headers: option.headers !== undefined ? Boolean(option.headers) : true,
            cookies: option.cookies !== undefined ? Boolean(option.cookies) : true,
            query: option.query !== undefined ? Boolean(option.query) : true,
            body: option.body !== undefined ? Boolean(option.body) : true,
            ip: option.ip !== undefined ? Boolean(option.ip) : true,
        };
    }
    return { headers: true, cookies: true, query: true, body: true, ip: true };
}

function normalizeKeyForSensitivity(key) {
    return String(key)
        .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
        .toLowerCase()
        .replace(/[-.]+/g, '_');
}

function isSensitiveKey(key) {
    if (typeof key !== 'string' || !key) {
        return false;
    }
    return SENSITIVE_KEY_RE.test(normalizeKeyForSensitivity(key));
}

function isSensitiveHeader(lowerName) {
    if (typeof lowerName !== 'string' || !lowerName) {
        return false;
    }
    if (SENSITIVE_HEADER_EXACT.has(lowerName)) {
        return true;
    }
    if (SENSITIVE_HEADER_SUBSTRING_RE.test(lowerName)) {
        return true;
    }
    return lowerName.replace(/author(?!iz)/g, '').includes('auth');
}

function decodeQueryKey(raw) {
    try {
        return decodeURIComponent(raw.replace(/\+/g, ' '));
    } catch (_) {
        return raw;
    }
}

function filterQueryString(rawQuery) {
    if (typeof rawQuery !== 'string' || !rawQuery) {
        return '';
    }
    return rawQuery.split('&').map((pair) => {
        if (!pair) {
            return pair;
        }
        const eqIdx = pair.indexOf('=');
        const encodedKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
        const decodedKey = decodeQueryKey(encodedKey);
        if (isSensitiveKey(decodedKey)) {
            return `${encodedKey}=${FILTERED_VALUE}`;
        }
        return pair;
    }).join('&');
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
        cookies[name] = isSensitiveKey(name) ? FILTERED_VALUE : value;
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
            out[key] = isSensitiveKey(key) ? FILTERED_VALUE : String(val);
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
        if (!requestDataOpts.ip && IP_HEADERS.has(lower)) {
            continue;
        }
        if (isSensitiveHeader(lower)) {
            out[lower] = FILTERED_VALUE;
            count += 1;
            continue;
        }
        if (typeof val === 'string') {
            out[lower] = val;
            count += 1;
        } else if (typeof val === 'number') {
            out[lower] = String(val);
            count += 1;
        } else if (Array.isArray(val)) {
            const parts = val.filter((v) => v !== undefined && v !== null).map((v) => String(v));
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

function sanitizeBodyValue(value, depth, seen) {
    if (value === null || value === undefined) {
        return value;
    }
    const type = typeof value;
    if (type === 'string' || type === 'boolean') {
        return value;
    }
    if (type === 'number') {
        return Number.isFinite(value) ? value : String(value);
    }
    if (type === 'bigint' || type === 'symbol' || type === 'function') {
        try {
            return String(value);
        } catch (_) {
            return '<unrepresentable>';
        }
    }
    if (Buffer.isBuffer(value)) {
        return truncateUtf8(value.subarray(0, MAX_BODY_BYTES + 16).toString('utf8'), MAX_BODY_BYTES);
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    if (depth >= MAX_BODY_DEPTH) {
        return '[MaxDepth]';
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => sanitizeBodyValue(item, depth + 1, seen));
        }
        const out = {};
        for (const key of Object.keys(value)) {
            if (FORBIDDEN_KEYS.has(key)) {
                continue;
            }
            let prop;
            try {
                prop = value[key];
            } catch (_) {
                out[key] = '<unrepresentable>';
                continue;
            }
            if (prop === undefined || typeof prop === 'function' || typeof prop === 'symbol') {
                continue;
            }
            out[key] = isSensitiveKey(key)
                ? FILTERED_VALUE
                : sanitizeBodyValue(prop, depth + 1, seen);
        }
        return out;
    } finally {
        seen.delete(value);
    }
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
                const sanitized = sanitizeBodyValue(parsed, 0, new Set());
                return truncateUtf8(JSON.stringify(sanitized));
            }
        } catch (_) {
            // not valid JSON; fall through
        }
    }
    if (typeof contentType === 'string' && contentType.toLowerCase().includes('application/x-www-form-urlencoded')) {
        return truncateUtf8(filterQueryString(text));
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
        if (body.length <= MAX_BODY_PARSE_BYTES) {
            return filterRawTextBody(body.toString('utf8'), contentType);
        }
        return truncateUtf8(body.subarray(0, MAX_BODY_BYTES + 16).toString('utf8'));
    }
    if (typeof body === 'string') {
        if (!body) {
            return undefined;
        }
        if (body.length <= MAX_BODY_PARSE_BYTES) {
            return filterRawTextBody(body, contentType);
        }
        return truncateUtf8(body);
    }
    if (typeof body === 'object') {
        if (!Array.isArray(body) && Object.keys(body).length === 0 && isBodylessRequest(req)) {
            return undefined;
        }
        const sanitized = sanitizeBodyValue(body, 0, new Set());
        const serialized = JSON.stringify(sanitized);
        return typeof serialized === 'string' ? truncateUtf8(serialized) : undefined;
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

function getTransactionName(req) {
    if (!req || typeof req !== 'object') {
        return undefined;
    }
    const method = typeof req.method === 'string' && req.method ? req.method.toUpperCase() : '';
    const route = req.route;
    let pathPart;
    if (route && route.path !== undefined) {
        const tracked = matchedRoutes.get(req);
        let baseUrl = typeof req.baseUrl === 'string' ? req.baseUrl : '';
        if (!baseUrl && tracked && tracked.route === route && tracked.baseUrl) {
            baseUrl = tracked.baseUrl;
        }
        pathPart = joinRoutePath(baseUrl, route.path);
    } else {
        pathPart = extractRawPathname(req);
    }
    return method ? `${method} ${pathPart}` : pathPart;
}

function getClientIp(req) {
    if (!req || typeof req !== 'object') {
        return undefined;
    }
    const headers = req.headers && typeof req.headers === 'object' ? req.headers : {};
    const xff = headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
        const first = xff.split(',')[0].trim();
        if (first) {
            return first;
        }
    } else if (Array.isArray(xff) && xff.length > 0 && typeof xff[0] === 'string') {
        const first = xff[0].split(',')[0].trim();
        if (first) {
            return first;
        }
    }
    const xRealIp = headers['x-real-ip'];
    if (typeof xRealIp === 'string' && xRealIp.trim()) {
        return xRealIp.trim();
    }
    const remoteAddress = (req.socket && req.socket.remoteAddress)
        || (req.connection && req.connection.remoteAddress);
    if (typeof remoteAddress === 'string' && remoteAddress.trim()) {
        return remoteAddress.trim();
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
    const filteredQuery = requestDataOpts.query && query ? filterQueryString(query) : '';

    let absoluteBase = base;
    if (!/^https?:\/\//i.test(base)) {
        const host = getHost(req, app);
        if (host) {
            const protocol = getProtocol(req, app);
            const pathWithSlash = base.startsWith('/') ? base : `/${base}`;
            absoluteBase = `${protocol}://${host}${pathWithSlash}`;
        }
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
        const tx = getTransactionName(req);
        if (tx) {
            event.transaction = tx;
        }
    }

    if (!options.userExplicitlyNull && requestData.ip) {
        const currentIp = event.user && event.user.ip_address;
        if (!currentIp || currentIp === '{{auto}}') {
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
        const requestData = normalizeRequestDataOptions(opts.requestData);
        const shouldHandleError = typeof opts.shouldHandleError === 'function'
            ? opts.shouldHandleError
            : defaultShouldHandleError;
        const scopeBreadcrumbOpts = client._scopeBreadcrumbOpts || null;

        const origHandle = app.handle;
        app.handle = function cronitorExpressHandle(req, res, next) {
            try {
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
            return scope.runWithScope((forked) => {
                forked._requestContext = {
                    req,
                    app: self,
                    requestData,
                    apply: applyRequestToEvent,
                };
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
