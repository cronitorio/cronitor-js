const chai = require('chai');
const express = require('express');
const http = require('http');
const nock = require('nock');
const path = require('path');
const util = require('util');
const zlib = require('zlib');
const execFile = util.promisify(require('child_process').execFile);
const Cronitor = require('../lib/cronitor');
const capture = require('../lib/capture');
const expressIntegration = require('../lib/express');

const { expect } = chai;

const EXPRESS_MAJOR = Number(require('express/package.json').version.split('.')[0]);

// Express 5 passes the rejection of an async handler to the error handlers. Express 4 does not: there the
// rejection is unhandled and the request gets no response, unless the application passes it on itself.
function asyncRoute(handler) {
    if (EXPRESS_MAJOR >= 5) {
        return handler;
    }
    return (req, res, next) => { handler(req, res, next).catch(next); };
}

function decodeEvent(rawBody) {
    const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'hex');
    return JSON.parse(zlib.gunzipSync(buf).toString('utf8').trim().split('\n')[2]);
}

function collectEvents(count) {
    const events = [];
    nock('https://ingest.monitor.io').post('/e').times(count).reply(200, (_, body) => {
        events.push(decodeEvent(body));
        return {};
    });
    return events;
}

function withServer(app, fn) {
    return new Promise((resolve, reject) => {
        const server = app.listen(0, '127.0.0.1', () => {
            Promise.resolve().then(() => fn(server.address().port))
                .then((val) => server.close(() => resolve(val)), (err) => server.close(() => reject(err)));
        });
    });
}

function send(port, { method = 'GET', path = '/', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const payload = body !== null ? Buffer.from(body) : null;
        const reqHeaders = payload ? Object.assign({ 'content-length': payload.length }, headers) : headers;
        const req = http.request({ hostname: '127.0.0.1', port, method, path, headers: reqHeaders }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('error', reject);
        if (payload) req.write(payload);
        req.end();
    });
}

