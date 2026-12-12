const Monitor = require('../lib/monitor'),
    chai = require('chai'),
    sinon = require('sinon'),
    sinonChai = require('sinon-chai'),
    sinonStubPromise = require('sinon-stub-promise'),
    fs = require('fs').promises,
    yaml = require('js-yaml'),
    nock = require('nock'),
    util = require('util'),
    expect = chai.expect;


sinonStubPromise(sinon);
chai.use(sinonChai);

const cronitor = require('../lib/cronitor')('apiKey123');

describe('Package exports', () => {
    it('exports the package entry points and named aliases', () => {
        const sdk = require('../lib/cronitor');
        expect(require('@monitorio/sdk')).to.eq(sdk);
        expect(sdk.Monitorio).to.eq(sdk);
        expect(sdk.Cronitor).to.eq(sdk);
        expect(require('@monitorio/sdk/lib/monitor')).to.eq(Monitor);
        expect(require('@monitorio/sdk/lib/errors.js')).to.eq(require('../lib/errors'));
        expect(require('@monitorio/sdk/package.json').name).to.eq('@monitorio/sdk');
    });
});

describe('Printing a client', () => {
    const API_KEY = 'a9c1a9c1a9c1a9c1a9c1a9c1a9c1a9c1';
    const INGEST_KEY = '1a2b3c4d5e6f70811a2b3c4d5e6f7081';
    const BASIC = Buffer.from(`${API_KEY}:`).toString('base64');
    let previousApi;

    beforeEach(() => {
        previousApi = Monitor._api;
    });

    afterEach(() => {
        Monitor._api = previousApi;
    });

    function printed(value) {
        return [
            util.inspect(value),
            util.inspect(value, { depth: 10 }),
            util.inspect(value, { depth: 10, showHidden: true }),
            util.format('%s %o %O %j', value, value, value, value),
            JSON.stringify(value) || '',
        ].join('\n');
    }

    it('keeps the API key and the ingest key out of util.inspect, console.log and JSON.stringify', () => {
        const client = require('../lib/cronitor')(API_KEY, { ingestKey: INGEST_KEY, ingestUrl: 'http://127.0.0.1:9' });
        const event = new client.Event('an-event');
        clearInterval(event.intervalId);
        const objects = {
            client,
            monitor: new client.Monitor('a-key'),
            event,
            errorApp: new client.ErrorApp('an-app'),
            errorGroup: new client.ErrorGroup('an-app', 'a-group'),
            'Monitor class': client.Monitor,
            'Event class': client.Event,
            'ErrorApp class': client.ErrorApp,
            _api: client._api,
            _transport: client._transport,
        };
        for (const name of Object.keys(objects)) {
            const text = printed(objects[name]);
            expect(text, name).to.not.include(API_KEY);
            expect(text, name).to.not.include(BASIC);
            expect(text, name).to.not.include(INGEST_KEY);
        }

        // What is printed says that there is a key, and what else the client is set to.
        expect(util.inspect(client, { depth: 3 })).to.include("key: '[Filtered]'").and.include("ingestKey: '[Filtered]'");
        expect(JSON.parse(JSON.stringify(client))._api).to.deep.equal({ key: '[Filtered]', version: null, env: null, ingestTimeout: 5000 });
        expect(JSON.parse(JSON.stringify(client))._transport).to.include({ ingestKey: '[Filtered]', ingestUrl: 'http://127.0.0.1:9' });
    });

    it('still gives the keys to code that reads the properties', () => {
        const client = require('../lib/cronitor')(API_KEY, { ingestKey: INGEST_KEY, ingestUrl: 'http://127.0.0.1:9' });
        expect(client._api.key).to.equal(API_KEY);
        expect(client._api.pingUrl('a-key')).to.equal(`http://127.0.0.1:9/ping/${API_KEY}/a-key`);
        expect(client._api.axios.defaults.headers.Authorization).to.equal(`Basic ${BASIC}`);
        expect(new client.Monitor('a-key')._api).to.equal(client._api);
        expect(client._transport._credentials()).to.deep.equal({
            ingestKey: INGEST_KEY,
            url: 'http://127.0.0.1:9/e',
            publicDsn: `http://${INGEST_KEY}@127.0.0.1:9/1`,
            ingestHosts: ['http://127.0.0.1:9'],
        });
        expect(Object.keys(client._api)).to.include.members(['key', 'axios', 'pingUrl']);
    });

    it('prints nothing in place of a key that is not set', () => {
        const savedCronitor = process.env.CRONITOR_API_KEY;
        const savedMonitorio = process.env.MONITORIO_API_KEY;
        delete process.env.CRONITOR_API_KEY;
        delete process.env.MONITORIO_API_KEY;
        try {
            const client = require('../lib/cronitor')({ ingestUrl: 'http://127.0.0.1:9' });
            expect(JSON.parse(JSON.stringify(client))._api).to.not.have.property('key');
            expect(JSON.parse(JSON.stringify(client))._transport.ingestKey).to.equal(null);
        } finally {
            if (savedCronitor !== undefined) process.env.CRONITOR_API_KEY = savedCronitor;
            if (savedMonitorio !== undefined) process.env.MONITORIO_API_KEY = savedMonitorio;
        }
    });
});

