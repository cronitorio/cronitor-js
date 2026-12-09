const util = require('util');
const capture = require('./capture');
const { sdkConsole } = require('./breadcrumbs');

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

let uncaughtInstalled = false;
let unhandledInstalled = false;
let handlingFatal = false;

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

function getUnhandledRejectionMode(execArgv, nodeOptions) {
    const argv = execArgv !== undefined
        ? execArgv
        : (typeof process !== 'undefined' && process && Array.isArray(process.execArgv) ? process.execArgv : []);
    const envOpts = nodeOptions !== undefined
        ? nodeOptions
        : (typeof process !== 'undefined' && process && process.env ? process.env.NODE_OPTIONS : '');

    const tokens = _tokenizeOptions(envOpts).concat(Array.isArray(argv) ? argv : []);
    let mode = 'throw';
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

function _exitProcess(code) {
    if (typeof process !== 'undefined' && process && typeof process.exit === 'function') {
        process.exit(code);
    }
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

    function flushPrintAndExit(err) {
        if (handlingFatal) {
            _exitProcess(1);
            return;
        }
        handlingFatal = true;
        const timeout = client._shutdownTimeout || 2000;
        Promise.resolve()
            .then(() => client.flush(timeout))
            .catch(() => undefined)
            .finally(() => {
                _writeStderr(`${_inspectError(err)}\n`);
                _exitProcess(1);
            });
    }

    if (captureUncaught && !uncaughtInstalled) {
        uncaughtInstalled = true;
        const onUncaughtException = function cronitorUncaughtException(err) {
            if (handlingFatal) {
                _exitProcess(1);
                return;
            }
            try {
                if (!capture.wasSent(err)) {
                    capture.captureException(client, err, {
                        level: 'fatal',
                        mechanism: 'auto.node.onuncaughtexception',
                        handled: false,
                    });
                }
            } catch (_) {
                // never loop in an uncaughtException handler
            }
            if (_otherListeners('uncaughtException').length > 0) {
                return;
            }
            flushPrintAndExit(err);
        };
        onUncaughtException[CRONITOR_HANDLER] = true;
        process.on('uncaughtException', onUncaughtException);
    }

    if (captureUnhandled && !unhandledInstalled) {
        unhandledInstalled = true;
        const onUnhandledRejection = function cronitorUnhandledRejection(reason) {
            if (handlingFatal) {
                return;
            }
            try {
                if (!capture.wasSent(reason)) {
                    capture.captureException(client, reason, {
                        level: 'error',
                        mechanism: 'auto.node.onunhandledrejection',
                        handled: false,
                        extra: { unhandledPromiseRejection: true },
                    });
                }
            } catch (_) {
                // never throw from an unhandledRejection handler
            }
            const mode = getUnhandledRejectionMode();
            if (mode === 'none') {
                return;
            }
            if (mode === 'warn') {
                _writeStderr(`UnhandledPromiseRejectionWarning: ${_inspectError(reason)}\n${REJECTION_WARNING_SUFFIX}\n`);
                return;
            }
            if (mode === 'warn-with-error-code') {
                _writeStderr(`UnhandledPromiseRejectionWarning: ${_inspectError(reason)}\n${REJECTION_WARNING_SUFFIX}\n`);
                if (typeof process !== 'undefined' && process) {
                    process.exitCode = 1;
                }
                return;
            }
            if (mode === 'strict') {
                flushPrintAndExit(reason);
                return;
            }
            if (_otherListeners('unhandledRejection').length > 0) {
                return;
            }
            const uncaughtListeners = _otherListeners('uncaughtException');
            if (uncaughtListeners.length > 0) {
                for (const listener of uncaughtListeners) {
                    try {
                        listener.call(process, reason, 'unhandledRejection');
                    } catch (_) {
                        // swallow errors from user listeners
                    }
                }
                return;
            }
            flushPrintAndExit(reason);
        };
        onUnhandledRejection[CRONITOR_HANDLER] = true;
        process.on('unhandledRejection', onUnhandledRejection);
    }
}

module.exports = {
    getUnhandledRejectionMode,
    installProcessHandlers,
};
