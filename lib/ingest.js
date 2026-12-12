const axios = require('axios');
const zlib = require('zlib');
const pkg = require('../package.json');
const { sdkConsole, wrapAxiosInstance } = require('./breadcrumbs');
const hosts = require('./hosts');

const SDK_NAME = 'monitorio-js';
const SDK_VERSION = pkg.version;

const { DEFAULT_INGEST_URL } = hosts;
const MAX_IN_FLIGHT = 64;
const SEND_TIMEOUT_MS = 5000;
const MAX_RETRY_AFTER_MS = 60 * 1000;
// The answer to an event or a ping is a few bytes, and only its status and headers are used. A host
// that answers without end would otherwise fill the memory of the process until the timeout.
const MAX_RESPONSE_BYTES = 64 * 1024;
// The server carries an event in a queue message of at most 240 KiB and stores at most 256 KiB;
// it strips or drops what does not fit without a trace, so the event is trimmed here, with a note.
const MAX_EVENT_BYTES = 200 * 1000;
const TRIMMED_FRAMES = 20;
const EVENT_CONTENT_TYPE = 'application/json';

// Splits the ingest URL into scheme, host[:port] and path prefix; null when it is not an http(s) URL.
function parseIngestUrl(ingestUrl) {
    if (ingestUrl && typeof ingestUrl !== 'string') {
        return null;
    }
    let raw = (ingestUrl || DEFAULT_INGEST_URL).trim();
    if (!raw) {
        raw = DEFAULT_INGEST_URL;
    }
    if (!raw.includes('://')) {
        raw = `https://${raw}`;
    }
    let parsed;
    try {
        parsed = new URL(raw);
    } catch (_) {
        return null;
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
        return null;
    }
    const scheme = parsed.protocol.slice(0, -1);
    const netloc = parsed.host;
    const trimmedPath = parsed.pathname.replace(/^\/+$/, '').replace(/^\/+|\/+$/g, '');
    const prefix = trimmedPath ? `/${trimmedPath}` : '';
    return { scheme, netloc, prefix };
}

// The host that receives pings and envelopes, without a trailing slash.
function ingestBaseUrl(ingestUrl) {
    const parts = parseIngestUrl(ingestUrl);
    return parts ? `${parts.scheme}://${parts.netloc}${parts.prefix}` : null;
}

// The ingest key without the whitespace around it; null when the value cannot be an ingest key.
function cleanIngestKey(key) {
    if (!key || typeof key !== 'string') {
        return null;
    }
    const ingestKey = key.trim();
    return !ingestKey || /[\s:/@]/.test(ingestKey) ? null : ingestKey;
}

// url is the envelope URL of the configured ingest URL. An envelope is sent to the first of
// ingestHosts that answers.
function credentialsFromKey(key, ingestUrl) {
    const ingestKey = cleanIngestKey(key);
    const parts = parseIngestUrl(ingestUrl);
    if (!ingestKey || !parts) {
        return null;
    }
    const { scheme, netloc, prefix } = parts;
    const base = `${scheme}://${netloc}${prefix}`;
    const url = `${base}/e`;
    const publicDsn = `${scheme}://${ingestKey}@${netloc}${prefix}/1`;
    return { ingestKey, url, publicDsn, ingestHosts: hosts.ingestHosts(base) };
}

function sdkInfo() {
    return { name: SDK_NAME, version: SDK_VERSION };
}

function authHeader(ingestKey) {
    return `Sentry sentry_key=${ingestKey}, sentry_version=7, sentry_client=${SDK_NAME}/${SDK_VERSION}`;
}

function requestHeaders(ingestKey) {
    return {
        'Content-Type': 'application/x-sentry-envelope',
        'Content-Encoding': 'gzip',
        'User-Agent': SDK_NAME,
        'X-Sentry-Auth': authHeader(ingestKey),
    };
}

function formatTimestamp(value) {
    const date = value instanceof Date ? value : new Date();
    return date.toISOString();
}

function _safeString(value) {
    try {
        return String(value);
    } catch (_) {
        return '<unrepresentable>';
    }
}