describe('Environment variables', () => {
    const ENV_KEYS = [
        'MONITORIO_API_KEY', 'CRONITOR_API_KEY',
        'MONITORIO_CONFIG', 'CRONITOR_CONFIG',
        'MONITORIO_API_VERSION', 'CRONITOR_API_VERSION',
        'MONITORIO_TIMEOUT', 'CRONITOR_TIMEOUT',
        'MONITORIO_INGEST_TIMEOUT', 'CRONITOR_INGEST_TIMEOUT',
        'MONITORIO_ENVIRONMENT', 'MONITORIO_ENV', 'CRONITOR_ENVIRONMENT', 'CRONITOR_ENV',
        'MONITORIO_INGEST_KEY', 'CRONITOR_INGEST_KEY',
        'MONITORIO_INGEST_URL', 'CRONITOR_INGEST_URL',
        'MONITORIO_RELEASE', 'CRONITOR_RELEASE',
    ];
    let savedEnv;
    let previousApi;

    beforeEach(() => {
        previousApi = Monitor._api;
        savedEnv = {};
        for (const k of ENV_KEYS) {
            savedEnv[k] = process.env[k];
            delete process.env[k];
        }
    });

    afterEach(() => {
        for (const k of ENV_KEYS) {
            if (savedEnv[k] === undefined) delete process.env[k];
            else process.env[k] = savedEnv[k];
        }
        Monitor._api = previousApi;
    });

    it('reads MONITORIO_* environment variables', () => {
        process.env.MONITORIO_API_KEY = 'm_api_key';
        process.env.MONITORIO_CONFIG = './monitorio.yaml';
        process.env.MONITORIO_API_VERSION = '2025-01-01';
        process.env.MONITORIO_TIMEOUT = '12345';
        process.env.MONITORIO_INGEST_TIMEOUT = '2345';
        process.env.MONITORIO_ENVIRONMENT = 'staging';
        process.env.MONITORIO_INGEST_KEY = 'm_ingest_key';
        process.env.MONITORIO_INGEST_URL = 'https://eu.ingest.monitor.io';
        process.env.MONITORIO_RELEASE = '1.2.3';

        const client = require('../lib/cronitor')();
        expect(client._api.key).to.eq('m_api_key');
        expect(client.path).to.eq('./monitorio.yaml');
        expect(client._api.version).to.eq('2025-01-01');
        expect(client._api.axios.defaults.timeout).to.eq(12345);
        expect(client._api.ingestTimeout).to.eq(2345);
        expect(client._api.env).to.eq('staging');
        expect(client._transport._ingestKey).to.eq('m_ingest_key');
        expect(client._transport._credentials().url).to.eq('https://eu.ingest.monitor.io/e');
        expect(client._release).to.eq('1.2.3');
    });

    it('falls back to CRONITOR_* environment variables when MONITORIO_* are unset', () => {
        process.env.CRONITOR_API_KEY = 'c_api_key';
        process.env.CRONITOR_CONFIG = './cronitor.yaml';
        process.env.CRONITOR_API_VERSION = '2020-10-01';
        process.env.CRONITOR_TIMEOUT = '11111';
        process.env.CRONITOR_INGEST_TIMEOUT = '2222';
        process.env.CRONITOR_ENV = 'legacy-env';
        process.env.CRONITOR_INGEST_KEY = 'c_ingest_key';
        process.env.CRONITOR_INGEST_URL = 'https://eu.ingest.monitor.io';
        process.env.CRONITOR_RELEASE = '0.9.0';

        const client = require('../lib/cronitor')();
        expect(client._api.key).to.eq('c_api_key');
        expect(client.path).to.eq('./cronitor.yaml');
        expect(client._api.version).to.eq('2020-10-01');
        expect(client._api.axios.defaults.timeout).to.eq(11111);
        expect(client._api.ingestTimeout).to.eq(2222);
        expect(client._api.env).to.eq('legacy-env');
        expect(client._transport._ingestKey).to.eq('c_ingest_key');
        expect(client._transport._credentials().url).to.eq('https://eu.ingest.monitor.io/e');
        expect(client._release).to.eq('0.9.0');
    });

    it('prefers MONITORIO_* over CRONITOR_* when both are set', () => {
        process.env.MONITORIO_API_KEY = 'm_api_key';
        process.env.CRONITOR_API_KEY = 'c_api_key';
        process.env.MONITORIO_CONFIG = './monitorio.yaml';
        process.env.CRONITOR_CONFIG = './cronitor.yaml';
        process.env.MONITORIO_API_VERSION = '2025-01-01';
        process.env.CRONITOR_API_VERSION = '2020-10-01';
        process.env.MONITORIO_TIMEOUT = '15000';
        process.env.CRONITOR_TIMEOUT = '9000';
        process.env.MONITORIO_INGEST_TIMEOUT = '3333';
        process.env.CRONITOR_INGEST_TIMEOUT = '4444';
        process.env.MONITORIO_ENV = 'm-env';
        process.env.CRONITOR_ENVIRONMENT = 'c-environment';
        process.env.MONITORIO_INGEST_KEY = 'm_ingest_key';
        process.env.CRONITOR_INGEST_KEY = 'c_ingest_key';
        process.env.MONITORIO_INGEST_URL = 'https://eu.ingest.monitor.io';
        process.env.CRONITOR_INGEST_URL = 'https://ingest.monitor.io';
        process.env.MONITORIO_RELEASE = '2.0.0';
        process.env.CRONITOR_RELEASE = '1.0.0';

        const client = require('../lib/cronitor')();
        expect(client._api.key).to.eq('m_api_key');
        expect(client.path).to.eq('./monitorio.yaml');
        expect(client._api.version).to.eq('2025-01-01');
        expect(client._api.axios.defaults.timeout).to.eq(15000);
        expect(client._api.ingestTimeout).to.eq(3333);
        expect(client._api.env).to.eq('m-env');
        expect(client._transport._ingestKey).to.eq('m_ingest_key');
        expect(client._transport._credentials().url).to.eq('https://eu.ingest.monitor.io/e');
        expect(client._release).to.eq('2.0.0');
    });
});

