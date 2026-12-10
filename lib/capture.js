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
let readline = null;
try {
    readline = require('readline');
} catch (_) {
    readline = null;
}
const { fileURLToPath } = require('url');
const ingest = require('./ingest');
const scope = require('./scope');
const context = require('./context');
const { sdkConsole, withoutPersonalData } = require('./breadcrumbs');
const { scrubText } = require('./scrub');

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
const MAX_CHAINED_EXCEPTIONS = 6;
const MAX_FRAMES = 50;
const MAX_LINE_LENGTH = 1000;
const MAX_CACHED_LINE_LENGTH = 2000;
const MAX_SYNTHETIC_KEYS = 40;
const SNIP_THRESHOLD = 150;
const SNIP_WINDOW = 140;
const CONTEXT_LINES = 5;
const MAX_CONTEXT_LINENO = 10000;
const MAX_CONTEXT_COLNO = 1000;
const MAX_CONTEXT_CACHE = 10;
const MAX_FAILED_CACHE = 50;
const MAX_CONTEXT_FILE_BYTES = 10 * 1024 * 1024;
const SOURCE_FILE_EXTENSION_RE = /\.(?:[cm]?[jt]sx?|vue|svelte|astro|mdx)$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9.+\-]*:\/\//;
const WINDOWS_ABS_RE = /^[A-Za-z]:/;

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
const SENT_PRIMITIVE_TTL_MS = 2000;
const MAX_SENT_PRIMITIVES = 64;
const sentObjects = new WeakSet();
const sentPrimitives = [];

// Holds { monitor, series, env } while a function wrapped by cronitor.wrap() is running.
const runContext = AsyncLocalStorage ? new AsyncLocalStorage() : {
    getStore: () => undefined,
    run: (_store, fn) => fn(),
};

// A bundler puts every module in one file and defines no __dirname.
const LIB_DIR = typeof __dirname === 'string' ? __dirname : null;

const NODE_MODULES_RE = /(^|[\\/])node_modules([\\/]|$)/;
// A longer line of a stack is not read. V8 prints one frame per line; the message, which holds
// text from outside the program, can have lines of any length.
const MAX_STACK_LINE_LENGTH = 1024;
const WHITESPACE_RE = /\s/;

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
    if (!err || typeof err !== 'object') {
        return false;
    }
    try {
        const tag = Object.prototype.toString.call(err);
        return tag === '[object Error]' || tag === '[object Exception]' || tag === '[object DOMException]';
    } catch (_) {
        return false;
    }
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

function _isAlsRunFrame(frame) {
    if (!frame || (frame.function !== 'AsyncLocalStorage.run' && frame.function !== 'run')) {
        return false;
    }
    const p = frame.abs_path;
    return typeof p === 'string' && (
        p === 'node:async_hooks'
        || p === 'async_hooks.js'
        || p.startsWith('node:internal/async_local_storage/')
        || p.startsWith('internal/async_local_storage/')
        || p.includes('async_context_frame')
    );
}