// HTTP client errors carry the request config and headers, so only the code and message are logged.
function _describeError(err) {
    try {
        const code = err && err.code ? `${_safeString(err.code)} ` : '';
        const message = err && err.message ? err.message : err;
        return `${code}${_safeString(message)}`.slice(0, 300);
    } catch (_) {
        return '<unrepresentable>';
    }
}

function _jsonSafe(value, depth, seen) {
    if (value === null || value === undefined) {
        return value;
    }
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : String(value);
    }
    if (typeof value === 'bigint' || typeof value === 'symbol' || typeof value === 'function') {
        return _safeString(value);
    }
    if (typeof value !== 'object') {
        return value;
    }
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
    }
    if (seen.has(value)) {
        return '[Circular]';
    }
    if (depth >= 10) {
        return _safeString(value);
    }
    seen.add(value);
    try {
        if (Array.isArray(value)) {
            return value.map((item) => _jsonSafe(item, depth + 1, seen));
        }
        const out = {};
        for (const key of Object.keys(value)) {
            const prop = value[key];
            if (prop !== undefined && typeof prop !== 'function' && typeof prop !== 'symbol') {
                out[key] = _jsonSafe(prop, depth + 1, seen);
            }
        }
        return out;
    } finally {
        seen.delete(value);
    }
}

function jsonBytes(obj) {
    const safe = _jsonSafe(obj, 0, new Set());
    return Buffer.from(JSON.stringify(safe), 'utf8');
}

function serializeEnvelope(headers, items) {
    const newline = Buffer.from('\n', 'utf8');
    const parts = [jsonBytes(headers), newline];
    for (const [itemHeaders, payload] of items) {
        const withLength = Object.assign({}, itemHeaders, { length: payload.length });
        parts.push(jsonBytes(withLength), newline, payload, newline);
    }
    return Buffer.concat(parts);
}

function _ownFrames(event) {
    const exception = event.exception || {};
    const rawValues = exception.values || [];
    const values = [];
    const frameLists = [];
    for (const value of rawValues) {
        const stacktrace = value.stacktrace || {};
        if (Array.isArray(stacktrace.frames) && stacktrace.frames.length > 0) {
            const frames = stacktrace.frames.map((frame) => Object.assign({}, frame));
            const clonedValue = Object.assign({}, value, {
                stacktrace: Object.assign({}, stacktrace, { frames }),
            });
            frameLists.push(frames);
            values.push(clonedValue);
        } else {
            values.push(value);
        }
    }
    if (values.length > 0) {
        event.exception = Object.assign({}, exception, { values });
    }
    return frameLists;
}

function _dropSourceContext(event) {
    let dropped = false;
    for (const frames of _ownFrames(event)) {
        for (const frame of frames) {
            if ('pre_context' in frame) {
                delete frame.pre_context;
                dropped = true;
            }
            if ('post_context' in frame) {
                delete frame.post_context;
                dropped = true;
            }
        }
    }
    return dropped;
}

const DEFAULT_CONTEXT_KEYS = new Set(['runtime', 'os', 'device', 'app', 'culture']);
const TRIM_NOTE_HEADROOM = 256;

function _trimBreadcrumbs(event) {
    const raw = event.breadcrumbs;
    if (!Array.isArray(raw) || raw.length === 0) {
        return false;
    }
    const targetBytes = MAX_EVENT_BYTES - TRIM_NOTE_HEADROOM;
    delete event.breadcrumbs;
    if (jsonBytes(event).length > targetBytes) {
        return true;
    }
    let lo = 0;
    let hi = raw.length - 1;
    let best = 0;
    while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (mid === 0) {
            delete event.breadcrumbs;
        } else {
            event.breadcrumbs = raw.slice(raw.length - mid);
        }
        if (jsonBytes(event).length <= targetBytes) {
            best = mid;
            lo = mid + 1;
        } else {
            hi = mid - 1;
        }
    }
    if (best > 0) {
        event.breadcrumbs = raw.slice(raw.length - best);
    } else {
        delete event.breadcrumbs;
    }
    return true;
}

