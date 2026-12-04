const chai = require('chai');
const nock = require('nock');
const Cronitor = require('../lib/cronitor');

const { expect } = chai;

// Resolves with the ping states received for a monitor key once `count` pings have arrived.
function pings(key, count) {
    const states = [];
    return new Promise((resolve) => {
        nock('https://cronitor.link')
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
