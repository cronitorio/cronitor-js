// Run with --expose-gc. An application starts a background interval inside its first request, a common
// way to start a cache refresh. The interval inherits the async context of that request. This script
// prints, as one line of JSON, whether the request objects can still be reached after their responses
// ended, and the event of an error that the interval reports later.
const express = require('express');
const http = require('http');
const zlib = require('zlib');
const Cronitor = require('../../lib/cronitor');

const BODY_BYTES = 2 * 1024 * 1024;

function startSink() {
    const events = [];
    const server = http.createServer((request, response) => {
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            events.push(JSON.parse(zlib.gunzipSync(Buffer.concat(chunks)).toString('utf8').split('\n')[2]));
            response.end('{}');
        });
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, events })));
}

function post(port, path, body, { abortAfterMs = null } = {}) {
    return new Promise((resolve) => {
        const request = http.request({
            host: '127.0.0.1',
            port,
            method: 'POST',
            path,
            headers: { 'content-type': 'application/json', cookie: 'theme=dark', 'x-forwarded-for': '203.0.113.50', connection: 'close' },
        }, (response) => { response.resume(); response.on('end', resolve); });
        request.on('error', resolve);
        request.end(body);
        if (abortAfterMs !== null) {
            setTimeout(() => request.destroy(), abortAfterMs);
        }
    });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
    const sink = await startSink();
    const cronitor = Cronitor({
        ingestKey: 'a'.repeat(32),
        ingestUrl: `http://127.0.0.1:${sink.server.address().port}`,
        breadcrumbs: false,
        sendDefaultPii: true,
    });
    const app = express();
    app.use(express.json({ limit: '20mb' }));

    const requests = {};
    const timers = [];
    let failNow = false;
    app.post('/upload/:name', (req, res) => {
        requests[req.params.name] = new WeakRef(req);
        if (req.params.name === 'first') {
            timers.push(setInterval(() => {
                if (failNow) {
                    failNow = false;
                    cronitor.captureException(new Error('cache refresh failed'));
                }
            }, 20));
        }
        if (req.params.name === 'aborted') {
            // The client goes away before this handler answers, and the handler never answers.
            timers.push(setInterval(() => {}, 1000));
            return;
        }
        res.json({ bytes: req.body.blob.length });
    });
    cronitor.setupExpressErrorHandler(app);

    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    const { port } = server.address();
    const body = (marker) => JSON.stringify({ email: `${marker}@example.com`, blob: 'x'.repeat(BODY_BYTES) });

    await post(port, '/upload/first?session=first-user', body('first'));
    await post(port, '/upload/second', body('second'));
    await post(port, '/upload/aborted', body('aborted'), { abortAfterMs: 150 });
    await sleep(100);
    for (let i = 0; i < 3; i += 1) {
        global.gc();
        await sleep(20);
    }
    const reachable = {};
    for (const name of Object.keys(requests)) {
        reachable[name] = requests[name].deref() !== undefined;
    }

    failNow = true;
    await sleep(100);
    await cronitor.flush(3000);

    timers.forEach(clearInterval);
    server.close();
    sink.server.close();
    console.log(JSON.stringify({ reachable, events: sink.events }));
}

main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
});