function _dropExtra(event) {
    const extra = event.extra;
    if (!extra || typeof extra !== 'object' || Array.isArray(extra)) {
        return false;
    }
    const keys = Object.keys(extra);
    if (keys.length === 0 || keys.every((key) => key === '_trimmed')) {
        return false;
    }
    event.extra = {};
    return true;
}

function _dropCustomContexts(event) {
    const contexts = event.contexts;
    if (!contexts || typeof contexts !== 'object' || Array.isArray(contexts)) {
        return false;
    }
    const kept = {};
    let dropped = false;
    for (const key of Object.keys(contexts)) {
        if (DEFAULT_CONTEXT_KEYS.has(key)) {
            kept[key] = contexts[key];
        } else {
            dropped = true;
        }
    }
    if (!dropped) {
        return false;
    }
    if (Object.keys(kept).length > 0) {
        event.contexts = kept;
    } else {
        delete event.contexts;
    }
    return true;
}

function _dropAllContexts(event) {
    const contexts = event.contexts;
    if (!contexts || typeof contexts !== 'object' || Array.isArray(contexts) || Object.keys(contexts).length === 0) {
        return false;
    }
    delete event.contexts;
    return true;
}

function _keepLastFrames(event) {
    let cut = false;
    for (const frames of _ownFrames(event)) {
        if (frames.length > TRIMMED_FRAMES) {
            frames.splice(0, frames.length - TRIMMED_FRAMES);
            cut = true;
        }
    }
    return cut;
}

function _dropContextLines(event) {
    let dropped = false;
    for (const frames of _ownFrames(event)) {
        for (const frame of frames) {
            if ('context_line' in frame) {
                delete frame.context_line;
                dropped = true;
            }
        }
    }
    return dropped;
}

function _dropUserAndTags(event) {
    let dropped = false;
    if ('user' in event) {
        delete event.user;
        dropped = true;
    }
    if ('tags' in event) {
        delete event.tags;
        dropped = true;
    }
    return dropped;
}

const EVENT_TRIMS = [
    ['source context dropped', _dropSourceContext],
    ['oldest breadcrumbs dropped', _trimBreadcrumbs],
    ['extra dropped', _dropExtra],
    ['custom contexts dropped', _dropCustomContexts],
    ['contexts dropped', _dropAllContexts],
    [`frames cut to the last ${TRIMMED_FRAMES} per exception`, _keepLastFrames],
    ['context lines dropped', _dropContextLines],
    ['user and tags dropped', _dropUserAndTags],
];

function eventBytes(event) {
    let payload = jsonBytes(event);
    if (payload.length <= MAX_EVENT_BYTES) {
        return payload;
    }
    try {
        const copy = Object.assign({}, event);
        const dropped = [];
        for (const [note, trim] of EVENT_TRIMS) {
            if (!trim(copy)) {
                continue;
            }
            dropped.push(note);
            const extra = (copy.extra && typeof copy.extra === 'object' && !Array.isArray(copy.extra))
                ? Object.assign({}, copy.extra)
                : {};
            extra._trimmed = `${dropped.join('; ')}: event over ${MAX_EVENT_BYTES / 1000} KB`;
            copy.extra = extra;
            payload = jsonBytes(copy);
            if (payload.length <= MAX_EVENT_BYTES) {
                break;
            }
        }
    } catch (err) {
        sdkConsole.warn('Cronitor could not trim an oversized event:', err);
    }
    return payload;
}

function eventEnvelope(payload, eventId, sentAt, dsn) {
    const headers = {
        event_id: eventId,
        sent_at: formatTimestamp(sentAt),
        sdk: sdkInfo(),
    };
    if (dsn) {
        headers.dsn = dsn;
    }
    const item = { type: 'event', content_type: EVENT_CONTENT_TYPE };
    return serializeEnvelope(headers, [[item, payload]]);
}

function _parseSeconds(value) {
    if (value === undefined || value === null || value === '') {
        return null;
    }
    const seconds = Number(value);
    return Number.isFinite(seconds) ? seconds : null;
}

