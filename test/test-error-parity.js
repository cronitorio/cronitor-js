const chai = require('chai');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const nock = require('nock');
const os = require('os');
const path = require('path');
const util = require('util');
const zlib = require('zlib');
const Cronitor = require('../lib/cronitor');
const capture = require('../lib/capture');
const ingest = require('../lib/ingest');

const { expect } = chai;

function decodeEvent(rawBody) {
    const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'hex');
    return JSON.parse(zlib.gunzipSync(buf).toString('utf8').trim().split('\n')[2]);
}

function collectEvents(count) {
    const events = [];
    nock('https://ingest.monitor.io').post('/e').times(count).reply(200, (_, body) => { events.push(decodeEvent(body)); return {}; });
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
        baseUrl: `http://127.0.0.1:${server.address().port}`, events, close: () => new Promise((done) => server.close(done)),
    })));
}

function runChild(code, flags = []) {
    return runNode([...flags, '-e', code]);
}

function runNode(nodeArgs) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, nodeArgs, { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
        child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
        child.on('error', reject);
        child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
    });
}

// A Node start-up takes about 0.3 seconds on an idle machine and several times that on a loaded
// one, so tests that wait for child processes get a limit that fits a process, not a function call.
const CHILD_PROCESS_TEST_TIMEOUT_MS = 15000;

// Runs one child process against a collector of its own. Children of one test run at the same time:
// run one after another, five Node start-ups add up to most of mocha's 2 second limit.
async function runChildWithCollector(makeCode, flags = []) {
    const collector = await startCollector();
    try {
        const result = await runChild(makeCode(JSON.stringify(collector.baseUrl)), flags);
        return Object.assign(result, { events: collector.events });
    } finally {
        await collector.close();
    }
}

