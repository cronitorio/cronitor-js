const util = require('util');
const scope = require('./scope');
const clients = require('./clients');
const {
    FILTERED, isSensitiveName, endsWithSensitiveName, filterQueryString, filterAllQueryValues, maskAddresses, scrubText,
} = require('./scrub');

const utilTypes = util && util.types ? util.types : null;

let AsyncLocalStorage = null;
try {
    ({ AsyncLocalStorage } = require('async_hooks'));
} catch (_) {
    AsyncLocalStorage = null;
}

let diagnosticsChannel = null;
try {
    diagnosticsChannel = require('diagnostics_channel');
} catch (_) {
    diagnosticsChannel = null;
}

const CONSOLE_METHODS = ['debug', 'info', 'log', 'warn', 'error', 'assert', 'trace'];
const CONSOLE_LEVEL_MAP = {
    debug: 'debug',
    info: 'info',
    log: 'log',
    warn: 'warning',
    error: 'error',
    assert: 'error',
    trace: 'log',
};

const MAX_CONSOLE_MESSAGE = 2048;
const MAX_CONSOLE_ARGS = 10;
const MAX_CONSOLE_ARRAY_DEPTH = 32;
const MAX_ARG_KEYS = 20;
const MAX_ARG_STRING = 512;
const MAX_ARG_STACK = 2048;

const httpSuppressedStorage = AsyncLocalStorage ? new AsyncLocalStorage() : null;
const ignoredIngestUrls = new Set();
const ignoredPingPrefixes = new Set();

let sdkConsoleDepth = 0;
let consolePatched = false;
let httpSubscribed = false;
let warnedBeforeBreadcrumb = false;

function withConsoleSuppressed(fn) {
    sdkConsoleDepth += 1;
    try {
        return fn();
    } finally {
        sdkConsoleDepth -= 1;
    }
}

const sdkConsole = {
    warn(...args) {
        withConsoleSuppressed(() => console.warn(...args));
    },
    error(...args) {
        withConsoleSuppressed(() => console.error(...args));
    },
    log(...args) {
        withConsoleSuppressed(() => console.log(...args));
    },
};

function suppressHttpBreadcrumbs(fn) {
    if (!httpSuppressedStorage) {
        return fn();
    }
    return httpSuppressedStorage.run(true, fn);
}

function wrapAxiosInstance(axiosInstance, axiosLib) {
    if (!axiosInstance || !axiosInstance.defaults || !axiosLib || typeof axiosLib.getAdapter !== 'function') {
        return axiosInstance;
    }
    try {
        const baseAdapter = axiosLib.getAdapter(axiosInstance.defaults.adapter);
        axiosInstance.defaults.adapter = (config) => suppressHttpBreadcrumbs(() => baseAdapter(config));
    } catch (_) {
        // leave default adapter untouched
    }
    return axiosInstance;
}

function registerIgnoredIngestUrl(envelopeUrl, pingPrefix) {
    if (typeof envelopeUrl === 'string' && envelopeUrl) {
        ignoredIngestUrls.add(envelopeUrl);
    }
    if (typeof pingPrefix === 'string' && pingPrefix) {
        ignoredPingPrefixes.add(pingPrefix);
    }
}

function _isIgnoredUrl(sanitizedUrl) {
    if (!sanitizedUrl) {
        return false;
    }
    if (ignoredIngestUrls.has(sanitizedUrl)) {
        return true;
    }
    for (const prefix of ignoredPingPrefixes) {
        if (sanitizedUrl.startsWith(prefix)) {
            return true;
        }
    }
    return false;
}

function normalizeBreadcrumbsOption(option) {
    if (option === false) {
        return { console: false, http: false };
    }
    if (option && typeof option === 'object') {
        return {
            console: option.console !== undefined ? Boolean(option.console) : true,
            http: option.http !== undefined ? Boolean(option.http) : true,
        };
    }
    return { console: true, http: true };
}

function _isProxy(value) {
    try {
        return Boolean(utilTypes && typeof utilTypes.isProxy === 'function' && utilTypes.isProxy(value));
    } catch (_) {
        return false;
    }
}

function _formatFunctionSummary(fn) {
    try {
        const desc = Object.getOwnPropertyDescriptor(fn, 'name');
        if (desc && !desc.get && typeof desc.value === 'string' && desc.value) {
            return `[Function: ${desc.value}]`;
        }
    } catch (_) {
        // fall through
    }
    return '[Function]';
}