describe('Express integration', () => {
    beforeEach(() => {
        capture.resetDefaultScope();
        capture.resetContextCache();
        nock.disableNetConnect();
        nock.enableNetConnect('127.0.0.1');
    });

    afterEach(() => {
        capture.resetDefaultScope();
        nock.cleanAll();
        nock.enableNetConnect();
    });

    it('isolates concurrent request scopes, sub-apps, client IP, and trust proxy protocol', async () => {
        const events = collectEvents(2);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });
        const app = express();
        app.set('trust proxy', true);

        app.get('/users/:id', async (req, res) => {
            client.setUser({ id: req.params.id, ip_address: '{{auto}}' });
            client.setTag('req_user', req.params.id);
            client.addBreadcrumb({ category: 'auth', message: `loaded ${req.params.id}` });
            await new Promise((r) => setTimeout(r, 30));
            client.captureException(new Error('boom-alice'));
            res.end('ok');
        });

        const subApp = express();
        subApp.get('/items/:itemId', async (req, res) => {
            client.setUser({ id: 'bob' });
            client.setTag('req_user', 'bob');
            client.addBreadcrumb({ category: 'sub', message: `item ${req.params.itemId}` });
            await new Promise((r) => setTimeout(r, 5));
            client.captureException(new Error('boom-bob'));
            res.end('ok');
        });
        app.use('/x', subApp);
        client.setupExpressErrorHandler(app);

        await withServer(app, async (port) => {
            await Promise.all([
                send(port, { path: '/users/alice', headers: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1', 'x-forwarded-proto': 'https' } }),
                send(port, { path: '/x/items/99', headers: { 'x-forwarded-for': '198.51.100.22' } }),
            ]);
            await client.flush();
        });

        const alice = events.find((e) => e.exception.values[0].value === 'boom-alice');
        const bob = events.find((e) => e.exception.values[0].value === 'boom-bob');
        expect(alice.user).to.deep.equal({ id: 'alice', ip_address: '203.0.113.10' });
        expect(alice.tags).to.deep.equal({ req_user: 'alice' });
        expect(alice.breadcrumbs.map((b) => b.message)).to.deep.equal(['loaded alice']);
        expect(alice.transaction).to.equal('GET /users/:id');
        expect(alice.request.url).to.match(/^https:\/\/127\.0\.0\.1:\d+\/users\/alice$/);
        expect(bob.user).to.deep.equal({ id: 'bob', ip_address: '198.51.100.22' });
        expect(bob.tags).to.deep.equal({ req_user: 'bob' });
        expect(bob.breadcrumbs.map((b) => b.message)).to.deep.equal(['item 99']);
        expect(bob.transaction).to.equal('GET /x/items/:itemId');
        expect(bob.request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/x\/items\/99$/);
        expect(capture.getActiveScope().user).to.be.null;
    });

    it('honours trust proxy for user.ip_address, survives client disconnect, and falls back to socket address', async () => {
        const events = collectEvents(3);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });

        const untrusted = express();
        untrusted.get('/u', () => { throw new Error('untrusted'); });
        client.setupExpressErrorHandler(untrusted);
        untrusted.use((err, _req, res, _next) => res.status(500).end(err.message));

        const oneHop = express();
        oneHop.set('trust proxy', 1);
        oneHop.get('/h', () => { throw new Error('one-hop'); });
        client.setupExpressErrorHandler(oneHop);
        oneHop.use((err, _req, res, _next) => res.status(500).end(err.message));

        const loopback = express();
        loopback.set('trust proxy', 'loopback');
        loopback.get('/late', (_req, _res, next) => { setTimeout(() => next(new Error('late-abort')), 80); });
        client.setupExpressErrorHandler(loopback);
        loopback.use((err, _req, res, _next) => { if (!res.headersSent) res.status(500).end(err.message); });

        await withServer(untrusted, async (port) => {
            await send(port, { path: '/u', headers: { 'x-forwarded-for': '6.6.6.6', 'x-real-ip': '7.7.7.7' } });
        });
        await withServer(oneHop, async (port) => {
            await send(port, { path: '/h', headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' } });
        });
        await withServer(loopback, async (port) => {
            await new Promise((resolve) => {
                const req = http.request({
                    hostname: '127.0.0.1', port, path: '/late',
                    headers: { 'x-forwarded-for': '6.6.6.6, 198.51.100.7' },
                });
                req.on('error', () => {});
                req.end();
                setTimeout(() => { req.destroy(); resolve(); }, 20);
            });
            await new Promise((r) => setTimeout(r, 150));
        });
        await client.flush();

        const uEv = events.find((e) => e.exception.values[0].value === 'untrusted');
        const hEv = events.find((e) => e.exception.values[0].value === 'one-hop');
        const lEv = events.find((e) => e.exception.values[0].value === 'late-abort');
        expect(uEv.user.ip_address).to.equal('127.0.0.1');
        expect(hEv.user.ip_address).to.equal('198.51.100.7');
        expect(lEv.user.ip_address).to.equal('198.51.100.7');
    });

    it('captures sync throws and async rejections with route templates while running app error handlers', async () => {
        const events = collectEvents(4);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = express();
        const handledByApp = [];

        const orders = express.Router({ mergeParams: true });
        orders.post('/:orderId/checkout', () => { throw new Error('sync boom'); });
        app.use('/orgs/:orgId/orders', orders);
        app.get('/async/:id', asyncRoute(async () => { await Promise.resolve(); throw new Error('async boom'); }));
        app.get(['/a', '/b'], () => { throw new Error('array boom'); });
        app.get('/already-sent', () => { const err = new Error('once'); client.captureException(err); throw err; });

        client.setupExpressErrorHandler(app);
        client.setupExpressErrorHandler(app);
        app.use((err, _req, res, _next) => { handledByApp.push(err.message); res.status(500).end(err.message); });

        await withServer(app, async (port) => {
            expect((await send(port, { method: 'POST', path: '/orgs/acme/orders/ord_42/checkout' })).status).to.equal(500);
            expect((await send(port, { path: '/async/7' })).status).to.equal(500);
            expect((await send(port, { path: '/b' })).status).to.equal(500);
            expect((await send(port, { path: '/already-sent' })).status).to.equal(500);
            await client.flush();
        });

        expect(handledByApp).to.deep.equal(['sync boom', 'async boom', 'array boom', 'once']);
        expect(events).to.have.lengthOf(4);
        const syncEv = events.find((e) => e.exception.values[0].value === 'sync boom');
        const asyncEv = events.find((e) => e.exception.values[0].value === 'async boom');
        const arrEv = events.find((e) => e.exception.values[0].value === 'array boom');
        for (const ev of [syncEv, asyncEv, arrEv]) {
            expect(ev.level).to.equal('error');
            expect(ev.exception.values[0].mechanism).to.deep.equal({ type: 'auto.http.express', handled: false });
            expect(ev.request).to.not.have.property('env');
        }
        expect(syncEv.transaction).to.equal('POST /orgs/:orgId/orders/:orderId/checkout');
        expect(asyncEv.transaction).to.equal('GET /async/:id');
        expect(arrEv.transaction).to.equal('GET /b');
    });

    it('filters sensitive headers, cookies, query params, and nested body fields and bounds body serialization', async () => {
        const events = collectEvents(5);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, sendDefaultPii: true });
        const app = express();
        app.use(express.json({ limit: '50kb' }));
        app.use(express.urlencoded({ extended: false }));
        app.use(express.text({ limit: '2mb' }));

        let seenBodyPassword;
        app.post('/login', (req) => { seenBodyPassword = req.body.password; throw new Error('login failed'); });
        app.post('/form', () => { throw new Error('form failed'); });
        app.post('/large', () => { throw new Error('large failed'); });
        app.post('/oversize', () => { throw new Error('oversize failed'); });
        app.post('/longkey', () => { throw new Error('longkey failed'); });
        client.setupExpressErrorHandler(app);
        app.use((err, _req, res, _next) => res.status(500).end(err.message));

        const longKeyChildren = {};
        for (let i = 0; i < 430; i += 1) {
            longKeyChildren[`k${i}`] = 0;
        }
        const longKeyBody = JSON.stringify({ ['A'.repeat(6800)]: longKeyChildren });
        const longFormKeys = [
            ['registration[company_profile_attributes][primary_contact_attributes][user_account_attributes][login_details_attributes][current][password]', 'hunter2'],
            ['checkout[order_attributes][billing_profile_attributes][shipping_address_attributes][0][payment_methods_attributes][0][stored][card][number]', '4111111111111111'],
            ['user[organization_memberships_attributes][0][organization_attributes][billing_contact_attributes][primary_user_attributes][api_key]', 'sk_live_abc'],
            ['user[password][history][0][value]', 'oldPw!'],
        ];
        const longFormQs = longFormKeys.map(([k, v]) => `${encodeURIComponent(k)}=${v}`).join('&');
        let longKeyMs = 0;

        await withServer(app, async (port) => {
            await send(port, {
                method: 'POST',
                path: '/login?author=ada&passage=ok&tokenizer=bpe&token=t123&user_password=pw1&api-key=k1&user[password]=hunter2&card[number]=4111111111111111&cards[0][number]=4111111111111111&card[details][number]=4242424242424242&password1=p1&identity=i1&sso=s1&saml=s2&license_key=lk',
                headers: {
                    'content-type': 'application/json', 'authorization': 'Bearer secret',
                    'api-key': 'ak_raw', 'x-api-key': 'ak_live', 'x-session-id': 'sess_1',
                    'x-identity': 'xid', 'x-author': 'ada',
                    'cookie': 'theme=dark; _ga=ga1; session_id=s1; connect.sid=s2; csrf_token=c3; jwt=eyJSECRET; JSESSIONID=SESS1; PHPSESSID=SESS2; remember_web_1=rmb; __Secure-3PSID=g3p; __Host-GAPS=hg; AWSALB=alb; __stripe_mid=stm; oidc_state=os; pkce_verifier=pk; cognito_user=cg; mfa_trust=mf; nonce=nc; identity=id; sso_ticket=sso; saml_resp=saml; my_key=mk',
                },
                body: JSON.stringify({
                    email: 'ada@example.com', password: 'hunter2', password1: 'pw1', password2: 'pw2',
                    newpassword: 'np', password_confirmation: 'np', author: 'ada',
                    credit_card: '4111111111111111', pan: '4111111111111111', pin: '1234', cvv2: '999',
                    social_security_number: '123-45-6789', shipping: 'express', company: 'acme',
                    keyword: 'red shoes', sort_key: 'name', lesson_id: 7, identity_provider: 'google',
                    association: 'acme', processor: 'intel',
                    max_tokens: 256, is_private: true, authorized: false, authenticated: true, sessions: 3,
                    credit: { card_holder: 'Ann', exp: 1200 },
                    card: { number: '4242424242424242', no: '5555555555554444', exp: '12/30', cvc: '123', details: { number: '4242424242424242' } },
                    cc: { number: '4111111111111111', num: '4242424242424242' },
                    social: { security_number: '123-45-6789' },
                    cards: [{ number: '4111111111111111' }],
                    source: { number: '4000000000000002', cvc: '1', pull_request: { number: 42 } },
                    payment: { invoice: { number: 'INV-2024-001' }, items: [{ sku: 'A', num: 3 }] },
                    nested: { card_number: '4111', accessToken: 'at_1', passage: 'keep' },
                }),
            });
            await send(port, {
                method: 'POST', path: `/form?${longFormQs}`,
                headers: { 'content-type': 'application/x-www-form-urlencoded' },
                body: longFormQs,
            });
            await send(port, {
                method: 'POST', path: '/large', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ password: 'secret', blob: 'x'.repeat(15000) }),
            });
            await send(port, {
                method: 'POST', path: '/oversize', headers: { 'content-type': 'text/plain' },
                body: JSON.stringify({ password: 'LEAK', pad: 'x'.repeat(1100000) }),
            });
            const t0 = Date.now();
            await send(port, {
                method: 'POST', path: '/longkey', headers: { 'content-type': 'application/json' },
                body: longKeyBody,
            });
            longKeyMs = Date.now() - t0;
            await client.flush();
        });

        expect(seenBodyPassword).to.equal('hunter2');
        const ev = events.find((e) => e.exception.values[0].value === 'login failed');
        expect(ev.request.headers).to.include({
            authorization: '[Filtered]', 'api-key': '[Filtered]', 'x-api-key': '[Filtered]',
            'x-session-id': '[Filtered]', 'x-identity': '[Filtered]', cookie: '[Filtered]', 'x-author': 'ada',
        });
        expect(ev.request.cookies).to.deep.equal({
            theme: 'dark', _ga: 'ga1', session_id: '[Filtered]', 'connect.sid': '[Filtered]',
            csrf_token: '[Filtered]', jwt: '[Filtered]', JSESSIONID: '[Filtered]', PHPSESSID: '[Filtered]',
            remember_web_1: '[Filtered]', '__Secure-3PSID': '[Filtered]', '__Host-GAPS': '[Filtered]',
            AWSALB: '[Filtered]', __stripe_mid: '[Filtered]', oidc_state: '[Filtered]',
            pkce_verifier: '[Filtered]', cognito_user: '[Filtered]', mfa_trust: '[Filtered]',
            nonce: '[Filtered]', identity: '[Filtered]', sso_ticket: '[Filtered]',
            saml_resp: '[Filtered]', my_key: '[Filtered]',
        });
        expect(ev.request.query_string).to.equal(
            'author=ada&passage=ok&tokenizer=bpe&token=[Filtered]&user_password=[Filtered]&api-key=[Filtered]&user[password]=[Filtered]&card[number]=[Filtered]&cards[0][number]=[Filtered]&card[details][number]=[Filtered]&password1=[Filtered]&identity=[Filtered]&sso=[Filtered]&saml=[Filtered]&license_key=[Filtered]'
        );
        expect(ev.request.url).to.include(ev.request.query_string);
        expect(JSON.parse(ev.request.data)).to.deep.equal({
            email: 'ada@example.com', password: '[Filtered]', password1: '[Filtered]', password2: '[Filtered]',
            newpassword: '[Filtered]', password_confirmation: '[Filtered]', author: 'ada',
            credit_card: '[Filtered]', pan: '[Filtered]', pin: '[Filtered]', cvv2: '[Filtered]',
            social_security_number: '[Filtered]', shipping: 'express', company: 'acme',
            keyword: 'red shoes', sort_key: 'name', lesson_id: 7, identity_provider: 'google',
            association: 'acme', processor: 'intel',
            max_tokens: 256, is_private: true, authorized: false, authenticated: true, sessions: 3,
            credit: { card_holder: 'Ann', exp: 1200 },
            card: { number: '[Filtered]', no: '[Filtered]', exp: '[Filtered]', cvc: '[Filtered]', details: { number: '[Filtered]' } },
            cc: { number: '[Filtered]', num: '[Filtered]' },
            social: { security_number: '[Filtered]' },
            cards: [{ number: '[Filtered]' }],
            source: { number: '[Filtered]', cvc: '[Filtered]', pull_request: { number: 42 } },
            payment: { invoice: { number: 'INV-2024-001' }, items: [{ sku: 'A', num: 3 }] },
            nested: { card_number: '[Filtered]', accessToken: '[Filtered]', passage: 'keep' },
        });
        const formEv = events.find((e) => e.exception.values[0].value === 'form failed');
        expect(decodeURIComponent(formEv.request.query_string).split('&').map((p) => p.split('=').pop()))
            .to.deep.equal(['[Filtered]', '[Filtered]', '[Filtered]', '[Filtered]']);
        expect(Object.values(JSON.parse(formEv.request.data)))
            .to.deep.equal(['[Filtered]', '[Filtered]', '[Filtered]', '[Filtered]']);
        const largeEv = events.find((e) => e.exception.values[0].value === 'large failed');
        expect(Buffer.byteLength(largeEv.request.data, 'utf8')).to.be.at.most(10240);
        expect(largeEv.request.data.endsWith('...')).to.equal(true);
        expect(largeEv.request.data).to.include('"password":"[Filtered]"');
        const oversizeEv = events.find((e) => e.exception.values[0].value === 'oversize failed');
        expect(oversizeEv.request.data).to.equal('[Filtered: body too large]');
        const longKeyEv = events.find((e) => e.exception.values[0].value === 'longkey failed');
        expect(longKeyMs).to.be.below(500);
        expect(Buffer.byteLength(longKeyEv.request.data, 'utf8')).to.be.at.most(10240);
    });

    describe('sendDefaultPii', () => {
        const CLIENT_ADDRESS_HEADERS = {
            'x-forwarded-for': '203.0.113.10, 10.0.0.1',
            'x-forwarded-host': 'shop.example',
            'x-real-ip': '203.0.113.10',
            forwarded: 'for=203.0.113.10;proto=https',
            'cf-connecting-ip': '203.0.113.10',
            'cf-connecting-ipv6': '2001:db8::10',
            'true-client-ip': '203.0.113.10',
            'fly-client-ip': '203.0.113.10',
            'x-azure-clientip': '203.0.113.10',
            'x-vercel-forwarded-for': '203.0.113.10',
            'x-envoy-external-address': '203.0.113.10',
            'x-remote-addr': '203.0.113.10',
            via: '1.1 proxy.internal',
        };

        // One failing request with every kind of personal data on it. Returns the event.
        async function failingRequest(clientOptions, handlerOptions, user) {
            const events = collectEvents(1);
            const client = Cronitor(Object.assign({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false }, clientOptions));
            const app = express();
            app.use(express.json());
            app.post('/pay', () => {
                if (user) client.setUser(user);
                throw new Error('pay failed');
            });
            client.setupExpressErrorHandler(app, handlerOptions);
            app.use((err, _req, res, _next) => res.status(500).end(err.message));
            await withServer(app, async (port) => {
                await send(port, {
                    method: 'POST',
                    path: '/pay?plan=pro&token=t0k',
                    headers: Object.assign({
                        'content-type': 'application/json',
                        'user-agent': 'smoke/1.0',
                        authorization: 'Bearer abc',
                        'x-api-key': 'k1',
                        cookie: 'theme=dark; session_id=s3cr3t',
                    }, CLIENT_ADDRESS_HEADERS),
                    body: JSON.stringify({ email: 'ada@example.com', password: 'hunter2' }),
                });
                await client.flush();
            });
            expect(events).to.have.lengthOf(1);
            return events[0];
        }

        function expectNoClientAddress(event) {
            for (const name of Object.keys(CLIENT_ADDRESS_HEADERS)) {
                expect(event.request.headers, name).to.not.have.property(name);
            }
            expect(JSON.stringify(event)).to.not.include('203.0.113.10');
            expect(JSON.stringify(event)).to.not.include('2001:db8::10');
        }

        it('is off by default: no cookies, no client address headers, no user.ip_address, no body', async () => {
            const event = await failingRequest({}, undefined, { id: 'u1' });

            expect(event.request).to.not.have.property('cookies');
            expect(event.request.headers).to.not.have.property('cookie');
            expectNoClientAddress(event);
            expect(event.user).to.deep.equal({ id: 'u1' });
            expect(JSON.stringify(event)).to.not.include('s3cr3t');
            expect(event.request).to.not.have.property('data');
            expect(JSON.stringify(event)).to.not.include('ada@example.com');

            // Still sent: the other headers with credentials filtered, and the names of the query.
            expect(event.request.headers['user-agent']).to.equal('smoke/1.0');
            expect(event.request.headers['content-type']).to.equal('application/json');
            expect(event.request.headers.authorization).to.equal('[Filtered]');
            expect(event.request.headers['x-api-key']).to.equal('[Filtered]');
            expect(event.request.query_string).to.equal('plan=[Filtered]&token=[Filtered]');
            expect(event.transaction).to.equal('POST /pay');
        });

        it('sends no user at all when the application set none', async () => {
            const event = await failingRequest({}, undefined, null);
            expect(event).to.not.have.property('user');
        });

        it('sends cookies, client address headers and user.ip_address when it is on', async () => {
            const event = await failingRequest({ sendDefaultPii: true }, undefined, { id: 'u1' });

            expect(event.request.cookies).to.deep.equal({ theme: 'dark', session_id: '[Filtered]' });
            expect(event.request.headers.cookie).to.equal('[Filtered]');
            expect(event.request.headers['x-forwarded-for']).to.equal('203.0.113.10, 10.0.0.1');
            expect(event.request.headers.forwarded).to.equal('for=203.0.113.10;proto=https');
            expect(event.user).to.deep.equal({ id: 'u1', ip_address: '127.0.0.1' });
            expect(event.request.headers.authorization).to.equal('[Filtered]');
            expect(event.request.query_string).to.equal('plan=pro&token=[Filtered]');
            expect(JSON.parse(event.request.data)).to.deep.equal({ email: 'ada@example.com', password: '[Filtered]' });
        });

        it('lets requestData turn single kinds on while it is off', async () => {
            const withCookies = await failingRequest({}, { requestData: { cookies: true } }, { id: 'u1' });
            expect(withCookies.request.cookies).to.deep.equal({ theme: 'dark', session_id: '[Filtered]' });
            expectNoClientAddress(withCookies);
            expect(withCookies.user).to.deep.equal({ id: 'u1' });

            const withIp = await failingRequest({}, { requestData: { ip: true } }, { id: 'u1' });
            expect(withIp.request).to.not.have.property('cookies');
            expect(withIp.request.headers).to.not.have.property('cookie');
            expect(withIp.request.headers['x-real-ip']).to.equal('203.0.113.10');
            expect(withIp.user).to.deep.equal({ id: 'u1', ip_address: '127.0.0.1' });
            expect(withIp.request).to.not.have.property('data');

            // The body is asked for by name: it is sent, filtered, and nothing else comes with it.
            const withBody = await failingRequest({}, { requestData: { body: true } }, { id: 'u1' });
            expect(JSON.parse(withBody.request.data)).to.deep.equal({ email: 'ada@example.com', password: '[Filtered]' });
            expect(withBody.request).to.not.have.property('cookies');
            expectNoClientAddress(withBody);
            expect(withBody.user).to.deep.equal({ id: 'u1' });
        });

        it('lets requestData turn single kinds off while it is on', async () => {
            const event = await failingRequest({ sendDefaultPii: true }, { requestData: { ip: false, cookies: false } }, { id: 'u1' });
            expect(event.request).to.not.have.property('cookies');
            expect(event.request.headers).to.not.have.property('cookie');
            expectNoClientAddress(event);
            expect(event.user).to.deep.equal({ id: 'u1' });
            expect(JSON.parse(event.request.data)).to.deep.equal({ email: 'ada@example.com', password: '[Filtered]' });

            const noBody = await failingRequest({ sendDefaultPii: true }, { requestData: { body: false } }, { id: 'u1' });
            expect(noBody.request).to.not.have.property('data');
            expect(noBody.request.cookies).to.deep.equal({ theme: 'dark', session_id: '[Filtered]' });
        });

        it('recognizes client address headers by the parts of their name', () => {
            const dropped = [
                'x-forwarded-for', 'x-forwarded', 'forwarded-for', 'forwarded', 'x-original-forwarded-for', 'x-vercel-forwarded-for',
                'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip', 'x-client-ip', 'true-client-ip', 'cf-connecting-ip',
                'cf-connecting-ipv6', 'cf-pseudo-ipv4', 'cf-ipcountry', 'fastly-client-ip', 'fly-client-ip', 'x-cluster-client-ip',
                'x-appengine-user-ip', 'x-azure-clientip', 'x-azure-socketip', 'x-envoy-external-address', 'x-remote-addr',
                'x-remote-ip', 'remote-user', 'x-originating-ip', 'x-nf-client-connection-ip', 'x-sucuri-clientip', 'do-connecting-ip',
                'x-vercel-ip-city', 'via',
            ];
            const kept = [
                'accept', 'accept-encoding', 'accept-language', 'cache-control', 'content-length', 'content-type', 'host',
                'if-none-match', 'origin', 'referer', 'sec-ch-ua', 'sec-fetch-site', 'traceparent', 'user-agent', 'x-api-version',
                'x-description', 'x-request-id', 'x-shopify-topic', 'x-skip-cache', 'x-zip', 'tip', 'x-vial', 'x-ipad',
            ];
            const headers = {};
            for (const name of dropped.concat(kept)) headers[name] = 'v';
            const extract = (requestData) => Object.keys(expressIntegration.extractRequestData({ method: 'GET', url: '/', headers }, null, requestData).headers).sort();

            const off = { headers: true, cookies: false, query: true, body: true, ip: false };
            expect(extract(off)).to.deep.equal(kept.slice().sort());
            expect(extract(Object.assign({}, off, { ip: true }))).to.deep.equal(dropped.concat(kept).sort());
        });

        it("fills in an ip_address of '{{auto}}' that the application set, unless requestData.ip is false", async () => {
            const asked = await failingRequest({}, undefined, { id: 'u1', ip_address: '{{auto}}' });
            expect(asked.user).to.deep.equal({ id: 'u1', ip_address: '127.0.0.1' });
            expect(asked.request.headers).to.not.have.property('x-forwarded-for');

            const refused = await failingRequest({}, { requestData: { ip: false } }, { id: 'u1', ip_address: '{{auto}}' });
            expect(refused.user.ip_address).to.equal('{{auto}}');
        });
    });

    it('filters one-time codes in the query string and keeps the keys that only look like them', async () => {
        const filter = expressIntegration.filterQueryString;
        expect(filter('code=4%2FoAuthC0de&state=xyz&otp=123456&pin=4321&totp=654321&otp_code=11&mfa_otp=22'))
            .to.equal('code=[Filtered]&state=xyz&otp=[Filtered]&pin=[Filtered]&totp=[Filtered]&otp_code=[Filtered]&mfa_otp=[Filtered]');
        expect(filter('Code=A&OTP=B&userPin=C&oneTimeOtp=D')).to.equal('Code=[Filtered]&OTP=[Filtered]&userPin=[Filtered]&oneTimeOtp=[Filtered]');

        // Not credentials: other keys that end in "code", and words that only contain "otp" or "pin".
        const kept = 'zip_code=90210&country_code=US&status_code=500&barcode=b1&codec=h264&option=a&spinner=1&shipping=fast&laptop=1';
        expect(filter(kept)).to.equal(kept);
        // Personal values are not credentials: what happens to them is not decided here.
        expect(filter('email=ada%40example.com&phone=555')).to.equal('email=ada%40example.com&phone=555');

        // A request body has its own list: a one-time password is filtered there too, "code" is an
        // ordinary field of a body (a coupon, a country, an error code).
        const request = expressIntegration.extractRequestData({
            method: 'POST',
            url: '/verify?code=c0de&otp=123456',
            headers: { host: 'shop.example', 'content-type': 'application/json' },
            body: { otp: '123456', totp: '654321', code: 'SUMMER10', option: 'a' },
        }, null, { headers: true, cookies: false, query: true, queryValues: true, body: true, ip: false });
        expect(request.url).to.equal('http://shop.example/verify?code=[Filtered]&otp=[Filtered]');
        expect(request.query_string).to.equal('code=[Filtered]&otp=[Filtered]');
        expect(JSON.parse(request.data)).to.deep.equal({ otp: '[Filtered]', totp: '[Filtered]', code: 'SUMMER10', option: 'a' });
    });

    describe('URLs in header values', () => {
        // queryValues is what sendDefaultPii turns on: query values are then filtered by their name.
        const OPTS = { headers: true, cookies: false, query: true, queryValues: true, body: false, ip: false };
        const headersOf = (headers) => expressIntegration.extractRequestData({ method: 'GET', url: '/', headers }, null, OPTS).headers;

        it('filters the query and removes the userinfo and the fragment of a header value that is a URL', () => {
            const headers = headersOf({
                referer: 'https://ref.example.test/page?token=CANARY-referer&q=shoes#access_token=CANARY-fragment',
                'x-original-url': 'https://cbuser:CANARY-userinfo@cb.example.test/cb?token=CANARY-cb&code=CANARY-code&page=2',
                'x-callback': 'HTTPS://cb.example.test:8443/cb?api_key=CANARY-key',
                destination: 'ftp://ftpuser:CANARY-ftp@files.example.test/in/',
                origin: 'https://shop.example.test',
            });
            expect(headers).to.deep.equal({
                referer: 'https://ref.example.test/page?token=[Filtered]&q=shoes',
                'x-original-url': 'https://cb.example.test/cb?token=[Filtered]&code=[Filtered]&page=2',
                'x-callback': 'HTTPS://cb.example.test:8443/cb?api_key=[Filtered]',
                destination: 'ftp://files.example.test/in/',
                origin: 'https://shop.example.test',
            });
            expect(JSON.stringify(headers)).to.not.include('CANARY');
        });

        it('filters the query of a header value that is a path, and URLs inside other text', () => {
            const headers = headersOf({
                'x-rewrite-url': '/cb?token=CANARY-path&page=2#CANARY-fragment',
                'x-envoy-original-path': '/orders/7?otp=CANARY-otp',
                link: '<https://u:CANARY-userinfo@a.example.test/x?api_key=CANARY-key&page=2>; rel="next", <https://a.example.test/x?page=1>; rel="prev"',
                'x-seen': ['https://a.example.test/?password=CANARY-pw', 'plain'],
            });
            expect(headers).to.deep.equal({
                'x-rewrite-url': '/cb?token=[Filtered]&page=2',
                'x-envoy-original-path': '/orders/7?otp=[Filtered]',
                link: '<https://a.example.test/x?api_key=[Filtered]&page=2>; rel="next", <https://a.example.test/x?page=1>; rel="prev"',
                'x-seen': 'https://a.example.test/?password=[Filtered], plain',
            });
            expect(JSON.stringify(headers)).to.not.include('CANARY');
        });

        it('leaves header values without a URL as they are', () => {
            const plain = {
                'user-agent': 'Mozilla/5.0 (compatible; ExampleBot/1.0; +http://bot.example.test/info.html)',
                accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
                'content-type': 'application/json; charset=utf-8',
                'if-none-match': 'W/"67ab43?x=1"',
                'x-question': 'what? a=b&token=not-a-url',
                'x-path': '/orders/7',
                'x-empty': '',
            };
            expect(headersOf(plain)).to.deep.equal(plain);
        });

        it('filters the Referer of a real request, also on a message', async () => {
            const events = collectEvents(2);
            const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
            const app = express();
            app.get('/boom', () => { throw new Error('boom with referer'); });
            app.get('/note', (_req, res) => { client.captureMessage('note with referer'); res.end('ok'); });
            client.setupExpressErrorHandler(app);
            app.use((err, _req, res, _next) => res.status(500).end(err.message));

            const headers = {
                referer: 'https://ref.example.test/page?token=CANARY-referer&q=shoes',
                'x-original-url': 'https://cbuser:CANARY-userinfo@cb.example.test/cb?token=CANARY-cb',
            };
            await withServer(app, async (port) => {
                await send(port, { path: '/boom', headers });
                await send(port, { path: '/note', headers });
                await client.flush();
            });

            expect(events).to.have.lengthOf(2);
            for (const event of events) {
                expect(event.request.headers.referer).to.equal('https://ref.example.test/page?token=[Filtered]&q=[Filtered]');
                expect(event.request.headers['x-original-url']).to.equal('https://cb.example.test/cb?token=[Filtered]');
                expect(JSON.stringify(event.request)).to.not.include('CANARY');
            }
        });

        it('reads 100 KB of hostile header text in linear time', () => {
            const size = 100 * 1000;
            const hostile = [
                '://'.repeat(size / 3),
                `a://${'@'.repeat(size)}`,
                `http://h/?${'&'.repeat(size)}`,
                `http://h/?${'a=b&'.repeat(size / 4)}`,
                '://?#'.repeat(size / 5),
                `/${'?'.repeat(size)}`,
                `http://h/${'#?'.repeat(size / 2)}`,
                `${'http://u:p@h/?token=x '.repeat(size / 22)}`,
            ];
            for (const value of hostile) {
                const started = process.hrtime.bigint();
                const out = headersOf({ 'x-hostile': value })['x-hostile'];
                const ms = Number(process.hrtime.bigint() - started) / 1e6;
                expect(out).to.be.a('string');
                expect(ms, `${value.slice(0, 16)}... took ${ms} ms`).to.be.below(500);
            }
        });
    });

    describe('Query values', () => {
        const PATH = '/search/ada@example.test?email=ada%40example.test&page=2&token=t0k&flag&empty=';
        const HEADERS = {
            referer: 'https://ref.example.test/users/7?user=ada&q=red+shoes#section',
            'x-rewrite-url': '/cb?mail=a%40b.example&page=2',
            link: '<https://a.example.test/x?cursor=abc&page=2>; rel="next"',
        };

        // An error and a message in a request with a query string, a Referer and two more URLs in headers.
        async function requestEvents(clientOptions, handlerOptions) {
            const events = collectEvents(2);
            const client = Cronitor(Object.assign({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false }, clientOptions));
            const app = express();
            app.get('/search/:who', (req) => {
                if (req.query.page === '2') client.captureMessage('searching');
                throw new Error('search failed');
            });
            client.setupExpressErrorHandler(app, handlerOptions);
            app.use((err, _req, res, _next) => res.status(500).end(err.message));
            let port;
            await withServer(app, async (listeningPort) => {
                port = listeningPort;
                await send(port, { path: PATH, headers: HEADERS });
                await client.flush();
            });
            expect(events).to.have.lengthOf(2);
            return { events, port };
        }

        it('are all replaced by default: the names stay, and so does a parameter without a value', async () => {
            const { events, port } = await requestEvents();

            for (const event of events) {
                expect(event.request.query_string).to.equal('email=[Filtered]&page=[Filtered]&token=[Filtered]&flag&empty=');
                // The path is not changed.
                expect(event.request.url).to.equal(`http://127.0.0.1:${port}/search/ada@example.test?${event.request.query_string}`);
                expect(event.request.headers.referer).to.equal('https://ref.example.test/users/7?user=[Filtered]&q=[Filtered]');
                expect(event.request.headers['x-rewrite-url']).to.equal('/cb?mail=[Filtered]&page=[Filtered]');
                expect(event.request.headers.link).to.equal('<https://a.example.test/x?cursor=[Filtered]&page=[Filtered]>; rel="next"');
                expect(event.transaction).to.equal('GET /search/:who');
            }
        });

        it('are sent with sendDefaultPii, except those of sensitive names', async () => {
            const { events, port } = await requestEvents({ sendDefaultPii: true });

            for (const event of events) {
                expect(event.request.query_string).to.equal('email=ada%40example.test&page=2&token=[Filtered]&flag&empty=');
                expect(event.request.url).to.equal(`http://127.0.0.1:${port}/search/ada@example.test?${event.request.query_string}`);
                expect(event.request.headers.referer).to.equal('https://ref.example.test/users/7?user=ada&q=red+shoes');
                expect(event.request.headers['x-rewrite-url']).to.equal('/cb?mail=a%40b.example&page=2');
                expect(event.request.headers.link).to.equal('<https://a.example.test/x?cursor=abc&page=2>; rel="next"');
            }
        });

        it('follow sendDefaultPii only: requestData.query says whether the query string is sent at all', async () => {
            const asked = await requestEvents({}, { requestData: { query: true } });
            expect(asked.events[0].request.query_string).to.equal('email=[Filtered]&page=[Filtered]&token=[Filtered]&flag&empty=');

            const refused = await requestEvents({ sendDefaultPii: true }, { requestData: { query: false } });
            expect(refused.events[0].request).to.not.have.property('query_string');
            expect(refused.events[0].request.url).to.equal(`http://127.0.0.1:${refused.port}/search/ada@example.test`);
        });

        it('are replaced in linear time', () => {
            const off = { headers: true, cookies: false, query: true, body: false, ip: false };
            for (const query of ['&'.repeat(100000), '='.repeat(100000), 'a=b&'.repeat(25000)]) {
                const started = process.hrtime.bigint();
                const request = expressIntegration.extractRequestData({ method: 'GET', url: `/?${query}`, headers: { referer: `https://h.example.test/?${query}` } }, null, off);
                const ms = Number(process.hrtime.bigint() - started) / 1e6;
                expect(request.url).to.be.a('string');
                expect(ms, `${query.slice(0, 8)}... took ${ms} ms`).to.be.below(500);
            }
        });
    });

    it('removes the userinfo of an absolute-form request target from request.url', async () => {
        const events = collectEvents(1);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = express();
        app.get('/abs/:id', () => { throw new Error('absolute target'); });
        client.setupExpressErrorHandler(app);
        app.use((err, _req, res, _next) => res.status(500).end(err.message));

        await withServer(app, async (port) => {
            const response = await send(port, { path: `http://canaryuser:CANARY-userinfo@127.0.0.1:${port}/abs/7?token=t0k&page=2` });
            expect(response.status).to.equal(500);
            await client.flush();
            expect(events).to.have.lengthOf(1);
            expect(events[0].request.url).to.equal(`http://127.0.0.1:${port}/abs/7?token=[Filtered]&page=[Filtered]`);
        });
        expect(events[0].transaction).to.equal('GET /abs/:id');
        expect(JSON.stringify(events[0].request)).to.not.include('canaryuser');
        expect(JSON.stringify(events[0].request)).to.not.include('CANARY-userinfo');

        // The same for a request object that never went through a server.
        const request = expressIntegration.extractRequestData(
            { method: 'GET', url: 'HTTPS://u:CANARY-pw@shop.example.test/a?b=1', headers: {} }, null,
            { headers: true, cookies: false, query: true, queryValues: true, body: false, ip: false },
        );
        expect(request.url).to.equal('HTTPS://shop.example.test/a?b=1');
    });

    it('reads counters and flags in form bodies, where every value is a string', async () => {
        const readable = {
            max_tokens: '10', token_count: '12', sessions: '3', tokens_used: '250',
            is_private: 'true', has_password: 'false', feature_enabled: 'on', pin: 'true',
            authorized: 'true', keyword: 'shoes', q: '1',
        };
        const filtered = {
            pin: '1234', password: 'p', token: 'abc', api_key: 'k', max_tokens: 'sk-abc123', access_tokens: 'a1b2',
            session_count: 'x9', is_secret: 'hunter2', tokens: '123456789012345678',
        };
        const form = (fields) => Object.keys(fields).map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(fields[k])}`).join('&');
        const allFiltered = (fields) => Object.keys(fields).reduce((out, k) => Object.assign(out, { [k]: '[Filtered]' }), {});

        const events = collectEvents(6);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = express();
        app.use('/parsed', express.urlencoded({ extended: true }));
        app.use('/raw', express.text({ type: 'application/x-www-form-urlencoded' }));
        app.use('/json', express.json());
        app.post('/:kind/:name', (req) => { throw new Error(`${req.params.kind} ${req.params.name}`); });
        client.setupExpressErrorHandler(app, { requestData: { body: true } });
        app.use((err, _req, res, _next) => res.status(500).end(err.message));

        const formHeaders = { 'content-type': 'application/x-www-form-urlencoded' };
        await withServer(app, async (port) => {
            await send(port, { method: 'POST', path: '/parsed/readable', headers: formHeaders, body: form(readable) });
            await send(port, { method: 'POST', path: '/parsed/filtered', headers: formHeaders, body: form(filtered) });
            await send(port, { method: 'POST', path: '/parsed/nested', headers: formHeaders, body: 'user[max_tokens]=5&page[count]=2&user[password][count]=3' });
            await send(port, { method: 'POST', path: '/raw/readable', headers: formHeaders, body: form(readable) });
            await send(port, { method: 'POST', path: '/raw/filtered', headers: formHeaders, body: form(filtered) });
            // In JSON a counter is a number. A string under such a key stays filtered.
            await send(port, { method: 'POST', path: '/json/typed', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ max_tokens: '10', token_count: 12 }) });
            await client.flush();
        });

        const data = (name) => events.find((e) => e.exception.values[0].value === name).request.data;
        expect(JSON.parse(data('parsed readable'))).to.deep.equal(readable);
        expect(JSON.parse(data('parsed filtered'))).to.deep.equal(allFiltered(filtered));
        expect(JSON.parse(data('parsed nested'))).to.deep.equal({ user: { max_tokens: '5', password: '[Filtered]' }, page: { count: '2' } });
        expect(data('raw readable')).to.equal(form(readable));
        expect(data('raw filtered')).to.equal(Object.keys(filtered).map((k) => `${k}=[Filtered]`).join('&'));
        expect(JSON.parse(data('json typed'))).to.deep.equal({ max_tokens: '[Filtered]', token_count: 12 });
    });

    it('names the capture groups of a RegExp mount in the transaction instead of the IDs they matched', async () => {
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = express();
        const boom = (req) => { throw new Error(req.originalUrl); };
        const leaf = () => { const router = express.Router(); router.get('/detail', boom); router.get('/items/:itemId', boom); return router; };

        app.use(/^\/rx\/(\d+)/, leaf());
        app.use(/^\/org\/(?<org>[a-z]+)\/(\d+)/, leaf());
        app.use(/^\/pair\/(\d+)\/(\d+)/, leaf());
        app.use(/^\/opt(?:\/v(\d+))?/, leaf());
        app.use(/^\/plain-rx/, leaf());
        app.use(['/m1', /^\/m2\/(\d+)/], leaf());
        const nested = express.Router();
        nested.use(/^\/build\/(\d+)/, leaf());
        app.use('/repo/:repo', nested);
        client.setupExpressErrorHandler(app);
        app.use((err, _req, res, _next) => res.status(500).end(err.message));

        const expected = {
            '/rx/12345/detail': 'GET /rx/:0/detail',
            '/rx/12345/items/9': 'GET /rx/:0/items/:itemId',
            '/org/acme/42/detail': 'GET /org/:org/:0/detail',
            '/pair/7/7/detail': 'GET /pair/:0/:1/detail',
            '/opt/v2/detail': 'GET /opt/v:0/detail',
            '/opt/detail': 'GET /opt/detail',
            '/plain-rx/detail': 'GET /plain-rx/detail',
            '/m1/detail': 'GET /m1/detail',
            '/m2/88/items/5': 'GET /m2/:0/items/:itemId',
            '/repo/sdk/build/99/detail': 'GET /repo/:repo/build/:0/detail',
        };
        const events = collectEvents(Object.keys(expected).length);
        await withServer(app, async (port) => {
            for (const requestPath of Object.keys(expected)) {
                expect((await send(port, { path: requestPath })).status, requestPath).to.equal(500);
            }
            await client.flush();
        });

        const transactions = {};
        for (const event of events) {
            transactions[event.exception.values[0].value] = event.transaction;
        }
        expect(transactions).to.deep.equal(expected);
    });

    it('lets go of a request when its response ended, also when a timer started in it lives on', async function () {
        this.timeout(15000);
        const { stdout } = await execFile(
            process.execPath,
            ['--expose-gc', path.join(__dirname, 'support', 'express-retention-child.js')],
        );
        const { reachable, events } = JSON.parse(stdout);

        // 'second' started no timer. 'aborted' never got a response: its client closed the connection.
        expect(reachable).to.deep.equal({ first: false, second: false, aborted: false });

        // The interval that the first request started reports an error after that request is over.
        expect(events).to.have.lengthOf(1);
        expect(events[0].exception.values[0].value).to.equal('cache refresh failed');
        expect(events[0]).to.not.have.property('request');
        expect(events[0]).to.not.have.property('transaction');
        expect(events[0]).to.not.have.property('user');
        expect(JSON.stringify(events[0])).to.not.include('first@example.com');
    });

    it('skips 4xx by default, supports shouldHandleError/requestData, and is a no-op without ingestKey', async () => {
        const untouched = express();
        const origHandle = untouched.handle;
        Cronitor('api_only').setupExpressErrorHandler(untouched);
        expect(untouched.handle).to.equal(origHandle);

        const events = collectEvents(2);
        const client = Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false });
        const app = express();
        app.get('/e404', (_req, _res, next) => next(Object.assign(new Error('nope'), { status: 404 })));
        app.get('/e400', (_req, _res, next) => next(Object.assign(new Error('bad'), { statusCode: 400 })));
        app.get('/e503', (_req, _res, next) => next(Object.assign(new Error('down'), { output: { statusCode: 503 } })));
        client.setupExpressErrorHandler(app, { requestData: { headers: false, cookies: false, query: false, body: false, ip: false } });
        app.use((err, _req, res, _next) => res.status(err.status || err.statusCode || 500).end(err.message));

        const customApp = express();
        customApp.get('/e422', (_req, _res, next) => next(Object.assign(new Error('unproc'), { status_code: 422 })));
        client.setupExpressErrorHandler(customApp, { shouldHandleError: (err) => err.status_code === 422 });
        customApp.use((err, _req, res, _next) => res.status(422).end(err.message));

        await withServer(app, async (port) => {
            await send(port, { path: '/e404' });
            await send(port, { path: '/e400' });
            await send(port, { path: '/e503?a=1', headers: { cookie: 'a=b', 'x-forwarded-for': '1.2.3.4' } });
        });
        await withServer(customApp, async (port) => { await send(port, { path: '/e422' }); });
        await client.flush();

        expect(events.map((e) => e.exception.values[0].value)).to.deep.equal(['down', 'unproc']);
        expect(events[0].request).to.not.have.any.keys('headers', 'cookies', 'query_string', 'data');
        expect(events[0].request.url).to.not.include('?');
        expect(events[0].user).to.equal(undefined);
    });

    describe('captureMessage inside a request', () => {
        const PII_HEADERS = { cookie: 'theme=dark; session_id=s3cr3t', 'x-forwarded-for': '203.0.113.10' };

        // With attachStacktrace off, a message event has no exception entry at all.
        function messageClient() {
            return Cronitor({ ingestKey: 'ing_key', breadcrumbs: false, dedupe: false, attachStacktrace: false });
        }

        function expectWarningMessage(event, text) {
            expect(event.message).to.deep.equal({ formatted: text });
            expect(event.level).to.equal('warning');
            expect(event).to.not.have.property('exception');
            expect(JSON.stringify(event)).to.not.include('"handled":false');
        }

        function expectNoPii(event) {
            expect(event.request).to.not.have.property('cookies');
            expect(event.request.headers).to.not.have.property('cookie');
            expect(event.request.headers).to.not.have.property('x-forwarded-for');
            expect(event.request).to.not.have.property('data');
            expect(event).to.not.have.property('user');
            expect(JSON.stringify(event)).to.not.include('s3cr3t');
            expect(JSON.stringify(event)).to.not.include('203.0.113.10');
        }

        it('puts the request, the tag and the breadcrumb of a 2xx request on the message, and none of it on the next request', async () => {
            const events = collectEvents(2);
            const client = messageClient();
            const app = express();
            app.use(express.json());
            app.post('/orders', (req, res) => {
                client.setTag('order', req.body.id);
                client.addBreadcrumb({ category: 'cart', message: `priced ${req.body.id}` });
                client.captureMessage('stock is low', { level: 'warning' });
                res.status(201).json({ id: req.body.id });
            });
            app.get('/health', (_req, res) => {
                client.captureMessage('health was checked', { level: 'warning' });
                res.end('ok');
            });
            client.setupExpressErrorHandler(app);

            await withServer(app, async (port) => {
                const created = await send(port, {
                    method: 'POST',
                    path: '/orders?plan=pro&token=t0k',
                    headers: Object.assign({ 'content-type': 'application/json', 'user-agent': 'smoke/1.0', authorization: 'Bearer abc' }, PII_HEADERS),
                    body: JSON.stringify({ id: 'ord_1', password: 'hunter2' }),
                });
                expect(created.status).to.equal(201);
                await client.flush();
                expect(events).to.have.lengthOf(1);

                expect((await send(port, { path: '/health' })).status).to.equal(200);
                await client.flush();
            });

            expect(events).to.have.lengthOf(2);
            const [first, second] = events;
            expectWarningMessage(first, 'stock is low');
            expect(first.transaction).to.equal('POST /orders');
            expect(first.request.method).to.equal('POST');
            expect(first.request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/orders\?plan=\[Filtered\]&token=\[Filtered\]$/);
            expect(first.request.query_string).to.equal('plan=[Filtered]&token=[Filtered]');
            expect(first.request.headers['user-agent']).to.equal('smoke/1.0');
            expect(first.request.headers.authorization).to.equal('[Filtered]');
            expect(JSON.stringify(first)).to.not.include('hunter2');
            expect(first.tags).to.deep.equal({ order: 'ord_1' });
            expect(first.breadcrumbs.map((b) => `${b.category}: ${b.message}`)).to.deep.equal(['cart: priced ord_1']);
            expectNoPii(first);

            expectWarningMessage(second, 'health was checked');
            expect(second.transaction).to.equal('GET /health');
            expect(second.request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/health$/);
            expect(second).to.not.have.property('tags');
            expect(second).to.not.have.property('breadcrumbs');
            expect(capture.getActiveScope().tags).to.deep.equal({});
        });

        it('puts the body on the message when requestData asks for it', async () => {
            const events = collectEvents(1);
            const client = messageClient();
            const app = express();
            app.use(express.json());
            app.post('/orders', (req, res) => {
                client.captureMessage('stock is low', { level: 'warning' });
                res.status(201).json({ id: req.body.id });
            });
            client.setupExpressErrorHandler(app, { requestData: { body: true } });

            await withServer(app, async (port) => {
                const created = await send(port, {
                    method: 'POST',
                    path: '/orders',
                    headers: Object.assign({ 'content-type': 'application/json' }, PII_HEADERS),
                    body: JSON.stringify({ id: 'ord_1', password: 'hunter2' }),
                });
                expect(created.status).to.equal(201);
                await client.flush();
            });

            expect(events).to.have.lengthOf(1);
            expectWarningMessage(events[0], 'stock is low');
            expect(JSON.parse(events[0].request.data)).to.deep.equal({ id: 'ord_1', password: '[Filtered]' });
            expect(events[0].request).to.not.have.property('cookies');
            expect(events[0].request.headers).to.not.have.property('x-forwarded-for');
            expect(events[0]).to.not.have.property('user');
        });

        it('names the route pattern of a mounted router in the transaction of the message', async () => {
            const events = collectEvents(1);
            const client = messageClient();
            const app = express();
            const orders = express.Router({ mergeParams: true });
            orders.get('/:orderId/status', (req, res) => {
                client.setTag('org', req.params.orgId);
                client.addBreadcrumb({ category: 'orders', message: `looked up ${req.params.orderId}` });
                client.captureMessage('order is late', { level: 'warning' });
                res.json({ late: true });
            });
            app.use('/orgs/:orgId/orders', orders);
            client.setupExpressErrorHandler(app);

            await withServer(app, async (port) => {
                const response = await send(port, { path: '/orgs/acme/orders/ord_42/status?page=2', headers: PII_HEADERS });
                expect(response.status).to.equal(200);
                await client.flush();
            });

            expect(events).to.have.lengthOf(1);
            expectWarningMessage(events[0], 'order is late');
            expect(events[0].transaction).to.equal('GET /orgs/:orgId/orders/:orderId/status');
            expect(events[0].request.method).to.equal('GET');
            expect(events[0].request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/orgs\/acme\/orders\/ord_42\/status\?page=\[Filtered\]$/);
            expect(events[0].tags).to.deep.equal({ org: 'acme' });
            expect(events[0].breadcrumbs.map((b) => b.message)).to.deep.equal(['looked up ord_42']);
            expectNoPii(events[0]);
        });

        it('keeps two concurrent requests apart on messages captured after an await', async () => {
            const events = collectEvents(2);
            const client = messageClient();
            const app = express();

            // 'stock' goes on when 'sales' has started. 'sales' goes on when 'stock' has sent its message.
            let salesStarted;
            let stockSent;
            const proceed = {
                stock: new Promise((resolve) => { salesStarted = resolve; }),
                sales: new Promise((resolve) => { stockSent = resolve; }),
            };
            app.get('/reports/:name', async (req, res) => {
                const { name } = req.params;
                client.setTag('report', name);
                client.addBreadcrumb({ category: 'report', message: `started ${name}` });
                if (name === 'sales') salesStarted();
                await proceed[name];
                client.captureMessage(`${name} report is slow`, { level: 'warning' });
                if (name === 'stock') stockSent();
                res.end('ok');
            });
            client.setupExpressErrorHandler(app);

            await withServer(app, async (port) => {
                const responses = await Promise.all(['sales', 'stock'].map((name) => send(port, {
                    path: `/reports/${name}`,
                    headers: Object.assign({ 'x-request-id': `req-${name}` }, PII_HEADERS),
                })));
                expect(responses.map((r) => r.status)).to.deep.equal([200, 200]);
                await client.flush();
            });

            expect(events.map((e) => e.message.formatted)).to.deep.equal(['stock report is slow', 'sales report is slow']);
            for (const event of events) {
                const name = event.message.formatted.split(' ')[0];
                expectWarningMessage(event, `${name} report is slow`);
                expect(event.transaction).to.equal('GET /reports/:name');
                expect(event.request.method).to.equal('GET');
                expect(event.request.url).to.match(new RegExp(`^http://127\\.0\\.0\\.1:\\d+/reports/${name}$`));
                expect(event.request.headers['x-request-id']).to.equal(`req-${name}`);
                expect(event.tags).to.deep.equal({ report: name });
                expect(event.breadcrumbs.map((b) => b.message)).to.deep.equal([`started ${name}`]);
                expectNoPii(event);
            }
        });

        it('keeps the scope of the request in listeners of request and response events', async () => {
            const events = collectEvents(2);
            const client = messageClient();
            const app = express();
            app.post('/uploads/:id', (req, res) => {
                client.setTag('upload', req.params.id);
                client.addBreadcrumb({ category: 'upload', message: `receiving ${req.params.id}` });
                let size = 0;
                req.on('data', (chunk) => { size += chunk.length; });
                req.on('end', () => {
                    client.captureMessage('upload is large', { level: 'warning' });
                    res.status(201).end(String(size));
                });
                res.on('finish', () => { client.captureMessage('upload was answered', { level: 'warning' }); });
            });
            client.setupExpressErrorHandler(app);

            await withServer(app, async (port) => {
                const response = await send(port, { method: 'POST', path: '/uploads/u1', headers: PII_HEADERS, body: 'x'.repeat(2000) });
                expect(response).to.deep.equal({ status: 201, body: '2000' });
                await client.flush();
            });

            expect(events.map((e) => e.message.formatted)).to.deep.equal(['upload is large', 'upload was answered']);
            for (const event of events) {
                expectWarningMessage(event, event.message.formatted);
                expect(event.tags).to.deep.equal({ upload: 'u1' });
                expect(event.breadcrumbs.map((b) => b.message)).to.deep.equal(['receiving u1']);
            }
            // The request is still open when its body ends.
            expect(events[0].transaction).to.equal('POST /uploads/:id');
            expect(events[0].request.method).to.equal('POST');
            expect(events[0].request.url).to.match(/^http:\/\/127\.0\.0\.1:\d+\/uploads\/u1$/);
            expectNoPii(events[0]);
        });
    });
});