describe('Error Capture Parity', () => {
    beforeEach(() => { capture.resetDefaultScope(); capture.resetContextCache(); nock.disableNetConnect(); });
    afterEach(() => { capture.resetDefaultScope(); nock.cleanAll(); nock.enableNetConnect(); });

    it('isolates concurrent async and HTTP server scopes, omits empty containers, and formats os context', async () => {
        nock.enableNetConnect('127.0.0.1');
        const collector = await startCollector();
        const events = collectEvents(4);
        nock('https://ingest.monitor.io').get('/ping/api_key/scoped-job').query(true).times(2).reply(200, 'ok');
        const client = Cronitor('api_key', { ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });

        client.captureMessage('bare');
        client.setTag('base', 'global');
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        const res = await Promise.all([
            client.withScope(async () => { client.setTag('flow', 'A'); client.setUser({ id: 'uA' }); await pause(20); client.captureMessage('A'); return 'ret-A'; }),
            client.withScope(async () => { client.setTag('flow', 'B'); client.setUser({ id: 'uB' }); await pause(5); client.captureMessage('B'); return 'ret-B'; }),
        ]);
        expect(res).to.deep.equal(['ret-A', 'ret-B']);

        await client.wrap('scoped-job', async () => { client.setTag('jobTag', 'inside'); throw new Error('job boom'); }, { rethrow: false })();
        await client.flush();

        const reqClient = Cronitor('api_key', { ingestKey: 'ing_key', ingestUrl: collector.baseUrl, breadcrumbs: { http: false }, dedupe: false });
        const seenScopes = {};
        const appServer = http.createServer(async (req, res2) => {
            const who = req.url.slice(1);
            reqClient.setUser({ id: who });
            reqClient.setTag('route', who);
            await pause(who === 'A' ? 30 : 5);
            seenScopes[who] = capture.getActiveScope();
            if (who === 'A') reqClient.captureMessage('http-A');
            res2.end('ok');
        });
        await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
        try {
            const get = (p) => new Promise((r) => http.get(`http://127.0.0.1:${appServer.address().port}/${p}`, (rs) => { rs.resume(); rs.on('end', r); }));
            await Promise.all([get('A'), get('B')]);
            await reqClient.flush();
        } finally {
            await new Promise((r) => appServer.close(r));
            await collector.close();
        }

        const byMsg = Object.fromEntries(events.filter((e) => e.message).map((e) => [e.message.formatted, e]));
        expect(byMsg.bare).to.not.have.any.keys('tags', 'extra', 'user', 'breadcrumbs');
        expect(byMsg.bare.contexts.runtime).to.deep.equal({ name: 'node', version: process.version });
        if (process.platform === 'darwin') {
            expect(byMsg.bare.contexts.os).to.include({ name: 'macOS', kernel_version: os.release() });
            expect(byMsg.bare.contexts.os.version).to.not.include('Darwin Kernel');
            expect(byMsg.bare.contexts.os.build).to.be.a('string').and.not.empty;
        }
        expect(byMsg.A).to.deep.include({ tags: { base: 'global', flow: 'A' }, user: { id: 'uA' } });
        expect(byMsg.B).to.deep.include({ tags: { base: 'global', flow: 'B' }, user: { id: 'uB' } });
        expect(events.find((e) => !e.message).tags.jobTag).to.eq('inside');
        expect(seenScopes.A).to.not.equal(seenScopes.B);
        expect(seenScopes.A).to.not.have.property('request');
        expect(collector.events[0]).to.deep.include({ user: { id: 'A' } });
        expect(collector.events[0].tags.route).to.eq('A');
        expect(capture.getActiveScope().tags).to.deep.equal({ base: 'global' });
        expect(capture.getActiveScope().user).to.be.null;
    });

    it('keeps concurrent HTTP requests with streamed bodies isolated across req/res events', async () => {
        nock.enableNetConnect('127.0.0.1');
        const collector = await startCollector();
        const pause = (ms) => new Promise((r) => setTimeout(r, ms));
        const client = Cronitor('api_key', { ingestKey: 'ing_key', ingestUrl: collector.baseUrl, breadcrumbs: { http: false }, dedupe: false });
        const finishUsers = {};
        const appServer = http.createServer((req, res) => {
            const who = req.url.slice(1);
            let raw = '';
            res.on('finish', () => {
                const active = capture.getActiveScope();
                finishUsers[who] = active.user && active.user.id;
            });
            req.on('data', (chunk) => {
                raw += chunk;
            });
            req.on('end', async () => {
                const parsed = JSON.parse(raw);
                client.setUser({ id: parsed.user });
                client.setTag('route', who);
                client.addBreadcrumb({ category: 'req', message: `handling ${who}` });
                await pause(who === 'A' ? 50 : 10);
                if (who === 'A') client.captureMessage('body-A');
                res.end('ok');
            });
        });
        await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
        try {
            const port = appServer.address().port;
            const postDelayed = (who) => new Promise((resolve, reject) => {
                const payload = JSON.stringify({ user: who });
                const req = http.request({
                    host: '127.0.0.1',
                    port,
                    path: `/${who}`,
                    method: 'POST',
                    headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
                }, (res) => {
                    res.resume();
                    res.on('end', resolve);
                });
                req.on('error', reject);
                req.flushHeaders();
                setTimeout(() => req.end(payload), 20);
            });
            await Promise.all([postDelayed('A'), postDelayed('B')]);
            await client.flush();
        } finally {
            await new Promise((r) => appServer.close(r));
            await collector.close();
        }

        expect(collector.events).to.have.lengthOf(1);
        const ev = collector.events[0];
        expect(ev.user).to.deep.equal({ id: 'A' });
        expect(ev.tags.route).to.eq('A');
        expect(ev.breadcrumbs.map((b) => b.message)).to.deep.equal(['handling A']);
        expect(finishUsers).to.deep.equal({ A: 'A', B: 'B' });
    });

    it('inherits listen-time scope on HTTP requests without leaking across keep-alive requests', async () => {
        nock.enableNetConnect('127.0.0.1');
        const collector = await startCollector();
        const client = Cronitor('api_key', { ingestKey: 'ing_key', ingestUrl: collector.baseUrl, breadcrumbs: { http: false }, dedupe: false });
        let reqHasEnumEmit = false;
        let resHasEnumEmit = false;
        let appServer;
        const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
        try {
            await new Promise((resolve) => {
                client.withScope((s) => {
                    s.setTag('service', 'api');
                    s.setContext('svc', { tier: 'edge' });
                    appServer = http.createServer((req, res) => {
                        reqHasEnumEmit = reqHasEnumEmit || Object.keys(req).includes('emit');
                        resHasEnumEmit = resHasEnumEmit || Object.keys(res).includes('emit');
                        const route = req.url;
                        client.setTag('route', route);
                        if (route === '/first') {
                            client.setUser({ id: 'u1' });
                        }
                        client.captureMessage(`req:${route}`);
                        res.end('ok');
                    });
                    appServer.listen(0, '127.0.0.1', resolve);
                });
            });
            const port = appServer.address().port;
            const get = (p) => new Promise((resolve, reject) => {
                const q = http.request({ host: '127.0.0.1', port, path: p, agent }, (res) => {
                    res.resume();
                    res.on('end', resolve);
                });
                q.on('error', reject);
                q.end();
            });
            await get('/first');
            await get('/second');
            await client.flush();
        } finally {
            agent.destroy();
            if (appServer) await new Promise((r) => appServer.close(r));
            await collector.close();
        }

        expect(reqHasEnumEmit).to.be.false;
        expect(resHasEnumEmit).to.be.false;
        expect(collector.events).to.have.lengthOf(2);
        expect(collector.events[0].tags).to.deep.equal({ service: 'api', route: '/first' });
        expect(collector.events[0].user).to.deep.equal({ id: 'u1' });
        expect(collector.events[0].contexts.svc).to.deep.equal({ tier: 'edge' });
        expect(collector.events[1].tags).to.deep.equal({ service: 'api', route: '/second' });
        expect(collector.events[1]).to.not.have.property('user');
        expect(collector.events[1].contexts.svc).to.deep.equal({ tier: 'edge' });
    });

    it('matches Sentry frame shape, in_app, 50-frame cap, chain cap, and synthetic non-Error stack', async () => {
        expect(capture.deriveModule('/app/src/orders/checkout.js', '/app')).to.eq('src.orders:checkout');
        expect(capture.deriveModule('/app/node_modules/lodash/fp/add.mjs', '/app')).to.eq('lodash.fp:add');
        expect(capture.deriveModule('node:internal/modules/cjs/loader', '/app')).to.eq('loader');

        const sdkFile = path.join(__dirname, '..', 'lib', 'capture.js');
        const scopeFile = path.join(__dirname, '..', 'lib', 'scope.js');
        const parsed = capture.parseStack([
            'TypeError: boom', `    at ${sdkFile}:12:5`,
            '    at new <anonymous> (/app/app-code.js:2:50)',
            '    at tpl (views/index.ejs:1:2)',
            '    at AsyncLocalStorage.run (node:internal/async_local_storage/async_context_frame:66:14)',
            `    at IncomingMessage.scopedEmit [as emit] (${scopeFile}:274:33)`,
            '    at eval (eval at run (/app/app-code.js:3:1), <anonymous>:1:1)',
            '    at Array.reduce (<anonymous>)',
            '    at Object.<anonymous> (/app/scenarios.cjs:25:1)',
        ].join('\n'));
        expect(parsed.map((f) => [f.module, f.function, f.in_app])).to.deep.equal([
            ['scenarios', 'Object.?', true], ['<anonymous>', 'Array.reduce', false],
            ['app-code.js:3:1), <anonymous>', 'eval', false], ['index.ejs', 'tpl', false], ['app-code', 'new <anonymous>', true],
        ]);
        expect(parsed[1]).to.not.have.property('lineno');
        const deepFrames = capture.parseStack(['Error: deep', ...Array.from({ length: 70 }, (_, i) => `    at f${i} (/app/a.js:${i + 1}:1)`)].join('\n'));
        expect(deepFrames).to.have.lengthOf(50);
        expect([deepFrames[0].function, deepFrames[49].function]).to.deep.equal(['f49', 'f0']);

        const events = collectEvents(4);
        const client = Cronitor('api_key', { ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, attachStacktrace: true });
        const idAgg = client.captureException(new AggregateError([new TypeError('first'), new RangeError('second')], 'batch failed'));
        const idCause = client.captureException(new Error('root', { cause: new TypeError('cause') }), { handled: false });
        const idMsg = (function callerHelper() { return client.captureMessage('msg with stack'); })();
        const idNonErr = (function nonErrCaller() {
            return client.captureException({ name: 'LikeError', message: 'error-like', stack: 'LikeError: error-like\n    at fake (/srv/fake.js:1:2)' });
        })();
        await client.flush();

        const byId = Object.fromEntries(events.map((e) => [e.event_id, e]));
        const pick = (ev) => ev.exception.values.map(({ type, value, mechanism }) => ({ type, value, mechanism }));
        expect(pick(byId[idAgg])).to.deep.equal([
            { type: 'RangeError', value: 'second', mechanism: { type: 'chained', handled: true, source: 'errors[1]', exception_id: 2, parent_id: 0 } },
            { type: 'TypeError', value: 'first', mechanism: { type: 'chained', handled: true, source: 'errors[0]', exception_id: 1, parent_id: 0 } },
            { type: 'AggregateError', value: 'batch failed', mechanism: { type: 'generic', handled: true, exception_id: 0, is_exception_group: true } },
        ]);
        expect(pick(byId[idCause])).to.deep.equal([
            { type: 'TypeError', value: 'cause', mechanism: { type: 'chained', handled: false, source: 'cause', exception_id: 1, parent_id: 0 } },
            { type: 'Error', value: 'root', mechanism: { type: 'generic', handled: false, exception_id: 0 } },
        ]);
        const msgEx = byId[idMsg].exception.values[0];
        expect(msgEx).to.not.have.property('type');
        expect(msgEx.mechanism).to.deep.equal({ type: 'generic', handled: true, synthetic: true });
        expect(msgEx.stacktrace.frames.slice(-1)[0].function).to.eq('callerHelper');
        const sdkDir = path.join(__dirname, '..', 'lib') + path.sep;
        expect(msgEx.stacktrace.frames.some((f) => f.abs_path && f.abs_path.startsWith(sdkDir))).to.be.false;

        const nonErrEx = byId[idNonErr].exception.values[0];
        expect(nonErrEx.value).to.eq("'LikeError' captured as exception with message 'error-like'");
        expect(nonErrEx.mechanism.synthetic).to.be.true;
        expect(nonErrEx.stacktrace.frames.slice(-1)[0].function).to.eq('nonErrCaller');
    });

    it('streams context lines over 1 MB and skips non-source, minified, and out-of-range frames', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cronitor-ctx-'));
        const [longFile, bigFile, envFile, minFile] = ['long.js', 'big.cjs', '.env', 'bundle.min.js'].map((n) => path.join(tmpDir, n));
        try {
            fs.writeFileSync(longFile, `// line 1\n${'a'.repeat(120)}TARGET${'b'.repeat(120)}\n// line 3`, 'utf8');
            fs.writeFileSync(bigFile, `${'// ' + 'x'.repeat(250)}\n`.repeat(5000) + 'throw new Error("big");\n', 'utf8');
            fs.writeFileSync(envFile, 'SECRET=hunter2\n', 'utf8');
            fs.writeFileSync(minFile, 'function a(){throw 1}\n', 'utf8');
            const event = {
                exception: { values: [{ stacktrace: { frames: [
                    { abs_path: longFile, lineno: 2, colno: 125 }, { abs_path: bigFile, lineno: 5001, colno: 5 },
                    { abs_path: envFile, lineno: 1, colno: 1 }, { abs_path: minFile, lineno: 1, colno: 1 },
                    { abs_path: longFile, lineno: 2, colno: 1200 },
                ] } }] },
            };
            await capture.enrichEventContextLines(event);
            const [longFrame, bigFrame, envFrame, minFrame, wideColFrame] = event.exception.values[0].stacktrace.frames;
            expect(longFrame.context_line).to.include('TARGET').and.include('{snip}');
            expect(longFrame.pre_context).to.deep.equal(['// line 1']);
            expect(longFrame.post_context).to.deep.equal(['// line 3']);
            expect(bigFrame.context_line).to.eq('throw new Error("big");');
            for (const f of [envFrame, minFrame, wideColFrame]) expect(f).to.not.have.property('context_line');
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    it('reads source context only from regular source files of at most 10 MB that the stack names by absolute path', async function () {
        this.timeout(10000);
        capture.resetContextCache();
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cronitor-ctx-'));
        const at = (name) => path.join(tmpDir, name);
        let fifoMade = false;
        try {
            fs.writeFileSync(at('real.js'), '// one\nconst REAL = 1;\n// three\n', 'utf8');
            fs.writeFileSync(at('secret.txt'), 'first\nCANARY-linked-secret\nthird\n', 'utf8');
            fs.writeFileSync(at('.env'), 'A=1\nSECRET=CANARY-dotenv\n', 'utf8');
            fs.symlinkSync(at('real.js'), at('link-to-source.js'));
            fs.symlinkSync(at('secret.txt'), at('link-to-text.js'));
            fs.symlinkSync(at('.env'), at('link-to-env.js'));
            fs.mkdirSync(at('directory.js'));
            fs.writeFileSync(at('huge.js'), `// one\nconst CANARY_HUGE = 1;\n${`// ${'x'.repeat(96)}\n`.repeat(105000)}`, 'utf8');
            expect(fs.statSync(at('huge.js')).size).to.be.above(10 * 1024 * 1024);
            try {
                execFileSync('mkfifo', [at('pipe.js')]);
                fifoMade = true;
            } catch (_) {
                // no mkfifo on this system: the other cases still run
            }

            const names = ['real.js', 'link-to-source.js', 'link-to-text.js', 'link-to-env.js', 'directory.js', 'huge.js'];
            if (fifoMade) names.push('pipe.js');
            const frames = names.map((name) => ({ abs_path: at(name), lineno: 2, colno: 1 }));
            frames.push({ abs_path: path.relative(process.cwd(), at('real.js')), lineno: 2, colno: 1 });
            const event = { exception: { values: [{ stacktrace: { frames } }] } };

            const finished = await Promise.race([
                capture.enrichEventContextLines(event).then(() => true),
                new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
            ]);
            expect(finished, 'reading the source context came to an end').to.equal(true);

            const lines = {};
            frames.forEach((frame, i) => { lines[names[i] || 'relative path'] = frame.context_line; });
            const expected = {
                'real.js': 'const REAL = 1;',
                'link-to-source.js': 'const REAL = 1;',
                'link-to-text.js': undefined,
                'link-to-env.js': undefined,
                'directory.js': undefined,
                'huge.js': undefined,
                'relative path': undefined,
            };
            if (fifoMade) expected['pipe.js'] = undefined;
            expect(lines).to.deep.equal(expected);
            expect(JSON.stringify(event)).to.not.include('CANARY');
        } finally {
            if (fifoMade) {
                // A reader that is still waiting for the pipe gets its end of file.
                try {
                    fs.closeSync(fs.openSync(at('pipe.js'), fs.constants.O_RDWR | fs.constants.O_NONBLOCK));
                } catch (_) {
                    // nothing was waiting
                }
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
            capture.resetContextCache();
        }
    });

    it('applies ignoreErrors, fail-closed non-blocking beforeSend, and Sentry-shaped sync dedupe', async () => {
        const events = collectEvents(6);
        const warnings = [];
        const origWarn = console.warn;
        console.warn = (...args) => warnings.push(util.format(...args));
        try {
            const client = Cronitor('api_key', {
                ingestKey: 'ing_key', breadcrumbs: false, ignoreErrors: ['benign noise', /^TypeError: ignore me/],
                async beforeSend(event, hint) {
                    const msg = event.message && event.message.formatted;
                    if (msg === 'hang-forever') return new Promise(() => {});
                    if (msg === 'drop-null') return null;
                    if (msg === 'drop-false') return false;
                    if (msg === 'throw-hook') throw new Error('hook failed');
                    return { ...event, tags: { ...event.tags, touched: hint.event_id } };
                },
            });

            expect(client.captureMessage('some benign noise')).to.be.null;
            expect(client.captureException(new TypeError('ignore me'))).to.be.null;
            const idKeepCause = client.captureException(new Error('checkout failed', { cause: new TypeError('ignore me') }));
            client.captureMessage('hang-forever');
            client.captureMessage('drop-null');
            client.captureMessage('drop-false');
            client.captureMessage('throw-hook');

            const ids = [null, null, ['custom']].map((fp) => client.captureMessage('same-msg', fp ? { fingerprint: fp } : {}));
            expect([Boolean(ids[0]), ids[1], Boolean(ids[2])]).to.deep.equal([true, null, true]);
            expect((function otherCaller() { return client.captureMessage('same-msg'); })()).to.be.a('string');

            const save = (cause) => new Error('save failed', { cause });
            expect(client.captureException(save(new TypeError('c1')))).to.be.a('string');
            expect(client.captureException(save(new RangeError('c2')))).to.be.a('string');

            expect(await client.flush(200)).to.be.false;
            const labels = events.map((e) => (e.message ? e.message.formatted : e.exception.values.slice(-1)[0].value)).sort();
            expect(labels).to.deep.equal(['checkout failed', 'same-msg', 'same-msg', 'same-msg', 'save failed', 'save failed']);
            expect(events.find((e) => e.event_id === idKeepCause).tags.touched).to.eq(idKeepCause);
            expect(warnings).to.have.lengthOf(1);
            expect(warnings[0]).to.include('beforeSend');
        } finally {
            console.warn = origWarn;
        }
    });

    it('records side-effect-free console/http breadcrumbs and trims oversize breadcrumbs/contexts', async () => {
        nock.enableNetConnect('127.0.0.1');
        const collector = await startCollector();
        try {
            const client = Cronitor('api_key', { ingestKey: 'ing_key', ingestUrl: collector.baseUrl, breadcrumbs: { console: true, http: true } });

            await client.withScope(async () => {
                let getterCalls = 0;
                const traps = [];
                const [origErr, origOut] = [process.stderr.write, process.stdout.write];
                process.stderr.write = () => true;
                process.stdout.write = () => true;
                try {
                    console.error('db connection lost', new Error('ECONNRESET'));
                    console.log({ get lazy() { getterCalls += 1; return 1; } }, new Proxy({ a: 1 }, {
                        ownKeys(t) { traps.push('ownKeys'); return Reflect.ownKeys(t); },
                        get(t, k) { traps.push(String(k)); return Reflect.get(t, k); },
                    }), Buffer.alloc(1024));
                    console.assert(true, 'passing');
                    console.assert(false, 'failed check');
                    console.log([1, [2, [3, [4, [5, [6]]]]]]);
                } finally {
                    process.stderr.write = origErr;
                    process.stdout.write = origOut;
                }
                expect(getterCalls).to.eq(0);
                expect(traps).to.deep.equal([]);

                await new Promise((r, rej) => http.get(`${collector.baseUrl}/status/404?q=1`, (rs) => { rs.resume(); rs.on('end', r); }).on('error', rej));
                await fetch(`${collector.baseUrl}/status/500?x=2`);
                await new client.Monitor('my-job').ping({ state: 'ok' });
                client.captureMessage('first');
                await client.flush();
                client.captureMessage('second');
                await client.flush();
            });

            const crumbs = collector.events[1].breadcrumbs;
            const consoleCrumbs = crumbs.filter((b) => b.category === 'console');
            expect(consoleCrumbs[0].message).to.eq('db connection lost Error: ECONNRESET');
            expect(consoleCrumbs[0].data.arguments[1]).to.include({ name: 'Error', message: 'ECONNRESET' });
            expect(consoleCrumbs[1].message).to.include('[Proxy]').and.include('[Buffer 1024 bytes]');
            expect(consoleCrumbs[2]).to.include({ level: 'error', message: 'Assertion failed: failed check' });
            expect(consoleCrumbs[3].message).to.eq('1,2,3,4,5,6');

            const httpCrumbs = crumbs.filter((b) => b.category === 'http');
            expect(httpCrumbs).to.have.lengthOf(2);
            expect(httpCrumbs[0].data).to.deep.equal({ 'http.request.method': 'GET', url: `${collector.baseUrl}/status/404`, 'url.query': 'q=[Filtered]', status_code: 404 });
            expect(httpCrumbs[1].data.status_code).to.eq(500);

            const trimmed = ingest.eventBytes({
                event_id: 'b'.repeat(32),
                breadcrumbs: Array.from({ length: 80 }, (_, i) => ({ message: `b${i}-${'x'.repeat(20000)}` })),
                contexts: { runtime: { name: 'node' }, huge: { blob: 'y'.repeat(1000 * 1024) } },
            });
            expect(trimmed.length).to.be.at.most(ingest.MAX_EVENT_BYTES);
            expect(JSON.parse(trimmed.toString('utf8')).contexts).to.deep.equal({ runtime: { name: 'node' } });
        } finally {
            await collector.close();
        }
    });

    it('enforces child-process exit, monitor, mode, and primitive-rethrow semantics', async function () {
        this.timeout(CHILD_PROCESS_TEST_TIMEOUT_MS);
        nock.enableNetConnect('127.0.0.1');
        const [uncaught, rejListenerThrows, rejNonErr, strictLive, wrapPrim] = await Promise.all([
            runChildWithCollector((url) => `
                require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false, shutdownTimeout: 250, beforeSend: () => new Promise(() => {}) });
                process.on('uncaughtExceptionMonitor', (e) => console.log('MON:' + e.message));
                setTimeout(() => { throw new Error('uncaught kaboom'); }, 10);
                setTimeout(() => { throw new Error('second ignored'); }, 25);
            `),
            runChildWithCollector((url) => `
                require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false });
                process.on('uncaughtException', () => { throw new Error('listener broke'); });
                Promise.reject(new Error('fatal rejection'));
            `),
            runChildWithCollector((url) => `
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false });
                let seen = null;
                process.on('uncaughtException', (err, origin) => { seen = { code: err.code, origin }; });
                Promise.reject('rejstr');
                setTimeout(async () => { await c.flush(); console.log(JSON.stringify(seen)); }, 40);
            `),
            runChildWithCollector((url) => `
                require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false });
                process.on('uncaughtException', (e, o) => console.log('UC:' + e.message + ':' + o));
                Promise.reject(new Error('strict rej'));
                setTimeout(() => console.log('ALIVE'), 60);
            `, ['--unhandled-rejections=strict']),
            runChildWithCollector((url) => `
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false, dedupe: false });
                c.Monitor.prototype.ping = async () => {};
                c.wrap('pjob', async () => { throw 'prim fail'; })();
            `),
        ]);

        expect(uncaught.exitCode).to.eq(1);
        expect(uncaught.stdout.trim().split('\n').filter((l) => l === 'MON:uncaught kaboom')).to.have.lengthOf(1);
        expect(uncaught.stderr).to.include('uncaught kaboom').and.not.include('second ignored');

        expect(rejListenerThrows.exitCode).to.eq(7);
        expect(rejListenerThrows.stderr).to.include('listener broke');

        expect(rejNonErr.exitCode).to.eq(0);
        expect(JSON.parse(rejNonErr.stdout.trim())).to.deep.equal({ code: 'ERR_UNHANDLED_REJECTION', origin: 'unhandledRejection' });

        expect(strictLive.exitCode).to.eq(0);
        expect(strictLive.stdout).to.include('UC:strict rej:unhandledRejection').and.include('ALIVE');

        expect(wrapPrim.exitCode).to.eq(1);
        expect(wrapPrim.events).to.have.lengthOf(1);
        expect(wrapPrim.events[0].exception.values[0].mechanism.type).to.eq('cronitor.wrap');
    });

    it('dedupes awaited wrap() primitive rejections without suppressing unrelated captures', async function () {
        this.timeout(CHILD_PROCESS_TEST_TIMEOUT_MS);
        nock.enableNetConnect('127.0.0.1');
        const [awaited, unrelated, handledThenUnrelated, nested] = await Promise.all([
            runChildWithCollector((url) => `
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false, dedupe: false });
                c.Monitor.prototype.ping = async () => {};
                const job = c.wrap('pjob', async () => { throw 'prim fail'; });
                (async function main() { await job(); })();
            `),
            runChildWithCollector((url) => `
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false, dedupe: false });
                c.captureException('timeout');
                setTimeout(() => Promise.reject('timeout'), 50);
            `),
            runChildWithCollector((url) => `
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false, dedupe: false });
                c.Monitor.prototype.ping = async () => {};
                const job = c.wrap('pjob', async () => { throw 'timeout'; });
                job().catch(() => {});
                setTimeout(() => Promise.reject('timeout'), 50);
            `),
            runChildWithCollector((url) => `
                const c = require('./lib/cronitor')({ ingestKey: 'ing_key', ingestUrl: ${url}, breadcrumbs: false, dedupe: false });
                c.Monitor.prototype.ping = async () => {};
                process.on('unhandledRejection', () => {});
                const inner = c.wrap('inner', async () => { throw 'inner str'; });
                const outer = c.wrap('outer', async () => { await inner(); });
                (async () => { await outer(); })();
                setTimeout(() => Promise.reject('inner str'), 50);
                setTimeout(() => c.flush(500), 150);
            `),
        ]);

        expect(awaited.exitCode).to.eq(1);
        expect(awaited.events).to.have.lengthOf(1);
        expect(awaited.events[0].exception.values[0].mechanism.type).to.eq('cronitor.wrap');

        expect(unrelated.exitCode).to.eq(1);
        expect(unrelated.events).to.have.lengthOf(2);
        expect(unrelated.events.map((e) => e.exception.values[0].mechanism.type)).to.deep.equal([
            'generic',
            'auto.node.onunhandledrejection',
        ]);

        expect(handledThenUnrelated.exitCode).to.eq(1);
        expect(handledThenUnrelated.events).to.have.lengthOf(2);
        expect(handledThenUnrelated.events.map((e) => e.exception.values[0].mechanism.type)).to.deep.equal([
            'cronitor.wrap',
            'auto.node.onunhandledrejection',
        ]);

        expect(nested.exitCode).to.eq(0);
        expect(nested.events).to.have.lengthOf(2);
        expect(nested.events.map((e) => [e.exception.values[0].mechanism.type, e.tags && e.tags['cronitor.monitor']])).to.deep.equal([
            ['cronitor.wrap', 'inner'],
            ['auto.node.onunhandledrejection', undefined],
        ]);
    });

    // F2, F3: with @sentry/node or a second copy of the SDK in the process, server.emit gained a
    // wrapper on every request, until the call stack overflowed after about 1,500 requests.
    for (const setup of ['rewrapper-first', 'rewrapper-last', 'two-copies']) {
        it(`wraps server.emit once per server, so the call stack stays as deep after 5,000 requests (${setup})`, async function () {
            this.timeout(CHILD_PROCESS_TEST_TIMEOUT_MS * 2);
            const child = await runNode([path.join(__dirname, 'support', 'server-emit-child.js'), setup, '5000']);
            const result = JSON.parse(child.stdout.trim().split('\n').pop());
            expect(result.error).to.equal(null);
            expect(result.requests).to.equal(5000);
            expect(result.depths['5000']).to.equal(result.depths['10']);
            expect(result.depths['1000']).to.equal(result.depths['10']);
            expect(result.leakedTags).to.equal(0);
        });
    }

    // F13: before Node 15 an unhandled rejection is a warning, not an error that ends the process.
    it('reads the unhandled-rejections mode of the running Node version', () => {
        const { getUnhandledRejectionMode } = require('../lib/handlers');
        expect(getUnhandledRejectionMode([], '', '14.21.3')).to.equal('default');
        expect(getUnhandledRejectionMode([], '', '12.22.12')).to.equal('default');
        expect(getUnhandledRejectionMode([], '', '15.0.0')).to.equal('throw');
        expect(getUnhandledRejectionMode([], '', '22.23.5')).to.equal('throw');
        expect(getUnhandledRejectionMode(['--unhandled-rejections=strict'], '', '14.21.3')).to.equal('strict');
        expect(getUnhandledRejectionMode([], '--unhandled-rejections=warn', '14.21.3')).to.equal('warn');
        expect(getUnhandledRejectionMode([], '')).to.equal(Number(process.versions.node.split('.')[0]) < 15 ? 'default' : 'throw');
    });

    // F11: an event whose beforeSend never settled kept one of the 64 sending slots for good.
    it('gives up on a beforeSend that does not settle within ingestTimeout, and drops that event', async () => {
        const events = collectEvents(1);
        const warnings = [];
        const realWarn = console.warn;
        console.warn = (...args) => warnings.push(args.join(' '));
        try {
            const client = Cronitor('api_key', {
                ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, ingestTimeout: 40,
                beforeSend: (event) => (event.tags && event.tags.hang ? new Promise(() => {}) : event),
            });
            for (let i = 0; i < 64; i += 1) {
                expect(client.captureException(new Error(`hang ${i}`), { tags: { hang: '1' } })).to.be.a('string');
            }
            expect(client.captureException(new Error('queue is full'))).to.equal(null);
            expect(await client.flush(1000)).to.equal(true);
            expect(client.captureException(new Error('healthy'))).to.be.a('string');
            expect(await client.flush(1000)).to.equal(true);
        } finally {
            console.warn = realWarn;
        }
        expect(events.map((e) => e.exception.values[0].value)).to.deep.equal(['healthy']);
        // Only this client's warning is counted (it names the 40 ms). An earlier test leaves a beforeSend
        // that never settles, and that client's warning, after the default 5000 ms, can come at any time.
        expect(warnings.filter((w) => w.includes('beforeSend did not settle within 40 ms'))).to.have.lengthOf(1);
    });

    // F10: process-level events and automatic breadcrumbs followed the client created last.
    it('applies each client\'s own process-handler and breadcrumb options when a process has two clients', async function () {
        this.timeout(CHILD_PROCESS_TEST_TIMEOUT_MS);
        nock.enableNetConnect('127.0.0.1');
        const [optedIn, optedOut] = await Promise.all([startCollector(), startCollector()]);
        try {
            const child = await runChild(`
                const Cronitor = require('./lib/cronitor');
                const optedIn = Cronitor({ ingestKey: 'ing_key_a', ingestUrl: ${JSON.stringify(optedIn.baseUrl)}, dedupe: false,
                    beforeBreadcrumb: (crumb) => (String(crumb.message).includes('secret') ? null : crumb) });
                const optedOut = Cronitor({ ingestKey: 'ing_key_b', ingestUrl: ${JSON.stringify(optedOut.baseUrl)}, dedupe: false,
                    captureUnhandledRejections: false, captureUncaughtExceptions: false });
                process.on('unhandledRejection', () => {});
                console.log('secret line');
                console.log('plain line');
                Promise.reject(new Error('rejected'));
                setTimeout(async () => {
                    optedIn.captureException(new Error('through opted-in'));
                    optedOut.captureException(new Error('through opted-out'));
                    await Promise.all([optedIn.flush(), optedOut.flush()]);
                }, 50);
            `);
            expect(child.exitCode).to.equal(0);
            const summary = (events) => events.map((e) => [e.exception.values[0].value, (e.breadcrumbs || []).map((c) => c.message)]);
            expect(summary(optedIn.events)).to.deep.equal([['rejected', ['plain line']], ['through opted-in', ['plain line']]]);
            expect(summary(optedOut.events)).to.deep.equal([['through opted-out', ['plain line']]]);
        } finally {
            await Promise.all([optedIn.close(), optedOut.close()]);
        }
    });

    // F5: Node removes a once listener before it calls it. A handler that looks for other listeners
    // only when its own turn comes no longer sees the once listener that just handled the error.
    describe('a program with its own uncaughtException or unhandledRejection listener', () => {
        const child = path.join(__dirname, 'support', 'own-listener-child.js');
        const lastErrorLine = (stderr) => (stderr.match(/^Error: boom \d+$/m) || [null])[0];

        for (const eventName of ['uncaughtException', 'unhandledRejection']) {
            for (const [mode, errors] of [['once-before', 1], ['once-before', 2], ['prepend-once-after', 1], ['prepend-once-after', 2], ['once-after', 2], ['on-before', 2]]) {
                it(`ends like plain Node: ${eventName}, ${mode}, ${errors} error(s)`, async function () {
                    this.timeout(CHILD_PROCESS_TEST_TIMEOUT_MS);
                    nock.enableNetConnect('127.0.0.1');
                    const collector = await startCollector();
                    try {
                        const [plain, withSdk] = await Promise.all([
                            runNode([child, eventName, mode, String(errors), 'plain']),
                            runNode([child, eventName, mode, String(errors), 'sdk', collector.baseUrl]),
                        ]);
                        expect(withSdk.stdout).to.equal(plain.stdout);
                        expect(withSdk.exitCode).to.equal(plain.exitCode);
                        expect(lastErrorLine(withSdk.stderr)).to.equal(lastErrorLine(plain.stderr));
                        expect(collector.events.map((e) => e.exception.values[0].value)).to.deep.equal(
                            Array.from({ length: errors }, (_, i) => `boom ${i + 1}`)
                        );
                    } finally {
                        await collector.close();
                    }
                });
            }
        }
    });
});