function _isErrorObject(value) {
    if (value instanceof Error) {
        return true;
    }
    try {
        return Boolean(utilTypes && typeof utilTypes.isNativeError === 'function' && utilTypes.isNativeError(value));
    } catch (_) {
        return false;
    }
}

function _formatCollectionTag(value) {
    if (value instanceof Map || (utilTypes && typeof utilTypes.isMap === 'function' && utilTypes.isMap(value))) {
        return '[object Map]';
    }
    if (value instanceof Set || (utilTypes && typeof utilTypes.isSet === 'function' && utilTypes.isSet(value))) {
        return '[object Set]';
    }
    if (value instanceof WeakMap || (utilTypes && typeof utilTypes.isWeakMap === 'function' && utilTypes.isWeakMap(value))) {
        return '[object WeakMap]';
    }
    if (value instanceof WeakSet || (utilTypes && typeof utilTypes.isWeakSet === 'function' && utilTypes.isWeakSet(value))) {
        return '[object WeakSet]';
    }
    return null;
}

function _summarizeSpecialObject(value) {
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
        return `[Buffer ${value.byteLength} bytes]`;
    }
    if (ArrayBuffer.isView(value)) {
        let name = 'TypedArray';
        try {
            const proto = Object.getPrototypeOf(value);
            if (proto && proto.constructor && typeof proto.constructor.name === 'string' && proto.constructor.name) {
                name = proto.constructor.name;
            }
        } catch (_) {
            // keep default
        }
        return `[${name} ${value.byteLength} bytes]`;
    }
    const isAnyBuf = (utilTypes && typeof utilTypes.isAnyArrayBuffer === 'function' && utilTypes.isAnyArrayBuffer(value))
        || value instanceof ArrayBuffer
        || (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer);
    if (isAnyBuf) {
        const label = typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer
            ? 'SharedArrayBuffer'
            : 'ArrayBuffer';
        return `[${label} ${value.byteLength} bytes]`;
    }
    if (value instanceof Date || (utilTypes && typeof utilTypes.isDate === 'function' && utilTypes.isDate(value))) {
        try {
            const ms = Date.prototype.getTime.call(value);
            return Number.isNaN(ms) ? 'Invalid Date' : Date.prototype.toISOString.call(value);
        } catch (_) {
            return '[Date]';
        }
    }
    if (value instanceof RegExp || (utilTypes && typeof utilTypes.isRegExp === 'function' && utilTypes.isRegExp(value))) {
        try {
            return RegExp.prototype.toString.call(value);
        } catch (_) {
            return '[RegExp]';
        }
    }
    return null;
}

function _formatErrorSummary(err) {
    let name = 'Error';
    let message = '';
    try {
        if (err && typeof err.name === 'string' && err.name) {
            name = err.name;
        }
    } catch (_) {
        name = 'Error';
    }
    try {
        if (err && err.message !== undefined && err.message !== null) {
            message = String(err.message);
        }
    } catch (_) {
        message = '';
    }
    return message ? `${name}: ${message}` : name;
}

// Credentials are scrubbed from the text before it is cut, so that the cut does not hide the end of
// one from the scrubber. A text of any length costs no more than twice its limit.
function _scrubBounded(text, maxLen) {
    const scrubbed = scrubText(text.length <= maxLen * 2 ? text : text.slice(0, maxLen * 2));
    return scrubbed.length <= maxLen ? scrubbed : scrubbed.slice(0, maxLen);
}

function _serializeErrorArg(err) {
    const out = { name: 'Error', message: '' };
    try {
        if (typeof err.name === 'string' && err.name) {
            out.name = err.name.slice(0, MAX_ARG_STRING);
        }
    } catch (_) {
        // keep default
    }
    try {
        if (err.message !== undefined && err.message !== null) {
            out.message = _scrubBounded(String(err.message), MAX_ARG_STRING);
        }
    } catch (_) {
        // keep default
    }
    try {
        if (typeof err.stack === 'string') {
            out.stack = _scrubBounded(err.stack, MAX_ARG_STACK);
        }
    } catch (_) {
        // omit unreadable stack
    }
    return out;
}