function _isInApp(filePath) {
    if (!filePath || filePath === 'native' || filePath.startsWith('node:') || filePath.startsWith('internal/') || filePath.startsWith('<')) {
        return false;
    }
    const isLocalOrUrl = filePath.startsWith('/')
        || WINDOWS_ABS_RE.test(filePath)
        || filePath.startsWith('.')
        || URL_SCHEME_RE.test(filePath);
    if (!isLocalOrUrl) {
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
    const trimmed = rawFn.trim();
    if (!trimmed || trimmed === '<anonymous>') {
        return '?';
    }
    const lastDot = trimmed.lastIndexOf('.');
    if (lastDot > 0 && trimmed.slice(lastDot + 1) === '<anonymous>') {
        return `${trimmed.slice(0, lastDot)}.?`;
    }
    return trimmed;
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

function _stripQueryAndHash(filePath) {
    const q = filePath.indexOf('?');
    const h = filePath.indexOf('#');
    let end = filePath.length;
    if (q !== -1 && q < end) end = q;
    if (h !== -1 && h < end) end = h;
    return filePath.slice(0, end);
}

function _shouldSkipContextFile(filePath) {
    if (!filePath || typeof filePath !== 'string') {
        return true;
    }
    if (
        filePath.startsWith('node:')
        || filePath.startsWith('internal/')
        || filePath.startsWith('<')
        || filePath.startsWith('data:')
    ) {
        return true;
    }
    const lower = _stripQueryAndHash(filePath).toLowerCase();
    if (/(?:^|[\\/])\.[^\\/]*$/.test(lower)) {
        return true;
    }
    if (lower.endsWith('.min.js') || lower.endsWith('.min.cjs') || lower.endsWith('.min.mjs')) {
        return true;
    }
    return !SOURCE_FILE_EXTENSION_RE.test(lower);
}

function _fsCall(method, filePath) {
    return new Promise((resolve) => {
        try {
            fs[method](filePath, (err, result) => resolve(err ? null : result));
        } catch (_) {
            resolve(null);
        }
    });
}

// A stack is text, and it can come from somewhere else: an error that was sent over the network and
// rebuilt here names the files of another machine, or any file its sender likes. So a file is read
// only when the stack gives its absolute path, when it is a regular file (a pipe or a device would
// never end), when it is not larger than a source file can be, and when the file that a symbolic
// link leads to has the name of a source file too.
async function _isReadableSourceFile(filePath) {
    if (!path.isAbsolute(filePath) || !fs || typeof fs.stat !== 'function' || typeof fs.realpath !== 'function') {
        return false;
    }
    const stats = await _fsCall('stat', filePath);
    if (!stats || !stats.isFile() || stats.size > MAX_CONTEXT_FILE_BYTES) {
        return false;
    }
    const realPath = await _fsCall('realpath', filePath);
    return typeof realPath === 'string' && (realPath === filePath || !_shouldSkipContextFile(realPath));
}

function _shouldSkipContextFrame(frame) {
    if (!frame || frame.context_line !== undefined) {
        return true;
    }
    if (!Number.isFinite(frame.lineno) || frame.lineno < 1 || frame.lineno > MAX_CONTEXT_LINENO) {
        return true;
    }
    if (Number.isFinite(frame.colno) && frame.colno > MAX_CONTEXT_COLNO) {
        return true;
    }
    return _shouldSkipContextFile(frame.abs_path);
}

function _mergeLineRanges(lineNumbers, radius) {
    const sorted = Array.from(new Set(lineNumbers)).sort((a, b) => a - b);
    const ranges = [];
    for (const lineno of sorted) {
        const start = Math.max(1, lineno - radius);
        const end = lineno + radius;
        if (ranges.length > 0 && start <= ranges[ranges.length - 1][1] + 1) {
            if (end > ranges[ranges.length - 1][1]) {
                ranges[ranges.length - 1][1] = end;
            }
        } else {
            ranges.push([start, end]);
        }
    }
    return ranges;
}

function _rangesCached(cached, ranges) {
    if (!cached) {
        return false;
    }
    for (const [start, end] of ranges) {
        const limit = cached.eof && end > cached.maxLine ? cached.maxLine : end;
        for (let lineNo = start; lineNo <= limit; lineNo += 1) {
            if (!(lineNo in cached.lines)) {
                return false;
            }
        }
    }
    return true;
}

function _streamFileRanges(filePath, ranges, entry) {
    return new Promise((resolve) => {
        if (!fs || typeof fs.createReadStream !== 'function' || !readline || typeof readline.createInterface !== 'function') {
            resolve();
            return;
        }
        let settled = false;
        let stream;
        let rl;

        function finish() {
            if (settled) {
                return;
            }
            settled = true;
            if (rl) {
                try {
                    rl.close();
                    rl.removeAllListeners();
                } catch (_) {
                    // ignore
                }
            }
            if (stream) {
                try {
                    stream.destroy();
                } catch (_) {
                    // ignore
                }
            }
            resolve();
        }

        function onError() {
            _lruSet(failedFileCache, filePath, true, MAX_FAILED_CACHE);
            finish();
        }

        try {
            stream = fs.createReadStream(filePath, { encoding: 'utf8' });
            rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
        } catch (_) {
            onError();
            return;
        }

        let lineNumber = 0;
        let rangeIndex = 0;
        let rangeStart = ranges[0][0];
        let rangeEnd = ranges[0][1];
        let stoppedEarly = false;

        stream.on('error', onError);
        rl.on('error', onError);
        rl.on('close', () => {
            if (!stoppedEarly) {
                entry.eof = true;
                entry.maxLine = lineNumber;
            }
            finish();
        });
        rl.on('line', (line) => {
            lineNumber += 1;
            if (lineNumber < rangeStart) {
                return;
            }
            if (!(lineNumber in entry.lines)) {
                entry.lines[lineNumber] = line.length <= MAX_CACHED_LINE_LENGTH
                    ? line
                    : line.slice(0, MAX_CACHED_LINE_LENGTH);
            }
            if (lineNumber >= rangeEnd) {
                if (rangeIndex === ranges.length - 1) {
                    stoppedEarly = true;
                    finish();
                    return;
                }
                rangeIndex += 1;
                rangeStart = ranges[rangeIndex][0];
                rangeEnd = ranges[rangeIndex][1];
            }
        });
    });
}

async function _readFileLineMap(filePath, lineNumbers) {
    if (_shouldSkipContextFile(filePath) || _lruGet(failedFileCache, filePath)) {
        return null;
    }
    const ranges = _mergeLineRanges(lineNumbers, CONTEXT_LINES);
    if (ranges.length === 0) {
        return null;
    }
    const existingInFlight = inFlightFileReads.get(filePath);
    if (existingInFlight) {
        await existingInFlight;
    }
    if (_lruGet(failedFileCache, filePath)) {
        return null;
    }
    let entry = _lruGet(fileContentCache, filePath);
    if (_rangesCached(entry, ranges)) {
        return entry.lines;
    }
    if (!entry) {
        entry = { lines: Object.create(null), eof: false, maxLine: 0 };
        _lruSet(fileContentCache, filePath, entry, MAX_CONTEXT_CACHE);
    }
    const readPromise = _isReadableSourceFile(filePath).then((readable) => {
        if (!readable) {
            fileContentCache.delete(filePath);
            _lruSet(failedFileCache, filePath, true, MAX_FAILED_CACHE);
            return undefined;
        }
        return _streamFileRanges(filePath, ranges, entry);
    }).finally(() => {
        if (inFlightFileReads.get(filePath) === readPromise) {
            inFlightFileReads.delete(filePath);
        }
    });
    inFlightFileReads.set(filePath, readPromise);
    await readPromise;
    return _lruGet(failedFileCache, filePath) ? null : entry.lines;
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
            if (_shouldSkipContextFrame(frame)) {
                continue;
            }
            const filePath = frame.abs_path;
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
        const lineMap = await _readFileLineMap(filePath, frames.map((f) => f.lineno));
        if (!lineMap) {
            return;
        }
        for (const frame of frames) {
            const targetLine = lineMap[frame.lineno];
            if (targetLine === undefined) {
                continue;
            }
            const pre = [];
            for (let i = Math.max(1, frame.lineno - CONTEXT_LINES); i < frame.lineno; i += 1) {
                if (lineMap[i] !== undefined) {
                    pre.push(snipLine(lineMap[i], 0));
                }
            }
            const post = [];
            for (let i = frame.lineno + 1; i <= frame.lineno + CONTEXT_LINES; i += 1) {
                if (lineMap[i] === undefined) {
                    break;
                }
                post.push(snipLine(lineMap[i], 0));
            }
            frame.pre_context = pre;
            frame.context_line = snipLine(targetLine, frame.colno || 0);
            frame.post_context = post;
        }
    }));

    return event;
}

