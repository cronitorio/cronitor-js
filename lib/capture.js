const { AsyncLocalStorage } = require('async_hooks');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const ingest = require('./ingest');

const MONITOR_TAG = 'cronitor.monitor';
const SERIES_TAG = 'cronitor.series';

const MAX_VALUE_LENGTH = 4000;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_TAGS = 50;
const MAX_TAG_KEY_LENGTH = 64;
const MAX_TAG_VALUE_LENGTH = 400;
const MAX_TYPE_LENGTH = 128;
const MAX_FINGERPRINT_PARTS = 32;
const MAX_FINGERPRINT_PART_LENGTH = 1024;
const MAX_RELEASE_LENGTH = 255;
const MAX_ENVIRONMENT_LENGTH = 255;
const MAX_CHAINED_EXCEPTIONS = 10;
const MAX_FRAMES = 100;
const MAX_LINE_LENGTH = 1000;
const CONTEXT_LINES = 5;

const EVENT_LEVELS = {
    fatal: 'fatal',
    critical: 'fatal',
    error: 'error',
    warning: 'warning',
    warn: 'warning',
    info: 'info',
    debug: 'debug',
};

const SENT_MARK = Symbol.for('cronitor.sent');

// Holds { monitor, series, env } while a function wrapped by cronitor.wrap() is running.
const runContext = new AsyncLocalStorage();

// The file that defines wrap(). Its frames are in every stack of a wrapped job and say nothing about the failure.
// A bundler puts every module in one file and defines no __dirname: the wrapper has no file of its own there.
const WRAP_FILE = typeof __dirname === 'string' ? path.join(__dirname, 'cronitor.js') : null;

const NODE_MODULES_RE = /(^|[\\/])node_modules([\\/]|$)/;
const STACK_PAREN_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const STACK_BARE_RE = /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/;

function _truncate(value, length) {
    return value.length <= length ? value : value.slice(0, length);
}

function _safeStr(value) {
    if (typeof value === 'string') {
        return value;
    }
    try {
        return String(value);
    } catch (_) {
        return '<unrepresentable>';
    }
}

function _hostname() {
    try {
        return os.hostname();
    } catch (_) {
        return '';
    }
}

function _normalizeLevel(level, fallback) {
    if (level === undefined || level === null) {
        return fallback;
    }
    const key = _safeStr(level).toLowerCase();
    return EVENT_LEVELS[key] || fallback;
}

function _isCapturableError(err) {
    if (err instanceof Error) {
        return true;
    }
    return Boolean(
        err
        && typeof err === 'object'
        && typeof err.message === 'string'
        && typeof err.stack === 'string'
    );
}

function _normalizeFilePath(rawFile) {
    if (!rawFile) {
        return '<unknown>';
    }
    if (rawFile.startsWith('file://')) {
        try {
            return fileURLToPath(rawFile);
        } catch (_) {
            return rawFile;
        }
    }
    return rawFile;
}

function _isInApp(filePath) {
    if (!filePath || filePath.startsWith('node:') || filePath.startsWith('internal/') || filePath.startsWith('<')) {
        return false;
    }
    if (NODE_MODULES_RE.test(filePath)) {
        return false;
    }
    return true;
}

function _displayFilename(filePath) {
    if (!filePath || filePath.startsWith('node:') || filePath.startsWith('internal/') || filePath.startsWith('<')) {
        return filePath;
    }
    try {
        const cwd = process.cwd();
        const rel = path.relative(cwd, filePath);
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
            return rel;
        }
    } catch (_) {
        // fall through to absolute path
    }
    return filePath;
}

function _sourceContext(filePath, lineno) {
    if (!filePath || !lineno || lineno < 1 || filePath.startsWith('node:') || filePath.startsWith('internal/') || filePath.startsWith('<')) {
        return { pre_context: [], context_line: null, post_context: [] };
    }
    let content;
    try {
        content = fs.readFileSync(filePath, 'utf8');
    } catch (_) {
        return { pre_context: [], context_line: null, post_context: [] };
    }
    const lines = content.split(/\r?\n/);
    if (lineno > lines.length) {
        return { pre_context: [], context_line: null, post_context: [] };
    }
    const index = lineno - 1;
    const start = Math.max(0, index - CONTEXT_LINES);
    const end = Math.min(lines.length, index + CONTEXT_LINES + 1);
    const slice = lines.slice(start, end).map((line) => _truncate(line, MAX_LINE_LENGTH));
    const offset = index - start;
    return {
        pre_context: slice.slice(0, offset),
        context_line: slice[offset],
        post_context: slice.slice(offset + 1),
    };
}

