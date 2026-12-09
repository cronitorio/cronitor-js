let AsyncLocalStorage = null;
try {
    ({ AsyncLocalStorage } = require('async_hooks'));
} catch (_) {
    AsyncLocalStorage = null;
}
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath } = require('url');
const ingest = require('./ingest');
const scope = require('./scope');
const context = require('./context');
const { sdkConsole } = require('./breadcrumbs');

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
const SNIP_THRESHOLD = 150;
const SNIP_WINDOW = 140;
const CONTEXT_LINES = 5;
const MAX_CONTEXT_CACHE = 10;
const MAX_FAILED_CACHE = 50;
const MAX_CONTEXT_FILE_BYTES = 1024 * 1024;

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
const runContext = AsyncLocalStorage ? new AsyncLocalStorage() : {
    getStore: () => undefined,
    run: (_store, fn) => fn(),
};

// A bundler puts every module in one file and defines no __dirname.
const LIB_DIR = typeof __dirname === 'string' ? __dirname : null;

const NODE_MODULES_RE = /(^|[\\/])node_modules([\\/]|$)/;
const STACK_PAREN_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+):(\d+)\)\s*$/;
const STACK_PAREN_LINE_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\((.+):(\d+)\)\s*$/;
const STACK_NATIVE_RE = /^\s*at\s+(?:async\s+)?(.+?)\s+\(([^():]+)\)\s*$/;
const STACK_BARE_RE = /^\s*at\s+(?:async\s+)?(.+):(\d+):(\d+)\s*$/;

const fileContentCache = new Map();
const failedFileCache = new Map();
const inFlightFileReads = new Map();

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

function _isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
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

function _isSdkFrame(absPath) {
    if (!LIB_DIR || !absPath) {
        return false;
    }
    try {
        const rel = path.relative(LIB_DIR, absPath);
        return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
    } catch (_) {
        return false;
    }
}