function resetContextCache() {
    fileContentCache.clear();
    failedFileCache.clear();
    inFlightFileReads.clear();
}

// The stack lines are read with index scans, not patterns: each character of a line is looked at
// a fixed number of times, whatever the line holds.

function _isDigit(text, index) {
    const code = text.charCodeAt(index);
    return code >= 48 && code <= 57;
}

// The index where a run of digits that ends before `end` starts; `end` itself when there is none.
function _digitsStart(text, end) {
    let start = end;
    while (start > 0 && _isDigit(text, start - 1)) {
        start -= 1;
    }
    return start;
}

// "name (location)": the name ends at the first run of whitespace that is followed by "(".
function _splitCall(body) {
    if (body.length < 4 || body[body.length - 1] !== ')') {
        return null;
    }
    for (let open = body.indexOf('(', 2); open !== -1; open = body.indexOf('(', open + 1)) {
        if (!WHITESPACE_RE.test(body[open - 1])) {
            continue;
        }
        let nameEnd = open - 1;
        while (nameEnd > 0 && WHITESPACE_RE.test(body[nameEnd - 1])) {
            nameEnd -= 1;
        }
        return { fn: body.slice(0, nameEnd), open, inner: body.slice(open + 1, -1) };
    }
    return null;
}

// "file:line:col" or, with needColumn false, "file:line". The file is not empty.
function _splitLocation(text, needColumn) {
    const lastStart = _digitsStart(text, text.length);
    if (lastStart === text.length || lastStart < 1 || text[lastStart - 1] !== ':') {
        return null;
    }
    const last = parseInt(text.slice(lastStart), 10);
    if (!needColumn) {
        return lastStart - 1 >= 1 ? { file: text.slice(0, lastStart - 1), lineno: last, colno: null } : null;
    }
    const lineStart = _digitsStart(text, lastStart - 1);
    if (lineStart === lastStart - 1 || lineStart < 2 || text[lineStart - 1] !== ':') {
        return null;
    }
    return { file: text.slice(0, lineStart - 1), lineno: parseInt(text.slice(lineStart, lastStart - 1), 10), colno: last };
}