function _safeSerializeArg(value, depth) {
    if (value === null || value === undefined) {
        return value;
    }
    const type = typeof value;
    if (type === 'string') {
        return _scrubBounded(value, MAX_ARG_STRING);
    }
    if (type === 'boolean') {
        return value;
    }
    if (type === 'number') {
        return Number.isFinite(value) ? value : String(value);
    }
    if (type === 'bigint') {
        return String(value);
    }
    if (type === 'symbol') {
        return Symbol.prototype.toString.call(value);
    }
    if (_isProxy(value)) {
        return '[Proxy]';
    }
    if (type === 'function') {
        return _formatFunctionSummary(value);
    }
    if (_isErrorObject(value)) {
        return _serializeErrorArg(value);
    }
    const special = _summarizeSpecialObject(value);
    if (special !== null) {
        return special;
    }
    if (depth >= 1) {
        return Array.isArray(value) ? '[Array]' : '[Object]';
    }
    try {
        if (Array.isArray(value)) {
            const limit = Math.min(value.length, MAX_ARG_KEYS);
            const out = new Array(limit);
            for (let i = 0; i < limit; i += 1) {
                const desc = Object.getOwnPropertyDescriptor(value, i);
                if (!desc) {
                    out[i] = undefined;
                } else if (desc.get || desc.set) {
                    out[i] = '[Getter]';
                } else {
                    out[i] = _safeSerializeArg(desc.value, 1);
                }
            }
            return out;
        }
        const out = {};
        let count = 0;
        for (const key in value) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) {
                continue;
            }
            if (count >= MAX_ARG_KEYS) {
                break;
            }
            count += 1;
            const desc = Object.getOwnPropertyDescriptor(value, key);
            if (!desc) {
                continue;
            }
            if (desc.get || desc.set) {
                out[key] = '[Getter]';
            } else if (_holdsValue(desc.value) && isSensitiveName(key)) {
                // console.log('signed in', { user, password }): the name of the key says what it holds.
                out[key] = FILTERED;
            } else {
                out[key] = _safeSerializeArg(desc.value, 1);
            }
        }
        return out;
    } catch (_) {
        return '<unrepresentable>';
    }
}

// null, undefined, true and false say nothing about a credential.
function _holdsValue(value) {
    return value !== null && value !== undefined && typeof value !== 'boolean';
}

function _isTextOrNumber(value) {
    const type = typeof value;
    return type === 'string' || type === 'number' || type === 'bigint';
}

function _safeSerializeArgs(args) {
    const limit = Math.min(args.length, MAX_CONSOLE_ARGS);
    const out = new Array(limit);
    for (let i = 0; i < limit; i += 1) {
        // console.log('token:', token): the argument before names what this one holds.
        if (i > 0 && _isTextOrNumber(args[i]) && endsWithSensitiveName(args[i - 1])) {
            out[i] = FILTERED;
        } else {
            out[i] = _safeSerializeArg(args[i], 0);
        }
    }
    return out;
}

function _formatArrayArg(arr, maxLen, depth, seen) {
    if (depth >= MAX_CONSOLE_ARRAY_DEPTH) {
        return '[Array]';
    }
    if (seen && seen.has(arr)) {
        return '';
    }
    let activeSeen = seen;
    let addedSelf = false;
    if (activeSeen) {
        activeSeen.add(arr);
        addedSelf = true;
    }
    try {
        let out = '';
        const limit = Math.min(arr.length, maxLen + 1);
        for (let i = 0; i < limit; i += 1) {
            if (i > 0) {
                if (out.length >= maxLen) {
                    return out;
                }
                out += ',';
            }
            const desc = Object.getOwnPropertyDescriptor(arr, i);
            if (!desc) {
                continue;
            }
            let piece;
            if (desc.get || desc.set) {
                piece = '[Getter]';
            } else {
                const elem = desc.value;
                if (elem === null || elem === undefined) {
                    piece = '';
                } else {
                    if (Array.isArray(elem) && !activeSeen) {
                        activeSeen = new Set([arr]);
                        addedSelf = true;
                    }
                    piece = _formatConsoleArg(elem, maxLen - out.length, depth + 1, activeSeen);
                }
            }
            const remaining = maxLen - out.length;
            if (piece.length >= remaining) {
                return out + piece.slice(0, remaining);
            }
            out += piece;
        }
        return out;
    } catch (_) {
        return '[Array]';
    } finally {
        if (addedSelf && activeSeen) {
            activeSeen.delete(arr);
        }
    }
}