function parseStack(stack) {
    if (!stack || typeof stack !== 'string') {
        return [];
    }
    const parsed = [];
    for (const line of stack.split('\n')) {
        let fn = '<anonymous>';
        let rawFile = null;
        let lineno = null;
        let colno = null;

        let match = STACK_PAREN_RE.exec(line);
        if (match) {
            fn = match[1];
            rawFile = match[2];
            lineno = parseInt(match[3], 10);
            colno = parseInt(match[4], 10);
        } else {
            match = STACK_BARE_RE.exec(line);
            if (match) {
                rawFile = match[1];
                lineno = parseInt(match[2], 10);
                colno = parseInt(match[3], 10);
            }
        }

        if (!rawFile || !Number.isFinite(lineno)) {
            continue;
        }

        const absPath = _normalizeFilePath(rawFile);
        if (absPath === WRAP_FILE) {
            continue;
        }
        const context = _sourceContext(absPath, lineno);
        const frame = {
            filename: _displayFilename(absPath),
            abs_path: absPath,
            function: fn,
            lineno,
            colno: Number.isFinite(colno) ? colno : undefined,
            context_line: context.context_line,
            pre_context: context.pre_context,
            post_context: context.post_context,
            in_app: _isInApp(absPath),
        };
        parsed.push(frame);
    }

    parsed.reverse();
    if (parsed.length > MAX_FRAMES) {
        const half = Math.floor(MAX_FRAMES / 2);
        return parsed.slice(0, half).concat(parsed.slice(-half));
    }
    return parsed;
}

// Returns err preceded by its cause chain and by the members of an aggregate error, oldest first.
// `state.left` is the number of values still allowed; err takes its slot before its members
// and causes, so the errors nearest to the captured one are the ones kept.
function _collectErrors(err, seen, state) {
    if (state.left <= 0 || !_isCapturableError(err) || seen.has(err)) {
        return [];
    }
    seen.add(err);
    state.left -= 1;
    const members = [];
    if (Array.isArray(err.errors)) {
        for (const member of err.errors) {
            if (state.left <= 0) {
                break;
            }
            members.push(..._collectErrors(member, seen, state));
        }
    }
    return _collectErrors(err.cause, seen, state).concat(members, [err]);
}

function _exceptionValues(err, mechanism, handled) {
    const chain = _collectErrors(err, new Set(), { left: MAX_CHAINED_EXCEPTIONS });

    return chain.map((link) => {
        const typeName = (link.name && _safeStr(link.name))
            || (link.constructor && link.constructor.name)
            || 'Error';
        return {
            type: _truncate(typeName, MAX_TYPE_LENGTH),
            value: _truncate(_safeStr(link.message || ''), MAX_VALUE_LENGTH),
            mechanism: { type: mechanism, handled },
            stacktrace: { frames: parseStack(link.stack) },
        };
    });
}

// The exception value for a thrown value that is not an Error and so has no type or stack.
function _syntheticValue(thrown, mechanism, handled) {
    let text = null;
    if (thrown !== null && typeof thrown === 'object') {
        try {
            text = ingest.jsonBytes(thrown).toString('utf8');
        } catch (_) {
            text = null;
        }
    }
    if (text === null) {
        text = _safeStr(thrown);
    }
    return {
        type: 'Error',
        value: _truncate(text, MAX_VALUE_LENGTH),
        mechanism: { type: mechanism, handled, synthetic: true },
    };
}

