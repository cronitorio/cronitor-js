const util = require('util');
const capture = require('./capture');
const { sdkConsole } = require('./breadcrumbs');
const clients = require('./clients');

const VALID_REJECTION_MODES = new Set([
    'throw',
    'strict',
    'warn',
    'warn-with-error-code',
    'none',
]);

const REJECTION_WARNING_SUFFIX =
    'This error originated either by throwing inside of an async function without a catch block, ' +
    'or by rejecting a promise which was not handled with .catch().';

const CRONITOR_HANDLER = Symbol.for('cronitor.processHandler');

let installedUncaught = null;
let installedUnhandled = null;
let tempStrictUnhandled = null;
let listenerOrderWatch = null;
let handlingFatal = false;
let warnedRejectionDeprecation = false;

function _isBun() {
    return Boolean(typeof process !== 'undefined' && process && process.versions && process.versions.bun);
}

function _tokenizeOptions(raw) {
    if (typeof raw !== 'string' || !raw.trim()) {
        return [];
    }
    const tokens = [];
    let current = '';
    let quote = null;
    for (let i = 0; i < raw.length; i += 1) {
        const ch = raw[i];
        if (quote) {
            if (ch === quote) {
                quote = null;
            } else {
                current += ch;
            }
        } else if (ch === '\'' || ch === '"') {
            quote = ch;
        } else if (/\s/.test(ch)) {
            if (current) {
                tokens.push(current);
                current = '';
            }
        } else {
            current += ch;
        }
    }
    if (current) {
        tokens.push(current);
    }
    return tokens;
}

// Without a flag: "throw" since Node 15. Before that, "default": the rejection goes to the
// program's unhandledRejection listeners, or else is printed as a warning; the process goes on.
function _defaultRejectionMode(nodeVersion) {
    const version = nodeVersion !== undefined
        ? nodeVersion
        : (typeof process !== 'undefined' && process && process.versions ? process.versions.node : undefined);
    const major = parseInt(String(version || '').split('.')[0], 10);
    return !_isBun() && Number.isFinite(major) && major < 15 ? 'default' : 'throw';
}

function getUnhandledRejectionMode(execArgv, nodeOptions, nodeVersion) {
    const argv = execArgv !== undefined
        ? execArgv
        : (typeof process !== 'undefined' && process && Array.isArray(process.execArgv) ? process.execArgv : []);
    const envOpts = nodeOptions !== undefined
        ? nodeOptions
        : (typeof process !== 'undefined' && process && process.env ? process.env.NODE_OPTIONS : '');

    const tokens = _tokenizeOptions(envOpts).concat(Array.isArray(argv) ? argv : []);
    let mode = _defaultRejectionMode(nodeVersion);
    for (let i = 0; i < tokens.length; i += 1) {
        const token = tokens[i];
        if (typeof token !== 'string') {
            continue;
        }
        if (token.startsWith('--unhandled-rejections=')) {
            const val = token.slice('--unhandled-rejections='.length);
            if (VALID_REJECTION_MODES.has(val)) {
                mode = val;
            }
        } else if (token === '--unhandled-rejections' && i + 1 < tokens.length) {
            const val = tokens[i + 1];
            if (VALID_REJECTION_MODES.has(val)) {
                mode = val;
                i += 1;
            }
        }
    }
    return mode;
}

function _inspectError(err) {
    try {
        if (util && typeof util.inspect === 'function') {
            return util.inspect(err);
        }
    } catch (_) {
        // fall through to String()
    }
    try {
        return String(err);
    } catch (_) {
        return '<unrepresentable>';
    }
}

function _writeStderr(text) {
    try {
        if (typeof process !== 'undefined' && process && process.stderr && typeof process.stderr.write === 'function') {
            process.stderr.write(text);
            return;
        }
    } catch (_) {
        // fall through
    }
    try {
        sdkConsole.error(text.replace(/\n$/, ''));
    } catch (_) {
        // swallow
    }
}

