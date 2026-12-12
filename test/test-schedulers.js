const chai = require('chai');
const fs = require('fs');
const { createRequire } = require('module');
const nock = require('nock');
const path = require('path');
const Cronitor = require('../lib/cronitor');

const { expect } = chai;

// Resolves with the ping states received for a monitor key once `count` pings have arrived.
function pings(key, count) {
    const states = [];
    return new Promise((resolve) => {
        nock('https://ingest.monitor.io')
            .get(`/ping/api_key/${key}`)
            .query(true)
            .times(count)
            .reply(function (uri) {
                states.push(/[?&]state=([^&]+)/.exec(uri)[1]);
                if (states.length === count) resolve(states);
                return [200, 'ok'];
            });
    });
}

describe('Monitor key from the job', () => {
    afterEach(() => nock.cleanAll());

    it('wrap(fn) uses the name of the function as the monitor key', async () => {
        const received = pings('nightlySync', 2);
        const client = Cronitor('api_key');

        const out = await client.wrap(async function nightlySync(a, b) { return a + b; })(1, 2);

        expect(out).to.eq(3);
        expect(await received).to.deep.equal(['run', 'complete']);
    });

    it('wrap(fn, { name }) uses the name option before the function name', async () => {
        const received = pings('nightly-sync', 2);
        const client = Cronitor('api_key');

        await client.wrap(function nightlySync() {}, { name: 'nightly-sync' })();

        expect(await received).to.deep.equal(['run', 'complete']);
    });

    it('wrap(fn) throws a ConfigError for a function with no name', () => {
        const client = Cronitor('api_key');

        expect(() => client.wrap(() => {})).to.throw(Cronitor.ConfigError, /named function/);
    });

    it('calls the wrapped function with the this value of the call', async () => {
        const received = pings('whoAmI', 2);
        const client = Cronitor('api_key');
        const owner = { id: 7, whoAmI: client.wrap(function whoAmI() { return this.id; }) };

        expect(await owner.whoAmI()).to.eq(7);
        await received;
    });
});

describe('wraps() drop-in schedulers', () => {
    afterEach(() => nock.cleanAll());

    it('node-cron: schedule(expression, fn, options) keeps the library signature', async () => {
        const received = pings('sendInvoices', 2);
        const calls = [];
        const lib = {
            schedule: (expression, job, options) => { calls.push({ expression, job, options }); return 'task'; },
            validate: () => true,
        };
        const client = Cronitor('api_key');

        const cron = client.wraps(lib);
        const options = { timezone: 'UTC' };
        const task = cron.schedule('*/5 * * * *', function sendInvoices() {}, options);

        expect(task).to.eq('task');
        expect(cron.validate()).to.be.true;
        expect(calls[0].expression).to.eq('*/5 * * * *');
        expect(calls[0].options).to.equal(options);
        await calls[0].job();
        expect(await received).to.deep.equal(['run', 'complete']);
    });

    it('node-cron: options.name is the monitor key, and a failed job does not reject', async () => {
        const received = pings('send-invoices', 2);
        let scheduled = null;
        const client = Cronitor('api_key');

        const cron = client.wraps({ schedule: (expression, job) => { scheduled = job; } });
        cron.schedule('* * * * *', () => { throw new Error('job failed'); }, { name: 'send-invoices' });

        expect(await scheduled()).to.equal(undefined);
        expect(await received).to.deep.equal(['run', 'fail']);
    });

    it('a job with no name and no named function is refused when it is scheduled', () => {
        const client = Cronitor('api_key');
        const cron = client.wraps({ schedule: () => {} });

        expect(() => cron.schedule('* * * * *', () => {})).to.throw(Cronitor.ConfigError, /named function/);
    });

    it('cron: new CronJob(cronTime, onTick) is monitored under the function name', async () => {
        const received = pings('sendReport', 2);
        const client = Cronitor('api_key');
        const lib = require('cron');

        const { CronJob, CronTime } = client.wraps(lib);
        let context = null;
        const job = new CronJob('0 0 1 1 *', function sendReport() { context = this; });
        job.fireOnTick();

        expect(await received).to.deep.equal(['run', 'complete']);
        expect(job).to.be.an.instanceof(lib.CronJob);
        expect(context).to.equal(job);
        expect(CronTime).to.equal(lib.CronTime);
    });

    it('cron: CronJob.from({ name }) is monitored under the name', async () => {
        const received = pings('send-report', 2);
        const client = Cronitor('api_key');

        const { CronJob } = client.wraps(require('cron'));
        const job = CronJob.from({ cronTime: '0 0 1 1 *', onTick: () => {}, name: 'send-report' });
        job.fireOnTick();

        expect(await received).to.deep.equal(['run', 'complete']);
    });

    it('Bun: wraps(Bun) monitors jobs passed to Bun.cron', async () => {
        const received = pings('sendDigest', 2);
        const calls = [];
        const nativeCron = function (...args) { calls.push(args); return 'job'; };
        nativeCron.parse = () => 'next run';
        const bun = { cron: nativeCron };
        const client = Cronitor('api_key');

        const wrapped = client.wraps(bun);
        client.wraps(bun);

        expect(bun.cron).to.not.equal(nativeCron);
        expect(wrapped.cron).to.equal(bun.cron);
        expect(bun.cron.parse()).to.eq('next run');

        expect(bun.cron('* * * * *', function sendDigest() {})).to.eq('job');
        expect(calls[0][0]).to.eq('* * * * *');
        await calls[0][1]();
        expect(await received).to.deep.equal(['run', 'complete']);
    });

    it('Bun: a job registered with the operating system is passed through unchanged', () => {
        const calls = [];
        const bun = { cron: (...args) => { calls.push(args); } };
        const client = Cronitor('api_key');

        client.wraps(bun);
        bun.cron('./worker.ts', '30 2 * * 1', 'weekly-report');

        expect(calls[0]).to.deep.equal(['./worker.ts', '30 2 * * 1', 'weekly-report']);
    });
});

describe('Bundled runtimes', () => {
    it('loads the capture module where __dirname is not defined', () => {
        const file = path.join(__dirname, '..', 'lib', 'capture.js');
        const load = new Function('require', 'module', 'exports', fs.readFileSync(file, 'utf8'));
        const mod = { exports: {} };

        expect(() => load(createRequire(file), mod, mod.exports)).to.not.throw();
    });
});