function _formatConsoleArg(value, maxLen = MAX_CONSOLE_MESSAGE, depth = 0, seen = null) {
    if (value === null) {
        return 'null';
    }
    if (value === undefined) {
        return 'undefined';
    }
    const type = typeof value;
    if (type === 'string') {
        return value;
    }
    if (type === 'number' || type === 'boolean' || type === 'bigint') {
        return String(value);
    }
    if (type === 'symbol') {
        return Symbol.prototype.toString.call(value);
    }
    if (_isProxy(value)) {
        return '[Proxy]';
    }
    if (type === 'function') {
        return _formatFunctionSummary(value);
    }
    if (_isErrorObject(value)) {
        return _formatErrorSummary(value);
    }
    const special = _summarizeSpecialObject(value);
    if (special !== null) {
        return special;
    }
    if (Array.isArray(value)) {
        return _formatArrayArg(value, maxLen, depth, seen);
    }
    const collectionTag = _formatCollectionTag(value);
    if (collectionTag !== null) {
        return collectionTag;
    }
    return '[object Object]';
}

function _formatConsoleArgs(args) {
    if (!Array.isArray(args) || args.length === 0) {
        return '';
    }
    let out = '';
    for (let i = 0; i < args.length; i += 1) {
        if (i > 0) {
            if (out.length >= MAX_CONSOLE_MESSAGE) {
                return out;
            }
            out += ' ';
        }
        const remaining = MAX_CONSOLE_MESSAGE - out.length;
        const piece = _formatConsoleArg(args[i], remaining, 0, null);
        if (piece.length >= remaining) {
            return out + piece.slice(0, remaining);
        }
        out += piece;
    }
    return out;
}

// An automatic breadcrumb is recorded once, in the scope that all clients share. It passes through
// the beforeBreadcrumb of every client that records this kind of breadcrumb, oldest client first,
// and is dropped when one of them returns null. Each client later takes its own maxBreadcrumbs.
function _breadcrumbOptions(autoSource, hint) {
    const recording = clients.all().filter((client) => !client._breadcrumbs || client._breadcrumbs[autoSource] !== false);
    const hooks = recording.map((client) => client._beforeBreadcrumb).filter((hook) => typeof hook === 'function');
    const limits = recording.map((client) => client._maxBreadcrumbs).filter((max) => typeof max === 'number');
    return {
        maxBreadcrumbs: limits.length > 0 ? Math.max(...limits) : scope.DEFAULT_MAX_BREADCRUMBS,
        beforeBreadcrumb: hooks.length === 0 ? null : (crumb, crumbHint) => {
            let current = crumb;
            for (const hook of hooks) {
                const result = hook(current, crumbHint);
                if (result === null) {
                    return null;
                }
                if (result && typeof result === 'object' && !Array.isArray(result)) {
                    current = result;
                }
            }
            return current;
        },
        hint,
        autoSource,
        onBeforeBreadcrumbError(err) {
            if (!warnedBeforeBreadcrumb) {
                warnedBeforeBreadcrumb = true;
                sdkConsole.warn('Cronitor beforeBreadcrumb threw an error:', err);
            }
        },
    };
}

function _patchConsole() {
    if (consolePatched || typeof console === 'undefined' || !console) {
        return;
    }
    consolePatched = true;
    for (const method of CONSOLE_METHODS) {
        const original = console[method];
        if (typeof original !== 'function') {
            continue;
        }
        try {
            const wrapped = function wrappedConsole(...args) {
                if (sdkConsoleDepth === 0) {
                    sdkConsoleDepth += 1;
                    try {
                        try {
                            _recordConsoleBreadcrumb(method, args);
                        } catch (_) {
                            // never interfere with console output
                        }
                        return original.apply(this, args);
                    } finally {
                        sdkConsoleDepth -= 1;
                    }
                }
                return original.apply(this, args);
            };
            try {
                Object.defineProperty(wrapped, 'name', { value: method, configurable: true });
            } catch (_) {
                // ignore if non-configurable
            }
            console[method] = wrapped;
        } catch (_) {
            // read-only console method
        }
    }
}

function _recordConsoleBreadcrumb(method, args) {
    let message;
    let serializedArgs;
    if (method === 'assert') {
        if (args[0]) {
            return;
        }
        const assertionArgs = args.slice(1);
        message = assertionArgs.length > 0
            ? `Assertion failed: ${_formatConsoleArgs(assertionArgs)}`
            : 'Assertion failed';
        serializedArgs = _safeSerializeArgs(assertionArgs);
    } else {
        message = _formatConsoleArgs(args);
        serializedArgs = _safeSerializeArgs(args);
    }
    message = scrubText(message).slice(0, MAX_CONSOLE_MESSAGE);

    const crumb = {
        category: 'console',
        level: CONSOLE_LEVEL_MAP[method] || 'log',
        message,
        data: {
            arguments: serializedArgs,
            logger: 'console',
        },
    };
    scope.getActiveScope().addBreadcrumb(crumb, _breadcrumbOptions('console', { input: args, level: method }));
}