describe('Config Parser', () => {
    context('readConfig', () => {

        it('should raise an error when no path to config is set', async () => {
            try {
                await cronitor.readConfig()
                expect.fail('Should have raised an error');
            } catch (err) {
                expect(err.message).to.eq('Must include a path to config file e.g. cronitor.readConfig({path: \'./cronitor.yaml\'})');
            }
        });

        it('should read a config file into memory', async () => {
            expect(cronitor.config).to.be.undefined;
            await cronitor.readConfig({path: './test/cronitor.yaml'});
            expect(cronitor.config).to.not.be.undefined;
        });

    });

    context('validateConfig', () => {
        afterEach(() => {
            sinon.restore();
            cronitor.path = null;
        });
        it('should call Monitor.put with a YAML payload and rollback: true', async () => {
            const stub = sinon.stub(cronitor.Monitor, 'put');
            await cronitor.validateConfig({path: './test/cronitor.yaml'});
            expect(stub).to.be.calledWith(sinon.match.object, { rollback: true, format: Monitor.requestType.YAML});
        });

        it('should raise an exception if no path is provided', async () => {
            try {
                await cronitor.validateConfig();
                expect.fail('Should have raised an error');
            } catch (err) {
                expect(err.message).to.eq('Must include a path to config file e.g. cronitor.applyConfig({path: \'./cronitor.yaml\'})');
            }
        })
    });

    context('applyConfig', () => {
        afterEach(async () => {
            sinon.restore();
            cronitor.path = null;
        });

        it('should call Monitor.put with array of monitors and rollback: false', async () => {
            const stub = sinon.stub(cronitor.Monitor, 'put');
            await cronitor.applyConfig({path: './test/cronitor.yaml'});
            expect(stub).to.be.calledWith(sinon.match.object, { rollback: false, format: Monitor.requestType.YAML});
        });

        it('should raise an exception if no path is provided', async () => {
            try {
                await cronitor.validateConfig();
                expect.fail('Should have raised an error');
            } catch (err) {
                expect(err.message).to.eq('Must include a path to config file e.g. cronitor.applyConfig({path: \'./cronitor.yaml\'})');
            }
        })
    });


    context('generateConfig', () => {
        afterEach(async () => {
            sinon.restore();
            await fs.unlink('./cronitor-test.yaml');
        });

        it('should write a YAML file to the location specified', async () => {
            const stub = sinon.stub(cronitor._api.axios, 'get');
            const dummyData = await fs.readFile('./test/cronitor.yaml', 'utf8');
            stub.resolves({data: dummyData})
            const resp = await cronitor.generateConfig({path: './cronitor-test.yaml'});

            expect(stub).to.be.called;
            expect(resp).to.be.true;

            // read the config file and check that it is valid YAML
            try {
                const data = await fs.readFile('./cronitor-test.yaml', 'utf8');
                const config = yaml.load(data);
                expect(Object.keys(config)).to.include('jobs');
                expect(Object.keys(config)).to.include('checks');
                expect(Object.keys(config)).to.include('heartbeats');
            } catch (err) {
                console.error('Failed to read the file:', err);
            }
        });

        it('should allow a group to be specified', async () => {
            const stub = sinon.stub(cronitor._api.axios, 'get');
            const dummyData = await fs.readFile('./test/cronitor.yaml', 'utf8');
            stub.resolves({data: dummyData})
            const resp = await cronitor.generateConfig({path: './cronitor-test.yaml', group: 'test-group'});

            expect(stub).to.be.calledWith('https://monitor.io/api/monitors.yaml?group=test-group');
            expect(resp).to.be.true;
        });
    });
});