function _isInApp(filePath) {
    if (!filePath || filePath === 'native' || filePath.startsWith('node:') || filePath.startsWith('internal/') || filePath.startsWith('<')) {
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

function _normalizePosixPath(filePath) {
    return filePath.replace(/^[A-Za-z]:/, '').replace(/\\/g, '/');
}

function _defaultAppBasePath() {
    try {
        if (typeof process !== 'undefined' && process && Array.isArray(process.argv) && process.argv[1]) {
            return path.dirname(process.argv[1]);
        }
    } catch (_) {
        // fall through to cwd
    }
    try {
        return process.cwd();
    } catch (_) {
        return '';
    }
}

function deriveModule(absPath, basePath) {
    if (!absPath || typeof absPath !== 'string') {
        return undefined;
    }
    const normalized = _normalizePosixPath(absPath);
    const parsed = path.posix.parse(normalized);
    let dir = parsed.dir || '.';
    let file = parsed.base;
    if (parsed.ext === '.js' || parsed.ext === '.mjs' || parsed.ext === '.cjs') {
        file = file.slice(0, -parsed.ext.length);
    }
    let decodedFile = file;
    try {
        decodedFile = decodeURIComponent(file);
    } catch (_) {
        decodedFile = file;
    }

    const nmIdx = dir.lastIndexOf('/node_modules');
    if (nmIdx > -1 && (nmIdx + 13 === dir.length || dir[nmIdx + 13] === '/')) {
        const after = dir.slice(nmIdx + 14).replace(/\//g, '.');
        return after ? `${after}:${decodedFile}` : decodedFile;
    }

    const rawBase = basePath !== undefined ? basePath : _defaultAppBasePath();
    if (rawBase) {
        const normBase = _normalizePosixPath(rawBase);
        const cleanBase = normBase.length > 1 ? normBase.replace(/\/+$/, '') : normBase;
        if (dir === cleanBase) {
            return decodedFile;
        }
        const prefix = cleanBase === '/' ? '/' : `${cleanBase}/`;
        if (dir.startsWith(prefix)) {
            const relDir = dir.slice(prefix.length).replace(/\//g, '.');
            return relDir ? `${relDir}:${decodedFile}` : decodedFile;
        }
    }

    return decodedFile;
}

function _normalizeFunctionName(rawFn) {
    if (!rawFn || typeof rawFn !== 'string') {
        return '?';
    }
    const replaced = rawFn.replace(/<anonymous>/g, '?').trim();
    return replaced || '?';
}

function snipLine(line, colno = 0) {
    if (typeof line !== 'string') {
        return line;
    }
    const length = line.length;
    if (length <= SNIP_THRESHOLD) {
        return line;
    }
    let col = Number.isFinite(colno) && colno > 0 ? colno : 0;
    if (col > length) {
        col = length;
    }
    let start = Math.max(col - 60, 0);
    if (start < 5) {
        start = 0;
    }
    let end = Math.min(start + SNIP_WINDOW, length);
    if (end > length - 5) {
        end = length;
    }
    if (end === length) {
        start = Math.max(end - SNIP_WINDOW, 0);
    }
    let snipped = line.slice(start, end);
    if (start > 0) {
        snipped = `{snip} ${snipped}`;
    }
    if (end < length) {
        snipped = `${snipped} {snip}`;
    }
    return _truncate(snipped, MAX_LINE_LENGTH);
}

function _lruGet(cache, key) {
    if (!cache.has(key)) {
        return undefined;
    }
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
}

function _lruSet(cache, key, value, maxSize) {
    if (cache.has(key)) {
        cache.delete(key);
    }
    cache.set(key, value);
    if (cache.size > maxSize) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
    }
}

function _shouldSkipContextFile(filePath) {
    if (!filePath || typeof filePath !== 'string') {
        return true;
    }
    return filePath.startsWith('node:')
        || filePath.startsWith('internal/')
        || filePath.startsWith('<')
        || filePath.startsWith('data:');
}

async function _readFileLines(filePath) {
    if (_shouldSkipContextFile(filePath)) {
        return null;
    }
    const cached = _lruGet(fileContentCache, filePath);
    if (cached !== undefined) {
        return cached;
    }
    if (_lruGet(failedFileCache, filePath)) {
        return null;
    }
    if (!fs || !fs.promises || typeof fs.promises.stat !== 'function' || typeof fs.promises.readFile !== 'function') {
        return null;
    }
    if (inFlightFileReads.has(filePath)) {
        return inFlightFileReads.get(filePath);
    }

    const promise = (async () => {
        try {
            const stat = await fs.promises.stat(filePath);
            if (!stat || !stat.isFile() || stat.size > MAX_CONTEXT_FILE_BYTES) {
                _lruSet(failedFileCache, filePath, true, MAX_FAILED_CACHE);
                return null;
            }
            const content = await fs.promises.readFile(filePath, 'utf8');
            const lines = content.split(/\r?\n/);
            _lruSet(fileContentCache, filePath, lines, MAX_CONTEXT_CACHE);
            return lines;
        } catch (_) {
            _lruSet(failedFileCache, filePath, true, MAX_FAILED_CACHE);
            return null;
        } finally {
            inFlightFileReads.delete(filePath);
        }
    })();

    inFlightFileReads.set(filePath, promise);
    return promise;
}

async function enrichEventContextLines(event) {
    if (!event || !event.exception || !Array.isArray(event.exception.values)) {
        return event;
    }
    const framesByFile = new Map();
    for (const ex of event.exception.values) {
        const frames = ex && ex.stacktrace && Array.isArray(ex.stacktrace.frames) ? ex.stacktrace.frames : null;
        if (!frames) {
            continue;
        }
        for (const frame of frames) {
            if (!frame || frame.context_line !== undefined) {
                continue;
            }
            const filePath = frame.abs_path;
            if (!Number.isFinite(frame.lineno) || frame.lineno < 1 || _shouldSkipContextFile(filePath)) {
                continue;
            }
            if (!framesByFile.has(filePath)) {
                framesByFile.set(filePath, []);
            }
            framesByFile.get(filePath).push(frame);
        }
    }

    if (framesByFile.size === 0) {
        return event;
    }

    const entries = Array.from(framesByFile.entries());
    await Promise.all(entries.map(async ([filePath, frames]) => {
        const lines = await _readFileLines(filePath);
        if (!lines) {
            return;
        }
        for (const frame of frames) {
            if (frame.lineno > lines.length) {
                continue;
            }
            const index = frame.lineno - 1;
            const start = Math.max(0, index - CONTEXT_LINES);
            const end = Math.min(lines.length, index + CONTEXT_LINES + 1);
            frame.pre_context = lines.slice(start, index).map((line) => snipLine(line, 0));
            frame.context_line = snipLine(lines[index], frame.colno || 0);
            frame.post_context = lines.slice(index + 1, end).map((line) => snipLine(line, 0));
        }
    }));

    return event;
}

function resetContextCache() {
    fileContentCache.clear();
    failedFileCache.clear();
    inFlightFileReads.clear();
}

function parseStack(stack) {
    if (!stack || typeof stack !== 'string') {
        return [];
    }
    const basePath = _defaultAppBasePath();
    const parsed = [];
    for (const line of stack.split('\n')) {
        let fn = null;
        let rawFile = null;
        let lineno = null;
        let colno = null;
        let isNativeFrame = false;

        let match = STACK_PAREN_RE.exec(line);
        if (match) {
            fn = match[1];
            rawFile = match[2];
            lineno = parseInt(match[3], 10);
            colno = parseInt(match[4], 10);
        } else if ((match = STACK_PAREN_LINE_RE.exec(line))) {
            fn = match[1];
            rawFile = match[2];
            lineno = parseInt(match[3], 10);
        } else if ((match = STACK_NATIVE_RE.exec(line))) {
            fn = match[1];
            rawFile = match[2].trim();
            isNativeFrame = true;
        } else if ((match = STACK_BARE_RE.exec(line))) {
            rawFile = match[1];
            lineno = parseInt(match[2], 10);
            colno = parseInt(match[3], 10);
        }

        if (!rawFile) {
            continue;
        }

        if (isNativeFrame) {
            parsed.push({
                filename: rawFile,
                abs_path: rawFile,
                module: deriveModule(rawFile, basePath),
                function: _normalizeFunctionName(fn),
                in_app: false,
            });
            continue;
        }

        if (!Number.isFinite(lineno)) {
            continue;
        }

        const absPath = _normalizeFilePath(rawFile);
        if (_isSdkFrame(absPath)) {
            continue;
        }
        const frame = {
            filename: _displayFilename(absPath),
            abs_path: absPath,
            module: deriveModule(absPath, basePath),
            function: _normalizeFunctionName(fn),
            lineno,
            in_app: _isInApp(absPath),
        };
        if (Number.isFinite(colno)) {
            frame.colno = colno;
        }
        parsed.push(frame);
    }

    parsed.reverse();
    if (parsed.length > MAX_FRAMES) {
        const half = Math.floor(MAX_FRAMES / 2);
        return parsed.slice(0, half).concat(parsed.slice(-half));
    }
    return parsed;
}

function _hasDefinedKeys(obj) {
    if (!_isPlainObject(obj)) {
        return false;
    }
    for (const key of Object.keys(obj)) {
        if (obj[key] !== undefined) {
            return true;
        }
    }
    return false;
}

function _stripEmptyContainers(event) {
    if (!_isPlainObject(event)) {
        return event;
    }
    for (const key of ['tags', 'extra', 'contexts', 'user']) {
        if (Object.prototype.hasOwnProperty.call(event, key) && !_hasDefinedKeys(event[key])) {
            delete event[key];
        }
    }
    if (Object.prototype.hasOwnProperty.call(event, 'breadcrumbs')) {
        const bc = event.breadcrumbs;
        if (!bc || (Array.isArray(bc) && bc.length === 0) || (_isPlainObject(bc) && !_hasDefinedKeys(bc))) {
            delete event.breadcrumbs;
        }
    }
    return event;
}

function _makeExceptionValue(err, mechanismObj) {
    const typeName = (err.name && _safeStr(err.name))
        || (err.constructor && err.constructor.name)
        || 'Error';
    return {
        type: _truncate(typeName, MAX_TYPE_LENGTH),
        value: _truncate(_safeStr(err.message || ''), MAX_VALUE_LENGTH),
        mechanism: mechanismObj,
        stacktrace: { frames: parseStack(err.stack) },
    };
}

function _exceptionValues(err, mechanism, handled) {
    const rootValue = _makeExceptionValue(err, { type: mechanism, handled });
    const values = [rootValue];
    const seen = new Set([err]);

    function walk(parentErr, parentValue, parentId) {
        if (values.length >= MAX_CHAINED_EXCEPTIONS) {
            return;
        }
        const attach = (childErr, source, isGroupMember) => {
            if (values.length >= MAX_CHAINED_EXCEPTIONS || !_isCapturableError(childErr) || seen.has(childErr)) {
                return;
            }
            seen.add(childErr);
            parentValue.mechanism.exception_id = parentId;
            if (isGroupMember) {
                parentValue.mechanism.is_exception_group = true;
            }
            const childId = values.length;
            const childValue = _makeExceptionValue(childErr, {
                type: 'chained',
                handled,
                source,
                exception_id: childId,
                parent_id: parentId,
            });
            values.unshift(childValue);
            walk(childErr, childValue, childId);
        };

        let cause;
        try {
            cause = parentErr.cause;
        } catch (_) {
            cause = undefined;
        }
        if (cause !== undefined) {
            attach(cause, 'cause', false);
        }

        let errors;
        try {
            errors = parentErr.errors;
        } catch (_) {
            errors = undefined;
        }
        if (Array.isArray(errors)) {
            for (let i = 0; i < errors.length; i += 1) {
                if (values.length >= MAX_CHAINED_EXCEPTIONS) {
                    break;
                }
                attach(errors[i], `errors[${i}]`, true);
            }
        }
    }

    walk(err, rootValue, 0);
    return values;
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

function _mergeContexts(baseContexts, scopeContexts, callContexts) {
    const merged = {};
    for (const [key, value] of Object.entries(baseContexts || {})) {
        if (_isPlainObject(value)) {
            merged[key] = Object.assign({}, value);
        }
    }
    for (const [key, value] of Object.entries(scopeContexts || {})) {
        if (value === null) {
            delete merged[key];
        } else if (_isPlainObject(value)) {
            merged[key] = _isPlainObject(merged[key])
                ? Object.assign({}, merged[key], value)
                : Object.assign({}, value);
        }
    }
    if (_isPlainObject(callContexts)) {
        for (const [key, value] of Object.entries(callContexts)) {
            if (value === null) {
                delete merged[key];
            } else if (_isPlainObject(value)) {
                merged[key] = _isPlainObject(merged[key])
                    ? Object.assign({}, merged[key], value)
                    : Object.assign({}, value);
            }
        }
    }
    return merged;
}

function _collectBreadcrumbs(client, activeScope) {
    const max = typeof client._maxBreadcrumbs === 'number'
        ? client._maxBreadcrumbs
        : scope.DEFAULT_MAX_BREADCRUMBS;
    if (max <= 0 || !activeScope.breadcrumbs.length) {
        return [];
    }
    const bcConfig = client._breadcrumbs || { console: true, http: true };
    const filtered = [];
    for (const crumb of activeScope.breadcrumbs) {
        const autoSource = crumb[scope.AUTO_BREADCRUMB_SOURCE];
        if (autoSource === 'console' && !bcConfig.console) {
            continue;
        }
        if (autoSource === 'http' && !bcConfig.http) {
            continue;
        }
        filtered.push(Object.assign({}, crumb));
    }
    return filtered.length > max ? filtered.slice(filtered.length - max) : filtered;
}

function _baseEvent(client, { level, fallbackLevel, monitor, series, tags, extra, fingerprint, env, user, contexts }) {
    const activeScope = scope.getActiveScope();
    const scopeTags = _isPlainObject(activeScope.tags) ? activeScope.tags : {};
    const callTags = _isPlainObject(tags) ? tags : {};
    const userTags = Object.assign({}, scopeTags, callTags);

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

    const mergedExtra = Object.assign(
        {},
        _isPlainObject(activeScope.extra) ? activeScope.extra : {},
        _isPlainObject(extra) ? extra : {},
    );

    const event = {
        event_id: crypto.randomBytes(16).toString('hex'),
        timestamp: ingest.formatTimestamp(),
        platform: 'node',
        level: _normalizeLevel(level, fallbackLevel),
        server_name: _hostname(),
        sdk: ingest.sdkInfo(),
    };

    if (tagCount > 0) {
        event.tags = eventTags;
    }

    if (_hasDefinedKeys(mergedExtra)) {
        event.extra = mergedExtra;
    }

    const mergedContexts = _mergeContexts(context.getDefaultContexts(), activeScope.contexts, contexts);
    if (Object.keys(mergedContexts).length > 0) {
        event.contexts = mergedContexts;
    }

    const resolvedUser = user !== undefined
        ? (_isPlainObject(user) ? user : null)
        : (_isPlainObject(activeScope.user) ? activeScope.user : null);
    if (_hasDefinedKeys(resolvedUser)) {
        event.user = Object.assign({}, resolvedUser);
    }

    const breadcrumbs = _collectBreadcrumbs(client, activeScope);
    if (breadcrumbs.length > 0) {
        event.breadcrumbs = breadcrumbs;
    }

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

function _matchesPattern(candidate, pattern) {
    if (typeof candidate !== 'string') {
        return false;
    }
    if (typeof pattern === 'string') {
        return candidate.includes(pattern);
    }
    if (pattern instanceof RegExp) {
        if (pattern.global || pattern.sticky) {
            pattern.lastIndex = 0;
        }
        return pattern.test(candidate);
    }
    return false;
}

function _shouldIgnoreEvent(event, patterns) {
    if (!Array.isArray(patterns) || patterns.length === 0) {
        return false;
    }
    const candidates = [];
    if (event.message && typeof event.message.formatted === 'string') {
        candidates.push(event.message.formatted);
    }
    if (event.exception && Array.isArray(event.exception.values)) {
        for (const ex of event.exception.values) {
            if (!ex) continue;
            if (typeof ex.value === 'string' && ex.value) {
                candidates.push(ex.value);
            }
            if (typeof ex.type === 'string' && ex.type) {
                candidates.push(ex.value ? `${ex.type}: ${ex.value}` : ex.type);
            }
        }
    }
    for (const candidate of candidates) {
        for (const pattern of patterns) {
            if (_matchesPattern(candidate, pattern)) {
                return true;
            }
        }
    }
    return false;
}

function _dedupeSignature(event) {
    if (!event || typeof event !== 'object') {
        return null;
    }
    const fp = Array.isArray(event.fingerprint) && event.fingerprint.length > 0
        ? event.fingerprint
        : null;

    if (event.message && typeof event.message.formatted === 'string') {
        return JSON.stringify(['m', event.message.formatted, fp]);
    }
    if (event.exception && Array.isArray(event.exception.values) && event.exception.values.length > 0) {
        const last = event.exception.values[event.exception.values.length - 1];
        if (!last) {
            return null;
        }
        const rawFrames = last.stacktrace && Array.isArray(last.stacktrace.frames)
            ? last.stacktrace.frames
            : [];
        const inAppFrames = rawFrames
            .filter((frame) => frame && frame.in_app)
            .map((frame) => [
                frame.module || frame.filename || '',
                frame.function || '',
                frame.lineno !== undefined ? frame.lineno : null,
                frame.colno !== undefined ? frame.colno : null,
            ]);
        return JSON.stringify(['e', last.type || '', last.value || '', inAppFrames, fp]);
    }
    return null;
}

function _runOrdered(client, fn) {
    const prev = client._prepareChain || Promise.resolve();
    const next = prev.then(fn, fn);
    client._prepareChain = next.catch(() => undefined);
    return next;
}

function _makePrepare(client, hint) {
    const dedupeEnabled = client._dedupe !== false;
    return async (event) => {
        await enrichEventContextLines(event);
        return _runOrdered(client, async () => {
            if (dedupeEnabled) {
                const sig = _dedupeSignature(event);
                if (sig && sig === client._lastSentSignature) {
                    return null;
                }
            }
            let finalEvent = event;
            if (typeof client._beforeSend === 'function') {
                try {
                    const result = await client._beforeSend(event, hint);
                    if (result === null) {
                        return null;
                    }
                    if (_isPlainObject(result)) {
                        finalEvent = result;
                    }
                } catch (err) {
                    if (!client._reportedBeforeSendError) {
                        client._reportedBeforeSendError = true;
                        sdkConsole.warn('Cronitor beforeSend threw an error:', err);
                    }
                    finalEvent = event;
                }
            }
            _stripEmptyContainers(finalEvent);
            if (dedupeEnabled) {
                const finalSig = _dedupeSignature(finalEvent);
                if (finalSig && finalSig === client._lastSentSignature) {
                    return null;
                }
                if (finalSig) {
                    client._lastSentSignature = finalSig;
                }
            }
            return finalEvent;
        });
    };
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
            user: opts.user,
            contexts: opts.contexts,
        });
        event.exception = {
            values: _isCapturableError(error)
                ? _exceptionValues(error, mechanism, handled)
                : [_syntheticValue(error, mechanism, handled)],
        };
        if (_shouldIgnoreEvent(event, client._ignoreErrors)) {
            return null;
        }
        const hint = { originalException: error, event_id: event.event_id };
        if (!client._transport.submitEvent(event, _makePrepare(client, hint))) {
            return null;
        }
        _markSent(error);
        return event.event_id;
    } catch (err) {
        sdkConsole.warn('Cronitor could not capture an exception:', err);
        return null;
    }
}

function captureMessage(client, message, options = {}) {
    try {
        if (message === undefined || message === null) {
            return null;
        }
        const opts = options || {};
        const formatted = _truncate(_safeStr(message), MAX_MESSAGE_LENGTH);
        const event = _baseEvent(client, {
            level: opts.level,
            fallbackLevel: 'info',
            monitor: opts.monitor,
            series: opts.series,
            tags: opts.tags,
            extra: opts.extra,
            fingerprint: opts.fingerprint,
            env: opts.env,
            user: opts.user,
            contexts: opts.contexts,
        });
        event.message = {
            formatted,
        };
        if (client._attachStacktrace !== false) {
            const synthetic = new Error(formatted);
            const frames = parseStack(synthetic.stack);
            if (frames.length > 0) {
                event.exception = {
                    values: [{
                        value: formatted,
                        mechanism: { type: 'generic', handled: true, synthetic: true },
                        stacktrace: { frames },
                    }],
                };
            }
        }
        if (_shouldIgnoreEvent(event, client._ignoreErrors)) {
            return null;
        }
        const hint = { originalException: undefined, event_id: event.event_id };
        return client._transport.submitEvent(event, _makePrepare(client, hint)) ? event.event_id : null;
    } catch (err) {
        sdkConsole.warn('Cronitor could not capture a message:', err);
        return null;
    }
}

module.exports = {
    MONITOR_TAG,
    SERIES_TAG,
    EVENT_LEVELS,
    parseStack,
    deriveModule,
    snipLine,
    enrichEventContextLines,
    resetContextCache,
    runContext,
    runWithScope: scope.runWithScope,
    getActiveScope: scope.getActiveScope,
    resetDefaultScope: scope.resetDefaultScope,
    wasSent,
    captureException,
    captureMessage,
};
