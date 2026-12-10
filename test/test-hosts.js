const chai = require('chai');
const nock = require('nock');
const sinon = require('sinon');
const Cronitor = require('../lib/cronitor');
const Monitor = require('../lib/monitor');
const Event = require('../lib/event');
const hosts = require('../lib/hosts');

const { expect } = chai;

const US = 'https://ingest.monitor.io';
const US_LINK = 'https://cronitor.link';
const US_SITE = 'https://monitor.io';
const CRONITOR_IO = 'https://cronitor.io';
const EU = 'https://eu.ingest.monitor.io';
const EU_LINK = 'https://eu.cronitor.link';
const PROXY = 'https://proxy.example.com';

describe('Ingest hosts', () => {
    let previousMonitorApi;
    let previousEventApi;
    let requested;

    beforeEach(() => {
        previousMonitorApi = Monitor._api;
        previousEventApi = Event._api;
        requested = [];
        nock.disableNetConnect();
        sinon.stub(console, 'error');
        sinon.stub(console, 'warn');
    });

    afterEach(() => {
        sinon.restore();
        hosts.forget();
        nock.cleanAll();
        nock.enableNetConnect();
        Monitor._api = previousMonitorApi;
        Event._api = previousEventApi;
    });

    // Every host answers pings and events with the status given for it. A host without one refuses
    // the connection. Each request is added to `requested`.
    function stubHosts(statuses = {}) {
        for (const host of [US, US_LINK, US_SITE, EU, EU_LINK, PROXY, CRONITOR_IO]) {
            const scope = nock(host).persist();
            scope.on('request', (req) => requested.push({ host, request: `${req.method} ${req.path}` }));
            for (const interceptor of [scope.get(/^\/ping\//), scope.post('/e')]) {
                if (statuses[host]) {
                    interceptor.reply(statuses[host], {});
                } else {
                    interceptor.replyWithError({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' });
                }
            }
        }
    }

    const requestedHosts = () => requested.map((entry) => entry.host);
    const ping = (client) => new client.Monitor('a-job').ping({ state: 'run' });

    it('sends the same ping to the next host when a host does not answer', async () => {
        stubHosts({ [US_SITE]: 200 });

        expect(await ping(Cronitor('api_key'))).to.equal(true);

        expect(requestedHosts()).to.deep.equal([US, US_LINK, US_SITE]);
        expect(requested[0].request).to.match(/^GET \/ping\/api_key\/a-job\?state=run&stamp=[\d.]+$/);
        expect(requested[1].request).to.equal(requested[0].request);
        expect(requested[2].request).to.equal(requested[0].request);
    });

    it('does not go to the next host when a host answers with an HTTP error', async () => {
        stubHosts({ [US]: 500, [US_LINK]: 200 });

        expect(await ping(Cronitor('api_key'))).to.equal(false);

        expect(requestedHosts()).to.deep.equal([US]);
    });

    it('keeps an EU client on the EU hosts', async () => {
        stubHosts({ [US]: 200, [US_LINK]: 200, [US_SITE]: 200 });

        expect(await ping(Cronitor('api_key', { ingestUrl: EU_LINK }))).to.equal(false);
        expect(await ping(Cronitor('api_key', { ingestUrl: EU }))).to.equal(false);

        expect(requestedHosts()).to.deep.equal([EU, EU_LINK, EU, EU_LINK]);
    });

    it('sends to a custom ingestUrl only', async () => {
        stubHosts({ [US]: 200, [US_LINK]: 200 });

        for (const ingestUrl of [PROXY, US_SITE, CRONITOR_IO]) {
            expect(await ping(Cronitor('api_key', { ingestUrl }))).to.equal(false);
        }

        expect(requestedHosts()).to.deep.equal([PROXY, US_SITE, CRONITOR_IO]);
    });

    it('starts at the host that answered for 5 minutes, and still tries the other hosts', async () => {
        const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
        const client = Cronitor('api_key');
        const hostsOfPing = async () => {
            requested = [];
            await ping(client);
            return requestedHosts();
        };

        stubHosts({ [US_LINK]: 200 });
        expect(await hostsOfPing()).to.deep.equal([US, US_LINK]);
        clock.tick(4 * 60 * 1000);
        expect(await hostsOfPing()).to.deep.equal([US_LINK]);
        clock.tick(60 * 1000);
        expect(await hostsOfPing()).to.deep.equal([US, US_LINK]);

        nock.cleanAll();
        stubHosts({ [US]: 200 });
        expect(await hostsOfPing()).to.deep.equal([US_LINK, US]);
        expect(await hostsOfPing()).to.deep.equal([US]);
    });

    it('sends an error event through the same hosts as a ping', async () => {
        stubHosts();
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false });

        client.captureMessage('collector is down');
        await client.flush();

        expect(requested).to.deep.equal([
            { host: US, request: 'POST /e' },
            { host: US_LINK, request: 'POST /e' },
            { host: US_SITE, request: 'POST /e' },
        ]);
    });
});