describe('Telemetry API', () => {
    const monitor = new cronitor.Monitor('monitor-key');
    const validParams = {
        message: 'hello there',
        metrics: {
            count: 1,
            error_count: 1,
            duration: 100,
        },
        env: 'production',
        host: '10-0-0-223',
        series: 'world',
    };


    Object.values(cronitor.Monitor.State).forEach((state) => {
        context(`Ping ${state.toUpperCase()}`, () => {

            afterEach(() => {
                sinon.restore();
            });

            it(`calls ${state} correctly`, function(done) {
                const pingStub = sinon.stub(cronitor._api.axios, 'get');
                monitor.ping({ state });
                expect(pingStub).to.be.called;
                done();
            });

            it(`calls ${state} correctly with all params`, function(done) {
                const pingStub = sinon.stub(cronitor._api.axios, 'get');
                monitor.ping({ state, ...validParams });

                const params = Object.assign({}, { state, ...validParams });

                expect(pingStub).to.be.calledWith(
                    monitor._api.pingUrl(monitor.key),
                    { timeout: 5000, maxContentLength: 65536, auth: { username: 'apiKey123', password: '' }, params, paramsSerializer: sinon.match.any });
                done();
            });
        });
    });
});

describe('Monitor', () => {
    // Every client sets Monitor._api, so the last client of another test file would be used here.
    // That can be a client without an API key, which sends no pings.
    beforeEach(() => {
        Monitor._api = cronitor._api;
    });

    afterEach(() => {
        sinon.restore();
    });

    it('should raise an exception when no key is provided', () => {
        expect(() => { new cronitor.Monitor(); }).to.throw();
    });

    it('should pause', function(done) {
        const monitor = new cronitor.Monitor('a-key');
        const stub = sinon.stub(monitor._api.axios, 'get');
        monitor.pause(1000);
        expect(stub).to.be.calledWith(`${monitor._api.monitorUrl(monitor.key)}/pause/1000`);
        done();
    });

    it('should unpause', function(done) {
        const monitor = new cronitor.Monitor('a-key');
        const stub = sinon.stub(monitor._api.axios, 'get');
        monitor.unpause();
        expect(stub).to.be.calledWith(`${monitor._api.monitorUrl(monitor.key)}/pause/0`);
        done();
    });

    it('should reset to ok', function(done) {
        const monitor = new cronitor.Monitor('a-key');
        const stub = sinon.stub(monitor._api.axios, 'get');
        monitor.ok();
        expect(stub).to.be.calledWith(`${monitor._api.pingUrl(monitor.key)}`);
        done();
    });

    it('should send pings and envelopes to the ingestUrl host', function() {
        const previousApi = Monitor._api;
        try {
            const euCronitor = require('../lib/cronitor')('apiKey123', { ingestKey: 'ing_key', ingestUrl: 'eu.cronitor.link/proxy/' });
            expect(euCronitor._api.pingUrl('a-key')).to.eq('https://eu.cronitor.link/proxy/ping/apiKey123/a-key');
            expect(euCronitor._transport._credentials().url).to.eq('https://eu.cronitor.link/proxy/e');
        } finally {
            Monitor._api = previousApi;
        }
    });

    it('should time out pings with ingestTimeout, not timeout', async function() {
        const previousApi = Monitor._api;
        process.env.CRONITOR_INGEST_TIMEOUT = '1500';
        try {
            const Cronitor = require('../lib/cronitor');
            expect(Cronitor('apiKey123', { timeout: 30000 })._api.ingestTimeout).to.eq(1500);
            delete process.env.CRONITOR_INGEST_TIMEOUT;
            expect(Cronitor('apiKey123', { timeout: 30000 })._api.ingestTimeout).to.eq(5000);
            expect(Cronitor('apiKey123', { ingestTimeout: 'soon' })._api.ingestTimeout).to.eq(5000);
            expect(Cronitor('apiKey123', { ingestTimeout: -1 })._api.ingestTimeout).to.eq(5000);

            const client = Cronitor('apiKey123', { timeout: 30000, ingestTimeout: 1234 });
            const monitor = new client.Monitor('a-key');
            const stub = sinon.stub(monitor._api.axios, 'get').resolves({});
            await monitor.ping();
            expect(stub.firstCall.args[1].timeout).to.eq(1234);
        } finally {
            delete process.env.CRONITOR_INGEST_TIMEOUT;
            Monitor._api = previousApi;
        }
    });

    it('should not print the API key when a ping fails', async function() {
        const previousApi = Monitor._api;
        const lines = [];
        const originalError = console.error;
        console.error = (...args) => { lines.push(util.format(...args)); };
        try {
            const client = require('../lib/cronitor')('secretApiKey');
            nock('https://ingest.monitor.io').get('/ping/secretApiKey/a-key').query(true).reply(500, '');
            const sent = await new client.Monitor('a-key').ping();
            client._api.ingestHosts.forEach((host) => nock(host).get('/ping/secretApiKey/a-key').query(true)
                .replyWithError(`connect failed for ${host}/ping/secretApiKey/a-key`));
            await new client.Monitor('a-key').ping();
            expect(sent).to.eq(false);
        } finally {
            console.error = originalError;
            Monitor._api = previousApi;
            nock.cleanAll();
        }

        expect(lines).to.deep.equal([
            'Cronitor ping for monitor a-key failed: ERR_BAD_RESPONSE Request failed with status code 500',
            'Cronitor ping for monitor a-key failed: connect failed for https://monitor.io/ping/<api key>/a-key',
        ]);
    });

    it('should ignore the removed region setting and say once what replaces it', function() {
        const previousApi = Monitor._api;
        const lines = [];
        const originalWarn = console.warn;
        console.warn = (...args) => { lines.push(args.join(' ')); };
        process.env.CRONITOR_REGION = 'eu';
        try {
            const withOption = require('../lib/cronitor')('apiKey123', { region: 'eu' });
            const withEnv = require('../lib/cronitor')('apiKey123');
            expect(withOption._api.pingUrl('a-key')).to.eq('https://ingest.monitor.io/ping/apiKey123/a-key');
            expect(withEnv._api.pingUrl('a-key')).to.eq('https://ingest.monitor.io/ping/apiKey123/a-key');
        } finally {
            delete process.env.CRONITOR_REGION;
            console.warn = originalWarn;
            Monitor._api = previousApi;
        }
        expect(lines).to.have.lengthOf(1);
        expect(lines[0]).to.include('region').and.include('ingestUrl').and.include('https://eu.ingest.monitor.io');
    });

    it('should load monitor data', async function() {
        const monitor = new cronitor.Monitor('a-key');
        const mockResponse = { data: { name: 'Test Monitor', type: 'job' } };
        const stub = sinon.stub(monitor._api.axios, 'get').resolves(mockResponse);
        
        const result = await monitor.loadData();
        
        expect(stub).to.be.calledWith(monitor._api.monitorUrl(monitor.key));
        expect(result).to.deep.equal(mockResponse.data);
        expect(monitor.data).to.deep.equal(mockResponse.data);
    });

    it('should return error response when loadData fails', async function() {
        const monitor = new cronitor.Monitor('a-key');
        const errorResponse = { status: 404, data: { error: 'Not Found' } };
        const stub = sinon.stub(monitor._api.axios, 'get')
            .rejects({ response: errorResponse });
        
        const result = await monitor.loadData();
        
        expect(stub).to.be.calledWith(monitor._api.monitorUrl(monitor.key));
        expect(result).to.deep.equal(errorResponse);
        expect(monitor.data).to.be.null;
    });
});

