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

const DEFAULT_MAX_BREADCRUMBS = 100;
const AUTO_BREADCRUMB_SOURCE = Symbol.for('cronitor.breadcrumbSource');
const REQUEST_SCOPED_MARK = Symbol.for('cronitor.httpRequestScoped');

// The servers (and Server prototypes) whose emit this copy of the library has wrapped. A server is
// wrapped once: comparing server.emit with the wrapper would wrap it again on every request as
// soon as another instrumentation, or another copy of this library, puts its own wrapper on top.
const instrumentedServers = new WeakSet();
const requestScopeOrigins = new WeakMap();
let httpServerScopeInstalled = false;
let httpServerScopeOptions = undefined;

const BREADCRUMB_LEVELS = {
    fatal: 'fatal',
    critical: 'fatal',
    error: 'error',
    warning: 'warning',
    warn: 'warning',
    log: 'log',
    info: 'info',
    debug: 'debug',
};

function _isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function _normalizeBreadcrumbLevel(level) {
    if (typeof level !== 'string') {
        return undefined;
    }
    return BREADCRUMB_LEVELS[level.toLowerCase()];
}

class Scope {
    constructor(data = null) {
        if (data) {
            this.user = data.user ? Object.assign({}, data.user) : null;
            this.tags = Object.assign({}, data.tags);
            this.contexts = {};
            const ctxKeys = Object.keys(data.contexts);
            for (let i = 0; i < ctxKeys.length; i += 1) {
                const key = ctxKeys[i];
                const val = data.contexts[key];
                this.contexts[key] = _isPlainObject(val) ? Object.assign({}, val) : val;
            }
            this.extra = Object.assign({}, data.extra);
            this.breadcrumbs = data.breadcrumbs.slice();
            this._options = data._options || null;
            this._requestContext = data._requestContext || null;
        } else {
            this.user = null;
            this.tags = {};
            this.contexts = {};
            this.extra = {};
            this.breadcrumbs = [];
            this._options = null;
            this._requestContext = null;
        }
    }

    clone(options) {
        const copy = new Scope(this);
        if (options !== undefined) {
            copy._options = options;
        }
        return copy;
    }

    setUser(user) {
        if (user === null) {
            this.user = null;
        } else if (_isPlainObject(user)) {
            this.user = Object.assign({}, user);
        }
        return this;
    }

    setTag(key, value) {
        if (key === undefined || key === null) {
            return this;
        }
        const k = String(key);
        if (!k) {
            return this;
        }
        if (value === undefined) {
            delete this.tags[k];
        } else {
            this.tags[k] = value;
        }
        return this;
    }

    setTags(tags) {
        if (!_isPlainObject(tags)) {
            return this;
        }
        for (const [key, value] of Object.entries(tags)) {
            this.setTag(key, value);
        }
        return this;
    }

    setContext(name, context) {
        if (name === undefined || name === null) {
            return this;
        }
        const key = String(name);
        if (!key) {
            return this;
        }
        if (context === null) {
            delete this.contexts[key];
        } else if (_isPlainObject(context)) {
            this.contexts[key] = Object.assign({}, context);
        }
        return this;
    }

    setExtra(key, value) {
        if (key === undefined || key === null) {
            return this;
        }
        const k = String(key);
        if (!k) {
            return this;
        }
        if (value === undefined) {
            delete this.extra[k];
        } else {
            this.extra[k] = value;
        }
        return this;
    }

    setExtras(extras) {
        if (!_isPlainObject(extras)) {
            return this;
        }
        for (const [key, value] of Object.entries(extras)) {
            this.setExtra(key, value);
        }
        return this;
    }

