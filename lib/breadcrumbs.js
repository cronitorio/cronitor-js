const util = require('util');
const scope = require('./scope');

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

const MAX_ARG_DEPTH = 3;
const MAX_ARG_KEYS = 20;
const MAX_ARG_STRING = 512;

const httpSuppressedStorage = AsyncLocalStorage ? new AsyncLocalStorage() : null;
const ignoredIngestUrls = new Set();
const ignoredPingPrefixes = new Set();

let sdkConsoleDepth = 0;
let consolePatched = false;
let httpSubscribed = false;
let activeClient = null;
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

function _serializeErrorArg(err) {
    const out = { name: 'Error', message: '' };
    try {
        if (typeof err.name === 'string' && err.name) {
            out.name = err.name;
        }
    } catch (_) {
        // keep default
    }
    try {
        if (err.message !== undefined && err.message !== null) {
            out.message = String(err.message);
        }
    } catch (_) {
        // keep default
    }
    try {
        if (typeof err.stack === 'string') {
            out.stack = err.stack;
        }
    } catch (_) {
        // omit unreadable stack
    }
    return out;
}

function _safeSerializeArg(value, depth, seen) {
    if (value === null || value === undefined) {
        return value;
    }
    const type = typeof value;
    if (type === 'string') {
        return value.length <= MAX_ARG_STRING ? value : value.slice(0, MAX_ARG_STRING);
    }
    if (type === 'boolean') {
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
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    }
    if (value instanceof Error) {
        return _serializeErrorArg(value);
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    if (depth >= MAX_ARG_DEPTH) {
        return Object.prototype.toString.call(value);
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.slice(0, MAX_ARG_KEYS).map((item) => _safeSerializeArg(item, depth + 1, seen));
        }
        const out = {};
        const keys = Object.keys(value).slice(0, MAX_ARG_KEYS);
        for (const key of keys) {
            try {
                out[key] = _safeSerializeArg(value[key], depth + 1, seen);
            } catch (_) {
                out[key] = '<unrepresentable>';
            }
        }
        return out;
    } catch (_) {
        return '<unrepresentable>';
    } finally {
        seen.delete(value);
    }
}

function _safeSerializeArgs(args) {
    return args.map((arg) => _safeSerializeArg(arg, 0, new Set()));
}

function _formatConsoleArgs(args) {
    if (!Array.isArray(args) || args.length === 0) {
        return '';
    }
    try {
        if (util && typeof util.format === 'function') {
            if (typeof args[0] === 'string') {
                const mapped = args.map((arg, i) => (i > 0 && arg instanceof Error ? _formatErrorSummary(arg) : arg));
                return util.format(...mapped);
            }
            return args.map((arg) => (arg instanceof Error ? _formatErrorSummary(arg) : util.format(arg))).join(' ');
        }
    } catch (_) {
        // fall through to manual join
    }
    return args.map((arg) => {
        if (arg instanceof Error) {
            return _formatErrorSummary(arg);
        }
        try {
            return String(arg);
        } catch (_) {
            return '<unrepresentable>';
        }
    }).join(' ');
}

function _breadcrumbOptions(autoSource, hint) {
    return {
        maxBreadcrumbs: activeClient ? activeClient._maxBreadcrumbs : scope.DEFAULT_MAX_BREADCRUMBS,
        beforeBreadcrumb: activeClient ? activeClient._beforeBreadcrumb : null,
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
            console[method] = function wrappedConsole(...args) {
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
            query: query || undefined,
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

function installBreadcrumbs(client, config) {
    activeClient = client;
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
    installBreadcrumbs,
};
