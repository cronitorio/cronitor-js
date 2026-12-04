// Run with Bun: `bun test/bun/smoke.js`. Schedules real Bun.cron jobs, so it takes up to a minute.
const assert = require('assert');

const seen = [];
const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
        const url = new URL(request.url);
        seen.push(`${url.pathname.split('/').pop()}:${url.searchParams.get('state')}`);
        return new Response('ok');
    },
});

const cronitor = require('../../lib/cronitor')('api_key', { ingestUrl: `http://127.0.0.1:${server.port}` });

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

    const worker = { scheduled: cronitor.wrap(async function exportedJob(controller) { return controller.cron; }) };
    assert.strictEqual(await worker.scheduled({ cron: '0 0 * * *' }), '0 0 * * *');
    await waitFor(['exportedJob:run', 'exportedJob:complete'], 5000);

    const jobs = [
        Bun.cron('* * * * *', function namedJob() {}),
        Bun.cron('* * * * *', () => { throw new Error('job failed'); }, { name: 'failing-job' }),
    ];
    assert.strictEqual(typeof jobs[0].stop, 'function', 'Bun.cron returns its job');
    await waitFor(['namedJob:run', 'namedJob:complete', 'failing-job:run', 'failing-job:fail'], 70000);

    jobs.forEach((job) => job.stop());
    server.stop(true);
    console.log(`ok: ${seen.join(' ')}`);
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