function _retryAfterMs(response) {
    const headers = (response && response.headers) || {};
    let delaySec = null;
    const limits = headers['x-sentry-rate-limits'] || headers['X-Sentry-Rate-Limits'];
    if (typeof limits === 'string' && limits.length > 0) {
        delaySec = _parseSeconds(limits.split(',')[0].split(':')[0]);
    }
    if (delaySec === null) {
        const retryAfter = headers['retry-after'] || headers['Retry-After'];
        delaySec = _parseSeconds(retryAfter);
    }
    if (delaySec === null) {
        return MAX_RETRY_AFTER_MS;
    }
    return Math.max(0, Math.min(delaySec * 1000, MAX_RETRY_AFTER_MS));
}

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');
const HIDDEN_KEY = '[Filtered]';

// console.log(), util.inspect() and JSON.stringify() of the object print what describe() returns
// in place of its properties. The properties stay readable for code.
function printAs(target, describe) {
    for (const name of ['toJSON', INSPECT_CUSTOM]) {
        Object.defineProperty(target, name, {
            value() { return describe.call(this); },
            enumerable: false,
            configurable: true,
            writable: true,
        });
    }
}

class Transport {
    constructor({ ingestKey = null, ingestUrl = null, timeout = SEND_TIMEOUT_MS, send = null, maxInFlight = MAX_IN_FLIGHT } = {}) {
        this._timeout = timeout;
        this._ingestKey = ingestKey;
        this._ingestUrl = ingestUrl;
        this._send = send || this._httpSend.bind(this);
        this._maxInFlight = maxInFlight;
        this._http = wrapAxiosInstance(axios.create({
            timeout: this._timeout,
            // A redirect would replay the auth header and the event to another host.
            maxRedirects: 0,
            validateStatus: () => true,
            transformRequest: [(data) => data],
        }), axios);
        this._inFlight = new Set();
        this._rateLimitedUntil = 0;
        this._reportedRateLimit = false;
        this._reportedMissingKey = false;
        this._reportedInvalidKey = false;
        this._reportedRejectedKey = false;
        this._reportedSendFailure = false;
        this.dropped = 0;
    }

    _credentials() {
        return credentialsFromKey(this._ingestKey, this._ingestUrl);
    }

    _resolveCredentials() {
        if (!this._ingestKey) {
            if (!this._reportedMissingKey) {
                this._reportedMissingKey = true;
                sdkConsole.error('No ingestKey detected. Set ingestKey or MONITORIO_INGEST_KEY to capture exceptions and messages.');
            }
            return null;
        }
        const resolved = this._credentials();
        if (!resolved && !this._reportedInvalidKey) {
            this._reportedInvalidKey = true;
            sdkConsole.error('Invalid ingestKey or ingestUrl. ingestKey is the ingest key of an Error App, and ingestUrl is an http or https URL.');
        }
        return resolved;
    }

    submitEvent(event, prepare) {
        const resolved = this._resolveCredentials();
        if (!resolved) {
            return false;
        }
        const remainingMs = this._rateLimitedUntil - Date.now();
        if (remainingMs > 0) {
            this.dropped += 1;
            if (!this._reportedRateLimit) {
                this._reportedRateLimit = true;
                sdkConsole.warn(`Cronitor is rate limited for ${Math.ceil(remainingMs / 1000)} more seconds; dropping envelopes until then.`);
            }
            return false;
        }
        if (this._inFlight.size >= this._maxInFlight) {
            this.dropped += 1;
            if (this.dropped === 1 || this.dropped % 1000 === 0) {
                sdkConsole.warn(`Cronitor ingest queue is full, ${this.dropped} item(s) dropped so far.`);
            }
            return false;
        }
        try {
            const pending = (async () => {
                let finalEvent = event;
                if (typeof prepare === 'function') {
                    finalEvent = await prepare(event);
                    if (!finalEvent) {
                        return;
                    }
                }
                const payload = eventBytes(finalEvent);
                const envelope = eventEnvelope(payload, finalEvent.event_id || event.event_id, null, resolved.publicDsn);
                await this._deliver(resolved.ingestHosts, resolved.ingestKey, envelope);
            })().catch((err) => {
                sdkConsole.warn(`Cronitor could not send an envelope: ${_describeError(err)}`);
            });
            this._inFlight.add(pending);
            pending.finally(() => {
                this._inFlight.delete(pending);
            });
            return true;
        } catch (err) {
            sdkConsole.warn('Cronitor could not queue an event:', err);
            return false;
        }
    }

