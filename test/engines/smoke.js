// Smoke test for the oldest Node version that "engines" in package.json allows. It uses only the
// installed package and Node's own modules, because the test tools need a newer Node:
//
//   npm pack && mkdir app && cd app && npm init -y && npm install ../monitorio-sdk-*.tgz
//   cp ../test/engines/smoke.js . && node smoke.js
//
// It sends everything to a server it starts on 127.0.0.1.
const assert = require('assert');
const { spawn } = require('child_process');
const http = require('http');
const zlib = require('zlib');

const INGEST_KEY = 'a'.repeat(32);

function startCollector() {
    const events = [];
    const pings = [];
    const server = http.createServer((request, response) => {
        const chunks = [];
        request.on('data', (chunk) => chunks.push(chunk));
        request.on('end', () => {
            if (request.method === 'POST') {
                const lines = zlib.gunzipSync(Buffer.concat(chunks)).toString('utf8').split('\n');
                events.push(JSON.parse(lines[2]));
            } else {
                const url = new URL(request.url, 'http://collector');
                pings.push({ state: url.searchParams.get('state'), series: url.searchParams.get('series') });
            }
            response.end('{}');
        });
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, events, pings, server }));
    });
}

function runChild(code) {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['-e', code], { cwd: __dirname, stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (chunk) => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (exitCode) => resolve({ exitCode, stderr }));
    });
}

async function main() {
    const collector = await startCollector();
    const options = { ingestKey: INGEST_KEY, ingestUrl: collector.url, release: 'smoke@1' };
    const cronitor = require('@monitorio/sdk')('api_key', options);

    // A handled error with scope data.
    cronitor.withScope(() => {
        cronitor.setTag('node', process.version);
        cronitor.setUser({ id: 'user-1' });
        cronitor.addBreadcrumb({ category: 'smoke', message: 'before the error' });
        assert.strictEqual(typeof cronitor.captureException(new Error('handled error')), 'string');
    });
    assert.strictEqual(typeof cronitor.captureMessage('a message', { level: 'warning' }), 'string');

    // A failing job: run and fail pings, and an event linked to the run by its series.
    const job = cronitor.wrap('smoke-job', async () => { throw new TypeError('job failed'); });
    await job().then(() => assert.fail('the job should reject'), (err) => assert.strictEqual(err.message, 'job failed'));
    assert.strictEqual(await cronitor.flush(5000), true);

    const byValue = (value) => collector.events.find((event) => event.exception && event.exception.values[0].value === value);
    const handled = byValue('handled error');
    assert.ok(handled, 'the handled error arrived');
    assert.strictEqual(handled.tags.node, process.version);
    assert.deepStrictEqual(handled.user, { id: 'user-1' });
    assert.strictEqual(handled.release, 'smoke@1');
    assert.strictEqual(handled.breadcrumbs[handled.breadcrumbs.length - 1].message, 'before the error');
    assert.ok(handled.exception.values[0].stacktrace.frames.some((frame) => frame.function === 'main' || /main/.test(frame.function)), 'the stack has frames');
    assert.ok(collector.events.some((event) => event.message && event.message.formatted === 'a message'), 'the message arrived');

    const failed = byValue('job failed');
    assert.ok(failed, 'the job error arrived');
    assert.strictEqual(failed.exception.values[0].type, 'TypeError');
    assert.deepStrictEqual(failed.exception.values[0].mechanism, { type: 'cronitor.wrap', handled: false });
    assert.deepStrictEqual(collector.pings.map((ping) => ping.state), ['run', 'fail']);
    assert.strictEqual(failed.tags['cronitor.series'], collector.pings[1].series);

    // An uncaught exception in another process: the event is sent and Node's exit code is kept.
    const before = collector.events.length;
    const crashed = await runChild(`
        require('@monitorio/sdk')(${JSON.stringify({ ingestKey: INGEST_KEY, ingestUrl: collector.url })});
        setTimeout(() => { throw new Error('uncaught error'); }, 10);
    `);
    assert.strictEqual(crashed.exitCode, 1);
    assert.ok(crashed.stderr.includes('uncaught error'), 'Node printed the error');
    const fatal = collector.events.slice(before);
    assert.strictEqual(fatal.length, 1);
    assert.strictEqual(fatal[0].level, 'fatal');
    assert.deepStrictEqual(fatal[0].exception.values[0].mechanism, { type: 'auto.node.onuncaughtexception', handled: false });

    collector.server.close();
    console.log(`ok: node ${process.version}, ${collector.events.length} events, ${collector.pings.length} pings`);
}

main().then(() => process.exit(0), (err) => {
    console.error(err);
    process.exit(1);
});
