const chai = require('chai');
const http = require('http');
const nock = require('nock');
const zlib = require('zlib');
const Cronitor = require('../lib/cronitor');
const Monitor = require('../lib/monitor');
const capture = require('../lib/capture');
const scrub = require('../lib/scrub');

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

// The slowest of these takes a few milliseconds. A pattern that backtracks takes minutes.
function expectLinear(fn, inputs, limitMs = 500) {
    for (const input of inputs) {
        const started = process.hrtime.bigint();
        const out = fn(input);
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        expect(out).to.be.a('string');
        expect(ms, `${input.slice(0, 16)}... (${input.length} characters) took ${ms} ms`).to.be.below(limitMs);
    }
}

describe('Secrets in text', () => {
    describe('scrubText', () => {
        const { scrubText } = scrub;

        it('replaces the token after Bearer and Basic', () => {
            expect(scrubText('upstream said 401 for Authorization: Bearer eyJhbGciOi.J9.sig-x_y'))
                .to.equal('upstream said 401 for Authorization: Bearer [Filtered]');
            expect(scrubText('sent "authorization: basic dXNlcjpwYXNz" and got 403'))
                .to.equal('sent "authorization: basic [Filtered]" and got 403');
            expect(scrubText('Bearer abc123, then BEARER\tdef456; Basic Zm9vOmJhcg=='))
                .to.equal('Bearer [Filtered], then BEARER [Filtered]; Basic [Filtered]');
        });

        it('replaces the userinfo of a URL', () => {
            expect(scrubText('connect ECONNREFUSED postgres://app:s3cr3t@db.internal:5432/shop'))
                .to.equal('connect ECONNREFUSED postgres://[Filtered]@db.internal:5432/shop');
            expect(scrubText('GET https://user:pw@a.example.test/x and redis://:pw2@cache:6379'))
                .to.equal('GET https://[Filtered]@a.example.test/x and redis://[Filtered]@cache:6379');
            expect(scrubText('see https://example.test/docs/@handle and mail ada@example.test'))
                .to.equal('see https://example.test/docs/@handle and mail ada@example.test');
        });

        it('replaces the value after a sensitive name', () => {
            expect(scrubText('login failed: password=hunter2 user=ada')).to.equal('login failed: password=[Filtered] user=ada');
            expect(scrubText('api_key: sk_live_1 and apiKey = sk_live_2, x-api-key:sk_live_3'))
                .to.equal('api_key: [Filtered] and apiKey = [Filtered], x-api-key:[Filtered]');
            expect(scrubText('GET /cb?token=abc&page=2&access_token=def#frag failed'))
                .to.equal('GET /cb?token=[Filtered]&page=2&access_token=[Filtered]#frag failed');
            expect(scrubText('body was {"user":"ada","password":"hunter2","pin": 1234}'))
                .to.equal('body was {"user":"ada","password":"[Filtered]","pin": [Filtered]}');
            expect(scrubText("secret='a b c' otp=123456 client_secret=\"x y\" rest"))
                .to.equal("secret='[Filtered]' otp=[Filtered] client_secret=\"[Filtered]\" rest");
            expect(scrubText('Authorization: Token abc123')).to.equal('Authorization: Token [Filtered]');
            expect(scrubText('sent Proxy-Authorization: Digest username="u", response="r"\nand authorization: abc'))
                .to.equal('sent Proxy-Authorization: Digest [Filtered]\nand authorization: [Filtered]');
        });

        it('leaves text without one of the three shapes as it is', () => {
            const kept = [
                'Cannot read properties of undefined (reading \'token\')',
                'TokenExpiredError: jwt expired',
                'JsonWebTokenError: invalid signature',
                'order 7 failed for ada@example.test from 203.0.113.10 at 12:34:56',
                'author: ada, tokenizer=bpe, keyword=shoes, key: value, max=3',
                'Basic', 'the bearer', 'a=b', '', 'x',
                'https://example.test:8443/path?page=2',
                'password', 'password=', 'password: ',
            ];
            for (const text of kept) {
                expect(scrubText(text), text).to.equal(text);
            }
            expect(scrubText(undefined)).to.equal(undefined);
            expect(scrubText(42)).to.equal(42);
        });

        it('filters a value once', () => {
            const once = scrubText('password=hunter2 Bearer abc https://u:p@h/');
            expect(once).to.equal('password=[Filtered] Bearer [Filtered] https://[Filtered]@h/');
            expect(scrubText(once)).to.equal(once);
        });

        it('reads 100 KB of hostile text in linear time', () => {
            const size = 100 * 1000;
            expectLinear(scrubText, [
                'a'.repeat(size),
                `Bearer${' '.repeat(size)}\n`,
                'Bearer '.repeat(size / 7),
                'Basic\t'.repeat(size / 6),
                `${'a'.repeat(size)}=`,
                `${' '.repeat(size)}=`,
                'password='.repeat(size / 9),
                'password:"'.repeat(size / 10),
                'a=b&'.repeat(size / 4),
                'token = '.repeat(size / 8),
                ':'.repeat(size),
                '='.repeat(size),
                '://'.repeat(size / 3),
                `x://${'@'.repeat(size)}`,
                `x://${'a'.repeat(size)}`,
                'x://a@'.repeat(size / 6),
                `${'pass-'.repeat(size / 5)}:x`,
                `${'aB'.repeat(size / 2)}=1`,
                `password="${'\\"'.repeat(size / 2)}`,
            ]);
        });
    });

    describe('maskAddresses', () => {
        const { maskAddresses } = scrub;

        it('replaces e-mail addresses', () => {
            expect(maskAddresses('mail ada@example.test and Bob.Smith+tag@mail.example.co.uk.'))
                .to.equal('mail [Filtered] and [Filtered].');
            expect(maskAddresses('<ada_l-1%x@sub-domain.example.org>, "b@c.io"; to=x.y@z.dev'))
                .to.equal('<[Filtered]>, "[Filtered]"; to=[Filtered]');
        });

        it('replaces IPv4 addresses', () => {
            expect(maskAddresses('from 203.0.113.10:8080 and 10.0.0.1, 127.0.0.1. Then ip=192.168.1.20'))
                .to.equal('from [Filtered]:8080 and [Filtered], [Filtered]. Then ip=[Filtered]');
            // A four-part version number has the shape of an address: accepted.
            expect(maskAddresses('Chrome/120.0.0.0 Safari')).to.equal('Chrome/[Filtered] Safari');
        });

        it('replaces IPv6 addresses', () => {
            expect(maskAddresses('link fe80::1 and 2001:db8::8a2e:370:7334, full 2001:0db8:85a3:0000:0000:8a2e:0370:7334'))
                .to.equal('link [Filtered] and [Filtered], full [Filtered]');
            expect(maskAddresses('listening on [::1]:3000 and (::1) and ::1')).to.equal('listening on [[Filtered]]:3000 and ([Filtered]) and [Filtered]');
            expect(maskAddresses('connect to 2001:db8::1: timed out, from:fe80::2 via ::ffff:192.0.2.1'))
                .to.equal('connect to [Filtered]: timed out, from:[Filtered] via ::ffff:[Filtered]');
        });

        it('leaves what only looks like an address', () => {
            const kept = [
                'at 12:34:56 and 2026-12-10T12:34:56.789Z',
                'Foo::Bar, ActiveRecord::Base, Dead::Beef, std::vector, Cafe::Bad.new',
                'version 1.2.3 and v1.2.3.4 and 1.2.3.4.5 and 999.1.1.1 and 1.2.3',
                'user@ and @host and user@localhost and a @ b',
                'cronitor@3.0.0, @scope/pkg@1.2.3, lodash@^4.17.21',
                'mac aa:bb:cc:dd:ee:ff, ratio 16:9, {a:1,b:2}, 10:30',
                'a::b, ::, :::, x::1y, Foo::1',
                '[Filtered] stays [Filtered]',
                '', 'plain text',
            ];
            for (const text of kept) {
                expect(maskAddresses(text), text).to.equal(text);
            }
            expect(maskAddresses(undefined)).to.equal(undefined);
        });

        it('reads 100 KB of hostile text in linear time', () => {
            const size = 100 * 1000;
            expectLinear(maskAddresses, [
                '@'.repeat(size),
                'a@'.repeat(size / 2),
                `${'a'.repeat(size)}@`,
                `@${'a'.repeat(size)}`,
                `${'a'.repeat(size / 2)}@${'b.'.repeat(size / 4)}`,
                'ab@cd.'.repeat(size / 6),
                'a.b@c.de '.repeat(size / 9),
                '1.'.repeat(size / 2),
                '1.2.3.'.repeat(size / 6),
                '255.255.255.255 '.repeat(size / 16),
                '9'.repeat(size),
                ':'.repeat(size),
                'a:'.repeat(size / 2),
                'f:f:f:f:f:f:f:'.repeat(size / 14),
                '::1 '.repeat(size / 4),
                `${'f'.repeat(size)}::1`,
            ]);
        });
    });

    describe('filterQueryString', () => {
        const { filterQueryString } = scrub;

        it('replaces the values of sensitive names and keeps the rest of the string as it was', () => {
            expect(filterQueryString('token=a&page=2&key=AIzaSy&code=4%2Fabc&api-key=k&otp=123456&pin=1&q=red+shoes'))
                .to.equal('token=[Filtered]&page=2&key=[Filtered]&code=[Filtered]&api-key=[Filtered]&otp=[Filtered]&pin=[Filtered]&q=red+shoes');
            expect(filterQueryString('user%5Bpassword%5D=p&card[number]=4111&accessToken=t&X-Amz-Signature=s&sessionId=1'))
                .to.equal('user%5Bpassword%5D=[Filtered]&card[number]=[Filtered]&accessToken=[Filtered]&X-Amz-Signature=[Filtered]&sessionId=[Filtered]');
            const kept = 'author=ada&tokenizer=bpe&zip_code=1&country_code=US&option=a&flag&=x&&a=b=c&%E0%A4%A=1&email=ada%40example.test';
            expect(filterQueryString(kept)).to.equal(kept);
            expect(filterQueryString('password')).to.equal('password');
            expect(filterQueryString('')).to.equal('');
            expect(filterQueryString(undefined)).to.equal('');
        });

        it('replaces every value when it is asked to, and keeps the names and the parameters without a value', () => {
            const { filterAllQueryValues } = scrub;
            expect(filterAllQueryValues('email=ada%40example.test&page=2&token=t&q=red+shoes')).to.equal('email=[Filtered]&page=[Filtered]&token=[Filtered]&q=[Filtered]');
            expect(filterAllQueryValues('flag&empty=&a=b=c&&=x&user%5Bname%5D=ada')).to.equal('flag&empty=&a=[Filtered]&&=[Filtered]&user%5Bname%5D=[Filtered]');
            expect(filterAllQueryValues('token=[Filtered]&page=2')).to.equal('token=[Filtered]&page=[Filtered]');
            expect(filterAllQueryValues('')).to.equal('');
            expect(filterAllQueryValues(undefined)).to.equal('');
            expectLinear(filterAllQueryValues, ['&'.repeat(100000), '='.repeat(100000), 'a=b&'.repeat(25000)]);
        });

        it('reads 100 KB of hostile text in linear time', () => {
            const size = 100 * 1000;
            expectLinear(filterQueryString, [
                '&'.repeat(size),
                '='.repeat(size),
                'a=b&'.repeat(size / 4),
                'token=x&'.repeat(size / 8),
                `${'a'.repeat(size)}=1`,
                `${'%5B'.repeat(size / 3)}=1`,
                `${'aB'.repeat(size / 2)}=1`,
                `${'pass_'.repeat(size / 5)}=1`,
            ]);
        });
    });

    describe('in telemetry pings', () => {
        const SECRET_TEXT = 'sync failed: token=CANARY-token Bearer CANARY-bearer https://app:CANARY-userinfo@db.example.test/x for ada@example.test';
        const CLEAN_TEXT = 'sync failed: token=[Filtered] Bearer [Filtered] https://[Filtered]@db.example.test/x for ada@example.test';
        let previousMonitorApi;

        beforeEach(() => {
            previousMonitorApi = Monitor._api;
            nock.disableNetConnect();
        });

        afterEach(() => {
            nock.cleanAll();
            nock.enableNetConnect();
            Monitor._api = previousMonitorApi;
        });

        // The state and the decoded message of every ping that a monitor gets.
        function collectPings(key, count) {
            const pings = [];
            nock('https://ingest.monitor.io').get(`/ping/api_key/${key}`).query(true).times(count).reply((uri) => {
                const query = uri.slice(uri.indexOf('?') + 1).split('&').map((pair) => pair.split('='));
                const value = (name) => { const found = query.find((pair) => pair[0] === name); return found ? decodeURIComponent(found.slice(1).join('=')) : undefined; };
                pings.push({ state: value('state'), message: value('message') });
                return [200, 'ok'];
            });
            return pings;
        }

        it('scrubs the error text and the return value that wrap() puts in a ping', async () => {
            const pings = collectPings('sync-job', 4);
            const client = Cronitor('api_key');
            await client.wrap('sync-job', () => { throw new Error(SECRET_TEXT); }, { rethrow: false })();
            await client.wrap('sync-job', () => `done ${SECRET_TEXT}`)();

            expect(pings).to.deep.equal([
                { state: 'run', message: undefined },
                { state: 'fail', message: `Error: ${CLEAN_TEXT}` },
                { state: 'run', message: undefined },
                { state: 'complete', message: `done ${CLEAN_TEXT}` },
            ]);
        });

        it('scrubs a return value before it is cut to its last 1600 characters', async () => {
            const pings = collectPings('long-job', 2);
            const client = Cronitor('api_key');
            // The cut falls inside the name "password": what is left of the name is not a sensitive name.
            const text = `password=CANARY-cut ${'x'.repeat(1588)}`;
            expect(text.slice(-1600).startsWith('=CANARY-cut')).to.equal(true);
            await client.wrap('long-job', () => text)();

            expect(pings[1].message).to.have.lengthOf(1600);
            expect(pings[1].message).to.not.include('CANARY');
            expect(pings[1].message.endsWith(` ${'x'.repeat(1588)}`)).to.equal(true);
        });

        it('scrubs a message that the program passes to ping() itself', async () => {
            const pings = collectPings('own-job', 3);
            const client = Cronitor('api_key');
            const monitor = new client.Monitor('own-job');
            await monitor.ping({ state: 'fail', message: SECRET_TEXT });
            await monitor.ping({ state: 'ok', message: 'processed 12 rows for ada@example.test from 203.0.113.10' });
            await monitor.ping({ state: 'complete' });

            expect(pings).to.deep.equal([
                { state: 'fail', message: CLEAN_TEXT },
                { state: 'ok', message: 'processed 12 rows for ada@example.test from 203.0.113.10' },
                { state: 'complete', message: undefined },
            ]);
        });
    });

    describe('in events', () => {
        const SECRET_TEXT = 'charge failed: token=CANARY-token Bearer CANARY-bearer https://app:CANARY-userinfo@pay.example.test/v1 for ada@example.test';
        const CLEAN_TEXT = 'charge failed: token=[Filtered] Bearer [Filtered] https://[Filtered]@pay.example.test/v1 for ada@example.test';

        let previousMonitorApi;

        beforeEach(() => {
            previousMonitorApi = Monitor._api;
            capture.resetDefaultScope();
            nock.disableNetConnect();
        });

        afterEach(() => {
            capture.resetDefaultScope();
            nock.cleanAll();
            nock.enableNetConnect();
            Monitor._api = previousMonitorApi;
        });

        it('scrubs the value of an exception and of its causes', async () => {
            const events = collectEvents(1);
            const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
            const cause = new Error('db said password=CANARY-cause');
            client.captureException(new Error(SECRET_TEXT, { cause }));
            await client.flush();

            expect(events).to.have.lengthOf(1);
            expect(events[0].exception.values.map((v) => v.value)).to.deep.equal(['db said password=[Filtered]', CLEAN_TEXT]);
            expect(JSON.stringify(events[0].exception.values.map((v) => v.value))).to.not.include('CANARY');
        });

        it('scrubs a thrown value that is not an Error, and the text of a message', async () => {
            const events = collectEvents(4);
            const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
            client.captureException(`string ${SECRET_TEXT}`);
            client.captureException({ message: `object ${SECRET_TEXT}` });
            client.captureMessage(`message ${SECRET_TEXT}`);
            await client.flush();
            const withStack = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, attachStacktrace: true });
            withStack.captureMessage(`stack ${SECRET_TEXT}`);
            await withStack.flush();

            expect(events).to.have.lengthOf(4);
            const texts = events.map((event) => [
                event.message ? event.message.formatted : null,
                event.exception ? event.exception.values[0].value : null,
            ]);
            expect(texts).to.have.deep.members([
                [null, `string ${CLEAN_TEXT}`],
                [null, `object ${CLEAN_TEXT}`],
                [`message ${CLEAN_TEXT}`, null],
                [`stack ${CLEAN_TEXT}`, `stack ${CLEAN_TEXT}`],
            ]);
        });

        it('gives beforeSend the scrubbed text and matches ignoreErrors against the text as it was written', async () => {
            const events = collectEvents(1);
            const seen = [];
            const client = Cronitor({
                ingestKey: 'ing_key',
                breadcrumbs: false,
                dedupe: false,
                ignoreErrors: ['token=CANARY-ignored'],
                beforeSend: (event) => { seen.push(event.exception.values[0].value); return event; },
            });
            expect(client.captureException(new Error('skip me: token=CANARY-ignored'))).to.equal(null);
            client.captureException(new Error(SECRET_TEXT));
            await client.flush();

            expect(seen).to.deep.equal([CLEAN_TEXT]);
            expect(events).to.have.lengthOf(1);
        });

        // Runs fn with the console silent and returns the console breadcrumbs of a message sent after it.
        async function consoleCrumbs(fn, clientOptions = {}) {
            const events = collectEvents(1);
            const client = Cronitor(Object.assign({ ingestKey: 'ing_key', breadcrumbs: { console: true, http: false }, dedupe: false }, clientOptions));
            await client.withScope(async () => {
                const [origErr, origOut] = [process.stderr.write, process.stdout.write];
                process.stderr.write = () => true;
                process.stdout.write = () => true;
                try {
                    fn();
                } finally {
                    process.stderr.write = origErr;
                    process.stdout.write = origOut;
                }
                client.captureMessage('after the console calls');
                await client.flush();
            });
            expect(events).to.have.lengthOf(1);
            return events[0].breadcrumbs.filter((crumb) => crumb.category === 'console');
        }

        it('filters the object arguments of a console breadcrumb by key name', async () => {
            const crumbs = await consoleCrumbs(() => {
                console.info('structured line', {
                    password: 'CANARY-password', apiKey: 'CANARY-key', 'x-auth-token': 'CANARY-header', pin: 1234,
                    session: { id: 'CANARY-nested' }, tokens: ['CANARY-array'],
                    note: 'kept', author: 'ada', keyword: 'shoes', count: 3, is_private: true, token: null,
                });
                console.log([{ password: 'CANARY-in-array' }], new Map([['password', 'CANARY-map']]));
            });

            expect(crumbs[0].message).to.equal('structured line [object Object]');
            expect(crumbs[0].data.arguments).to.deep.equal(['structured line', {
                password: '[Filtered]', apiKey: '[Filtered]', 'x-auth-token': '[Filtered]', pin: '[Filtered]',
                session: '[Filtered]', tokens: '[Filtered]',
                note: 'kept', author: 'ada', keyword: 'shoes', count: 3, is_private: true, token: null,
            }]);
            expect(JSON.stringify(crumbs)).to.not.include('CANARY');
        });

        it('scrubs the text of a console breadcrumb and of its string and error arguments', async () => {
            const crumbs = await consoleCrumbs(() => {
                console.warn('calling https://app:CANARY-userinfo@pay.example.test/v1?token=CANARY-query with Bearer CANARY-bearer');
                console.log('token:', 'CANARY-next-argument', 'and', 'kept');
                console.log('password =', 12345678, 'api_key=', 'CANARY-after-equals');
                console.error('charge failed', new Error('db said password=CANARY-error'));
                console.log('order 7 for ada@example.test took 12:34:56, note: kept');
            });

            expect(crumbs.map((crumb) => crumb.message)).to.deep.equal([
                'calling https://[Filtered]@pay.example.test/v1?token=[Filtered] with Bearer [Filtered]',
                'token: [Filtered] and kept',
                'password = [Filtered] api_key= [Filtered]',
                'charge failed Error: db said password=[Filtered]',
                'order 7 for [Filtered] took 12:34:56, note: kept',
            ]);
            expect(crumbs[0].data.arguments).to.deep.equal([crumbs[0].message]);
            expect(crumbs[1].data.arguments).to.deep.equal(['token:', '[Filtered]', 'and', 'kept']);
            expect(crumbs[2].data.arguments).to.deep.equal(['password =', '[Filtered]', 'api_key=', '[Filtered]']);
            expect(crumbs[3].data.arguments[1].message).to.equal('db said password=[Filtered]');
            expect(crumbs[3].data.arguments[1].stack).to.include('Error: db said password=[Filtered]');
            expect(JSON.stringify(crumbs)).to.not.include('CANARY');
        });

        const logPersonalData = () => {
            console.log('signed in ada@example.test from 203.0.113.10 at 12:34:56 with cronitor@3.0.0');
            console.info('lookup', { email: 'bob@example.test', ip: '2001:db8::8a2e:370:7334', note: 'kept', count: 3 }, ['carol@example.test']);
            console.error('mail failed', new Error('550 no such user dave@example.test'));
        };

        it('masks e-mail and IP addresses in console breadcrumbs by default', async () => {
            const crumbs = await consoleCrumbs(logPersonalData);

            expect(crumbs.map((crumb) => crumb.message)).to.deep.equal([
                'signed in [Filtered] from [Filtered] at 12:34:56 with cronitor@3.0.0',
                'lookup [object Object] [Filtered]',
                'mail failed Error: 550 no such user [Filtered]',
            ]);
            expect(crumbs[0].data.arguments).to.deep.equal([crumbs[0].message]);
            expect(crumbs[1].data.arguments).to.deep.equal(['lookup', { email: '[Filtered]', ip: '[Filtered]', note: 'kept', count: 3 }, ['[Filtered]']]);
            expect(crumbs[2].data.arguments[1].message).to.equal('550 no such user [Filtered]');
            expect(crumbs[2].data.arguments[1].stack).to.include('Error: 550 no such user [Filtered]');
            expect(JSON.stringify(crumbs)).to.not.include('example.test');
        });

        it('sends console breadcrumbs with their addresses when sendDefaultPii is on', async () => {
            const crumbs = await consoleCrumbs(logPersonalData, { sendDefaultPii: true });

            expect(crumbs.map((crumb) => crumb.message)).to.deep.equal([
                'signed in ada@example.test from 203.0.113.10 at 12:34:56 with cronitor@3.0.0',
                'lookup [object Object] carol@example.test',
                'mail failed Error: 550 no such user dave@example.test',
            ]);
            expect(crumbs[1].data.arguments).to.deep.equal(['lookup', { email: 'bob@example.test', ip: '2001:db8::8a2e:370:7334', note: 'kept', count: 3 }, ['carol@example.test']]);
            expect(crumbs[2].data.arguments[1].message).to.equal('550 no such user dave@example.test');
        });

        it('masks no address in what the program chose to send: errors, messages, its own breadcrumbs, tags, extra and user', async () => {
            const events = collectEvents(2);
            const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: { console: true, http: false }, dedupe: false });
            await client.withScope(async () => {
                client.setUser({ email: 'ada@example.test', ip_address: '203.0.113.10' });
                client.setTag('customer', 'bob@example.test');
                client.setExtra('peer', '2001:db8::1');
                client.addBreadcrumb({ category: 'console', message: 'own breadcrumb for carol@example.test', data: { arguments: ['from 10.0.0.1'] } });
                client.captureException(new Error('no mailbox for dave@example.test at 198.51.100.7'));
                client.captureMessage('invoice sent to erin@example.test');
                await client.flush();
            });

            expect(events).to.have.lengthOf(2);
            const error = events.find((event) => event.exception);
            const message = events.find((event) => event.message);
            expect(error.exception.values[0].value).to.equal('no mailbox for dave@example.test at 198.51.100.7');
            expect(message.message.formatted).to.equal('invoice sent to erin@example.test');
            for (const event of events) {
                expect(event.user).to.deep.equal({ email: 'ada@example.test', ip_address: '203.0.113.10' });
                expect(event.tags).to.deep.equal({ customer: 'bob@example.test' });
                expect(event.extra).to.deep.equal({ peer: '2001:db8::1' });
                expect(event.breadcrumbs[0]).to.include({ message: 'own breadcrumb for carol@example.test' });
                expect(event.breadcrumbs[0].data).to.deep.equal({ arguments: ['from 10.0.0.1'] });
            }
        });

        // Makes three outgoing calls and returns the data of their breadcrumbs, with the base URL.
        async function outgoingCallCrumbs(clientOptions) {
            nock.enableNetConnect('127.0.0.1');
            const server = http.createServer((_req, res) => res.end('ok'));
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const base = `http://127.0.0.1:${server.address().port}`;
            const events = collectEvents(1);
            try {
                const client = Cronitor(Object.assign({ ingestKey: 'ing_key', breadcrumbs: { console: false, http: true }, dedupe: false }, clientOptions));
                await client.withScope(async () => {
                    await new Promise((resolve, reject) => {
                        http.get(`${base}/out/1?token=CANARY-get&page=2`, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
                    });
                    await fetch(`${base}/out/2?page=3&api_key=CANARY-fetch&code=CANARY-code&email=ada%40example.test&flag&empty=`);
                    await fetch(`${base}/out/3`);
                    client.captureMessage('after the calls');
                    await client.flush();
                });
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
            return { base, data: events[0].breadcrumbs.filter((crumb) => crumb.category === 'http').map((crumb) => crumb.data) };
        }

        it('filters the query string of an outgoing HTTP breadcrumb by key name when sendDefaultPii is on', async () => {
            const { base, data } = await outgoingCallCrumbs({ sendDefaultPii: true });
            expect(data).to.deep.equal([
                { 'http.request.method': 'GET', url: `${base}/out/1`, 'url.query': 'token=[Filtered]&page=2', status_code: 200 },
                { 'http.request.method': 'GET', url: `${base}/out/2`, 'url.query': 'page=3&api_key=[Filtered]&code=[Filtered]&email=ada%40example.test&flag&empty=', status_code: 200 },
                { 'http.request.method': 'GET', url: `${base}/out/3`, status_code: 200 },
            ]);
        });

        it('filters every value of the query string of an outgoing HTTP breadcrumb by default', async () => {
            const { base, data } = await outgoingCallCrumbs({});
            expect(data).to.deep.equal([
                { 'http.request.method': 'GET', url: `${base}/out/1`, 'url.query': 'token=[Filtered]&page=[Filtered]', status_code: 200 },
                { 'http.request.method': 'GET', url: `${base}/out/2`, 'url.query': 'page=[Filtered]&api_key=[Filtered]&code=[Filtered]&email=[Filtered]&flag&empty=', status_code: 200 },
                { 'http.request.method': 'GET', url: `${base}/out/3`, status_code: 200 },
            ]);
        });

        it('gives each client of a process the breadcrumbs that its own sendDefaultPii allows', async () => {
            nock.enableNetConnect('127.0.0.1');
            const collectors = [];
            const startCollector = () => new Promise((resolve) => {
                const events = [];
                const server = http.createServer((req, res) => {
                    const chunks = [];
                    req.on('data', (chunk) => chunks.push(chunk));
                    req.on('end', () => {
                        if (req.method === 'POST') events.push(decodeEvent(Buffer.concat(chunks)));
                        res.end('{}');
                    });
                });
                collectors.push(server);
                server.listen(0, '127.0.0.1', () => resolve({ url: `http://127.0.0.1:${server.address().port}`, events }));
            });
            try {
                const [open, closed, target] = [await startCollector(), await startCollector(), await startCollector()];
                const withPii = Cronitor({ ingestKey: 'ing_open', ingestUrl: open.url, breadcrumbs: { console: false, http: true }, sendDefaultPii: true });
                const withoutPii = Cronitor({ ingestKey: 'ing_closed', ingestUrl: closed.url, breadcrumbs: { console: false, http: true } });
                await withPii.withScope(async () => {
                    await fetch(`${target.url}/out?page=2&token=CANARY`);
                    withPii.captureMessage('from the client with personal data');
                    withoutPii.captureMessage('from the client without');
                    await Promise.all([withPii.flush(), withoutPii.flush()]);
                });
                const queries = (events) => events[0].breadcrumbs.filter((crumb) => crumb.category === 'http').map((crumb) => crumb.data['url.query']);
                expect(queries(open.events)).to.deep.equal(['page=2&token=[Filtered]']);
                expect(queries(closed.events)).to.deep.equal(['page=[Filtered]&token=[Filtered]']);
            } finally {
                await Promise.all(collectors.map((server) => new Promise((resolve) => server.close(resolve))));
            }
        });

        it('keeps a value within its length limit when the scrubbed text is longer', async () => {
            const events = collectEvents(1);
            const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
            client.captureException(new Error('pin=1 '.repeat(1000)));
            await client.flush();

            expect(events[0].exception.values[0].value).to.have.lengthOf(4000);
            expect(events[0].exception.values[0].value.startsWith('pin=[Filtered] pin=[Filtered] ')).to.equal(true);
        });
    });
});
