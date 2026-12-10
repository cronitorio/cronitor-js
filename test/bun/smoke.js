// Run with Bun: `bun test/bun/smoke.js`. Schedules real Bun.cron jobs, so it takes up to a minute.
const assert = require('assert');
const zlib = require('zlib');

const seen = [];
const events = [];
const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(request) {
        const url = new URL(request.url);
        if (request.method === 'POST') {
            const lines = zlib.gunzipSync(Buffer.from(await request.arrayBuffer())).toString('utf8').split('\n');
            events.push(JSON.parse(lines[2]));
        } else {
            seen.push(`${url.pathname.split('/').pop()}:${url.searchParams.get('state')}`);
        }
        return new Response('ok');
    },
});

const cronitor = require('../../lib/cronitor')('api_key', {
    ingestKey: '0'.repeat(32),
    ingestUrl: `http://127.0.0.1:${server.port}`,
});

async function waitFor(expected, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (expected.every((ping) => seen.includes(ping))) return;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`Timed out waiting for ${expected.join(', ')}; received ${seen.join(', ')}`);
}

(async () => {
    const nativeCron = Bun.cron;
    cronitor.wraps(Bun);
    assert.notStrictEqual(Bun.cron, nativeCron, 'Bun.cron is replaced');
    assert.ok(Bun.cron.parse('* * * * *') instanceof Date, 'Bun.cron.parse still works');

    const worker = {
        scheduled: cronitor.wrap(async function exportedJob(controller) {
            cronitor.captureMessage('export is slow', { level: 'warning' });
            return controller.cron;
        }),
    };
    assert.strictEqual(await worker.scheduled({ cron: '0 0 * * *' }), '0 0 * * *');
    await waitFor(['exportedJob:run', 'exportedJob:complete'], 5000);

    // The message captured inside the job reaches the collector with the monitor of that job.
    await cronitor.flush();
    const messages = events.filter((event) => event.message);
    assert.strictEqual(messages.length, 1, `one message event, received ${JSON.stringify(events)}`);
    assert.strictEqual(messages[0].message.formatted, 'export is slow');
    assert.strictEqual(messages[0].level, 'warning');
    assert.strictEqual(messages[0].tags['cronitor.monitor'], 'exportedJob');

    const jobs = [
        Bun.cron('* * * * *', function namedJob() {}),
        Bun.cron('* * * * *', () => { throw new Error('job failed'); }, { name: 'failing-job' }),
    ];
    assert.strictEqual(typeof jobs[0].stop, 'function', 'Bun.cron returns its job');
    await waitFor(['namedJob:run', 'namedJob:complete', 'failing-job:run', 'failing-job:fail'], 70000);

    jobs.forEach((job) => job.stop());
    server.stop(true);
    console.log(`ok: ${seen.join(' ')}, 1 message event`);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
