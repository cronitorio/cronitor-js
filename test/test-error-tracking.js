const chai = require('chai');
const http = require('http');
const nock = require('nock');
const util = require('util');
const zlib = require('zlib');
const Cronitor = require('../lib/cronitor');
const Monitor = require('../lib/monitor');
const Event = require('../lib/event');
const ingest = require('../lib/ingest');

const { expect } = chai;

const US_HOSTS = ['https://ingest.monitor.io', 'https://cronitor.link', 'https://monitor.io'];

function decodeGzippedEnvelope(rawBody) {
    const buf = Buffer.isBuffer(rawBody)
        ? rawBody
        : Buffer.from(rawBody, 'hex');
    const text = zlib.gunzipSync(buf).toString('utf8');
    const lines = text.trim().split('\n');
    return {
        envelopeHeader: JSON.parse(lines[0]),
        itemHeader: JSON.parse(lines[1]),
        event: JSON.parse(lines[2]),
    };
}

function collectEvents(count) {
    const events = [];
    nock('https://ingest.monitor.io')
        .post('/e')
        .times(count)
        .reply(200, function (uri, requestBody) {
            events.push(decodeGzippedEnvelope(requestBody).event);
            return {};
        });
    return events;
}

describe('Error Tracking', () => {
    let previousMonitorApi;
    let previousEventApi;

    beforeEach(() => {
        previousMonitorApi = Monitor._api;
        previousEventApi = Event._api;
        nock.disableNetConnect();
    });

    afterEach(() => {
        nock.cleanAll();
        nock.enableNetConnect();
        Monitor._api = previousMonitorApi;
        Event._api = previousEventApi;
    });

    describe('Ingest key and URL', () => {
        it('builds the envelope URL and dsn header from the ingest key and ingest URL', () => {
            expect(ingest.credentialsFromKey('ing_abc123')).to.deep.equal({
                ingestKey: 'ing_abc123',
                url: 'https://ingest.monitor.io/e',
                publicDsn: 'https://ing_abc123@ingest.monitor.io/1',
                ingestHosts: US_HOSTS,
            });
            expect(ingest.credentialsFromKey('dev_key', 'http://localhost:9100/prefix/')).to.deep.equal({
                ingestKey: 'dev_key',
                url: 'http://localhost:9100/prefix/e',
                publicDsn: 'http://dev_key@localhost:9100/prefix/1',
                ingestHosts: ['http://localhost:9100/prefix'],
            });
            expect(ingest.credentialsFromKey('ing_abc123', 'eu.cronitor.link').url).to.eq('https://eu.cronitor.link/e');
        });
    });

    describe('Envelope transport', () => {
        it('sends gzipped Sentry envelope with expected headers and no Authorization header', async () => {
            let capturedHeaders = null;
            let capturedBody = null;

            const scope = nock('https://ingest.example.com')
                .post('/e')
                .reply(function (uri, requestBody) {
                    capturedHeaders = this.req.headers;
                    capturedBody = requestBody;
                    return [200, {}];
                });

            const client = Cronitor('secret_api_key', {
                ingestKey: 'ing_abc123',
                ingestUrl: 'https://ingest.example.com',
                release: '2.7.0',
                environment: 'production',
            });

            const eventId = client.captureMessage('service booted', { level: 'info' });
            expect(eventId).to.be.a('string').with.lengthOf(32);

            const drained = await client.flush(2000);
            expect(drained).to.be.true;
            expect(scope.isDone()).to.be.true;

            expect(capturedHeaders['content-type']).to.eq('application/x-sentry-envelope');
            expect(capturedHeaders['content-encoding']).to.eq('gzip');
            expect(capturedHeaders['user-agent']).to.eq('monitorio-js');
            expect(capturedHeaders['x-sentry-auth']).to.eq(
                'Sentry sentry_key=ing_abc123, sentry_version=7, sentry_client=monitorio-js/3.2.0'
            );
            expect(capturedHeaders).to.not.have.property('authorization');

            const { envelopeHeader, itemHeader, event } = decodeGzippedEnvelope(capturedBody);
            expect(envelopeHeader.event_id).to.eq(eventId);
            expect(envelopeHeader.dsn).to.eq('https://ing_abc123@ingest.example.com/1');
            expect(envelopeHeader.sdk).to.deep.equal({ name: 'monitorio-js', version: '3.2.0' });
            expect(envelopeHeader.sent_at).to.match(/^\d{4}-\d{2}-\d{2}T.*Z$/);

            expect(itemHeader.type).to.eq('event');
            expect(itemHeader.content_type).to.eq('application/json');
            expect(itemHeader.length).to.be.a('number').above(0);

            expect(event.platform).to.eq('node');
            expect(event.release).to.eq('2.7.0');
            expect(event.environment).to.eq('production');
            expect(event.server_name).to.be.a('string');
        });

        it('reads the ingest key from CRONITOR_INGEST_KEY unless the ingestKey option is set', async () => {
            const sentKeys = [];
            nock('https://ingest.monitor.io')
                .post('/e')
                .times(2)
                .reply(function () {
                    sentKeys.push(/sentry_key=([^,]+)/.exec(this.req.headers['x-sentry-auth'])[1]);
                    return [200, {}];
                });

            process.env.CRONITOR_INGEST_KEY = 'key_from_env';
            try {
                const fromEnv = Cronitor('api_key');
                fromEnv.captureMessage('env');
                await fromEnv.flush();
                const fromOption = Cronitor('api_key', { ingestKey: 'key_from_option' });
                fromOption.captureMessage('option');
                await fromOption.flush();
            } finally {
                delete process.env.CRONITOR_INGEST_KEY;
            }

            expect(sentKeys).to.deep.equal(['key_from_env', 'key_from_option']);
        });

        it('captures only with an ingest key, never the API key, a dsn option or CRONITOR_DSN', () => {
            const messages = [];
            const originalError = console.error;
            console.error = (...args) => { messages.push(util.format(...args)); };
            process.env.CRONITOR_DSN = 'https://ing_env@cronitor.link/1';
            try {
                expect(Cronitor('api_key_only').captureMessage('hello')).to.be.null;
                expect(Cronitor('api_key_only', { dsn: 'https://ing_opt@cronitor.link/1' }).captureMessage('hello')).to.be.null;
                const dsnAsKey = Cronitor('api_key_only', { ingestKey: 'https://ing_opt@cronitor.link/1' });
                expect(dsnAsKey.captureException(new Error('boom'))).to.be.null;
            } finally {
                delete process.env.CRONITOR_DSN;
                console.error = originalError;
            }
            expect(messages.join('\n')).to.not.match(/dsn/i);
        });

        it('swallows HTTP errors and 429 rate limits without throwing', async () => {
            const scope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(429, {}, { 'Retry-After': '30' });

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const firstId = client.captureMessage('first');
            expect(firstId).to.be.a('string');
            expect(await client.flush()).to.be.true;
            expect(scope.isDone()).to.be.true;

            const droppedId = client.captureMessage('second while rate limited');
            expect(droppedId).to.be.null;
        });

        it('keeps at most 64 envelope requests in flight and counts the rest as dropped', async () => {
            const events = collectEvents(70);
            const originalWarn = console.warn;
            console.warn = () => undefined;
            let queued = 0;
            let client;
            try {
                client = Cronitor('api_key', { ingestKey: 'ing_key' });
                for (let i = 0; i < 70; i++) {
                    if (client.captureMessage(`burst ${i}`)) queued += 1;
                }
                await client.flush();
            } finally {
                console.warn = originalWarn;
            }

            expect(queued).to.eq(64);
            expect(events).to.have.lengthOf(64);
            expect(client._transport.dropped).to.eq(6);
        });

        it('times out an envelope after ingestTimeout', async () => {
            US_HOSTS.forEach((host) => nock(host).post('/e').delay(300).reply(200, {}));

            const lines = [];
            const originalWarn = console.warn;
            console.warn = (...args) => { lines.push(util.format(...args)); };
            try {
                const client = Cronitor('api_key', { ingestKey: 'ing_key', ingestTimeout: 30 });
                client.captureMessage('slow collector');
                await client.flush(250);
            } finally {
                console.warn = originalWarn;
            }

            expect(lines).to.deep.equal([
                'Cronitor could not send an envelope to https://monitor.io/e: ECONNABORTED timeout of 30ms exceeded',
            ]);
        });

        it('logs a failed send once until a send succeeds', async () => {
            const collector = nock('https://ingest.monitor.io');
            US_HOSTS.forEach((host) => nock(host).post('/e').replyWithError({ code: 'ECONNRESET', message: 'socket hang up' }));
            collector.post('/e').reply(503, '');
            collector.post('/e').reply(200, {});
            collector.post('/e').reply(503, '');
            collector.post('/e').reply(500, '');

            const lines = [];
            const originalWarn = console.warn;
            console.warn = (...args) => { lines.push(util.format(...args)); };
            try {
                const client = Cronitor('api_key', { ingestKey: 'ing_key' });
                for (let i = 0; i < 5; i++) {
                    client.captureMessage(`send ${i}`);
                    await client.flush();
                }
            } finally {
                console.warn = originalWarn;
            }

            expect(lines).to.deep.equal([
                'Cronitor could not send an envelope to https://monitor.io/e: ECONNRESET socket hang up',
                'Cronitor rejected an envelope with HTTP 503.',
            ]);
        });

        it('does not follow a redirect to another host', async () => {
            nock('https://ingest.monitor.io').post('/e').reply(307, '', { Location: 'https://elsewhere.example.com/e' });
            const elsewhere = nock('https://elsewhere.example.com').post('/e').reply(200, {});

            const originalWarn = console.warn;
            console.warn = () => undefined;
            try {
                const client = Cronitor('api_key', { ingestKey: 'ing_key' });
                client.captureMessage('redirected');
                await client.flush();
            } finally {
                console.warn = originalWarn;
            }

            expect(elsewhere.isDone()).to.be.false;
        });

        it('reports a rejected ingest key once', async () => {
            nock('https://ingest.monitor.io').post('/e').times(2).reply(403, {});

            const lines = [];
            const originalWarn = console.warn;
            console.warn = (...args) => { lines.push(util.format(...args)); };
            try {
                const client = Cronitor('api_key', { ingestKey: 'ing_key' });
                client.captureMessage('first');
                await client.flush();
                client.captureMessage('second');
                await client.flush();
            } finally {
                console.warn = originalWarn;
            }

            expect(lines).to.deep.equal([
                'Monitorio rejected the ingest key (HTTP 403). Check ingestKey or MONITORIO_INGEST_KEY.',
            ]);
        });

        it('logs one short line without the ingest key or API key when a send fails', async () => {
            US_HOSTS.forEach((host) => nock(host)
                .post('/e')
                .replyWithError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:443' }));

            const lines = [];
            const original = { warn: console.warn, error: console.error, log: console.log };
            const record = (...args) => { lines.push(util.format(...args)); };
            console.warn = record;
            console.error = record;
            console.log = record;
            try {
                const client = Cronitor('secret_api_key', { ingestKey: 'ing_secret_key' });
                client.captureMessage('collector is down');
                await client.flush();
            } finally {
                Object.assign(console, original);
            }

            expect(lines).to.deep.equal([
                'Cronitor could not send an envelope to https://monitor.io/e: ECONNREFUSED connect ECONNREFUSED 127.0.0.1:443',
            ]);
        });
    });

    describe('A response without end', () => {
        const TOTAL = 64 * 1024 * 1024;

        // Answers every request with 64 MB, as fast as the client reads. Resolves, per request, with
        // the bytes it could hand to the socket before the client hung up or the body was complete.
        function startEndlessServer() {
            const chunk = Buffer.alloc(1024 * 1024, 0x20);
            const requests = [];
            const server = http.createServer((req, res) => {
                req.resume();
                requests.push(new Promise((resolve) => {
                    let written = 0;
                    res.writeHead(200, { 'Content-Type': 'text/plain' });
                    const pump = () => {
                        while (written < TOTAL && !res.destroyed) {
                            written += chunk.length;
                            if (!res.write(chunk)) {
                                res.once('drain', pump);
                                return;
                            }
                        }
                        if (!res.destroyed) res.end();
                    };
                    res.on('close', () => resolve({ url: req.url.split('?')[0], written, complete: res.writableFinished }));
                    pump();
                }));
            });
            return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
                baseUrl: `http://127.0.0.1:${server.address().port}`,
                requests,
                close: () => new Promise((done) => { server.closeAllConnections(); server.close(done); }),
            })));
        }

        async function silenced(fn) {
            const lines = [];
            const [originalWarn, originalError] = [console.warn, console.error];
            console.warn = (...args) => { lines.push(args.join(' ')); };
            console.error = (...args) => { lines.push(args.join(' ')); };
            try {
                await fn();
            } finally {
                console.warn = originalWarn;
                console.error = originalError;
            }
            return lines;
        }

        it('stops reading the answer to an event after 64 KB', async function () {
            this.timeout(20000);
            nock.enableNetConnect('127.0.0.1');
            const endless = await startEndlessServer();
            try {
                const client = Cronitor({ ingestKey: 'ing_key', ingestUrl: endless.baseUrl, breadcrumbs: false });
                const lines = await silenced(async () => {
                    client.captureMessage('to a host that does not stop talking');
                    expect(await client.flush(15000)).to.equal(true);
                });
                const [request] = await Promise.all(endless.requests);
                expect(request.url).to.equal('/e');
                expect(request.complete).to.equal(false);
                expect(request.written).to.be.below(TOTAL / 2);
                expect(lines).to.have.lengthOf(1);
                expect(lines[0]).to.include('could not send an envelope').and.include('maxContentLength');
            } finally {
                await endless.close();
            }
        });

        it('stops reading the answer to a ping after 64 KB', async function () {
            this.timeout(20000);
            nock.enableNetConnect('127.0.0.1');
            const endless = await startEndlessServer();
            try {
                const client = Cronitor('api_key', { ingestUrl: endless.baseUrl });
                let sent;
                const lines = await silenced(async () => {
                    sent = await new client.Monitor('a-job').ping({ state: 'run' });
                });
                const [request] = await Promise.all(endless.requests);
                expect(request.url).to.equal('/ping/api_key/a-job');
                expect(request.complete).to.equal(false);
                expect(request.written).to.be.below(TOTAL / 2);
                expect(sent).to.equal(false);
                expect(lines).to.have.lengthOf(1);
                expect(lines[0]).to.include('Cronitor ping for monitor a-job failed').and.include('maxContentLength');
                expect(lines[0]).to.not.include('api_key');
            } finally {
                await endless.close();
            }
        });
    });

    describe('captureException & stack parsing', () => {
        it('captures error with stack frames, source context, and cause chain oldest-first', async () => {
            let capturedBody = null;
            const scope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(200, function (uri, requestBody) {
                    capturedBody = requestBody;
                    return {};
                });

            const client = Cronitor('api_key', {
                ingestKey: 'ing_key',
                environment: 'staging',
            });

            const rootCause = new TypeError('connection reset');
            const outer = new Error('order import failed');
            outer.cause = rootCause;

            const eventId = client.captureException(outer, {
                monitor: 'import-orders',
                series: 'run-42',
                level: 'critical',
                tags: { region: 'us-east-1' },
                extra: { batch: 7, badNum: NaN },
                fingerprint: ['import-orders', 'timeout'],
            });

            expect(eventId).to.be.a('string');
            await client.flush();
            expect(scope.isDone()).to.be.true;

            const { event } = decodeGzippedEnvelope(capturedBody);
            expect(event.level).to.eq('fatal');
            expect(event.tags['cronitor.monitor']).to.eq('import-orders');
            expect(event.tags['cronitor.series']).to.eq('run-42');
            expect(event.tags.region).to.eq('us-east-1');
            expect(event.extra).to.deep.equal({ batch: 7, badNum: 'NaN' });
            expect(event.fingerprint).to.deep.equal(['import-orders', 'timeout']);

            expect(event.exception.values).to.have.lengthOf(2);
            expect(event.exception.values[0].type).to.eq('TypeError');
            expect(event.exception.values[0].value).to.eq('connection reset');
            expect(event.exception.values[0].mechanism).to.deep.equal({
                type: 'chained',
                handled: true,
                source: 'cause',
                exception_id: 1,
                parent_id: 0,
            });
            expect(event.exception.values[1].type).to.eq('Error');
            expect(event.exception.values[1].value).to.eq('order import failed');
            expect(event.exception.values[1].mechanism).to.deep.equal({
                type: 'generic',
                handled: true,
                exception_id: 0,
            });

            const frames = event.exception.values[1].stacktrace.frames;
            expect(frames.length).to.be.above(0);
            const lastFrame = frames[frames.length - 1];
            expect(lastFrame.filename).to.include('test-error-tracking.js');
            expect(lastFrame.lineno).to.be.a('number');
            expect(lastFrame.colno).to.be.a('number');
            expect(lastFrame.in_app).to.be.true;
            expect(lastFrame.context_line).to.include("new Error('order import failed')");
            expect(lastFrame.pre_context).to.be.an('array').with.length.at.most(5);
            expect(lastFrame.post_context).to.be.an('array').with.length.at.most(5);
        });

        it('sends the members of an aggregate error ahead of it, within the cap on values', async () => {
            const events = collectEvents(2);
            const client = Cronitor('api_key', { ingestKey: 'ing_key' });

            const first = new TypeError('member one', { cause: new Error('root of one') });
            client.captureException(new AggregateError([first, new RangeError('member two')], 'batch failed'));

            const many = [];
            for (let i = 0; i < 20; i++) many.push(new Error(`member ${i}`));
            const looped = new AggregateError(many, 'contains itself');
            looped.errors.push(looped);
            client.captureException(looped);
            await client.flush();

            expect(events[0].exception.values.map((value) => [value.type, value.value])).to.deep.equal([
                ['RangeError', 'member two'],
                ['Error', 'root of one'],
                ['TypeError', 'member one'],
                ['AggregateError', 'batch failed'],
            ]);
            expect(events[1].exception.values).to.have.lengthOf(6);
            expect(events[1].exception.values[5].value).to.eq('contains itself');
        });

        it('returns null when the error is missing and sends a synthetic exception for a non-Error value', async () => {
            const events = collectEvents(1);
            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            expect(client.captureException()).to.be.null;
            expect(client.captureException(null)).to.be.null;
            expect(client.captureException({ code: 5 })).to.be.a('string');
            await client.flush();

            const ex = events[0].exception.values[0];
            expect(ex.type).to.eq('Error');
            expect(ex.value).to.eq('Object captured as exception with keys: code');
            expect(ex.mechanism).to.deep.equal({ type: 'generic', handled: true, synthetic: true });
            expect(ex.stacktrace.frames).to.be.an('array').and.not.empty;
        });

        it('caps fingerprint, release, environment and exception type', async () => {
            const events = collectEvents(2);
            const big = 'x'.repeat(2 * 1024 * 1024);
            const client = Cronitor('api_key', {
                ingestKey: 'ing_key',
                release: big,
                environment: big,
            });

            const error = new Error('oversized fields');
            error.name = big;
            client.captureException(error, { fingerprint: new Array(100).fill(big) });
            client.captureMessage('oversized env option', { fingerprint: big, env: big });
            await client.flush();

            // The message has no source lines to read, so it can arrive before the error.
            const withError = events.find((event) => event.exception);
            const withMessage = events.find((event) => event.message);
            expect(withError.fingerprint.map((part) => part.length)).to.deep.equal(new Array(32).fill(1024));
            expect(withError.release).to.have.lengthOf(255);
            expect(withError.environment).to.have.lengthOf(255);
            expect(withError.exception.values[0].type).to.have.lengthOf(128);
            expect(withMessage.fingerprint.map((part) => part.length)).to.deep.equal([1024]);
            expect(withMessage.environment).to.have.lengthOf(255);
            expect(JSON.stringify(withError).length).to.be.below(100 * 1024);
        });

        // The server puts an event in a queue message of at most 240 KiB and stores at most 256 KiB;
        // what does not fit is stripped or dropped there without a trace.
        it('trims an event to 200 KB of JSON, in the order source context, breadcrumbs, extra', () => {
            expect(ingest.MAX_EVENT_BYTES).to.equal(200 * 1000);
            const frames = () => Array.from({ length: 30 }, (_, i) => ({
                filename: 'app.js', lineno: i + 1, context_line: 'c'.repeat(100), pre_context: ['p'.repeat(1000)], post_context: ['q'.repeat(1000)],
            }));
            const event = (sizes) => ({
                event_id: 'c'.repeat(32),
                user: { id: 'u1' },
                tags: { plan: 'pro' },
                extra: { blob: 'x'.repeat(sizes.extra) },
                breadcrumbs: Array.from({ length: 50 }, (_, i) => ({ message: `crumb ${i} ${'b'.repeat(sizes.crumb)}` })),
                exception: { values: [{ type: 'Error', value: 'big', stacktrace: { frames: frames() } }] },
            });
            const trim = (sizes) => {
                const bytes = ingest.eventBytes(event(sizes));
                return { bytes, decoded: JSON.parse(bytes.toString('utf8')) };
            };

            // 150 KB: sent whole.
            const whole = trim({ extra: 50 * 1000, crumb: 500 });
            expect(whole.decoded.extra).to.not.have.property('_trimmed');
            expect(whole.decoded.breadcrumbs).to.have.lengthOf(50);

            // 235 KB, under the old limit of 900 KB: the source context goes first, and that is enough.
            const first = trim({ extra: 150 * 1000, crumb: 500 });
            expect(first.bytes.length).to.be.at.most(200 * 1000);
            expect(first.decoded.extra._trimmed).to.equal('source context dropped: event over 200 KB');
            expect(first.decoded.exception.values[0].stacktrace.frames[0]).to.not.have.property('pre_context');
            expect(first.decoded.exception.values[0].stacktrace.frames[0].context_line).to.have.lengthOf(100);
            expect(first.decoded.breadcrumbs).to.have.lengthOf(50);
            expect(first.decoded.extra.blob).to.have.lengthOf(150 * 1000);

            // Then the oldest breadcrumbs: the newest that fit are kept.
            const second = trim({ extra: 150 * 1000, crumb: 4000 });
            expect(second.bytes.length).to.be.at.most(200 * 1000);
            expect(second.decoded.extra._trimmed).to.equal('source context dropped; oldest breadcrumbs dropped: event over 200 KB');
            expect(second.decoded.breadcrumbs.length).to.be.within(1, 49);
            expect(second.decoded.breadcrumbs[second.decoded.breadcrumbs.length - 1].message).to.match(/^crumb 49 /);
            expect(second.decoded.extra.blob).to.have.lengthOf(150 * 1000);

            // Then extra. User and tags are the last to go and are still there.
            const third = trim({ extra: 400 * 1000, crumb: 500 });
            expect(third.bytes.length).to.be.at.most(200 * 1000);
            expect(third.decoded.extra).to.deep.equal({ _trimmed: 'source context dropped; oldest breadcrumbs dropped; extra dropped: event over 200 KB' });
            expect(third.decoded.user).to.deep.equal({ id: 'u1' });
            expect(third.decoded.tags).to.deep.equal({ plan: 'pro' });
        });

        it('trims oversized events without mutating the caller object', () => {
            const callerExtra = { huge: 'x'.repeat(1000 * 1024) };
            const event = {
                event_id: 'a'.repeat(32),
                extra: callerExtra,
                exception: {
                    values: [{
                        type: 'Error',
                        value: 'big',
                        stacktrace: {
                            frames: Array.from({ length: 30 }, (_, i) => ({
                                filename: 'app.js',
                                lineno: i + 1,
                                pre_context: ['a', 'b'],
                                post_context: ['c', 'd'],
                            })),
                        },
                    }],
                },
            };

            const bytes = ingest.eventBytes(event);
            expect(bytes.length).to.be.at.most(ingest.MAX_EVENT_BYTES);
            const decoded = JSON.parse(bytes.toString('utf8'));
            expect(decoded.extra._trimmed).to.include('extra dropped');
            expect(callerExtra.huge.length).to.eq(1000 * 1024);
        });
    });

    describe('captureMessage & Monitor bindings', () => {
        // F7: the server groups an event with frames by its frames, and an event without them by its
        // message. With the stack attached by default, every message sent through one logging helper
        // landed in one group and the same message from two call sites in two.
        it('sends no stack with a message by default, and the call-site stack with attachStacktrace: true', async () => {
            const events = collectEvents(4);
            const helper = (client, text) => client.captureMessage(text, { level: 'warning' });

            const byDefault = Cronitor('api_key', { ingestKey: 'ing_key', dedupe: false });
            helper(byDefault, 'disk usage above 90%');
            (function otherCallSite() { byDefault.captureMessage('disk usage above 90%', { level: 'warning' }); })();
            await byDefault.flush();
            const withStack = Cronitor('api_key', { ingestKey: 'ing_key', dedupe: false, attachStacktrace: true });
            helper(withStack, 'disk usage above 90%');
            helper(withStack, 'cache warm-up skipped');
            await withStack.flush();

            expect(events).to.have.lengthOf(4);
            for (const event of events.slice(0, 2)) {
                expect(event.message).to.deep.equal({ formatted: 'disk usage above 90%' });
                expect(event).to.not.have.property('exception');
                expect(event).to.not.have.property('stacktrace');
                expect(event).to.not.have.property('threads');
            }
            for (const event of events.slice(2)) {
                const [value] = event.exception.values;
                expect(value.mechanism).to.deep.equal({ type: 'generic', handled: true, synthetic: true });
                expect(value.stacktrace.frames[value.stacktrace.frames.length - 1].function).to.equal('helper');
            }
        });

        it('sends message event with fingerprint string coerced to array and no exception field', async () => {
            let capturedBody = null;
            const scope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(200, function (uri, requestBody) {
                    capturedBody = requestBody;
                    return {};
                });

            const client = Cronitor('api_key', {
                ingestKey: 'ing_key',
                environment: 'production',
                attachStacktrace: false,
            });
            const monitor = new client.Monitor('nightly-job');

            const eventId = monitor.captureMessage('Disk 90% full', {
                level: 'warn',
                extra: { mount: '/var' },
                fingerprint: 'disk-space-warning',
            });

            expect(eventId).to.be.a('string');
            await client.flush();
            expect(scope.isDone()).to.be.true;

            const { event } = decodeGzippedEnvelope(capturedBody);
            expect(event.level).to.eq('warning');
            expect(event.message).to.deep.equal({ formatted: 'Disk 90% full' });
            expect(event).to.not.have.property('exception');
            expect(event.tags['cronitor.monitor']).to.eq('nightly-job');
            expect(event.environment).to.eq('production');
            expect(event.extra).to.deep.equal({ mount: '/var' });
            expect(event.fingerprint).to.deep.equal(['disk-space-warning']);
        });
    });

    describe('Monitor-bound capture', () => {
        it('returns null instead of throwing when options accessors throw', () => {
            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const monitor = new client.Monitor('my-job');
            const badOpts = {};
            Object.defineProperty(badOpts, 'tags', {
                enumerable: true,
                get() { throw new Error('getter boom'); },
            });
            expect(monitor.captureException(new Error('x'), badOpts)).to.equal(null);
            expect(monitor.captureMessage('hi', badOpts)).to.equal(null);
        });
    });

    describe('wrap() auto-capture', () => {
        it('pings fail, captures unhandled exception, and resolves with undefined with rethrow: false', async () => {
            let envelopeBody = null;
            const pingStates = [];

            const pingScope = nock('https://ingest.monitor.io')
                .get('/ping/api_key/sync-job')
                .query(true)
                .times(2)
                .reply(function (uri) {
                    const m = /[?&]state=([^&]+)/.exec(uri);
                    if (m) pingStates.push(m[1]);
                    return [200, 'ok'];
                });

            const envelopeScope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(200, function (uri, requestBody) {
                    envelopeBody = requestBody;
                    return {};
                });

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const boom = new Error('sync failure');
            const wrapped = client.wrap('sync-job', () => {
                throw boom;
            }, { rethrow: false });

            expect(await wrapped()).to.equal(undefined);
            await client.flush();
            expect(pingScope.isDone()).to.be.true;
            expect(envelopeScope.isDone()).to.be.true;
            expect(pingStates).to.deep.equal(['run', 'fail']);

            const { event } = decodeGzippedEnvelope(envelopeBody);
            expect(event.tags['cronitor.monitor']).to.eq('sync-job');
            expect(event.tags['cronitor.series']).to.be.a('string').with.lengthOf(8);
            expect(event.exception.values[0].mechanism).to.deep.equal({
                type: 'cronitor.wrap',
                handled: false,
            });
        });

        it('sends an event for every failed run of a job that fails the same way each time', async () => {
            const failSeries = [];
            nock('https://ingest.monitor.io')
                .get('/ping/api_key/repeat-job')
                .query(true)
                .times(6)
                .reply(function (uri) {
                    const params = new URL(uri, 'https://cronitor.link').searchParams;
                    if (params.get('state') === 'fail') failSeries.push(params.get('series'));
                    return [200, 'ok'];
                });
            const events = collectEvents(3);

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            function importRows() { throw new Error('nightly import failed'); }
            const job = client.wrap('repeat-job', async () => importRows(), { rethrow: false });
            for (let run = 0; run < 3; run += 1) {
                await job();
            }
            await client.flush();

            expect(new Set(failSeries).size).to.equal(3);
            expect(events.map((event) => event.tags['cronitor.series'])).to.deep.equal(failSeries);
            expect(events.map((event) => event.exception.values[0].value)).to.deep.equal(Array(3).fill('nightly import failed'));
        });

        it('still sends one event for the same error captured twice in a row within one run', async () => {
            nock('https://ingest.monitor.io').get('/ping/api_key/one-run-job').query(true).times(2).reply(200, 'ok');
            const events = collectEvents(2);

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const ids = [];
            await client.wrap('one-run-job', async () => {
                for (let i = 0; i < 2; i += 1) {
                    ids.push(client.captureException(new Error('row rejected')));
                }
            })();
            await client.flush();

            expect(ids[0]).to.be.a('string');
            expect(ids[1]).to.equal(null);
            expect(events).to.have.lengthOf(1);
        });

        it('rejects with the original error by default', async () => {
            let envelopeBody = null;
            nock('https://ingest.monitor.io')
                .get('/ping/api_key/async-job')
                .query(true)
                .times(2)
                .reply(200, 'ok');

            const envelopeScope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(200, function (uri, requestBody) {
                    envelopeBody = requestBody;
                    return {};
                });

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const boom = new Error('async failure');
            const wrapped = client.wrap('async-job', async () => {
                throw boom;
            });

            let caught = null;
            try {
                await wrapped();
            } catch (err) {
                caught = err;
            }

            expect(caught).to.equal(boom);
            await client.flush();
            expect(envelopeScope.isDone()).to.be.true;
            const { event } = decodeGzippedEnvelope(envelopeBody);
            expect(event.exception.values[0].value).to.eq('async failure');
        });

        it('does not let a failure escape from a job scheduled through wraps()', async () => {
            nock('https://ingest.monitor.io').get('/ping/api_key/scheduled-job').query(true).times(2).reply(200, 'ok');

            const client = Cronitor('api_key');
            let scheduled = null;
            client.wraps({ schedule: (schedule, job) => { scheduled = job; } });
            client.schedule('scheduled-job', '* * * * *', () => { throw new Error('job failed'); });

            expect(await scheduled()).to.equal(undefined);
        });

        it('wraps the cron library from version 3, which exports CronJob and no job()', async () => {
            const states = [];
            const completed = new Promise((resolve) => {
                nock('https://ingest.monitor.io')
                    .get('/ping/api_key/cron-job')
                    .query(true)
                    .times(2)
                    .reply(function (uri) {
                        states.push(/[?&]state=([^&]+)/.exec(uri)[1]);
                        if (states.length === 2) resolve();
                        return [200, 'ok'];
                    });
            });

            const client = Cronitor('api_key');
            client.wraps(require('cron'));
            let runs = 0;
            const job = client.job('cron-job', '0 0 1 1 *', () => { runs += 1; });
            job.fireOnTick();
            await completed;

            expect(runs).to.eq(1);
            expect(states).to.deep.equal(['run', 'complete']);
        });

        it('waits for the captured event to be sent before the wrapper settles', async () => {
            nock('https://ingest.monitor.io')
                .get('/ping/api_key/short-lived-job')
                .query(true)
                .times(2)
                .reply(200, 'ok');

            const envelopeScope = nock('https://ingest.monitor.io')
                .post('/e')
                .delay(50)
                .reply(200, {});

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const wrapped = client.wrap('short-lived-job', () => {
                throw new Error('last thing this process does');
            });

            await wrapped().catch(() => undefined);
            expect(envelopeScope.isDone()).to.be.true;
        });

        it('sends an error once when it passes through nested wrappers', async () => {
            const events = [];
            nock('https://ingest.monitor.io').get(/^\/ping\/api_key\//).query(true).times(4).reply(200, 'ok');
            nock('https://ingest.monitor.io')
                .post('/e')
                .times(3)
                .reply(200, function (uri, requestBody) {
                    events.push(decodeGzippedEnvelope(requestBody).event);
                    return {};
                });

            const client = Cronitor('api_key', { ingestKey: 'ing_key', dedupe: false });
            const boom = new Error('fails in the inner job');
            const inner = client.wrap('inner-job', () => { throw boom; });
            const outer = client.wrap('outer-job', () => inner());

            await outer().catch(() => undefined);
            expect(events.map((event) => event.tags['cronitor.monitor'])).to.deep.equal(['inner-job']);

            client.captureException(boom);
            await client.flush();
            expect(events).to.have.lengthOf(2);
        });

        it('binds captures made inside overlapping runs to their own monitor and series', async () => {
            const runSeries = {};
            const events = {};
            nock('https://ingest.monitor.io')
                .get(/^\/ping\/api_key\//)
                .query(true)
                .times(4)
                .reply(function (uri) {
                    runSeries[/\/ping\/api_key\/([^?]+)/.exec(uri)[1]] = /[?&]series=([^&]+)/.exec(uri)[1];
                    return [200, 'ok'];
                });
            nock('https://ingest.monitor.io')
                .post('/e')
                .times(4)
                .reply(200, function (uri, requestBody) {
                    const { event } = decodeGzippedEnvelope(requestBody);
                    events[event.message.formatted] = event.tags;
                    return {};
                });

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
            const slow = client.wrap('slow-job', async () => {
                await pause(30);
                client.captureMessage('from slow');
                new client.Monitor('slow-job').captureMessage('slow via monitor');
            });
            const fast = client.wrap('fast-job', async () => {
                await pause(10);
                client.captureMessage('from fast');
                new client.Monitor('another-job').captureMessage('other monitor');
            });

            await Promise.all([slow(), fast()]);
            await client.flush();

            expect(events).to.deep.equal({
                'from slow': { 'cronitor.monitor': 'slow-job', 'cronitor.series': runSeries['slow-job'] },
                'slow via monitor': { 'cronitor.monitor': 'slow-job', 'cronitor.series': runSeries['slow-job'] },
                'from fast': { 'cronitor.monitor': 'fast-job', 'cronitor.series': runSeries['fast-job'] },
                'other monitor': { 'cronitor.monitor': 'another-job' },
            });
        });

        it('leaves the frames of wrap() itself out of the stack trace', async () => {
            const events = collectEvents(1);
            nock('https://ingest.monitor.io').get('/ping/api_key/frames-job').query(true).times(2).reply(200, 'ok');

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            await client.wrap('frames-job', () => { throw new Error('from the job'); }, { rethrow: false })();

            const files = events[0].exception.values[0].stacktrace.frames.map((frame) => frame.abs_path);
            expect(files).to.include(__filename);
            expect(files).to.not.include(require.resolve('../lib/cronitor'));
        });

        it('captures a wrapped function that rejects with a non-Error value', async () => {
            const events = collectEvents(2);
            nock('https://ingest.monitor.io').get('/ping/api_key/string-job').query(true).times(4).reply(200, 'ok');

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            await client.wrap('string-job', () => Promise.reject('disk full'), { rethrow: false })();
            await client.wrap('string-job', () => Promise.reject(), { rethrow: false })();

            expect(events.map((event) => event.exception.values.map(({ type, value, mechanism }) => ({ type, value, mechanism })))).to.deep.equal([
                [{ type: 'Error', value: 'disk full', mechanism: { type: 'cronitor.wrap', handled: false, synthetic: true } }],
                [{ type: 'Error', value: 'undefined', mechanism: { type: 'cronitor.wrap', handled: false, synthetic: true } }],
            ]);
            expect(events[0].exception.values[0].stacktrace.frames).to.be.an('array').and.not.empty;
        });

        it('respects per-call captureExceptions: false', async () => {
            nock('https://ingest.monitor.io')
                .get('/ping/api_key/opt-out-job')
                .query(true)
                .times(2)
                .reply(200, 'ok');

            const envelopeScope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(200, {});

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            const boom = new Error('no capture');
            const wrapped = client.wrap('opt-out-job', () => {
                throw boom;
            }, { captureExceptions: false, rethrow: false });

            await wrapped();
            expect(await client.flush()).to.be.true;
            expect(envelopeScope.isDone()).to.be.false;
        });

        it('respects client-level captureExceptions: false', async () => {
            nock('https://ingest.monitor.io')
                .get('/ping/api_key/global-opt-out')
                .query(true)
                .times(2)
                .reply(200, 'ok');

            const envelopeScope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(200, {});

            const client = Cronitor('api_key', {
                ingestKey: 'ing_key',
                captureExceptions: false,
            });
            const boom = new Error('global opt out');
            const wrapped = client.wrap('global-opt-out', () => {
                throw boom;
            }, { rethrow: false });

            await wrapped();
            expect(await client.flush()).to.be.true;
            expect(envelopeScope.isDone()).to.be.false;
        });

        it('does not capture or log a missing ingest key when wrap throws without one', async () => {
            nock('https://ingest.monitor.io')
                .get('/ping/api_key/no-key-job')
                .query(true)
                .times(2)
                .reply(200, 'ok');

            const messages = [];
            const originalError = console.error;
            console.error = function () { messages.push(Array.from(arguments).join(' ')); };

            try {
                const client = Cronitor('api_key');
                const boom = new Error('no ingest key');
                const wrapped = client.wrap('no-key-job', () => { throw boom; }, { rethrow: false });
                await wrapped();
                expect(await client.flush()).to.be.true;
                expect(messages).to.deep.equal([]);
            } finally {
                console.error = originalError;
            }
        });
    });

    describe('flush()', () => {
        it('returns false when in-flight request exceeds timeout', async () => {
            nock('https://ingest.monitor.io')
                .post('/e')
                .delay(250)
                .reply(200, {});

            const client = Cronitor('api_key', { ingestKey: 'ing_key' });
            client.captureMessage('slow envelope');

            const drained = await client.flush(30);
            expect(drained).to.be.false;

            const drainedLater = await client.flush(1000);
            expect(drainedLater).to.be.true;
        });
    });

    describe('ErrorApp & ErrorGroup REST API', () => {
        it('supports ErrorApp CRUD and rotateKey', async () => {
            const client = Cronitor('api_key_rest');

            const createScope = nock('https://monitor.io')
                .post('/api/error-apps', { name: 'Billing API' })
                .reply(200, {
                    key: 'app_123',
                    name: 'Billing API',
                    ingest_key: 'ing_1', ingest_url: 'https://cronitor.link',
                });

            const app = await client.ErrorApp.create({ name: 'Billing API' });
            expect(createScope.isDone()).to.be.true;
            expect(app.key).to.eq('app_123');
            expect(app.ingest_key).to.eq('ing_1');

            const listScope = nock('https://monitor.io')
                .get('/api/error-apps')
                .query({ page: '1', pageSize: '50' })
                .reply(200, { error_apps: [{ key: 'app_123', name: 'Billing API' }] });

            const apps = await client.ErrorApp.list();
            expect(listScope.isDone()).to.be.true;
            expect(apps).to.have.lengthOf(1);
            expect(apps[0].key).to.eq('app_123');

            const updateScope = nock('https://monitor.io')
                .patch('/api/error-apps/app_123', { name: 'Payments API' })
                .reply(200, { key: 'app_123', name: 'Payments API', ingest_key: 'ing_1', ingest_url: 'https://cronitor.link' });

            await app.update({ name: 'Payments API' });
            expect(updateScope.isDone()).to.be.true;
            expect(app.data.name).to.eq('Payments API');

            const rotateScope = nock('https://monitor.io')
                .post('/api/error-apps/app_123/rotate-key')
                .reply(200, { key: 'app_123', name: 'Payments API', ingest_key: 'ing_2', ingest_url: 'https://cronitor.link' });

            const rotated = await app.rotateKey();
            expect(rotateScope.isDone()).to.be.true;
            expect(rotated).to.equal(app);
            expect(app.ingest_key).to.eq('ing_2');

            const deleteScope = nock('https://monitor.io')
                .delete('/api/error-apps/app_123')
                .reply(204);

            expect(await app.delete()).to.be.true;
            expect(deleteScope.isDone()).to.be.true;
        });

        it('throws ErrorAppNotFound on 404', async () => {
            nock('https://monitor.io')
                .get('/api/error-apps/missing')
                .reply(404, { detail: 'Not found' });

            const client = Cronitor('api_key_rest');
            const app = new client.ErrorApp('missing');
            let caught = null;
            try {
                await app.loadData();
            } catch (err) {
                caught = err;
            }
            expect(caught).to.be.instanceOf(Cronitor.ErrorAppNotFound);
        });

        it('supports ErrorGroup list, loadData, update, events, event, and 404 handling', async () => {
            const client = Cronitor('api_key_rest');

            const listScope = nock('https://monitor.io')
                .get('/api/errors')
                .query({ app: 'app_123', status: 'open', env: 'production', page: '1', pageSize: '50' })
                .reply(200, { errors: [{ key: 'err_1', title: 'TypeError: boom', status: 'open' }] });

            const groups = await client.ErrorGroup.list({ app: 'app_123', status: 'open', env: 'production' });
            expect(listScope.isDone()).to.be.true;
            expect(groups).to.have.lengthOf(1);
            expect(groups[0].key).to.eq('err_1');

            const group = new client.ErrorGroup('err_1');
            const getScope = nock('https://monitor.io')
                .get('/api/errors/err_1')
                .reply(200, { key: 'err_1', title: 'TypeError: boom', status: 'open' });
            const data = await group.loadData();
            expect(getScope.isDone()).to.be.true;
            expect(data.title).to.eq('TypeError: boom');

            const patchScope = nock('https://monitor.io')
                .patch('/api/errors/err_1', { status: 'resolved', env: 'production' })
                .reply(200, { key: 'err_1', status: 'resolved' });
            await group.update({ status: 'resolved', env: 'production' });
            expect(patchScope.isDone()).to.be.true;
            expect(group.data.status).to.eq('resolved');

            const eventsScope = nock('https://monitor.io')
                .get('/api/errors/err_1/events')
                .query({ env: 'production', limit: '25' })
                .reply(200, { data: [{ event_id: 'evt_1' }] });
            const events = await group.events({ env: 'production', limit: 25 });
            expect(eventsScope.isDone()).to.be.true;
            expect(events.data[0].event_id).to.eq('evt_1');

            const eventScope = nock('https://monitor.io')
                .get('/api/errors/err_1/events/evt_1')
                .reply(200, { event_id: 'evt_1', level: 'error' });
            const single = await group.event('evt_1');
            expect(eventScope.isDone()).to.be.true;
            expect(single.level).to.eq('error');

            nock('https://monitor.io')
                .get('/api/errors/missing')
                .reply(404, { detail: 'Not found' });
            let caught = null;
            try {
                await new client.ErrorGroup('missing').loadData();
            } catch (err) {
                caught = err;
            }
            expect(caught).to.be.instanceOf(Cronitor.ErrorGroupNotFound);
        });

        it('requires a key for ErrorApp and ErrorGroup constructors', () => {
            const client = Cronitor('api_key_rest');
            expect(() => new client.ErrorApp('')).to.throw(Cronitor.ConfigError);
            expect(() => new client.ErrorGroup('')).to.throw(Cronitor.ConfigError);
        });

        it('returns every row when autoPaginate is set and pageSize is above the API maximum of 200', async () => {
            const client = Cronitor('api_key_rest');
            const rows = Array.from({ length: 203 }, (_, i) => ({ key: `row-${i}` }));
            const servePages = (field) => (uri) => {
                const page = Number(new URL(uri, 'https://monitor.io').searchParams.get('page'));
                return [200, { [field]: rows.slice((page - 1) * 200, page * 200) }];
            };
            nock('https://monitor.io').get('/api/error-apps').query(true).times(2).reply(servePages('error_apps'));
            nock('https://monitor.io').get('/api/errors').query(true).times(2).reply(servePages('errors'));

            const apps = await client.ErrorApp.list({ autoPaginate: true, pageSize: 500 });
            const groups = await client.ErrorGroup.list({ autoPaginate: true, pageSize: 500 });

            expect(apps).to.have.lengthOf(203);
            expect(groups).to.have.lengthOf(203);
        });

        it('does not loop infinitely when autoPaginate is set and pageSize is 0', async () => {
            const client = Cronitor('api_key_rest');
            const listScope = nock('https://monitor.io')
                .get('/api/error-apps')
                .query({ page: '1', pageSize: '50' })
                .reply(200, { error_apps: [] });
            const apps = await client.ErrorApp.list({ autoPaginate: true, pageSize: 0 });
            expect(listScope.isDone()).to.be.true;
            expect(apps).to.have.lengthOf(0);
        });
    });

    describe('Initialization without an API key', () => {
        let savedApiKey;
        let savedMonitorioApiKey;

        beforeEach(() => {
            savedApiKey = process.env.CRONITOR_API_KEY;
            savedMonitorioApiKey = process.env.MONITORIO_API_KEY;
            delete process.env.CRONITOR_API_KEY;
            delete process.env.MONITORIO_API_KEY;
        });

        afterEach(() => {
            if (savedApiKey === undefined) {
                delete process.env.CRONITOR_API_KEY;
            } else {
                process.env.CRONITOR_API_KEY = savedApiKey;
            }
            if (savedMonitorioApiKey === undefined) {
                delete process.env.MONITORIO_API_KEY;
            } else {
                process.env.MONITORIO_API_KEY = savedMonitorioApiKey;
            }
        });

        async function expectCaptureWithoutApiKey(client) {
            let capturedHeaders = null;
            let capturedBody = null;
            const scope = nock('https://ingest.monitor.io')
                .post('/e')
                .reply(function (uri, requestBody) {
                    capturedHeaders = this.req.headers;
                    capturedBody = requestBody;
                    return [200, {}];
                });

            const eventId = client.captureMessage('ingest key only');
            expect(eventId).to.be.a('string').with.lengthOf(32);
            expect(await client.flush(2000)).to.be.true;
            expect(scope.isDone()).to.be.true;

            expect(capturedHeaders['x-sentry-auth']).to.eq(
                'Sentry sentry_key=ing_abc123, sentry_version=7, sentry_client=monitorio-js/3.2.0'
            );
            expect(capturedHeaders).to.not.have.property('authorization');

            const { envelopeHeader } = decodeGzippedEnvelope(capturedBody);
            expect(envelopeHeader.dsn).to.eq('https://ing_abc123@ingest.monitor.io/1');
        }

        it('captures with Cronitor({ ingestKey }) and no API key', async () => {
            const client = Cronitor({ ingestKey: 'ing_abc123' });
            expect(client._api.key).to.not.be.ok;
            await expectCaptureWithoutApiKey(client);
        });

        it('captures with Cronitor(undefined, { ingestKey }) and no API key', async () => {
            const client = Cronitor(undefined, { ingestKey: 'ing_abc123' });
            expect(client._api.key).to.not.be.ok;
            await expectCaptureWithoutApiKey(client);
        });

        it('still uses CRONITOR_API_KEY from the environment with Cronitor({ ingestKey })', () => {
            process.env.CRONITOR_API_KEY = 'env_api_key';
            const client = Cronitor({ ingestKey: 'ing_abc123' });
            expect(client._api.key).to.eq('env_api_key');
        });

        it('still errors on a monitor API call without an API key', async () => {
            const client = Cronitor({ ingestKey: 'ing_abc123' });
            const scope = nock('https://monitor.io')
                .put('/api/monitors')
                .reply(401, { error: 'Unauthorized' });

            let caught = null;
            try {
                await client.Monitor.put({ type: 'job', key: 'import-orders', schedule: '* * * * *' });
            } catch (err) {
                caught = err;
            }
            expect(caught).to.be.instanceOf(Cronitor.MonitorNotCreated);
            expect(scope.isDone()).to.be.true;
        });

        it('pings with the ingest key when there is no API key, and with the API key when there is one', async () => {
            nock.enableNetConnect('127.0.0.1');
            const requests = [];
            const pingAuth = [];
            const server = http.createServer((req, res) => {
                requests.push(`${req.method} ${req.url.split('?')[0]}`);
                if (req.method === 'GET') pingAuth.push(req.headers.authorization);
                req.resume();
                req.on('end', () => res.end('{}'));
            });
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const options = { ingestKey: ' ing_ABC123 ', ingestUrl: `http://127.0.0.1:${server.address().port}`, breadcrumbs: false };
            try {
                const failing = Cronitor(options).wrap('canary-job', () => { throw new Error('failed'); }, { rethrow: false });
                await failing();
                expect(requests.sort()).to.deep.equal(['GET /ping/ing_ABC123/canary-job', 'GET /ping/ing_ABC123/canary-job', 'POST /e']);
                expect(pingAuth).to.deep.equal(Array(2).fill(`Basic ${Buffer.from('ing_ABC123:').toString('base64')}`));

                requests.length = 0;
                expect(await new (Cronitor('api_key', options).Monitor)('canary-job').ping({ state: 'run' })).to.equal(true);
                expect(requests).to.deep.equal(['GET /ping/api_key/canary-job']);
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
        });

        it('sends no ping without an API key and an ingest key, and says why once', async () => {
            const errorLines = [];
            const originalError = console.error;
            console.error = (...args) => { errorLines.push(args.join(' ')); };
            try {
                const client = Cronitor({ breadcrumbs: false });
                expect(await client.wrap('canary-job', () => 'done')()).to.equal('done');
                expect(errorLines).to.deep.equal([]);

                expect(await new client.Monitor('canary-job').ping({ state: 'run' })).to.equal(false);
                expect(await new client.Monitor('other-job').ping({ message: 'CANARY-message' })).to.equal(false);
            } finally {
                console.error = originalError;
            }
            expect(errorLines).to.have.lengthOf(1);
            expect(errorLines[0]).to.include('No API key or ingest key');
        });
    });

    describe('Error monitors YAML', () => {
        it('reads the errors section from cronitor.yaml', async () => {
            const client = Cronitor('api_key_yaml');
            const parsed = await client.readConfig({ path: './test/cronitor.yaml', output: true });
            expect(parsed).to.have.property('errors');
            expect(parsed.errors['billing-errors']).to.deep.include({
                error: { apps: ['app_0123456789abcdef'] },
                assertions: ['error.new = 0', 'error.group_count < 25 over 5 minutes'],
            });
        });
    });
});
