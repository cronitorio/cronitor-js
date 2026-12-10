// Child process for the server.emit tests: `node server-emit-child.js <setup> <requests>`.
// Sends requests to one HTTP server and prints, as JSON, how deep the call stack of the request
// handler is as the requests go by. Setups:
//   rewrapper-first, rewrapper-last   another instrumentation that wraps server.emit again
//                                     whenever its own wrapper is not the outermost one, as
//                                     @sentry/node does; subscribed before or after the SDK
//   two-copies                        two copies of the SDK loaded in one process
const diagnosticsChannel = require('diagnostics_channel');
const http = require('http');
const path = require('path');

const [setup, requestCount] = [process.argv[2], Number(process.argv[3])];
const SDK = path.join(__dirname, '..', '..', 'lib', 'cronitor.js');
const OPTIONS = { ingestKey: 'a'.repeat(32), ingestUrl: 'http://127.0.0.1:9', breadcrumbs: false, captureUncaughtExceptions: false, captureUnhandledRejections: false };

function loadSdkCopy() {
    for (const file of Object.keys(require.cache)) {
        if (file.startsWith(path.dirname(SDK))) {
            delete require.cache[file];
        }
    }
    return require(SDK);
}

function installRewrapper() {
    const lastWrapper = new WeakMap();
    // diagnostics_channel.subscribe() came with Node 16.17; older versions only have channel().subscribe().
    const subscribe = typeof diagnosticsChannel.subscribe === 'function'
        ? (name, onMessage) => diagnosticsChannel.subscribe(name, onMessage)
        : (name, onMessage) => diagnosticsChannel.channel(name).subscribe(onMessage);
    subscribe('http.server.request.start', ({ server }) => {
        if (server.emit === lastWrapper.get(server)) {
            return;
        }
        const inner = server.emit;
        const wrapper = function rewrappedEmit(...args) { return inner.apply(this, args); };
        lastWrapper.set(server, wrapper);
        server.emit = wrapper;
    });
}

Error.stackTraceLimit = Infinity;
const clients = [];
if (setup === 'rewrapper-first') installRewrapper();
clients.push(loadSdkCopy()(OPTIONS));
if (setup === 'rewrapper-last') installRewrapper();
if (setup === 'two-copies') clients.push(loadSdkCopy()(OPTIONS));
// Requests are scoped by the copy that was loaded last.
const client = clients[clients.length - 1];

const depths = {};
let seen = 0;
let leakedTags = 0;
const server = http.createServer((req, res) => {
    seen += 1;
    if (seen === 10 || seen === 100 || seen === 1000 || seen === requestCount) {
        depths[seen] = new Error('depth').stack.split('\n').length;
    }
    // A tag set by an earlier request must not be visible: every request has its own scope.
    client.withScope((scope) => { leakedTags += Object.keys(scope.tags).length; });
    client.setTag('request', String(seen));
    res.end('ok');
});

server.listen(0, '127.0.0.1', async () => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    const get = () => new Promise((resolve, reject) => {
        http.get({ host: '127.0.0.1', port: server.address().port, agent, path: '/' }, (res) => { res.resume(); res.on('end', resolve); }).on('error', reject);
    });
    let error = null;
    try {
        for (let i = 1; i <= requestCount; i += 1) {
            await get();
            // Stop at the first sign of growth: a growing chain makes the remaining requests very slow.
            if (depths[100] && depths[100] > depths[10]) break;
        }
    } catch (err) {
        error = String(err && err.message);
    }
    console.log(JSON.stringify({ setup, requests: seen, depths, leakedTags, error }));
    process.exit(0);
});