function _urlParts(rawUrl) {
    try {
        const parsed = new URL(rawUrl);
        const query = parsed.search ? parsed.search.slice(1) : '';
        const fragment = parsed.hash ? parsed.hash.slice(1) : '';
        parsed.search = '';
        parsed.hash = '';
        if (parsed.username) parsed.username = '%filtered%';
        if (parsed.password) parsed.password = '%filtered%';
        if ((parsed.protocol === 'http:' && parsed.port === '80') || (parsed.protocol === 'https:' && parsed.port === '443')) {
            parsed.port = '';
        }
        return {
            url: parsed.toString(),
            query: filterQueryString(query) || undefined,
            fragment: fragment || undefined,
        };
    } catch (_) {
        return { url: rawUrl || '' };
    }
}

function _httpRequestUrl(request) {
    if (!request) {
        return '';
    }
    const protocol = request.protocol || 'http:';
    let hostHeader = '';
    if (typeof request.getHeader === 'function') {
        const rawHost = request.getHeader('host');
        if (rawHost !== undefined && rawHost !== null) {
            hostHeader = String(rawHost);
        }
    }
    const host = hostHeader || request.host || '';
    const hasPort = /:\d+$/.test(host);
    const port = !hasPort && request.port && request.port !== 80 && request.port !== 443
        ? `:${request.port}`
        : '';
    const reqPath = request.path || '/';
    const base = `${protocol}//${host}${port}`;
    try {
        return new URL(reqPath.startsWith('//') ? `${base}${reqPath}` : reqPath, base).toString();
    } catch (_) {
        return `${base}${reqPath}`;
    }
}

function _undiciRequestUrl(request) {
    if (!request) {
        return '';
    }
    const origin = request.origin || '';
    const reqPath = request.path || '/';
    try {
        return new URL(reqPath, origin).toString();
    } catch (_) {
        return `${origin}${reqPath}`;
    }
}

function _httpBreadcrumbLevel(statusCode, isError) {
    if (isError) {
        return 'error';
    }
    if (typeof statusCode === 'number') {
        if (statusCode >= 500) return 'error';
        if (statusCode >= 400) return 'warning';
    }
    return undefined;
}

