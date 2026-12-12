# Monitorio JavaScript SDK (`@monitorio/sdk`)

![Tests](https://github.com/cronitorio/cronitor-js/workflows/Node.js%20CI/badge.svg)

[Monitorio](https://monitor.io) (formerly Cronitor) provides end-to-end monitoring for background jobs, websites, APIs, error tracking, and anything else that can send or receive an HTTP request. This library provides convenient access to the Monitorio API from applications written in JavaScript and TypeScript. See our [API docs](https://monitor.io/docs/api) for detailed references on configuring monitors and sending telemetry pings.

In this guide:

- [Installation](#installation)
- [Monitoring Background Jobs](#monitoring-background-jobs)
- [Sending Telemetry Events](#sending-telemetry-events)
- [Error Tracking](#error-tracking)
- [Configuring Monitors](#configuring-monitors)
- [Package Configuration & Env Vars](#package-configuration)


## Installation
```
npm install @monitorio/sdk
# or
yarn add @monitorio/sdk
```


## Monitoring Background Jobs

### Integrate with Cron Libraries
If you use [node-cron](https://github.com/node-cron/node-cron), [cron](https://github.com/kelektiv/node-cron) or [Bun's built-in cron](https://bun.com/docs/runtime/cron), `cronitor.wraps(lib)` returns the library with monitoring added. You schedule jobs with the library's own calls.

**node-cron**

```javascript
const cronitor = require('@monitorio/sdk')('cronitor_api_key');
const cron = cronitor.wraps(require('node-cron'));

// The monitor key is the name of the function: sendWelcomeEmail
cron.schedule('*/5 * * * *', function sendWelcomeEmail() {
    console.log('Sending welcome email to new sign ups every five minutes.');
});

// Or set the key with the name option
cron.schedule('0 2 * * *', () => runBackup(), { name: 'nightly-backup' });
```

**cron**

```javascript
const cronitor = require('@monitorio/sdk')('cronitor_api_key');
const { CronJob } = cronitor.wraps(require('cron'));

const job = new CronJob('*/5 * * * *', function sendWelcomeEmail() { /* ... */ });
job.start();

CronJob.from({ cronTime: '0 2 * * *', onTick: () => runBackup(), name: 'nightly-backup', start: true });
```

**Bun**

```javascript
const cronitor = require('@monitorio/sdk')('cronitor_api_key');
cronitor.wraps(Bun);

Bun.cron('*/5 * * * *', function sendWelcomeEmail() { /* ... */ });
Bun.cron('0 2 * * *', () => runBackup(), { name: 'nightly-backup' });
```

`cronitor.wraps(Bun)` replaces `Bun.cron` for the whole process, so call it once, before you schedule jobs.

**How the monitor key is chosen.** The key is the job's `name` option, or else the name of its function. A job with neither is refused with a `ConfigError` when it is scheduled, so a job is never left without a monitor. If your build minifies function names, set `name`: a minifier renames `sendWelcomeEmail` to a short name such as `a`, and the monitor key changes with it.

**When a job fails.** A job scheduled this way that throws or rejects is reported to Cronitor (a `fail` ping, and an error event when `ingestKey` is configured) and the error stops there: it is not passed on to the scheduler, so one failing run does not end the process.

The older form still works: after `cronitor.wraps(lib)`, `cronitor.schedule('SendWelcomeEmail', '*/5 * * * *', fn)` takes the monitor key as its first argument.

### Cloudflare Workers and Bun scheduled handlers

A [Cloudflare Workers Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) and a job that Bun registers with the operating system (`Bun.cron('./worker.ts', '30 2 * * 1', 'weekly-report')`) both call the `scheduled` handler of a module's default export. Wrap that handler:

```javascript
import Monitorio from '@monitorio/sdk';

const cronitor = Monitorio(); // reads MONITORIO_API_KEY and MONITORIO_INGEST_KEY (falls back to CRONITOR_*)

export default {
    // The monitor key is the name of the function: nightlySync
    scheduled: cronitor.wrap(async function nightlySync(controller, env, ctx) {
        await syncOrders(env);
    }),
};
```

The wrapper sends the `run` ping, calls your handler, and sends `complete` or `fail` before it settles, so the runtime does not stop the Worker before the pings are sent. A failure is re-thrown after it is reported, so Cloudflare (or Bun) also sees the run as failed.

On Cloudflare Workers:

- Add the `nodejs_compat` compatibility flag. With a compatibility date of `2025-04-01` or later, your Worker's variables and secrets are in `process.env`, which is where `Monitorio()` reads `MONITORIO_API_KEY`, `MONITORIO_INGEST_KEY` and `MONITORIO_INGEST_URL` (falling back to `CRONITOR_*`). With an older date, also add the `nodejs_compat_populate_process_env` flag.
- With several Cron Triggers on one Worker, wrap one function per trigger and pick by `controller.cron`:

```javascript
const jobs = {
    '0 * * * *': cronitor.wrap(async function hourlyReport(controller, env) { /* ... */ }),
    '0 2 * * *': cronitor.wrap(async function nightlySync(controller, env) { /* ... */ }),
};

export default {
    scheduled: (controller, env, ctx) => jobs[controller.cron](controller, env, ctx),
};
```

### Monitor Any Function

Cronitor can wrap any function with telemetry pings. The `fail` ping carries the text of the error as its message, and the `complete` ping the last 1600 characters of a string that the function returns; credentials in that text (the token after `Bearer` or `Basic`, the `user:password@` part of a URL, the value after a name such as `password` or `token`) are replaced by `[Filtered]`. If the wrapped function throws or rejects, Cronitor sends a `fail` ping and captures an unhandled error event when `ingestKey` is configured (unless disabled via `captureExceptions: false`). The promise returned by the wrapper then rejects with the original error. Pass `{ rethrow: false }` to have it resolve with `undefined`.

```javascript
const cronitor = require('@monitorio/sdk')('cronitor_api_key', {
    ingestKey: '<ingest_key>',
});

let asyncWorker = cronitor.wrap('background-worker', async () => {
    // do some async work
});

// With a named function the key can be left out: the monitor key is importOrders.
// cronitor.wrap(fn, { name: 'import-orders' }) sets it explicitly.
let importer = cronitor.wrap(async function importOrders() {
    // do some async work
});

// cronitor will track the start and end time and state (promise resolved or rejected).
// If the function fails, this rejects with its error after the fail ping is sent.
await asyncWorker();
```

### Monitor long running processes
If you have a long running process (Control-Loop, Daemon, Worker, etc) you might not care about the lifecycle (start/end),
and instead wish to record counts/error counts of these events instead. Use the `Event`
object to synchronously record loop ticks and asynchronously batch report these events to Cronitor.
The following example uses [sqs-consumer](https://github.com/bbc/sqs-consumer).

```javascript
const cronitor = require('@monitorio/sdk')('cronitor_api_key');
const { Consumer } = require('sqs-consumer');

event = new cronitor.Event('monitor-key');

const app = Consumer.create({
  queueUrl: 'https://sqs.eu-west-1.amazonaws.com/account-id/queue-name',
  pollingWaitTimeMs: 100, // duration to wait before repolling the queue (defaults to 0).
  handleMessage: async (message) => {
    // do some work with `message`
  }
});

// Consumer is an event emitter and will emit one of the below events each time it is called.
// a message was processed
app.on('processed_message', () => {
    // increment the tick counter, no other side effects.
    event.tick();
});

 // the queue is empty
app.on('empty', () => {
    // record a tick and also record that no message was processed
    event.tick(0);
});

// an error occurred connectiong to SQS
app.on('error', (err) => {
    // .error is a special "tick" method for reporting error counts.
    // Use it to tell Cronitor your program is still running, but encountering errors.
    // Error rate alert thresholds are configurable.
  event.error();
});
oncon
app.start();
```

## Sending Telemetry Events

If you want to send a heartbeat events, or want finer control over when/how [telemetry events](https://cronitor.io/docs/telemetry-api) are sent for your jobs, you can create a monitor instance and call the `.ping` method.

```javascript
const monitor = new cronitor.Monitor('heartbeat-monitor');

// send a heartbeat event
monitor.ping();

// optional params can be passed as an object.
// for a complete list see https://cronitor.io/docs/ping-api
monitor.ping({
    state: 'run|complete|fail|ok', // run/complete|fail used to measure lifecycle of a job.
    env: '', // the environment this is running in (development, staging, production)
    message: '', // optional message that will be displayed in alerts as well as monitor activity panel on your dashboard. Credentials in it are replaced by [Filtered], as in the text of an error event.
    metrics: {
        duration: 100,
        count: 4500,
        error_count: 10,
        queue_depth: 42,
        quality_score: 0.87
    }
});
```

`metrics` accepts any metric name and value.

## Error Tracking

Cronitor captures exceptions and messages natively and sends them in the background without blocking or throwing into your application code.

Configure `ingestKey` (or the `MONITORIO_INGEST_KEY` / `CRONITOR_INGEST_KEY` environment variable) using the ingest key from an Error App created in the Monitorio dashboard or via `monitorio.ErrorApp.create(...)`. `ingestUrl` (or `MONITORIO_INGEST_URL` / `CRONITOR_INGEST_URL`) is the host that receives both telemetry pings and error events. It is optional and defaults to `https://ingest.monitor.io`; EU accounts set it to `https://eu.ingest.monitor.io` (`https://eu.cronitor.link` still works and is treated the same). Error events are posted to `/e` on that host.

An ingest key alone sends both error events and job pings: without an API key, pings are sent with the ingest key. Monitor sync (`Monitor.put`, `applyConfig`) and the REST API (`ErrorApp`, `ErrorGroup`, and the other `Monitor` calls) need an API key.

When a host gives no HTTP response (a DNS, connection or TLS failure, or a timeout), the request is sent at once to the next host. Pings and error events go to `https://ingest.monitor.io`, then `https://cronitor.link`, then `https://monitor.io`. EU clients use `https://eu.ingest.monitor.io`, then `https://eu.cronitor.link`, and never a US host. After a fallback, requests start at the host that answered for 5 minutes. Any other `ingestUrl`, such as a proxy, is the only host used.

```javascript
const cronitor = require('@monitorio/sdk')({
    ingestKey: '<ingest_key>',                    // or MONITORIO_INGEST_KEY
    // ingestUrl: 'https://ingest.monitor.io',    // optional, or MONITORIO_INGEST_URL
    environment: 'production',                    // optional, or MONITORIO_ENVIRONMENT
    release: '2.7.0',                             // optional, or MONITORIO_RELEASE
});
```

TypeScript:

```typescript
import Monitorio from '@monitorio/sdk';

const cronitor = Monitorio({
    ingestKey: process.env.INGEST_KEY,
    environment: 'production',
    release: '2.7.0',
});
```

### Capturing exceptions and messages

```javascript
try {
    await importOrders();
} catch (err) {
    cronitor.captureException(err, {
        monitor: 'import-orders',
        level: 'error',
        tags: { region: 'us-east-1' },
        extra: { batch: 42 },
        fingerprint: ['import-orders', 'timeout'],
    });
}

cronitor.captureMessage('Disk 90% full', {
    level: 'warning',
    tags: { host: 'worker-1' },
    extra: { mount: '/var' },
    fingerprint: 'disk-space-warning',
});

// bound to a monitor and its environment
const monitor = new cronitor.Monitor('import-orders');
monitor.captureException(new Error('order failed'));
monitor.captureMessage('Import finished with warnings', { level: 'warning' });
```

`captureException` and `captureMessage` return the event id string, or `null` if nothing was sent (for example when `ingestKey` is not configured, when an event matches `ignoreErrors`, or when called without an error or message). A value that is not an `Error`, such as a string or plain object passed to `captureException` or thrown by a wrapped function, is sent as a synthetic exception with the capture call-site stack trace. Events include `error.cause` chains, the members of an `AggregateError` (up to 6 errors per event), V8 stack frames with five lines of source context (read only from regular files with the extension of a source file, of at most 10 MB, that the stack names by absolute path), runtime/os/device/app/culture contexts, breadcrumbs, hostname, release, and environment. Local variables are never sent. In the text of an error or a message, three shapes of credential are replaced by `[Filtered]` before the event leaves the process: the token after `Bearer` or `Basic`, the `user:password@` part of a URL, and the value after a sensitive name (`password=...`, `api_key: ...`, `"token": "..."`). `ignoreErrors` sees the text as your program wrote it; `beforeSend` sees it scrubbed. `fingerprint` accepts a string or an array of strings for custom grouping. Long values are cut: a fingerprint to 32 parts of 1,024 characters, `release` and `environment` to 255 characters, and an error name to 128. An event is sent as at most 200 KB of JSON. A larger one is trimmed until it fits, in this order: source context around frames, the oldest breadcrumbs, `extra`, your named contexts, all contexts, all but the last 20 frames of each exception, the source line of each frame, and last the user and tags. `extra._trimmed` on the event says what was removed.

When `ingestKey` is configured, Cronitor also records console and outgoing HTTP breadcrumbs (`breadcrumbs`, default `true`, or `{ console, http }`). A console breadcrumb holds the line and its arguments as your program wrote them, with two exceptions: in an object argument the value of a sensitive key (`password`, `token`, `apiKey` and the like) is replaced by `[Filtered]`, and so are the three shapes of credential described above in the text. E-mail addresses and IPv4 and IPv6 addresses in the line and in the text of its arguments are replaced by `[Filtered]` too (a four-part version number such as `120.0.0.0` has the shape of an address and is replaced with them). An HTTP breadcrumb holds the method, the URL without `user:password@`, the status code and the query string. In the query string every value is replaced by `[Filtered]` and the names stay (`email=[Filtered]&page=[Filtered]`). With `sendDefaultPii: true` in the client options (default `false`) the addresses in console breadcrumbs are sent as they were logged, and so are the values of a query string, except those of sensitive names (`token`, `key`, `code`, `signature` and the like). The text of an error or a message, your own breadcrumbs, tags, `extra` and the user are what your program chose to send: no address is replaced there. Cronitor also deduplicates consecutive identical events (`dedupe`, default `true`; the same failure in another run of a job, or for another monitor, is not a duplicate and is sent), and installs `uncaughtException` and `unhandledRejection` handlers (`captureUncaughtExceptions` and `captureUnhandledRejections`, both default `true`, flushing up to `shutdownTimeout` ms, default `2000`). Use `ignoreErrors` (array of strings or RegExps), `beforeBreadcrumb(crumb, hint)`, `maxBreadcrumbs` (default `100`), and `beforeSend(event, hint)` (sync or async; returning `null`, a non-object, or throwing drops the event, and so does a promise that has not settled after `ingestTimeout` ms) to filter or enrich events.

`captureMessage` sends the message without a stack trace, and Cronitor groups message events by their text: the same message is one issue wherever it is sent from. Set `attachStacktrace: true` (default `false`) to attach the call-site stack to every message. Cronitor then groups message events by that stack and not by their text, so every message sent through one helper function (a logger, for example) becomes a single issue, and the same message sent from two places becomes two. Use `fingerprint` to choose the grouping yourself.

### Scopes and context

Attach user info, tags, extra data, named contexts, and breadcrumbs to the active scope with `setUser`, `setTag`, `setTags`, `setContext`, `setExtra`, `setExtras`, and `addBreadcrumb`. Use `withScope(fn)` to run sync or async work in an isolated clone of the active scope (`cronitor.wrap` runs each job invocation inside `withScope` automatically):

```javascript
cronitor.setTag('service', 'billing');

await cronitor.withScope(async () => {
    cronitor.setUser({ id: 'usr_42', email: 'ada@example.com' });
    cronitor.setContext('order', { id: 'ord_99', total: 1995 });
    cronitor.addBreadcrumb({ category: 'checkout', message: 'Charging card' });
    cronitor.captureException(new Error('card declined'));
});
```

The scope belongs to the process (and to the `withScope` block, wrapped job or incoming request it was set in), not to one client. In a process with more than one client, the user, tags, contexts and breadcrumbs set through one client are also on the events of the others. Uncaught exceptions and unhandled rejections are sent by every client that has the matching option (`captureUncaughtExceptions`, `captureUnhandledRejections`) on, and a console or HTTP breadcrumb passes through the `beforeBreadcrumb` of every client that records that kind of breadcrumb: it is dropped when one of them returns `null`.

Call `await cronitor.flush(2000)` to wait for in-flight envelopes to settle (for example at the end of a serverless handler). `flush()` resolves to `true` if drained and `false` on timeout, and never throws. At most 64 events are sent at the same time; an event captured while 64 are waiting for a response is dropped, the capture call returns `null`, and a warning is logged. When an event cannot be sent (a connection error, a timeout, or a response that is not a success), one warning is logged with `console.warn`; later failures are silent until an event is sent successfully.

### Exceptions inside `cronitor.wrap`

When a function wrapped with `cronitor.wrap` throws or rejects, Cronitor sends a best-effort `fail` ping and captures an unhandled exception event bound to the same monitor key and run series. The wrapper waits up to 2 seconds for the event to be sent, so it is not lost when the process exits right after the job. Its promise then rejects with the original error:

```javascript
const job = cronitor.wrap('import-orders', importOrders);

try {
    await job();
} catch (err) {
    // the error thrown by importOrders
}
```

A wrapped function that is called without `await` or `.catch()`, for example from `setInterval`, turns a failure into an unhandled rejection, which ends a Node.js process by default. Pass `rethrow: false` to have the wrapper resolve with `undefined` when the function fails:

```javascript
setInterval(cronitor.wrap('poll-queue', pollQueue, { rethrow: false }), 60000);
```

Jobs scheduled through `cronitor.wraps(...)` always use `rethrow: false`.

`captureException` and `captureMessage` calls made while the wrapped function runs, including after an `await`, are bound to the same monitor and run series. Explicit `monitor` and `series` options win, and a capture for a different monitor does not get the run's series.

An error that was already sent, by `captureException` inside the job or by a nested wrapped function, is not sent a second time.

Auto-capture defaults to `true`. Turn it off per client or per call:

```javascript
const cronitor = require('@monitorio/sdk')('cronitor_api_key', {
    ingestKey: '<ingest_key>',
    captureExceptions: false,
});

const job = cronitor.wrap('import-orders', importOrders, { captureExceptions: false });
```

### Express

Call `cronitor.setupExpressErrorHandler(app)` once after your routes and before any custom error handlers to isolate scopes per request, attach filtered request data and route transactions, and capture unhandled route errors (5xx or errors without a status by default):

```javascript
const express = require('express');
const cronitor = require('@monitorio/sdk')({ ingestKey: '<ingest_key>' });
const app = express();
app.get('/orders/:orderId', async (req, res) => { throw new Error('order failed'); });
cronitor.setupExpressErrorHandler(app);
app.use((err, req, res, next) => res.status(500).json({ error: err.message }));
```

Each event from a request carries the method, the URL, the route as `transaction`, and this request data:

| `requestData` key | Default | What is sent |
| --- | --- | --- |
| `headers` | `true` | Request headers. The values of credential headers (`authorization`, `cookie`, `x-api-key`, and names with `token`, `secret`, `key`, `session` and the like) are replaced by `[Filtered]`. A URL in a header value (`Referer`, `X-Original-URL`, `Link` and the like) is filtered like the request URL: its query as described for `query`, and without `user:password@` and the fragment. |
| `query` | `true` | The query string, with every value replaced by `[Filtered]`: the names stay (`email=[Filtered]&page=[Filtered]`), and so does a parameter without a value. With `sendDefaultPii: true` the values are sent, except those of sensitive keys (tokens, passwords, keys, and the one-time codes `code`, `otp` and `pin`). The path of the URL is not changed. |
| `body` | `false` | `req.body` as your body parser left it, at most 10 KB. In JSON and form bodies the values of sensitive keys (passwords, tokens, keys, card numbers) are replaced by `[Filtered]`; other text is sent as it is. |
| `cookies` | `false` | The `cookies` object, with the values of session and other sensitive cookies replaced by `[Filtered]`. When off, the `cookie` header is left out too. |
| `ip` | `false` | `user.ip_address`, taken from `req.ip` (Express applies `trust proxy`), and the headers that carry the address of the client or of proxies: `x-forwarded-for`, `forwarded`, `x-real-ip`, `cf-connecting-ip`, `via` and the like. |

Cookies, the client address and the request body are personal data, so they are off unless you ask for them. `sendDefaultPii: true` in the client options turns all three on, and it is the only way to send the values of a query string: `requestData.query` says whether the query string is sent at all. `requestData` in the handler options sets single keys and wins over `sendDefaultPii`: `requestData: { body: true }` sends the body and nothing else of the three, and `requestData: false` sends none of the five. If your code sets `ip_address: '{{auto}}'` with `setUser`, the address is filled in from the request unless `requestData.ip` is `false`. `shouldHandleError(error)` decides which errors are sent; by default those with no status or a status of 500 and above.

```javascript
const cronitor = require('@monitorio/sdk')({ ingestKey: '<ingest_key>', sendDefaultPii: true });
cronitor.setupExpressErrorHandler(app, {
    requestData: { cookies: false, body: false },
    shouldHandleError: (error) => !error.status || error.status >= 500,
});
```

The request data is on events that are captured while the request is open. When the response has finished or the client has closed the connection, Cronitor lets go of the request: an error that a timer started inside the request reports later has no request data and no `transaction`. An error that Express passes to the error handler always has the data of its request.

Express 4 and 5 are supported. Express 5 passes the rejection of an `async` handler, as in the example, to the error handlers. Express 4 does not: there the rejection is unhandled, Cronitor reports it with the request data, and Node ends the process as it does without Cronitor. On Express 4, catch the error in the handler and call `next(err)`.

### Managing Error Apps and Error Groups

Use `cronitor.ErrorApp` and `cronitor.ErrorGroup` with your REST API key:

```javascript
const cronitor = require('@monitorio/sdk')('apiKey123');

// Create and manage Error Apps
const app = await cronitor.ErrorApp.create({ name: 'Billing API' });
console.log(app.key, app.ingest_key, app.ingest_url);

const apps = await cronitor.ErrorApp.list({ page: 1, pageSize: 50 });
await app.update({ name: 'Payments API' });
await app.rotateKey(); // refreshes app.ingest_key; the old key stops working immediately
await app.delete();

// Query and triage Error Groups
const groups = await cronitor.ErrorGroup.list({
    app: 'app_0123456789abcdef',
    status: 'open',
    env: 'production',
});
const group = new cronitor.ErrorGroup('err_0123456789abcdef');
await group.loadData();
console.log(group.data.title);
await group.update({ status: 'resolved', env: 'production' });

const events = await group.events({ env: 'production', limit: 25 });
const event = await group.event(events.data[0].event_id);
```

`ErrorApp.list` and `ErrorGroup.list` return one page by default. Pass `autoPaginate: true` to fetch every page. `pageSize` defaults to 50 and a value above 200, the largest page the API returns, is sent as 200.

## Configuring Monitors

### Yaml Configuration File
You can configure all of your monitors using a single YAML file. This can be version controlled and synced to Cronitor as part of
a deployment or build process. For details on all of the attributes that can be set, see the [Monitor API](https://cronitor.io/docs/monitor-api) documentation.

```javascript
const cronitor = require('@monitorio/sdk')('apiKey123');

cronitor.readConfig({path: './cronitor.yaml'}); // parse the yaml file of monitors

cronitor.validateConfig({path: './cronitor.yaml'}); // send monitors to Cronitor for configuration validation

cronitor.applyConfig({path: './cronitor.yaml'}); // sync the monitors from the config file to Cronitor

cronitor.generateConfig({path: './cronitor.yaml'}); // generate a new config file from the Cronitor API

```

The `cronitor.yaml` file includes four top level keys `jobs`, `checks`, `heartbeats`, and `errors`. You can configure monitors under each key by defining [monitors](https://cronitor.io/docs/monitor-api#attributes). Monitors under `errors` have `type: 'error'`; their `error` object and `error.*` assertions are described in the [Errors API](https://cronitor.io/docs/errors-api#error-alerting-typeerror-monitors) documentation.

```yaml
jobs:
    nightly-database-backup:
        schedule: 0 0 * * *
        notify:
            - devops-alert-pagerduty
        assertions:
            - metric.duration < 5 minutes

    send-welcome-email:
        schedule: every 10 minutes
        assertions:
            - metric.count > 0
            - metric.duration < 30 seconds

checks:
    cronitor-homepage:
        request:
            url: https://cronitor.io
            regions:
                - us-east-1
                - eu-central-1
                - ap-northeast-1
        assertions:
            - response.code = 200
            - response.time < 2s

    cronitor-ping-api:
        request:
            url: https://cronitor.link/ping
        assertions:
            - response.body contains ok
            - response.time < .25s

heartbeats:
    production-deploy:
        notify:
            alerts: ['deploys-slack']
            events: true # send alert when the event occurs

errors:
    billing-errors:
        error: # which error events this monitor watches
            apps:
                - app_0123456789abcdef
            level: [error, fatal]
        assertions: # when it alerts
            - error.new = 0
            - error.group_count < 25 over 5 minutes
        notify:
            - devops-alert-pagerduty

```

#### Async Uploads
If you are working with large YAML files (300+ monitors), you may hit timeouts when trying to sync monitors in a single http request. This workload to be processed asynchronously by adding the key `async: true` to the config file. The request will immediately return a `batch_key`. If a `webhook_url` parameter is included, Cronitor will POST to that URL with the results of the background processing and will include the `batch_key` matching the one returned in the initial response.


### Monitor.put

You can also create and update monitors by calling `Monitor.put`. For details on all of the attributes that can be set see the Monitor API [documentation)(https://cronitor.io/docs/monitor-api#attributes).

```javascript
const cronitor = require('@monitorio/sdk')('apiKey123');

const jobMonitor = await cronitor.Monitor.put({
    type: 'job',
    key: 'send-customer-invoices',
    schedule: '0 0 * * *',
    assertions: [
        'metric.duration < 5 min'
    ],
    notify: ['devops-alerts-slack']
});

const uptimeMonitor = await cronitor.Monitor.put({
    type: 'check',
    key: 'Cronitor Homepage',
    schedule: 'every 45 seconds',
    request: {
        url: 'https://cronitor.io'
    },
    assertions: [
        'response.code = 200',
        'response.time < 600ms'
    ]
});

const errorMonitor = await cronitor.Monitor.put({
    type: 'error',
    key: 'new-billing-errors',
    error: { apps: ['app_0123456789abcdef'] },
    assertions: ['error.new = 0'],
    notify: ['devops-alerts-slack']
});
```

### Pause, Reset, Delete

```javascript
const monitor = new cronitor.Monitor('heartbeat-monitor');

monitor.pause(24) // pause alerting for 24 hours
monitor.unpause() // alias for .pause(0)
monitor.ok() // reset to a passing state alias for monitor.ping({state: ok})
monitor.delete() // destroy the monitor
```

## Package Configuration

The package needs to be configured with your account's `API key`, which is available on the [account settings](https://monitor.io/settings) page, or with an Error App `ingestKey`, which sends error events and job pings but cannot sync monitors or call the REST API. You can also optionally specify an `apiVersion`, an `environment`, a `timeout` for calls to the Monitorio REST API (milliseconds, default 10000), an `ingestTimeout` for pings and error events (milliseconds, default 5000), an `ingestUrl` (the host for pings and error events), a `release`, and `captureExceptions` (default `true`).

These can also be supplied using the environment variables `MONITORIO_API_KEY`, `MONITORIO_API_VERSION`, `MONITORIO_ENVIRONMENT` (or `MONITORIO_ENV`), `MONITORIO_TIMEOUT`, `MONITORIO_INGEST_TIMEOUT`, `MONITORIO_INGEST_KEY`, `MONITORIO_INGEST_URL`, `MONITORIO_CONFIG`, and `MONITORIO_RELEASE`. Legacy `CRONITOR_*` environment variables are supported as fallbacks, with `MONITORIO_*` taking precedence when both are set. An option passed in code takes precedence over environment variables.

```javascript
const cronitor = require('@monitorio/sdk')(
    'cronitor_api_key',
    {
        apiVersion: '2020-10-01',
        environment: 'staging',
        timeout: 10000,      // REST API calls
        ingestTimeout: 5000, // pings and error events
        ingestUrl: 'https://eu.ingest.monitor.io', // EU host for pings and error events; the default is https://ingest.monitor.io
        ingestKey: '<ingest_key>',
        release: '2.7.0',
        captureExceptions: true,
    });
```

Create one client per process. Clients share their monitor state: `cronitor.Monitor` and `cronitor.Event` are the same classes for every client, and they use the API key, environment, `ingestUrl` host and timeouts of the client created last. With two clients, the pings of both (including the pings sent by `cronitor.wrap`) and their `Monitor` calls go to the second client's account. Error events sent with `captureException` and `captureMessage`, and the `ErrorApp` and `ErrorGroup` classes, use the settings of the client they are called on.

## Upgrading to 3.0

Version 3.0 adds error tracking and has four breaking changes for code written against 2.x.

- **`cronitor.wrap` re-throws.** When the wrapped function throws or rejects, the promise returned by the wrapper rejects with that error after the `fail` ping is sent. In 2.x it resolved with `undefined`. Handle the rejection where you call the wrapped function, or pass `{ rethrow: false }` to keep the 2.x outcome: `cronitor.wrap('key', fn, { rethrow: false })`. A wrapped function that is called without `await` or `.catch()`, for example one passed to `setInterval`, needs one of the two: an unhandled rejection ends a Node.js process. Jobs scheduled with `cronitor.schedule` or `cronitor.job` after `cronitor.wraps(...)` are not affected; their errors are reported and not passed on.
- **`region` and `CRONITOR_REGION` are removed.** They are ignored and one warning is logged. To use the EU host, set `ingestUrl: 'https://eu.ingest.monitor.io'` or `CRONITOR_INGEST_URL=https://eu.ingest.monitor.io`. Without it, pings go to the default host, `https://ingest.monitor.io`. `ingestUrl` is the host for both pings and error events.
- **Pings use `ingestTimeout`, not `timeout`.** `ingestTimeout` (`CRONITOR_INGEST_TIMEOUT`, milliseconds, default 5000) applies to pings and error events. `timeout` (`CRONITOR_TIMEOUT`, milliseconds, default 10000) applies only to calls to the Cronitor REST API. If you set `timeout` to control how long a ping may take, set `ingestTimeout` to that value. With neither set, a ping times out after 5 seconds; in 2.x it was 10.
- **`cronitor.wrap` passes every argument.** The wrapper calls your function with all of the arguments it receives. In 2.x it passed only the first.


## Contributing

Pull requests and features are happily considered! By participating in this project you agree to abide by the [Code of Conduct](http://contributor-covenant.org/version/2/0).

### To contribute

Fork, then clone the repo:

    git clone git@github.com:your-username/cronitor-js.git

Set up your machine:

    npm install

Make sure the tests pass:

    npm test

Make your change. Add tests for your change. Make the tests pass:

    npm test


Push to your fork and [submit a pull request]( https://github.com/cronitorio/cronitor-js/compare/)

