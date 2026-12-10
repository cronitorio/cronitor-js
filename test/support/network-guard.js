// Loaded for every mocha run by .mocharc.json. No test may open a connection to another machine:
// a socket to a host that is not loopback is refused here, and the test that opened it fails.
const net = require('net');

// With a proxy set, the HTTP client connects to the proxy and the real host is never seen here.
// Child processes started by tests inherit this environment.
for (const name of Object.keys(process.env)) {
    if (/^(https?|all)_proxy$/i.test(name)) {
        delete process.env[name];
    }
}

// Child processes started by tests load this file too: a refused connection there ends the child
// with exit code 1.
if (!/network-guard/.test(process.env.NODE_OPTIONS || '')) {
    process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --require "${__filename}"`.trim();
}

const realSetImmediate = setImmediate;
const originalConnect = net.Socket.prototype.connect;
const attempts = [];

function isLoopback(host) {
    const name = String(host).toLowerCase().replace(/^\[|\]$/g, '');
    return name === 'localhost' || name === '::1' || name === '::ffff:127.0.0.1' || /^127(\.\d{1,3}){3}$/.test(name);
}

// The arguments of socket.connect(): (options[, cb]), (port[, host][, cb]), (path[, cb]), or the
// array of already normalized arguments that net.connect() passes on.
function connectTarget(args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (first !== null && typeof first === 'object') {
        return first.path ? null : { host: first.host || 'localhost', port: first.port };
    }
    if (typeof first === 'string' && !/^\d+$/.test(first)) {
        return null;
    }
    return { host: typeof args[1] === 'string' ? args[1] : 'localhost', port: first };
}

net.Socket.prototype.connect = function guardedConnect(...args) {
    const target = connectTarget(args);
    if (!target || isLoopback(target.host)) {
        return originalConnect.apply(this, args);
    }
    const where = `${target.host}:${target.port}`;
    attempts.push(where);
    const error = new Error(`connect to ${where} refused: tests must not leave this machine`);
    error.code = 'ERR_TEST_NETWORK_BLOCKED';
    process.nextTick(() => this.destroy(error));
    return this;
};

// For a test of the guard itself: returns the refused connections and forgets them.
function takeAttempts() {
    return attempts.splice(0);
}

function failOnAttempts(what) {
    const seen = takeAttempts();
    if (seen.length > 0) {
        throw new Error(`${what} opened a connection to ${seen.join(', ')}. Stub the request (nock) or use a server on 127.0.0.1.`);
    }
}

// A request that reaches the socket after the last hook has run.
process.on('exit', () => {
    if (attempts.length > 0) {
        process.stderr.write(`Tests opened a connection to ${attempts.join(', ')} after the run ended.\n`);
        process.exitCode = 1;
    }
});

exports.takeAttempts = takeAttempts;
exports.mochaHooks = {
    async afterEach() {
        // A request started without await reaches the socket only after the test body has returned.
        await new Promise((resolve) => realSetImmediate(resolve));
        failOnAttempts(`"${this.currentTest.fullTitle()}"`);
    },
    async afterAll() {
        await new Promise((resolve) => realSetImmediate(resolve));
        failOnAttempts('A test');
    },
};