function _wrapUnhandledRejectionError(reason) {
    if (reason instanceof Error) {
        return reason;
    }
    let formatted;
    try {
        if (reason !== null && typeof reason === 'object') {
            const ctorName = reason.constructor && typeof reason.constructor.name === 'string' && reason.constructor.name
                ? reason.constructor.name
                : 'Object';
            formatted = `#<${ctorName}>`;
        } else {
            formatted = String(reason);
        }
    } catch (_) {
        formatted = '<unrepresentable>';
    }
    const err = new Error(
        `${REJECTION_WARNING_SUFFIX} The promise rejected with the reason "${formatted}".`
    );
    err.name = 'UnhandledPromiseRejection';
    err.code = 'ERR_UNHANDLED_REJECTION';
    return err;
}

function _emitRejectionWarning(reason) {
    const detail = reason instanceof Error && typeof reason.stack === 'string'
        ? reason.stack
        : _inspectError(reason);
    if (typeof process !== 'undefined' && process && typeof process.emitWarning === 'function') {
        process.emitWarning(detail, 'UnhandledPromiseRejectionWarning');
        process.emitWarning(
            `Unhandled promise rejection. ${REJECTION_WARNING_SUFFIX} ` +
            'To terminate the node process on unhandled promise rejection, use the CLI flag `--unhandled-rejections=strict` ' +
            '(see https://nodejs.org/api/cli.html#cli_unhandled_rejections_mode).',
            'UnhandledPromiseRejectionWarning',
        );
        return;
    }
    _writeStderr(`UnhandledPromiseRejectionWarning: ${detail}\n${REJECTION_WARNING_SUFFIX}\n`);
}

// The second warning that Node before version 15 prints, once per process.
function _emitRejectionDeprecation() {
    if (warnedRejectionDeprecation || typeof process === 'undefined' || !process || typeof process.emitWarning !== 'function') {
        return;
    }
    warnedRejectionDeprecation = true;
    process.emitWarning(
        'Unhandled promise rejections are deprecated. In the future, promise rejections that are not handled ' +
        'will terminate the Node.js process with a non-zero exit code.',
        'DeprecationWarning',
        'DEP0018',
    );
}

function _otherListeners(eventName) {
    if (typeof process === 'undefined' || !process) {
        return [];
    }
    const raw = typeof process.rawListeners === 'function'
        ? process.rawListeners(eventName)
        : (typeof process.listeners === 'function' ? process.listeners(eventName) : []);
    return raw.filter((fn) => {
        if (typeof fn !== 'function') {
            return false;
        }
        const target = typeof fn.listener === 'function' ? fn.listener : fn;
        return !target[CRONITOR_HANDLER] && target.name !== 'domainUncaughtExceptionClear';
    });
}

// Node removes a once listener before it calls it, and calls listeners in order. So only the first
// listener of an event sees every listener the event was emitted to; a later one no longer sees
// the once listeners before it, and would take an error that the program handled for an unhandled one.
// The SDK's handlers are therefore kept first: registered with prependListener, and moved back to
// the front when the program prepends a listener of its own.
function _isCronitorListener(fn) {
    const target = fn && typeof fn.listener === 'function' ? fn.listener : fn;
    return Boolean(target && target[CRONITOR_HANDLER]);
}

function _registerFirst(eventName, handler) {
    if (typeof process.prependListener === 'function') {
        process.prependListener(eventName, handler);
    } else {
        process.on(eventName, handler);
    }
}

function _keepFirst(eventName, handler) {
    if (typeof process.rawListeners !== 'function' || typeof process.prependListener !== 'function') {
        return;
    }
    const listeners = process.rawListeners(eventName);
    const index = listeners.indexOf(handler);
    // Another copy of this library may be in front: its handler follows the same rules.
    if (index > 0 && !listeners.slice(0, index).every(_isCronitorListener)) {
        process.removeListener(eventName, handler);
        process.prependListener(eventName, handler);
    }
}