    async _deliver(ingestHosts, ingestKey, body) {
        let compressed;
        try {
            compressed = zlib.gzipSync(body, { level: 6 });
        } catch (err) {
            sdkConsole.warn('Cronitor could not compress an envelope:', err);
            return;
        }
        let response;
        let url;
        try {
            response = await hosts.walk(ingestHosts, (host) => {
                url = `${host}/e`;
                return this._send(url, compressed, requestHeaders(ingestKey), this._timeout);
            });
        } catch (err) {
            this._reportSendFailure(`Cronitor could not send an envelope to ${url}: ${_describeError(err)}`);
            return;
        }
        const status = response && typeof response.status === 'number' ? response.status : null;
        if (status === null) {
            return;
        }
        if (status < 300) {
            this._reportedSendFailure = false;
            return;
        }
        if (status === 429) {
            const delayMs = _retryAfterMs(response);
            this._rateLimitedUntil = Date.now() + delayMs;
            this._reportedRateLimit = false;
            sdkConsole.warn(`Cronitor rate limited the envelope (HTTP 429); not sending for ${Math.round(delayMs / 1000)} seconds.`);
        } else if (status === 401 || status === 403) {
            if (!this._reportedRejectedKey) {
                this._reportedRejectedKey = true;
                sdkConsole.warn(`Monitorio rejected the ingest key (HTTP ${status}). Check ingestKey or MONITORIO_INGEST_KEY.`);
            }
        } else {
            this._reportSendFailure(`Cronitor rejected an envelope with HTTP ${status}.`);
        }
    }

    // One line per outage: the flag is cleared by the next send the server accepts.
    _reportSendFailure(message) {
        if (this._reportedSendFailure) return;
        this._reportedSendFailure = true;
        sdkConsole.warn(message);
    }

    _httpSend(url, data, headers, timeout) {
        return this._http.post(url, data, { headers, timeout, maxContentLength: MAX_RESPONSE_BYTES });
    }

    async flush(timeoutMs = 2000) {
        try {
            if (this._inFlight.size === 0) {
                return true;
            }
            const pending = Array.from(this._inFlight);
            const allSettled = Promise.all(pending.map((p) => p.catch(() => undefined))).then(() => true);
            if (!timeoutMs || timeoutMs <= 0) {
                return false;
            }
            let timer;
            const timeout = new Promise((resolve) => {
                timer = setTimeout(() => resolve(false), timeoutMs);
                if (typeof timer.unref === 'function') {
                    timer.unref();
                }
            });
            const result = await Promise.race([allSettled, timeout]);
            clearTimeout(timer);
            return result;
        } catch (err) {
            sdkConsole.warn('Cronitor flush failed:', err);
            return false;
        }
    }
}

// The ingest key is a credential: it is not printed with the transport.
printAs(Transport.prototype, function describeTransport() {
    return {
        ingestKey: this._ingestKey ? HIDDEN_KEY : null,
        ingestUrl: ingestBaseUrl(this._ingestUrl),
        timeout: this._timeout,
        inFlight: this._inFlight.size,
        dropped: this.dropped,
    };
});

module.exports = {
    HIDDEN_KEY,
    printAs,
    SDK_NAME,
    SDK_VERSION,
    MAX_EVENT_BYTES,
    MAX_RESPONSE_BYTES,
    TRIMMED_FRAMES,
    SEND_TIMEOUT_MS,
    DEFAULT_INGEST_URL,
    ingestBaseUrl,
    cleanIngestKey,
    credentialsFromKey,
    sdkInfo,
    authHeader,
    requestHeaders,
    formatTimestamp,
    jsonBytes,
    serializeEnvelope,
    eventBytes,
    eventEnvelope,
    Transport,
};