describe('Event', () => {
    let clock, event;

    beforeEach(() => {
        clock = sinon.useFakeTimers();
        event = new cronitor.Event('monitor-key');
    });

    afterEach(() => {
        clock.restore();
    });

    context('constructor', () => {
        it('should set initial values', () => {
            expect(event._state.count).to.eq(0);
            expect(event.monitor).to.be.instanceOf(Monitor);
            expect(event.intervalSeconds).to.eq(60);
            expect(event.intervalId).to.exist;
        });


        it('should set intervalSeconds to provided value', () => {
            event = new cronitor.Event('monitor-key', { intervalSeconds: 30 });
            expect(event.intervalSeconds).to.eq(30);
        });

        context('when no key is provided', () => {
            it('should raise an exception if a key is not provided', () => {
                const fnc = () => { new cronitor.Event(); };
                expect(fnc).to.throw('You must initialize Event with a key.');
            });
        });
    });

    context('tick', () => {
        it('should increase the called count', () => {
            expect(event._state.count).to.eq(0);
            event.tick();
            expect(event._state.count).to.eq(1);
            event.tick();
            expect(event._state.count).to.eq(2);
            event.tick(0);
            expect(event._state.count).to.eq(2);
            event.tick(5);
            expect(event._state.count).to.eq(7);
        });
    });

    context('stop', () => {
        let ping;

        // stop() sends the counts that are left: without the stub that is a real ping to ingest.monitor.io.
        beforeEach(() => {
            ping = sinon.stub(event.monitor, 'ping').resolves(true);
        });

        afterEach(() => {
            sinon.restore();
        });

        it('should clear the intervalId', () => {
            event.stop();
            expect(event.intervalId).to.not.exist;
        });

        context('when there are unsynced calls', () => {
            it('should call _flush', () => {
                const spy = sinon.spy(event, '_flush');
                event.tick();
                event.stop();
                expect(spy.calledOnce).to.be.true;
                expect(ping).to.have.been.calledOnceWith({ metrics: { error_count: 0, count: 1, duration: 60 } });
            });
        });
    });

    context('fail', () => {
        afterEach(() => {
            sinon.restore();
        });
        it('should stop then ping fail', () => {
            const stop = sinon.spy(event, 'stop');
            const ping = sinon.stub(event.monitor, 'ping');
            event.fail();
            expect(stop).to.be.calledOnce;
            expect(ping).to.be.calledTwice;
        });
    });

    context('_flush', () => {
        afterEach(() => {
            sinon.restore();
        });

        it('should ping tick with number of calls since last tick', () => {
            const ping = sinon.stub(event.monitor, 'ping');
            event.tick();
            event._flush();
            expect(ping).to.have.been.calledWith({ metrics: { count: 1, duration: event.intervalSeconds, error_count: 0 } });
        });

        it('should ping tick with number of errors reported', () => {
            const ping = sinon.stub(event.monitor, 'ping');
            event.error();
            event._flush();
            expect(ping).to.have.been.calledWith({ metrics: { count: 0, duration: event.intervalSeconds, error_count: 1 } });
        });

        it('should reset the count and errorCount', () => {
            const stub = sinon.stub(event.monitor, 'ping');
            event.tick();
            expect(event._state.count).to.eq(1);
            event.error();
            expect(event._state.errorCount).to.eq(1);
            event._flush();
            expect(event._state.count).to.eq(0);
            expect(event._state.errorCount).to.eq(0);
        });
    });
});