function _watchListenerOrder() {
    if (listenerOrderWatch || typeof process.nextTick !== 'function') {
        return;
    }
    // "newListener" is emitted before the listener is added, so the order is checked on the next tick.
    listenerOrderWatch = function cronitorListenerOrderWatch(eventName, listener) {
        try {
            if (_isCronitorListener(listener)) {
                return;
            }
            if (eventName === 'uncaughtException' && installedUncaught) {
                process.nextTick(_keepFirst, eventName, installedUncaught);
            } else if (eventName === 'unhandledRejection' && installedUnhandled) {
                process.nextTick(_keepFirst, eventName, installedUnhandled);
            }
        } catch (_) {
            // never throw from a listener registration
        }
    };
    listenerOrderWatch[CRONITOR_HANDLER] = true;
    process.on('newListener', listenerOrderWatch);
}

function _removeCronitorListeners() {
    if (typeof process === 'undefined' || !process || typeof process.removeListener !== 'function') {
        return;
    }
    if (installedUncaught) {
        process.removeListener('uncaughtException', installedUncaught);
        installedUncaught = null;
    }
    if (installedUnhandled) {
        process.removeListener('unhandledRejection', installedUnhandled);
        installedUnhandled = null;
    }
    if (tempStrictUnhandled) {
        process.removeListener('unhandledRejection', tempStrictUnhandled);
        tempStrictUnhandled = null;
    }
    if (listenerOrderWatch) {
        process.removeListener('newListener', listenerOrderWatch);
        listenerOrderWatch = null;
    }
}

function _removeMonitorListeners() {
    if (typeof process === 'undefined' || !process || typeof process.removeListener !== 'function') {
        return;
    }
    const monitors = typeof process.rawListeners === 'function'
        ? process.rawListeners('uncaughtExceptionMonitor')
        : (typeof process.listeners === 'function' ? process.listeners('uncaughtExceptionMonitor') : []);
    for (const fn of monitors) {
        process.removeListener('uncaughtExceptionMonitor', fn);
    }
}

function _scheduleAsync(fn) {
    if (typeof setImmediate === 'function') {
        setImmediate(fn);
    } else {
        setTimeout(fn, 0);
    }
}

// Each client decides for itself whether it takes process-level events of this kind.
function _clientsCapturing(option) {
    return clients.all().filter((client) => client[option] !== false);
}

function _captureForClients(option, err, captureOptions) {
    if (capture.consumeSent(err)) {
        return;
    }
    for (const client of _clientsCapturing(option)) {
        capture.captureException(client, err, captureOptions);
    }
}

function _flushAndCrash(err, kind) {
    if (handlingFatal) {
        return;
    }
    handlingFatal = true;
    const all = clients.all();
    const timeout = Math.max(0, ...all.map((client) => client._shutdownTimeout || 0)) || 2000;
    let timer = null;
    const keepAlive = new Promise((resolve) => {
        timer = setTimeout(resolve, timeout);
    });
    const flushPromise = Promise.all(all.map((client) => (
        Promise.resolve().then(() => client.flush(timeout)).catch(() => undefined)
    )));

    Promise.race([flushPromise, keepAlive]).finally(() => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        _removeCronitorListeners();
        if (kind === 'unhandledRejection') {
            _scheduleAsync(() => {
                Promise.reject(err);
            });
        } else {
            _removeMonitorListeners();
            _scheduleAsync(() => {
                throw err;
            });
        }
    });
}

