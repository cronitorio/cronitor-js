const chai = require('chai');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const nock = require('nock');
const os = require('os');
const path = require('path');
const util = require('util');
const zlib = require('zlib');
const Cronitor = require('../lib/cronitor');
const capture = require('../lib/capture');

const { expect } = chai;

function decodeEvent(rawBody) {
    const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'hex');
    return JSON.parse(zlib.gunzipSync(buf).toString('utf8').trim().split('\n')[2]);
}

function collectEvents(count) {
    const events = [];
    nock('https://cronitor.link').post('/e').times(count).reply(200, (_, body) => {
        events.push(decodeEvent(body));
        return {};
    });
    return events;
}

function startCollector() {
    const events = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            if (req.method === 'POST' && req.url === '/e') {
                events.push(decodeEvent(Buffer.concat(chunks)));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end('{}');
            }
            res.writeHead(req.url.startsWith('/status/') ? parseInt(req.url.slice(8), 10) || 200 : 200);
            res.end('ok');
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        events,
        close: () => new Promise((done) => server.close(done)),
    })));
}

function runChild(code) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', code], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
    });
}

describe('Error Capture Parity', () => {
    beforeEach(() => { capture.resetDefaultScope(); capture.resetContextCache(); nock.disableNetConnect(); });
    afterEach(() => { capture.resetDefaultScope(); nock.cleanAll(); nock.enableNetConnect(); });

    it('isolates concurrent async scopes, omits empty containers, and formats os context', async () => {
        const events = collectEvents(4);
        nock('https://cronitor.link').get('/ping/api_key/scoped-job').query(true).times(2).reply(200, 'ok');
        const client = Cronitor('api_key', { ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });

        client.captureMessage('bare');
        client.setTag('base', 'global');
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        const res = await Promise.all([
            client.withScope(async () => {
                client.setTag('flow', 'A');
                client.setUser({ id: 'uA' });
                await pause(20);
                client.captureMessage('A');
                return 'ret-A';
            }),
            client.withScope(async () => {
                client.setTag('flow', 'B');
                client.setUser({ id: 'uB' });
                await pause(5);
                client.captureMessage('B');
                return 'ret-B';
            }),
        ]);
        expect(res).to.deep.equal(['ret-A', 'ret-B']);

        await client.wrap('scoped-job', async () => { client.setTag('jobTag', 'inside'); throw new Error('job boom'); }, { rethrow: false })();
        await client.flush();

        const byMsg = Object.fromEntries(events.filter((e) => e.message).map((e) => [e.message.formatted, e]));
        expect(byMsg.bare).to.not.have.any.keys('tags', 'extra', 'user', 'breadcrumbs');
        expect(byMsg.bare.contexts.runtime).to.deep.equal({ name: 'node', version: process.version });
        if (process.platform === 'darwin') {
            expect(byMsg.bare.contexts.os).to.include({ name: 'macOS', kernel_version: os.release() });
            expect(byMsg.bare.contexts.os.version).to.not.include('Darwin Kernel');
            expect(byMsg.bare.contexts.os.build).to.be.a('string').and.not.empty;
        }
        expect(byMsg.A.tags).to.deep.equal({ base: 'global', flow: 'A' });
        expect(byMsg.A.user).to.deep.equal({ id: 'uA' });
        expect(byMsg.B.tags).to.deep.equal({ base: 'global', flow: 'B' });
        expect(byMsg.B.user).to.deep.equal({ id: 'uB' });
        expect(events.find((e) => !e.message).tags.jobTag).to.eq('inside');
        expect(capture.getActiveScope().tags).to.deep.equal({ base: 'global' });
        expect(capture.getActiveScope().user).to.be.null;
    });

    it('matches Sentry frame shape, aggregate/cause order and mechanism, and captureMessage stack', async () => {
        expect(capture.deriveModule('/app/src/orders/checkout.js', '/app')).to.eq('src.orders:checkout');
        expect(capture.deriveModule('/app/node_modules/lodash/fp/add.mjs', '/app')).to.eq('lodash.fp:add');
        expect(capture.deriveModule('node:internal/modules/cjs/loader', '/app')).to.eq('loader');

        const sdkFile = path.join(__dirname, '..', 'lib', 'capture.js');
        const parsed = capture.parseStack([
            'TypeError: boom',
            `    at ${sdkFile}:12:5`,
            '    at /app/app-code.js:2:50',
            '    at Array.reduce (<anonymous>)',
            '    at Object.<anonymous> (/app/scenarios.cjs:25:1)',
        ].join('\n'));
        expect(parsed.map((f) => [f.module, f.function, f.in_app])).to.deep.equal([
            ['scenarios', 'Object.?', true],
            ['<anonymous>', 'Array.reduce', false],
            ['app-code', '?', true],
        ]);
        expect(parsed[1]).to.not.have.property('lineno');

        const events = collectEvents(3);
        const client = Cronitor('api_key', { ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        client.captureException(new AggregateError([new TypeError('first'), new RangeError('second')], 'batch failed'));
        client.captureException(new Error('root', { cause: new TypeError('cause') }), { handled: false });
        function callerHelper() { return client.captureMessage('msg with stack'); }
        callerHelper();
        await client.flush();

        const pick = (ev) => ev.exception.values.map(({ type, value, mechanism }) => ({ type, value, mechanism }));
        expect(pick(events[0])).to.deep.equal([
            { type: 'RangeError', value: 'second', mechanism: { type: 'chained', handled: true, source: 'errors[1]', exception_id: 2, parent_id: 0 } },
            { type: 'TypeError', value: 'first', mechanism: { type: 'chained', handled: true, source: 'errors[0]', exception_id: 1, parent_id: 0 } },
            { type: 'AggregateError', value: 'batch failed', mechanism: { type: 'generic', handled: true, exception_id: 0, is_exception_group: true } },
        ]);
        expect(pick(events[1])).to.deep.equal([
            { type: 'TypeError', value: 'cause', mechanism: { type: 'chained', handled: false, source: 'cause', exception_id: 1, parent_id: 0 } },
            { type: 'Error', value: 'root', mechanism: { type: 'generic', handled: false, exception_id: 0 } },
        ]);

        const msgEx = events[2].exception.values[0];
        expect(msgEx).to.not.have.property('type');
        expect(msgEx.mechanism).to.deep.equal({ type: 'generic', handled: true, synthetic: true });
        expect(msgEx.stacktrace.frames.slice(-1)[0].function).to.eq('callerHelper');
        const sdkDir = path.join(__dirname, '..', 'lib') + path.sep;
        expect(msgEx.stacktrace.frames.some((f) => f.abs_path && f.abs_path.startsWith(sdkDir))).to.be.false;
    });

    it('enriches context lines asynchronously, snips long lines, and skips files over 1 MB', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cronitor-ctx-'));
        const longFile = path.join(tmpDir, 'long.js');
        const bigFile = path.join(tmpDir, 'big.js');
        try {
            fs.writeFileSync(longFile, `// line 1\n${'a'.repeat(120)}TARGET${'b'.repeat(120)}\n// line 3`, 'utf8');
            fs.writeFileSync(bigFile, Buffer.alloc(1024 * 1024 + 100, 'x'));
            const event = {
                exception: {
                    values: [{ stacktrace: { frames: [{ abs_path: longFile, lineno: 2, colno: 125, in_app: true }, { abs_path: bigFile, lineno: 1, colno: 1, in_app: true }] } }],
                },
            };
            await capture.enrichEventContextLines(event);
            const [longFrame, bigFrame] = event.exception.values[0].stacktrace.frames;
            expect(longFrame.context_line).to.include('TARGET').and.include('{snip}');
            expect(longFrame.pre_context).to.deep.equal(['// line 1']);
            expect(longFrame.post_context).to.deep.equal(['// line 3']);
            expect(bigFrame).to.not.have.property('context_line');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('applies ignoreErrors, async beforeSend, and consecutive-event dedupe', async () => {
        const events = collectEvents(4);
        const warnings = [];
        const origWarn = console.warn;
        console.warn = (...args) => warnings.push(util.format(...args));
        try {
            let calls = 0;
            const client = Cronitor('api_key', {
                ingestKey: 'ing_key',
                breadcrumbs: false,
                ignoreErrors: ['benign noise', /^TypeError: ignore me/],
                async beforeSend(event, hint) {
                    calls += 1;
                    if (event.message && event.message.formatted === 'drop-once' && calls === 2) return null;
                    if (event.message && event.message.formatted === 'throw-hook') throw new Error('hook failed');
                    return { ...event, tags: { ...event.tags, touched: hint.event_id } };
                },
            });

            expect(client.captureMessage('some benign noise')).to.be.null;
            expect(client.captureException(new TypeError('ignore me'))).to.be.null;
            const id1 = client.captureException(new RangeError('keep'));
            client.captureMessage('drop-once');
            client.captureMessage('drop-once');
            client.captureMessage('drop-once');
            client.captureMessage('drop-once', { fingerprint: ['custom'] });
            client.captureMessage('throw-hook');
            await client.flush();

            expect(events.map((e) => (e.message ? e.message.formatted : e.exception.values[0].value)))
                .to.deep.equal(['keep', 'drop-once', 'drop-once', 'throw-hook']);
            expect(events[0].tags.touched).to.eq(id1);
            expect(warnings).to.have.lengthOf(1);
            expect(warnings[0]).to.include('beforeSend');
        } finally {
            console.warn = origWarn;
        }
    });

    it('records console Error and http/fetch breadcrumbs while excluding Cronitor traffic', async () => {
        nock.enableNetConnect('127.0.0.1');
        const collector = await startCollector();
        try {
            const client = Cronitor('api_key', { ingestKey: 'ing_key', ingestUrl: collector.baseUrl, breadcrumbs: { console: true, http: true } });

            await client.withScope(async () => {
                const origStderr = process.stderr.write;
                process.stderr.write = () => true;
                try { console.error('db connection lost', new Error('ECONNRESET')); } finally { process.stderr.write = origStderr; }

                await new Promise((resolve, reject) => {
                    http.get(`${collector.baseUrl}/status/404?q=1`, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
                });
                await fetch(`${collector.baseUrl}/status/500?x=2`);
                await new client.Monitor('my-job').ping({ state: 'ok' });

                client.captureMessage('first');
                await client.flush();
                client.captureMessage('second');
                await client.flush();
            });

            const crumbs = collector.events[1].breadcrumbs;
            const consoleCrumb = crumbs.find((b) => b.category === 'console');
            expect(consoleCrumb.message).to.eq('db connection lost Error: ECONNRESET');
            expect(consoleCrumb.data.arguments[1]).to.include({ name: 'Error', message: 'ECONNRESET' });
            expect(consoleCrumb.data.arguments[1].stack).to.be.a('string').and.include('ECONNRESET');

            const httpCrumbs = crumbs.filter((b) => b.category === 'http');
            expect(httpCrumbs).to.have.lengthOf(2);
            expect(httpCrumbs[0]).to.include({ type: 'http', category: 'http', level: 'warning' });
            expect(httpCrumbs[0].data).to.deep.equal({
                'http.request.method': 'GET',
                url: `${collector.baseUrl}/status/404`,
                'url.query': 'q=1',
                status_code: 404,
            });
            expect(httpCrumbs[1]).to.include({ type: 'http', category: 'http', level: 'error' });
            expect(httpCrumbs[1].data.status_code).to.eq(500);
        } finally {
            await collector.close();
        }
    });

    it('enforces child-process exit and listener semantics for uncaughtException and unhandledRejection', async () => {
        nock.enableNetConnect('127.0.0.1');
        const collector = await startCollector();
        const url = JSON.stringify(collector.baseUrl);
        try {
            const uncaught = await runChild(`
                require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false });
                setTimeout(() => { throw new Error('uncaught kaboom'); }, 10);
            `);
            expect(uncaught.exitCode).to.eq(1);
            expect(uncaught.stderr).to.include('uncaught kaboom');

            const rejNoListener = await runChild(`
                require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false });
                Promise.reject(new Error('fatal rejection'));
            `);
            expect(rejNoListener.exitCode).to.eq(1);
            expect(rejNoListener.stderr).to.include('fatal rejection');

            const rejWithListener = await runChild(`
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false });
                let seen = null;
                process.on('uncaughtException', (err, origin) => { seen = { msg: err.message, origin }; });
                Promise.reject(new Error('delegated rejection'));
                setTimeout(async () => { await c.flush(); console.log(JSON.stringify(seen)); }, 40);
            `);
            expect(rejWithListener.exitCode).to.eq(0);
            expect(JSON.parse(rejWithListener.stdout.trim())).to.deep.equal({ msg: 'delegated rejection', origin: 'unhandledRejection' });

            expect(collector.events).to.have.lengthOf(3);
            expect(collector.events[0].level).to.eq('fatal');
            expect(collector.events[0].exception.values[0].mechanism).to.deep.equal({ type: 'auto.node.onuncaughtexception', handled: false });
            for (const ev of collector.events.slice(1)) {
                expect(ev.level).to.eq('error');
                expect(ev.extra).to.deep.equal({ unhandledPromiseRejection: true });
                expect(ev.exception.values[0].mechanism).to.deep.equal({ type: 'auto.node.onunhandledrejection', handled: false });
            }
        } finally {
            await collector.close();
        }
    });
});