    addBreadcrumb(crumb, options = null) {
        if (!_isPlainObject(crumb)) {
            return this;
        }
        const opts = options || this._options || {};
        const max = typeof opts.maxBreadcrumbs === 'number' && Number.isFinite(opts.maxBreadcrumbs)
            ? Math.max(0, Math.floor(opts.maxBreadcrumbs))
            : DEFAULT_MAX_BREADCRUMBS;
        if (max <= 0) {
            return this;
        }

        const entry = {};
        if (crumb.type !== undefined) entry.type = crumb.type;
        if (crumb.category !== undefined) entry.category = crumb.category;
        const level = _normalizeBreadcrumbLevel(crumb.level);
        if (level !== undefined) entry.level = level;
        if (crumb.message !== undefined) entry.message = crumb.message;
        if (_isPlainObject(crumb.data)) entry.data = Object.assign({}, crumb.data);
        entry.timestamp = typeof crumb.timestamp === 'number' && Number.isFinite(crumb.timestamp)
            ? crumb.timestamp
            : Date.now() / 1000;

        let finalEntry = entry;
        if (typeof opts.beforeBreadcrumb === 'function') {
            try {
                const modified = opts.beforeBreadcrumb(entry, opts.hint || {});
                if (modified === null) {
                    return this;
                }
                if (_isPlainObject(modified)) {
                    finalEntry = modified;
                }
            } catch (err) {
                if (typeof opts.onBeforeBreadcrumbError === 'function') {
                    opts.onBeforeBreadcrumbError(err);
                }
            }
        }

        if (opts.autoSource) {
            try {
                Object.defineProperty(finalEntry, AUTO_BREADCRUMB_SOURCE, {
                    value: opts.autoSource,
                    enumerable: false,
                    configurable: true,
                });
            } catch (_) {
                // ignore frozen objects
            }
        }

        this.breadcrumbs.push(finalEntry);
        if (this.breadcrumbs.length > max) {
            this.breadcrumbs.splice(0, this.breadcrumbs.length - max);
        }
        return this;
    }

    clear() {
        this.user = null;
        this.tags = {};
        this.contexts = {};
        this.extra = {};
        this.breadcrumbs = [];
        this._requestContext = null;
    }
}

const defaultScope = new Scope();
const scopeStorage = AsyncLocalStorage ? new AsyncLocalStorage() : null;

function getDefaultScope() {
    return defaultScope;
}

function getActiveScope() {
    return (scopeStorage && scopeStorage.getStore()) || defaultScope;
}

function runWithScope(fn, options) {
    if (typeof fn !== 'function') {
        return undefined;
    }
    const forked = getActiveScope().clone(options);
    if (!scopeStorage) {
        return fn(forked);
    }
    return scopeStorage.run(forked, () => fn(forked));
}

function _markRequestScoped(request) {
    if (!request || typeof request !== 'object') {
        return false;
    }
    if (request[REQUEST_SCOPED_MARK]) {
        return false;
    }
    try {
        Object.defineProperty(request, REQUEST_SCOPED_MARK, {
            value: true,
            enumerable: false,
            configurable: true,
        });
    } catch (_) {
        // non-extensible request
    }
    return true;
}

// The scope that the HTTP server layer made for this request, when the caller runs in it. The events
// of the request and of the response run in that scope, so a scope forked from it for the same
// request is not seen by their listeners.
function getActiveRequestScope(request) {
    const active = scopeStorage ? scopeStorage.getStore() : null;
    if (!active || !requestScopeOrigins.has(active)) {
        return null;
    }
    if (!request || typeof request !== 'object' || !request[REQUEST_SCOPED_MARK]) {
        return null;
    }
    return active;
}

function _bindFinishListenersToStore(res, parentStore) {
    if (
        !res
        || typeof res !== 'object'
        || typeof res.rawListeners !== 'function'
        || typeof res.removeAllListeners !== 'function'
        || typeof res.on !== 'function'
    ) {
        return;
    }
    let existing;
    try {
        existing = res.rawListeners('finish');
    } catch (_) {
        return;
    }
    if (!Array.isArray(existing) || existing.length === 0) {
        return;
    }
    const snapshot = existing.slice();
    try {
        res.removeAllListeners('finish');
        for (let i = 0; i < snapshot.length; i += 1) {
            const fn = snapshot[i];
            if (typeof fn !== 'function') {
                continue;
            }
            const isOnce = typeof fn.listener === 'function';
            const target = isOnce ? fn.listener : fn;
            const wrapped = function finishInParentScope() {
                if (isOnce && typeof this.removeListener === 'function') {
                    this.removeListener('finish', wrapped);
                }
                if (scopeStorage.getStore() === parentStore) {
                    return target.apply(this, arguments);
                }
                return scopeStorage.run(parentStore, Reflect.apply, target, this, arguments);
            };
            wrapped.listener = target;
            res.on('finish', wrapped);
        }
    } catch (_) {
        // non-standard response emitter
    }
}