function installProcessHandlers(client, options = {}) {
    if (typeof process === 'undefined' || !process || typeof process.on !== 'function') {
        return;
    }

    const captureUncaught = options.captureUncaughtExceptions !== undefined
        ? Boolean(options.captureUncaughtExceptions)
        : true;
    const captureUnhandled = options.captureUnhandledRejections !== undefined
        ? Boolean(options.captureUnhandledRejections)
        : true;

    if (captureUncaught && !installedUncaught) {
        const onUncaughtException = function cronitorUncaughtException(err, origin) {
            if (handlingFatal) {
                return;
            }
            try {
                _captureForClients('_captureUncaughtExceptions', err, {
                    level: 'fatal',
                    mechanism: 'auto.node.onuncaughtexception',
                    handled: false,
                });
            } catch (_) {
                // never loop in an uncaughtException handler
            }
            if (_otherListeners('uncaughtException').length > 0) {
                return;
            }
            if (origin === 'unhandledRejection' && getUnhandledRejectionMode() === 'strict') {
                for (const listener of _otherListeners('unhandledRejection')) {
                    process.removeListener('unhandledRejection', listener);
                }
                if (!installedUnhandled && !tempStrictUnhandled) {
                    tempStrictUnhandled = function cronitorStrictShutdownNoop() {};
                    tempStrictUnhandled[CRONITOR_HANDLER] = true;
                    process.on('unhandledRejection', tempStrictUnhandled);
                }
            }
            _flushAndCrash(err, 'uncaughtException');
        };
        onUncaughtException[CRONITOR_HANDLER] = true;
        installedUncaught = onUncaughtException;
        _registerFirst('uncaughtException', onUncaughtException);
        _watchListenerOrder();
    }

    const isStrictRejectionMode = getUnhandledRejectionMode() === 'strict';
    if (captureUnhandled && !installedUnhandled && !isStrictRejectionMode) {
        const onUnhandledRejection = function cronitorUnhandledRejection(reason) {
            if (handlingFatal) {
                return;
            }
            try {
                _captureForClients('_captureUnhandledRejections', reason, {
                    level: 'error',
                    mechanism: 'auto.node.onunhandledrejection',
                    handled: false,
                    extra: { unhandledPromiseRejection: true },
                });
            } catch (_) {
                // never throw from an unhandledRejection handler
            }
            const mode = getUnhandledRejectionMode();
            if (mode === 'none' || mode === 'warn' || mode === 'strict') {
                return;
            }
            if (mode === 'warn-with-error-code') {
                if (_otherListeners('unhandledRejection').length > 0) {
                    return;
                }
                _emitRejectionWarning(reason);
                if (typeof process !== 'undefined' && process) {
                    process.exitCode = 1;
                }
                return;
            }
            if (mode === 'default') {
                // This listener stops Node's own warning, so the SDK prints it.
                if (_otherListeners('unhandledRejection').length === 0) {
                    _emitRejectionWarning(reason);
                    _emitRejectionDeprecation();
                }
                return;
            }
            if (_otherListeners('unhandledRejection').length > 0) {
                return;
            }
            if (!_isBun()) {
                const uncaughtListeners = _otherListeners('uncaughtException');
                if (uncaughtListeners.length > 0) {
                    const errToDeliver = _wrapUnhandledRejectionError(reason);
                    try {
                        process.emit('uncaughtExceptionMonitor', errToDeliver, 'unhandledRejection');
                    } catch (_) {
                        // monitor errors do not stop dispatch
                    }
                    for (const listener of uncaughtListeners) {
                        try {
                            listener.call(process, errToDeliver, 'unhandledRejection');
                        } catch (listenerErr) {
                            handlingFatal = true;
                            _removeCronitorListeners();
                            if (typeof process.removeAllListeners === 'function') {
                                process.removeAllListeners('uncaughtException');
                                process.removeAllListeners('uncaughtExceptionMonitor');
                            }
                            process.once('uncaughtException', () => {
                                throw listenerErr;
                            });
                            _scheduleAsync(() => {
                                throw listenerErr;
                            });
                            return;
                        }
                    }
                    return;
                }
            }
            _flushAndCrash(reason, 'unhandledRejection');
        };
        onUnhandledRejection[CRONITOR_HANDLER] = true;
        installedUnhandled = onUnhandledRejection;
        _registerFirst('unhandledRejection', onUnhandledRejection);
        _watchListenerOrder();
    }
}

module.exports = {
    getUnhandledRejectionMode,
    installProcessHandlers,
};