describe('axios HTTP', () => {
    afterEach(() => {
        nock.cleanAll();
        nock.enableNetConnect();
    });

    it('sends a ping through axios with the serialized query string', async () => {
        const Event = require('../lib/event');
        const previousMonitorApi = Monitor._api;
        const previousEventApi = Event._api;
        nock.disableNetConnect();
        try {
            const client = require('../lib/cronitor')('apiKey123');
            const monitor = new client.Monitor('monitor-key');
            let seen = null;

            const scope = nock('https://ingest.monitor.io', {
                reqheaders: {
                    'user-agent': 'monitorio-js',
                    authorization: 'Basic ' + Buffer.from('apiKey123:').toString('base64'),
                },
            }).get('/ping/apiKey123/monitor-key').query(true).reply(function (uri) {
                seen = { uri, headers: this.req.headers };
                return [200, 'ok'];
            });

            const ok = await monitor.ping({
                state: client.Monitor.State.RUN,
                message: 'hello there',
                metrics: { count: 1, error_count: 1, duration: 100 },
                env: 'production',
                host: '10-0-0-223',
                series: 'world',
            });

            expect(ok).to.eq(true);
            expect(scope.isDone()).to.eq(true);
            expect(seen.uri).to.include('state=run');
            expect(seen.uri).to.include('message=hello%20there');
            expect(seen.uri).to.include('metric=count:1');
            expect(seen.uri).to.include('metric=error_count:1');
            expect(seen.uri).to.include('metric=duration:100');
            expect(seen.uri).to.include('series=world');
            expect(seen.uri).to.include('host=10-0-0-223');
            expect(seen.uri).to.include('env=production');
            expect(seen.uri).to.match(/[?&]stamp=\d+(\.\d+)?/);
            expect(seen.headers['user-agent']).to.eq('monitorio-js');
            expect(seen.headers.authorization).to.eq('Basic ' + Buffer.from('apiKey123:').toString('base64'));
        } finally {
            Monitor._api = previousMonitorApi;
            Event._api = previousEventApi;
        }
    });
});