function _bindEmitterToScope(emitter, state, closedKey) {
    if (!emitter || typeof emitter !== 'object' || typeof emitter.emit !== 'function') {
        state[closedKey] = true;
        return;
    }
    const origEmit = emitter.emit;
    try {
        Object.defineProperty(emitter, 'emit', {
            value: function scopedEmit(eventName) {
                const targetScope = state.scope;
                try {
                    if (!targetScope || scopeStorage.getStore() === targetScope) {
                        return origEmit.apply(this, arguments);
                    }
                    return scopeStorage.run(targetScope, Reflect.apply, origEmit, this, arguments);
                } finally {
                    if (eventName === 'close') {
                        state[closedKey] = true;
                        if (state.reqClosed && state.resClosed) {
                            state.scope = null;
                        }
                    }
                }
            },
            writable: true,
            configurable: true,
            enumerable: false,
        });
    } catch (_) {
        state[closedKey] = true;
    }
}

function _wrapServerEmit(currentEmit) {
    return new Proxy(currentEmit, {
        apply(target, thisArg, args) {
            if (args[0] !== 'request') {
                return target.apply(thisArg, args);
            }
            const request = args[1];
            if (!_markRequestScoped(request)) {
                return target.apply(thisArg, args);
            }
            const response = args[2];
            const currentStore = scopeStorage.getStore();
            const baseStore = currentStore && requestScopeOrigins.has(currentStore)
                ? requestScopeOrigins.get(currentStore)
                : currentStore;
            const baseScope = baseStore || defaultScope;
            const forked = baseScope.clone(httpServerScopeOptions);
            requestScopeOrigins.set(forked, baseStore);
            _bindFinishListenersToStore(response, baseStore);
            const state = { scope: forked, reqClosed: false, resClosed: false };
            _bindEmitterToScope(request, state, 'reqClosed');
            _bindEmitterToScope(response, state, 'resClosed');
            return scopeStorage.run(forked, Reflect.apply, target, thisArg, args);
        },
    });
}

function _instrumentHttpServer(server) {
    if (!server || typeof server !== 'object' || typeof server.emit !== 'function') {
        return;
    }
    if (instrumentedServers.has(server)) {
        return;
    }
    instrumentedServers.add(server);
    try {
        server.emit = _wrapServerEmit(server.emit);
    } catch (_) {
        // read-only emit property
    }
}

function _patchServerPrototype(moduleName) {
    try {
        const mod = require(moduleName);
        const proto = mod && mod.Server && mod.Server.prototype;
        if (!proto || typeof proto.emit !== 'function') {
            return;
        }
        if (instrumentedServers.has(proto)) {
            return;
        }
        instrumentedServers.add(proto);
        const wrappedEmit = _wrapServerEmit(proto.emit);
        Object.defineProperty(proto, 'emit', {
            value: wrappedEmit,
            writable: true,
            configurable: true,
            enumerable: false,
        });
    } catch (_) {
        // module unavailable in this runtime
    }
}

function installHttpServerScope(options) {
    httpServerScopeOptions = options;
    if (httpServerScopeInstalled || !scopeStorage) {
        return;
    }
    httpServerScopeInstalled = true;

    const isBun = Boolean(typeof process !== 'undefined' && process && process.versions && process.versions.bun);
    if (!isBun && diagnosticsChannel && typeof diagnosticsChannel.subscribe === 'function') {
        try {
            diagnosticsChannel.subscribe('http.server.request.start', (msg) => {
                try {
                    if (msg && msg.server) {
                        _instrumentHttpServer(msg.server);
                    }
                } catch (_) {
                    // never disrupt incoming requests
                }
            });
            diagnosticsChannel.subscribe('http2.server.stream.start', (msg) => {
                try {
                    const server = msg && msg.stream && msg.stream.session && msg.stream.session.server;
                    if (server) {
                        _instrumentHttpServer(server);
                    }
                } catch (_) {
                    // never disrupt incoming requests
                }
            });
            return;
        } catch (_) {
            // fall through to prototype patch
        }
    }

    _patchServerPrototype('http');
    _patchServerPrototype('https');
}

function resetDefaultScope() {
    defaultScope.clear();
}

module.exports = {
    DEFAULT_MAX_BREADCRUMBS,
    AUTO_BREADCRUMB_SOURCE,
    Scope,
    getDefaultScope,
    getActiveScope,
    getActiveRequestScope,
    runWithScope,
    installHttpServerScope,
    resetDefaultScope,
};