function _subscribeHttpChannels() {
    if (httpSubscribed || !diagnosticsChannel || typeof diagnosticsChannel.subscribe !== 'function') {
        return;
    }
    httpSubscribed = true;

    const tracked = new WeakMap();

    function trackStart(request, rawUrl) {
        if (!request || typeof request !== 'object') {
            return;
        }
        const parts = _urlParts(rawUrl);
        const suppressed = Boolean(httpSuppressedStorage && httpSuppressedStorage.getStore()) || _isIgnoredUrl(parts.url);
        tracked.set(request, {
            suppressed,
            done: false,
            scope: scope.getActiveScope(),
            parts,
            method: (request.method || 'GET').toUpperCase(),
        });
    }

    function recordFinish(request, response, rawUrl, isError) {
        if (!request || typeof request !== 'object') {
            return;
        }
        let info = tracked.get(request);
        if (info) {
            if (info.done || info.suppressed) {
                return;
            }
            info.done = true;
        } else {
            const parts = _urlParts(rawUrl);
            if (Boolean(httpSuppressedStorage && httpSuppressedStorage.getStore()) || _isIgnoredUrl(parts.url)) {
                return;
            }
            info = {
                done: true,
                scope: scope.getActiveScope(),
                parts,
                method: (request.method || 'GET').toUpperCase(),
            };
            tracked.set(request, info);
        }

        const statusCode = response && typeof response.statusCode === 'number' ? response.statusCode : undefined;
        const data = {
            'http.request.method': info.method,
            url: info.parts.url,
        };
        if (info.parts.query) data['url.query'] = info.parts.query;
        if (info.parts.fragment) data['url.fragment'] = info.parts.fragment;
        if (statusCode !== undefined) data.status_code = statusCode;

        const crumb = {
            type: 'http',
            category: 'http',
            data,
        };
        const level = _httpBreadcrumbLevel(statusCode, isError);
        if (level !== undefined) {
            crumb.level = level;
        }

        const targetScope = info.scope || scope.getActiveScope();
        targetScope.addBreadcrumb(crumb, _breadcrumbOptions('http', {
            event: isError ? 'error' : 'response',
            request,
            response,
        }));
    }

    function safeSubscribe(channelName, handler) {
        try {
            diagnosticsChannel.subscribe(channelName, (message) => {
                try {
                    handler(message);
                } catch (_) {
                    // never disrupt application HTTP requests
                }
            });
        } catch (_) {
            // channel unavailable
        }
    }

    safeSubscribe('http.client.request.start', (msg) => {
        if (msg && msg.request) {
            trackStart(msg.request, _httpRequestUrl(msg.request));
        }
    });
    safeSubscribe('http.client.response.finish', (msg) => {
        if (msg && msg.request) {
            recordFinish(msg.request, msg.response, _httpRequestUrl(msg.request), false);
        }
    });
    safeSubscribe('http.client.request.error', (msg) => {
        if (msg && msg.request) {
            recordFinish(msg.request, undefined, _httpRequestUrl(msg.request), true);
        }
    });

    safeSubscribe('undici:request:create', (msg) => {
        if (msg && msg.request) {
            trackStart(msg.request, _undiciRequestUrl(msg.request));
        }
    });
    safeSubscribe('undici:request:headers', (msg) => {
        if (msg && msg.request) {
            recordFinish(msg.request, msg.response, _undiciRequestUrl(msg.request), false);
        }
    });
    safeSubscribe('undici:request:error', (msg) => {
        if (msg && msg.request) {
            recordFinish(msg.request, undefined, _undiciRequestUrl(msg.request), true);
        }
    });
}

const withoutPersonalDataCache = new WeakMap();

const MAX_MASK_DEPTH = 8;

// A copy of a console argument with the e-mail and IP addresses of its strings replaced. The
// argument is already a bounded copy of what the program logged, so the walk is bounded too.
function _maskAddressesDeep(value, depth) {
    if (typeof value === 'string') {
        return maskAddresses(value);
    }
    if (!value || typeof value !== 'object' || depth >= MAX_MASK_DEPTH) {
        return value;
    }
    if (Array.isArray(value)) {
        return value.map((item) => _maskAddressesDeep(item, depth + 1));
    }
    const copy = {};
    for (const key of Object.keys(value)) {
        copy[key] = _maskAddressesDeep(value[key], depth + 1);
    }
    return copy;
}

// The copy of a breadcrumb for the event of a client that has sendDefaultPii off. A breadcrumb that
// the SDK recorded itself can hold personal data that the program did not choose to send: the
// values of the query string of an outgoing call, and the e-mail and IP addresses in what the
// program logged. A breadcrumb that the program added with addBreadcrumb() is its own choice and
// is copied as it is.
function withoutPersonalData(crumb) {
    const source = crumb[scope.AUTO_BREADCRUMB_SOURCE];
    if (source !== 'http' && source !== 'console') {
        return Object.assign({}, crumb);
    }
    let clean = withoutPersonalDataCache.get(crumb);
    if (!clean) {
        clean = Object.assign({}, crumb);
        const data = clean.data;
        if (source === 'http') {
            if (data && typeof data === 'object' && typeof data['url.query'] === 'string') {
                clean.data = Object.assign({}, data, { 'url.query': filterAllQueryValues(data['url.query']) });
            }
        } else {
            if (typeof clean.message === 'string') {
                clean.message = maskAddresses(clean.message);
            }
            if (data && typeof data === 'object') {
                clean.data = _maskAddressesDeep(data, 0);
            }
        }
        withoutPersonalDataCache.set(crumb, clean);
    }
    return Object.assign({}, clean);
}

function installBreadcrumbs(client, config) {
    const normalized = normalizeBreadcrumbsOption(config);
    if (normalized.console) {
        _patchConsole();
    }
    if (normalized.http) {
        _subscribeHttpChannels();
    }
}

module.exports = {
    sdkConsole,
    withConsoleSuppressed,
    suppressHttpBreadcrumbs,
    wrapAxiosInstance,
    registerIgnoredIngestUrl,
    normalizeBreadcrumbsOption,
    withoutPersonalData,
    installBreadcrumbs,
};