// The four forms of a frame after "at ", tried in this order:
//   name (file:line:col)    name (file:line)    name (native or index)    file:line:col
const FRAME_FORMS = [
    (body, call) => {
        const location = call && _splitLocation(call.inner, true);
        return location ? Object.assign(location, { fn: call.fn }) : null;
    },
    (body, call) => {
        const location = call && _splitLocation(call.inner, false);
        return location ? Object.assign(location, { fn: call.fn }) : null;
    },
    (body) => {
        if (body[body.length - 1] !== ')') {
            return null;
        }
        const open = body.lastIndexOf('(');
        const inner = body.slice(open + 1, -1);
        if (open < 2 || !inner || inner.includes(')') || inner.includes(':') || !WHITESPACE_RE.test(body[open - 1])) {
            return null;
        }
        return { fn: body.slice(0, open).trimEnd(), file: inner.trim(), lineno: null, colno: null, native: true };
    },
    (body) => {
        const location = _splitLocation(body, true);
        return location ? Object.assign(location, { fn: null }) : null;
    },
];

// One line of a stack as { fn, file, lineno, colno, native }, or null when it is not a frame.
function _parseStackLine(line) {
    if (line.length > MAX_STACK_LINE_LENGTH) {
        return null;
    }
    const trimmed = line.trim();
    if (!trimmed.startsWith('at') || trimmed.length < 4 || !WHITESPACE_RE.test(trimmed[2])) {
        return null;
    }
    const full = trimmed.slice(3).trimStart();
    // "async" is a marker before the name, or the name itself when nothing else follows it.
    const bodies = full.startsWith('async') && full.length > 6 && WHITESPACE_RE.test(full[5])
        ? [full.slice(6).trimStart(), full]
        : [full];
    const calls = bodies.map(_splitCall);
    for (const form of FRAME_FORMS) {
        for (let i = 0; i < bodies.length; i += 1) {
            const frame = bodies[i] ? form(bodies[i], calls[i]) : null;
            if (frame) {
                return frame;
            }
        }
    }
    return null;
}

