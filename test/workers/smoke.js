// Run with Node: `node test/workers/smoke.js`. Starts the Worker in the local Workers runtime
// (wrangler dev), fires its scheduled handler twice and checks what reached a local collector.
const assert = require('assert');
const { spawn } = require('child_process');
const http = require('http');
const zlib = require('zlib');

const WRANGLER = 'wrangler@4.171.0';
const WORKER_PORT = 8799;

const pings = [];
const events = [];
const collector = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
        const url = new URL(request.url, 'http://collector');
        if (request.method === 'POST') {
            const lines = zlib.gunzipSync(Buffer.concat(chunks)).toString('utf8').split('\n');
            events.push(JSON.parse(lines[2]));
        } else {
            pings.push(`${url.pathname.split('/').pop()}:${url.searchParams.get('state')}`);
        }
        response.end('ok');
    });
});

async function until(check, timeoutMs, what) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await check()) return;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`Timed out waiting for ${what}`);
}

async function main() {
    await new Promise((resolve) => collector.listen(0, '127.0.0.1', resolve));
    const ingestUrl = `http://127.0.0.1:${collector.address().port}`;
    const worker = `http://127.0.0.1:${WORKER_PORT}`;

    const wrangler = spawn('npx', [
        '--yes', WRANGLER, 'dev', '--test-scheduled', '--ip', '127.0.0.1', '--port', String(WORKER_PORT),
        '--var', 'CRONITOR_API_KEY:api_key',
        '--var', `CRONITOR_INGEST_KEY:${'a'.repeat(32)}`,
        '--var', `CRONITOR_INGEST_URL:${ingestUrl}`,
    ], { cwd: __dirname, stdio: 'inherit', detached: true, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });

    try {
        await until(() => fetch(`${worker}/__scheduled?cron=*/5+*+*+*+*`).then((r) => r.ok, () => false), 120000, 'the Worker');
        await fetch(`${worker}/__scheduled?cron=0+0+*+*+*`);
        await until(() => pings.includes('nightlySync:fail') && events.length === 2, 20000, 'the fail ping and the two events');
    } finally {
        process.kill(-wrangler.pid);
        collector.close();
    }

    assert.deepStrictEqual(pings.slice(0, 2), ['nightlySync:run', 'nightlySync:complete']);
    assert.deepStrictEqual(pings.slice(-2), ['nightlySync:run', 'nightlySync:fail']);
    // The run that succeeds captures a message. The run that fails sends its error.
    const message = events.find((event) => event.message);
    const failure = events.find((event) => !event.message);
    assert.strictEqual(message.message.formatted, 'sync is slow');
    assert.strictEqual(message.level, 'warning');
    assert.strictEqual(message.tags['cronitor.monitor'], 'nightlySync');
    assert.strictEqual(failure.exception.values[0].value, 'sync failed');
    assert.strictEqual(failure.tags['cronitor.monitor'], 'nightlySync');
    console.log(`ok: ${pings.join(' ')}, 2 events`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