function _baseEvent(client, { level, fallbackLevel, monitor, series, tags, extra, fingerprint, env }) {
    const userTags = (tags && typeof tags === 'object' && !Array.isArray(tags)) ? Object.assign({}, tags) : {};
    let resolvedMonitor = monitor !== undefined && monitor !== null ? monitor : userTags[MONITOR_TAG];
    let resolvedSeries = series !== undefined && series !== null ? series : userTags[SERIES_TAG];
    let resolvedEnv = env !== undefined && env !== null ? env : null;

    const run = runContext.getStore();
    if (run) {
        const hasMonitor = resolvedMonitor !== undefined && resolvedMonitor !== null;
        // The run's series belongs to the run's monitor, so a capture for another monitor does not get it.
        if (!hasMonitor || _safeStr(resolvedMonitor) === _safeStr(run.monitor)) {
            resolvedMonitor = run.monitor;
            if (resolvedSeries === undefined || resolvedSeries === null) {
                resolvedSeries = run.series;
            }
        }
        if (resolvedEnv === null && run.env) {
            resolvedEnv = run.env;
        }
    }
    if (resolvedEnv === null) {
        resolvedEnv = client._api && client._api.env;
    }

    const boundEntries = [];
    if (resolvedMonitor !== undefined && resolvedMonitor !== null) {
        boundEntries.push([MONITOR_TAG, resolvedMonitor]);
    }
    if (resolvedSeries !== undefined && resolvedSeries !== null) {
        boundEntries.push([SERIES_TAG, resolvedSeries]);
    }

    const eventTags = {};
    let tagCount = 0;
    for (const [rawKey, rawVal] of boundEntries.concat(Object.entries(userTags))) {
        const key = _truncate(_safeStr(rawKey), MAX_TAG_KEY_LENGTH);
        if (Object.prototype.hasOwnProperty.call(eventTags, key) || tagCount >= MAX_TAGS) {
            continue;
        }
        eventTags[key] = _truncate(_safeStr(rawVal), MAX_TAG_VALUE_LENGTH);
        tagCount += 1;
    }

    const event = {
        event_id: crypto.randomBytes(16).toString('hex'),
        timestamp: ingest.formatTimestamp(),
        platform: 'node',
        level: _normalizeLevel(level, fallbackLevel),
        server_name: _hostname(),
        tags: eventTags,
        extra: (extra && typeof extra === 'object' && !Array.isArray(extra)) ? Object.assign({}, extra) : {},
        sdk: ingest.sdkInfo(),
    };

    if (fingerprint !== undefined && fingerprint !== null) {
        if (typeof fingerprint === 'string') {
            event.fingerprint = [_truncate(fingerprint, MAX_FINGERPRINT_PART_LENGTH)];
        } else if (Array.isArray(fingerprint)) {
            event.fingerprint = fingerprint
                .slice(0, MAX_FINGERPRINT_PARTS)
                .map((part) => _truncate(_safeStr(part), MAX_FINGERPRINT_PART_LENGTH));
        }
    }
    if (client._release) {
        event.release = _truncate(_safeStr(client._release), MAX_RELEASE_LENGTH);
    }
    if (resolvedEnv) {
        event.environment = _truncate(_safeStr(resolvedEnv), MAX_ENVIRONMENT_LENGTH);
    }
    return event;
}

function _markSent(error) {
    try {
        Object.defineProperty(error, SENT_MARK, { value: true, enumerable: false, configurable: true });
    } catch (_) {
        // frozen objects cannot be marked
    }
}

function wasSent(error) {
    try {
        return Boolean(error) && typeof error === 'object' && error[SENT_MARK] === true;
    } catch (_) {
        return false;
    }
}

function captureException(client, error, options = {}) {
    try {
        const opts = options || {};
        const mechanism = opts.mechanism || 'generic';
        const handled = opts.handled !== undefined ? Boolean(opts.handled) : true;
        const event = _baseEvent(client, {
            level: opts.level,
            fallbackLevel: 'error',
            monitor: opts.monitor,
            series: opts.series,
            tags: opts.tags,
            extra: opts.extra,
            fingerprint: opts.fingerprint,
            env: opts.env,
        });
        event.exception = {
            values: _isCapturableError(error)
                ? _exceptionValues(error, mechanism, handled)
                : [_syntheticValue(error, mechanism, handled)],
        };
        if (!client._transport.submitEvent(event)) {
            return null;
        }
        _markSent(error);
        return event.event_id;
    } catch (err) {
        console.warn('Cronitor could not capture an exception:', err);
        return null;
    }
}

function captureMessage(client, message, options = {}) {
    try {
        if (message === undefined || message === null) {
            return null;
        }
        const opts = options || {};
        const event = _baseEvent(client, {
            level: opts.level,
            fallbackLevel: 'info',
            monitor: opts.monitor,
            series: opts.series,
            tags: opts.tags,
            extra: opts.extra,
            fingerprint: opts.fingerprint,
            env: opts.env,
        });
        event.message = {
            formatted: _truncate(_safeStr(message), MAX_MESSAGE_LENGTH),
        };
        return client._transport.submitEvent(event) ? event.event_id : null;
    } catch (err) {
        console.warn('Cronitor could not capture a message:', err);
        return null;
    }
}

module.exports = {
    MONITOR_TAG,
    SERIES_TAG,
    EVENT_LEVELS,
    parseStack,
    runContext,
    wasSent,
    captureException,
    captureMessage,
};