function parseStack(stack) {
    if (!stack || typeof stack !== 'string') {
        return [];
    }
    const basePath = _defaultAppBasePath();
    const parsed = [];
    for (const line of stack.split('\n')) {
        // Only the newest MAX_FRAMES frames are kept, and they come first.
        if (parsed.length > MAX_FRAMES) {
            break;
        }
        const match = _parseStackLine(line);
        if (!match) {
            continue;
        }
        const fn = match.fn;
        const rawFile = match.file;
        const lineno = match.lineno;
        const colno = match.colno;
        const isNativeFrame = Boolean(match.native);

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
            if (parsed.length > 0 && _isAlsRunFrame(parsed[parsed.length - 1])) {
                parsed.pop();
            }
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
        return parsed.slice(-MAX_FRAMES);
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

function _formatNonErrorObject(thrown) {
    try {
        if ('name' in thrown && typeof thrown.name === 'string') {
            let msg = `'${thrown.name}' captured as exception`;
            if ('message' in thrown && typeof thrown.message === 'string') {
                msg += ` with message '${thrown.message}'`;
            }
            return msg;
        }
        if ('message' in thrown && typeof thrown.message === 'string') {
            return thrown.message;
        }
    } catch (_) {
        // fall through to key summary
    }
    let keySummary = '[object has no keys]';
    try {
        const keys = Object.keys(thrown).sort();
        if (keys.length > 0) {
            if (keys.length > MAX_SYNTHETIC_KEYS) {
                keySummary = `${keys.slice(0, MAX_SYNTHETIC_KEYS).join(', ')}, ...`;
            } else {
                keySummary = keys.join(', ');
            }
        }
    } catch (_) {
        keySummary = '[object has no keys]';
    }
    let className;
    try {
        const proto = Object.getPrototypeOf(thrown);
        className = proto && proto.constructor && typeof proto.constructor.name === 'string'
            ? proto.constructor.name
            : undefined;
    } catch (_) {
        className = undefined;
    }
    const label = className && className !== 'Object' ? `'${className}'` : 'Object';
    return `${label} captured as exception with keys: ${keySummary}`;
}

function _syntheticValue(thrown, mechanism, handled) {
    const text = thrown !== null && typeof thrown === 'object'
        ? _formatNonErrorObject(thrown)
        : _safeStr(thrown);
    const value = _truncate(text, MAX_VALUE_LENGTH);
    const synthetic = new Error(value);
    const frames = parseStack(synthetic.stack);
    const ex = {
        type: 'Error',
        value,
        mechanism: { type: mechanism, handled, synthetic: true },
    };
    if (frames.length > 0) {
        ex.stacktrace = { frames };
    }
    return ex;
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
        filtered.push(client._sendDefaultPii === true ? Object.assign({}, crumb) : withoutPersonalData(crumb));
    }
    return filtered.length > max ? filtered.slice(filtered.length - max) : filtered;
}

function _baseEvent(client, { level, fallbackLevel, monitor, series, tags, extra, fingerprint, env, user, contexts, requestContext }) {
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

    // The request that the Express error handler got with the error comes first: the scope may have
    // let go of its request already, when the response ended before the error was passed on.
    const reqCtx = requestContext || activeScope._requestContext;
    if (reqCtx && typeof reqCtx.apply === 'function') {
        try {
            reqCtx.apply(event, reqCtx, { userExplicitlyNull: user === null });
        } catch (err) {
            sdkConsole.warn('Cronitor could not attach request data:', err);
        }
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
    if (event.exception && Array.isArray(event.exception.values) && event.exception.values.length > 0) {
        const last = event.exception.values[event.exception.values.length - 1];
        if (last && typeof last.value === 'string' && last.value) {
            candidates.push(last.value);
            if (typeof last.type === 'string' && last.type) {
                candidates.push(`${last.type}: ${last.value}`);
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

// The text of an error or a message can hold a credential: a token in a URL, a connection string,
// a header. It is scrubbed after ignoreErrors has seen the text as the program wrote it, and before
// beforeSend and the dedupe signature see the event.
function _scrubEventText(event) {
    if (event.message && typeof event.message.formatted === 'string') {
        event.message.formatted = _truncate(scrubText(event.message.formatted), MAX_MESSAGE_LENGTH);
    }
    if (event.exception && Array.isArray(event.exception.values)) {
        for (const ex of event.exception.values) {
            if (ex && typeof ex.value === 'string') {
                ex.value = _truncate(scrubText(ex.value), MAX_VALUE_LENGTH);
            }
        }
    }
}

function _eventFrameSignatures(event) {
    if (!event.exception || !Array.isArray(event.exception.values)) {
        return null;
    }
    const frames = [];
    for (const ex of event.exception.values) {
        const list = ex && ex.stacktrace && Array.isArray(ex.stacktrace.frames) ? ex.stacktrace.frames : null;
        if (!list) {
            continue;
        }
        for (const frame of list) {
            if (!frame) continue;
            frames.push([
                frame.filename || '',
                frame.lineno !== undefined ? frame.lineno : null,
                frame.colno !== undefined ? frame.colno : null,
                frame.function || '',
            ]);
        }
    }
    return frames;
}

function _dedupeSignature(event) {
    if (!event || typeof event !== 'object') {
        return null;
    }
    const fp = Array.isArray(event.fingerprint) && event.fingerprint.length > 0
        ? event.fingerprint.join('')
        : null;
    const frames = _eventFrameSignatures(event);
    // The same failure in another run of a job, or for another monitor, is not a duplicate: each
    // failed run is linked to its own event through the series.
    const tags = _isPlainObject(event.tags) ? event.tags : {};
    const run = [
        tags[MONITOR_TAG] !== undefined ? tags[MONITOR_TAG] : null,
        tags[SERIES_TAG] !== undefined ? tags[SERIES_TAG] : null,
    ];

    if (event.message && typeof event.message.formatted === 'string') {
        return JSON.stringify(['m', event.message.formatted, fp, frames, run]);
    }
    if (event.exception && Array.isArray(event.exception.values) && event.exception.values.length > 0) {
        const exceptions = event.exception.values.map((ex) => [
            ex && ex.type ? ex.type : '',
            ex && ex.value ? ex.value : '',
        ]);
        return JSON.stringify(['e', exceptions, frames, fp, run]);
    }
    return null;
}

const BEFORE_SEND_TIMED_OUT = Symbol('cronitor.beforeSendTimedOut');

// A beforeSend that never settles would keep its event, and one of the sending slots, for good.
// It gets as long as a request to the ingest host gets.
function _beforeSendTimeout(client) {
    const timeout = client._api && Number(client._api.ingestTimeout);
    return Number.isFinite(timeout) && timeout > 0 ? timeout : ingest.SEND_TIMEOUT_MS;
}

function _settleWithin(result, timeoutMs) {
    if (!result || typeof result.then !== 'function') {
        return result;
    }
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => resolve(BEFORE_SEND_TIMED_OUT), timeoutMs);
        if (timer && typeof timer.unref === 'function') {
            timer.unref();
        }
        result.then(
            (value) => { clearTimeout(timer); resolve(value); },
            (err) => { clearTimeout(timer); reject(err); },
        );
    });
}

function _makePrepare(client, hint) {
    return async (event) => {
        await enrichEventContextLines(event);
        let finalEvent = event;
        if (typeof client._beforeSend === 'function') {
            try {
                const result = await _settleWithin(client._beforeSend(event, hint), _beforeSendTimeout(client));
                if (result === BEFORE_SEND_TIMED_OUT) {
                    if (!client._reportedBeforeSendTimeout) {
                        client._reportedBeforeSendTimeout = true;
                        sdkConsole.warn(`Cronitor beforeSend did not settle within ${_beforeSendTimeout(client)} ms; dropping event.`);
                    }
                    return null;
                }
                if (result === null) {
                    return null;
                }
                if (!_isPlainObject(result)) {
                    if (!client._reportedBeforeSendError) {
                        client._reportedBeforeSendError = true;
                        sdkConsole.warn('Cronitor beforeSend must return an event object or null; dropping event.');
                    }
                    return null;
                }
                finalEvent = result;
            } catch (err) {
                if (!client._reportedBeforeSendError) {
                    client._reportedBeforeSendError = true;
                    sdkConsole.warn('Cronitor beforeSend threw an error:', err);
                }
                return null;
            }
        }
        _stripEmptyContainers(finalEvent);
        return finalEvent;
    };
}

function _isObjectLike(value) {
    return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function _scheduleMacrotask(fn) {
    try {
        if (typeof setImmediate === 'function') {
            const handle = setImmediate(fn);
            if (handle && typeof handle.unref === 'function') {
                handle.unref();
            }
            return { kind: 'immediate', handle };
        }
        if (typeof setTimeout === 'function') {
            const handle = setTimeout(fn, 0);
            if (handle && typeof handle.unref === 'function') {
                handle.unref();
            }
            return { kind: 'timeout', handle };
        }
    } catch (_) {
        return null;
    }
    return null;
}

function _clearMacrotask(scheduled) {
    if (!scheduled) {
        return;
    }
    try {
        if (scheduled.kind === 'immediate' && typeof clearImmediate === 'function') {
            clearImmediate(scheduled.handle);
        } else if (scheduled.kind === 'timeout' && typeof clearTimeout === 'function') {
            clearTimeout(scheduled.handle);
        }
    } catch (_) {
        // ignore
    }
}

function _pruneSentPrimitives(now) {
    while (sentPrimitives.length > 0 && sentPrimitives[0].expiresAt <= now) {
        const expired = sentPrimitives.shift();
        _clearMacrotask(expired.timer);
        expired.timer = null;
    }
}

function markSent(error) {
    if (_isObjectLike(error)) {
        try {
            sentObjects.add(error);
        } catch (_) {
            // ignore
        }
        try {
            Object.defineProperty(error, SENT_MARK, { value: true, enumerable: false, configurable: true });
        } catch (_) {
            // frozen objects cannot be marked
        }
    }
}

function markSentPrimitive(value, ttlMs = SENT_PRIMITIVE_TTL_MS) {
    if (_isObjectLike(value)) {
        return;
    }
    const now = Date.now();
    _pruneSentPrimitives(now);
    const entry = { value, expiresAt: now + ttlMs, timer: null };
    entry.timer = _scheduleMacrotask(() => {
        entry.timer = null;
        const idx = sentPrimitives.indexOf(entry);
        if (idx !== -1) {
            sentPrimitives.splice(idx, 1);
        }
    });
    sentPrimitives.push(entry);
    if (sentPrimitives.length > MAX_SENT_PRIMITIVES) {
        const evicted = sentPrimitives.shift();
        _clearMacrotask(evicted.timer);
        evicted.timer = null;
    }
}

function wasSent(error) {
    if (_isObjectLike(error)) {
        try {
            return sentObjects.has(error) || error[SENT_MARK] === true;
        } catch (_) {
            return false;
        }
    }
    return false;
}

function consumeSent(error) {
    if (wasSent(error)) {
        return true;
    }
    if (_isObjectLike(error)) {
        return false;
    }
    const now = Date.now();
    _pruneSentPrimitives(now);
    for (let i = 0; i < sentPrimitives.length; i += 1) {
        if (Object.is(sentPrimitives[i].value, error)) {
            const [matched] = sentPrimitives.splice(i, 1);
            _clearMacrotask(matched.timer);
            matched.timer = null;
            return true;
        }
    }
    return false;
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
            requestContext: opts._requestContext,
        });
        event.exception = {
            values: _isCapturableError(error)
                ? _exceptionValues(error, mechanism, handled)
                : [_syntheticValue(error, mechanism, handled)],
        };
        if (_shouldIgnoreEvent(event, client._ignoreErrors)) {
            return null;
        }
        _scrubEventText(event);
        const sig = client._dedupe !== false ? _dedupeSignature(event) : null;
        if (sig && sig === client._lastSentSignature) {
            return null;
        }
        const hint = { originalException: error, event_id: event.event_id };
        if (!client._transport.submitEvent(event, _makePrepare(client, hint))) {
            return null;
        }
        if (sig) {
            client._lastSentSignature = sig;
        }
        markSent(error);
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
            requestContext: opts._requestContext,
        });
        event.message = {
            formatted,
        };
        if (client._attachStacktrace === true) {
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
        _scrubEventText(event);
        const sig = client._dedupe !== false ? _dedupeSignature(event) : null;
        if (sig && sig === client._lastSentSignature) {
            return null;
        }
        const hint = { originalException: undefined, event_id: event.event_id };
        if (!client._transport.submitEvent(event, _makePrepare(client, hint))) {
            return null;
        }
        if (sig) {
            client._lastSentSignature = sig;
        }
        return event.event_id;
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
    markSent,
    markSentPrimitive,
    wasSent,
    consumeSent,
    captureException,
    captureMessage,
};