describe.skip('test wrap cron', () => {
    it('should load the node-cron library and define the wrapper function', () => {
        cronitor.wraps(require('node-cron'));

        cronitor.schedule('everyMinuteJob', '* * * * *', () => {
            console.log('running node-cron every min');
        });

    });

    it('should load the NodeCron library and define the wrapper function', () => {
        cronitor.wraps(require('cron'));

        cronitor.schedule('everyMinuteJob', '* * * * *', () => {
            console.log('running cron every min');
            return 'i ran for 10 seconds';
        });

    });
});

describe.skip('functional test YAML API', () => {
    const cronitor = require('../lib/cronitor')('ADD_YOUR_API_KEY')

    it('should read a config file and validate it', async () => {
        const validated = await cronitor.validateConfig({path: './test/cronitor.yaml'});
        expect(validated).to.be.true;
    });

    it('should read a config file and apply it', async () => {
        const applied = await cronitor.applyConfig({path: './test/cronitor.yaml'});
        expect(applied).to.be.true;

        // clean up if this runs against prod
        const config = await cronitor.readConfig({path: './test/cronitor.yaml', output: true});
        keys = Object.keys(config).map((k) => Object.keys(config[k])).flat();
        keys.map(async (k) => {
            const monitor = new cronitor.Monitor(k);
            await monitor.delete()
        });
    });

    it('should create a monitor from an object', async () => {
        const monitor = await Monitor.put({
            key: 'test-monitor',
            name: 'Test Monitor',
            type: 'job',
        })
        expect(monitor).to.be.instanceOf(Monitor);
        await monitor.delete();
    });

    it('should create monitors from a list', async () => {
        const monitors = await Monitor.put([{
            key: 'test-monitor',
            name: 'Test Monitor',
            type: 'job',
        },{
            key: 'test-monitor-1',
            name: 'Test Monitor1',
            type: 'job',
        }])
        expect(monitors).to.be.instanceOf(Array);
        expect(monitors.length).to.eq(2);
        monitors.forEach(async (m) => await m.delete());
    });
})