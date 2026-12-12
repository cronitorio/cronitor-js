const axios = require('axios');
const yaml = require('js-yaml');
const fs = require('fs').promises;

const Monitor = require('./monitor');
const Event = require('./event');
const Errors = require('./errors');
const ingest = require('./ingest');
const hosts = require('./hosts');
const capture = require('./capture');
const clients = require('./clients');
const scope = require('./scope');
const breadcrumbs = require('./breadcrumbs');
const handlers = require('./handlers');
const expressIntegration = require('./express');
const { ErrorApp, ErrorGroup } = require('./error-tracking');
const { sdkConsole } = breadcrumbs;
const { scrubText } = require('./scrub');

const MONITOR_TYPES = ['job', 'heartbeat', 'check', 'error'];
const YAML_KEYS = MONITOR_TYPES.map(t => `${t}s`);

// A scheduler that does not catch a rejected job would end the process with an unhandled rejection.
const SCHEDULED_JOB_OPTIONS = { rethrow: false };

const MONITORED_MARK = Symbol.for('cronitor.monitored');

let warnedRegionRemoved = false;

function positiveNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
}

function nonNegativeInt(value, fallback) {
    if (value === undefined || value === null) {
        return fallback;
    }
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback;
}

// The monitor key of a job: its name option, or else the name of its function.
function jobKey(name, callback) {
    const key = name || (typeof callback === 'function' ? callback.name.replace(/^bound /, '') : '');
    if (!key) {
        throw new Errors.ConfigError('Cronitor needs a monitor key for this job. Pass a named function, or set the name option.');
    }
    return String(key);
}

function envVar(name) {
    return process.env[`MONITORIO_${name}`] || process.env[`CRONITOR_${name}`];
}

function Cronitor(apiKey, config = {}) {
    if (!(this instanceof Cronitor)) return new Cronitor(apiKey, config);
    if (apiKey !== null && typeof apiKey === 'object') {
        const proto = Object.getPrototypeOf(apiKey);
        if (proto === Object.prototype || proto === null) {
            config = apiKey;
            apiKey = undefined;
        }
    }
    apiKey = apiKey || envVar('API_KEY');

    const path = config.config || envVar('CONFIG');
    const version = config.apiVersion || envVar('API_VERSION') || null;
    const timeout = positiveNumber(config.timeout || envVar('TIMEOUT'), 10000);
    const ingestTimeout = positiveNumber(
        config.ingestTimeout !== undefined ? config.ingestTimeout : envVar('INGEST_TIMEOUT'),
        ingest.SEND_TIMEOUT_MS
    );
    const env = config.environment
        || config.env
        || process.env.MONITORIO_ENVIRONMENT
        || process.env.MONITORIO_ENV
        || process.env.CRONITOR_ENVIRONMENT
        || process.env.CRONITOR_ENV
        || null;
    const ingestKey = config.ingestKey !== undefined ? config.ingestKey : (envVar('INGEST_KEY') || null);
    const ingestUrl = config.ingestUrl !== undefined ? config.ingestUrl : (envVar('INGEST_URL') || null);
    const release = config.release !== undefined ? config.release : (envVar('RELEASE') || null);
    const captureExceptions = config.captureExceptions !== undefined ? Boolean(config.captureExceptions) : true;
    const maxBreadcrumbs = nonNegativeInt(config.maxBreadcrumbs, scope.DEFAULT_MAX_BREADCRUMBS);
    const beforeBreadcrumb = typeof config.beforeBreadcrumb === 'function' ? config.beforeBreadcrumb : null;
    const breadcrumbsConfig = breadcrumbs.normalizeBreadcrumbsOption(config.breadcrumbs);
    const captureUncaughtExceptions = config.captureUncaughtExceptions !== undefined ? Boolean(config.captureUncaughtExceptions) : true;
    const captureUnhandledRejections = config.captureUnhandledRejections !== undefined ? Boolean(config.captureUnhandledRejections) : true;
    const shutdownTimeout = positiveNumber(config.shutdownTimeout, 2000);
    const attachStacktrace = config.attachStacktrace !== undefined ? Boolean(config.attachStacktrace) : false;
    const beforeSend = typeof config.beforeSend === 'function' ? config.beforeSend : null;
    const ignoreErrors = Array.isArray(config.ignoreErrors) ? config.ignoreErrors.slice() : null;
    const dedupe = config.dedupe !== undefined ? Boolean(config.dedupe) : true;
    const sendDefaultPii = config.sendDefaultPii === true;

    const headers = {
        'User-Agent': ingest.SDK_NAME,
        'Authorization': 'Basic ' + new Buffer.from(apiKey + ':').toString('base64'),
    };

    if (path) this.path = path;
    if (version) headers['Cronitor-Version'] = version;

    if ((config.region !== undefined || process.env.MONITORIO_REGION || process.env.CRONITOR_REGION) && !warnedRegionRemoved) {
        warnedRegionRemoved = true;
        sdkConsole.warn('Monitorio: the region option and MONITORIO_REGION / CRONITOR_REGION are no longer supported and are ignored. To use the EU host, set ingestUrl (or MONITORIO_INGEST_URL) to https://eu.ingest.monitor.io.');
    }

    let ingestBase = ingest.ingestBaseUrl(ingestUrl);
    if (!ingestBase) {
        sdkConsole.error(`Cronitor: invalid ingestUrl, pings are sent to ${ingest.DEFAULT_INGEST_URL}.`);
        ingestBase = ingest.DEFAULT_INGEST_URL;
    }
    const ingestHosts = hosts.ingestHosts(ingestBase);
    // A ping is sent with the API key, or with the ingest key when there is no API key.
    const pingKey = apiKey && String(apiKey).trim() ? apiKey : ingest.cleanIngestKey(ingestKey);

    this._release = release;
    this._captureExceptions = captureExceptions;
    this._maxBreadcrumbs = maxBreadcrumbs;
    this._beforeBreadcrumb = beforeBreadcrumb;
    this._breadcrumbs = breadcrumbsConfig;
    this._shutdownTimeout = shutdownTimeout;
    this._captureUncaughtExceptions = captureUncaughtExceptions;
    this._captureUnhandledRejections = captureUnhandledRejections;
    this._attachStacktrace = attachStacktrace;
    this._beforeSend = beforeSend;
    this._ignoreErrors = ignoreErrors;
    this._dedupe = dedupe;
    this._sendDefaultPii = sendDefaultPii;
    this._lastSentSignature = null;
    this._reportedBeforeSendError = false;
    this._reportedBeforeSendTimeout = false;
    this._reportedBeforeBreadcrumbError = false;
    this._transport = new ingest.Transport({ ingestKey, ingestUrl, timeout: ingestTimeout });

    const scopeBreadcrumbOpts = {
        maxBreadcrumbs: this._maxBreadcrumbs,
        beforeBreadcrumb: this._beforeBreadcrumb,
        onBeforeBreadcrumbError: (err) => {
            if (!this._reportedBeforeBreadcrumbError) {
                this._reportedBeforeBreadcrumbError = true;
                sdkConsole.warn('Cronitor beforeBreadcrumb threw an error:', err);
            }
        },
    };
    this._scopeBreadcrumbOpts = scopeBreadcrumbOpts;
    this._sendDefaultPii = sendDefaultPii;

    this.setUser = (user) => {
        try {
            scope.getActiveScope().setUser(user);
        } catch (err) {
            sdkConsole.warn('Cronitor setUser failed:', err);
        }
    };
    this.setTag = (key, value) => {
        try {
            scope.getActiveScope().setTag(key, value);
        } catch (err) {
            sdkConsole.warn('Cronitor setTag failed:', err);
        }
    };
    this.setTags = (tags) => {
        try {
            scope.getActiveScope().setTags(tags);
        } catch (err) {
            sdkConsole.warn('Cronitor setTags failed:', err);
        }
    };
    this.setContext = (name, ctx) => {
        try {
            scope.getActiveScope().setContext(name, ctx);
        } catch (err) {
            sdkConsole.warn('Cronitor setContext failed:', err);
        }
    };
    this.setExtra = (key, value) => {
        try {
            scope.getActiveScope().setExtra(key, value);
        } catch (err) {
            sdkConsole.warn('Cronitor setExtra failed:', err);
        }
    };
    this.setExtras = (extras) => {
        try {
            scope.getActiveScope().setExtras(extras);
        } catch (err) {
            sdkConsole.warn('Cronitor setExtras failed:', err);
        }
    };
    this.addBreadcrumb = (crumb) => {
        try {
            scope.getActiveScope().addBreadcrumb(crumb, scopeBreadcrumbOpts);
        } catch (err) {
            sdkConsole.warn('Cronitor addBreadcrumb failed:', err);
        }
    };
    this.withScope = (fn) => scope.runWithScope(fn, scopeBreadcrumbOpts);

    this.captureException = (error, options = {}) => {
        if (error === undefined || error === null) return null;
        return capture.captureException(this, error, options);
    };
    this.captureMessage = (message, options = {}) => capture.captureMessage(this, message, options);
    this.flush = (timeoutMs = 2000) => this._transport.flush(timeoutMs);
    this.setupExpressErrorHandler = (app, options = {}) => expressIntegration.setupExpressErrorHandler(this, app, options);

    this._api = {
        key: apiKey,
        pingKey,
        ingestHosts,
        version,
        env: env,
        ingestTimeout,
        pingUrl: (key, host = ingestHosts[0]) => `${host}/ping/${pingKey}/${key}`,
        monitorUrl: (key) => `https://monitor.io/api/monitors${key ? '/' + key : ''}`,
        captureException: this.captureException,
        captureMessage: this.captureMessage,
        axios: breadcrumbs.wrapAxiosInstance(axios.create({
            baseURL: '',
            timeout,
            headers,
        }), axios),
    };

    // The keys are in this object and in the headers of its HTTP client. A client, a monitor or an
    // event that is logged prints the settings and not the keys.
    ingest.printAs(this._api, function describeApi() {
        return {
            key: this.key ? ingest.HIDDEN_KEY : undefined,
            version: this.version,
            env: this.env,
            ingestTimeout: this.ingestTimeout,
        };
    });

    const resolvedCredentials = this._transport._credentials();
    if (resolvedCredentials) {
        scope.installHttpServerScope(scopeBreadcrumbOpts);
        ingestHosts.forEach((host) => breadcrumbs.registerIgnoredIngestUrl(`${host}/e`, `${host}/ping/`));
        clients.register(this, `${resolvedCredentials.url} ${resolvedCredentials.ingestKey}`);
        breadcrumbs.installBreadcrumbs(this, this._breadcrumbs);
        handlers.installProcessHandlers(this, {
            captureUncaughtExceptions,
            captureUnhandledRejections,
        });
    }

    this.Monitor = Monitor;
    this.Event = Event;

    this.Monitor._api = this._api;
    this.Event._api = this._api;

    class BoundErrorApp extends ErrorApp {}
    BoundErrorApp._api = this._api;
    this.ErrorApp = BoundErrorApp;

    class BoundErrorGroup extends ErrorGroup {}
    BoundErrorGroup._api = this._api;
    this.ErrorGroup = BoundErrorGroup;

    this.generateConfig = async ({ path = this.path, group = null } = {}) => {
        let url = 'https://monitor.io/api/monitors.yaml';

        if (!path) {
            throw new Errors.ConfigError('Must initialize Cronitor with a "config" keyword arg as a valid file path or pass `path` as a keyword arg to generateConfig.');
        }

        if (group) url += `?group=${group}`;

        try {
            // Make HTTP GET request to fetch the YAML file
            const response = await this._api.axios.get(url, { responseType: 'blob' });
            await fs.writeFile(path, response.data, 'utf8');
            return true;
        } catch (error) {
            console.error('Failed to download or save the YAML file:', error);
            return false;
        }
    };


    this.applyConfig = async function ({ path = this.path, rollback = false } = {}) {
        if (!path) throw new Errors.ConfigError('Must include a path to config file e.g. cronitor.applyConfig({path: \'./cronitor.yaml\'})');

        try {
            config = await this.readConfig({ path, output: true });
        } catch (err) {
            console.error('Error reading config:', err);
            return false;
        }

        try {
            await Monitor.put(config, { rollback, format: Monitor.requestType.YAML });
            console.log(`Cronitor config ${rollback ? 'validated' : 'applied'} successfully.`);
            return true;
        } catch (err) {
            console.error(`Error applying config: ${err}`);
            return false;
        }
    };

    this.validateConfig = async ({ path = this.path } = {}) => {
        return this.applyConfig({ path, rollback: true });
    };

    this.readConfig = async function ({ path = null, output = false } = {}) {
        if (!path) throw new Errors.ConfigError('Must include a path to config file e.g. cronitor.readConfig({path: \'./cronitor.yaml\'})');
        if (!this.path) this.path = path;

        try {
            const configFile = await fs.readFile(path, 'utf8');
            this.config = yaml.load(configFile);
            if (output) return this.config;
            return true;
        } catch (err) {
            console.error('Error reading Cronitor config file:', err);
            return false;
        }
    };


    this.wrap = function (key, callback, options = {}) {
        const _cronitor = this;
        if (typeof key === 'function') {
            options = callback || {};
            callback = key;
            key = jobKey(options.name, callback);
        }
        const shouldCapture = options && options.captureExceptions !== undefined
            ? Boolean(options.captureExceptions)
            : _cronitor._captureExceptions;
        const rethrow = !(options && options.rethrow === false);

        return async function (...args) {
            const self = this;
            return _cronitor.withScope(async () => {
                // A client with no API key and no ingest key sends no telemetry.
                const monitor = _cronitor._api.pingKey ? new _cronitor.Monitor(key) : { ping: async () => false };
                const series = _cronitor.newSeries();
                try {
                    await monitor.ping({ state: _cronitor.Monitor.State.RUN, series });
                } catch (_) {
                    // ignore ping failures
                }
                try {
                    const run = { monitor: key, series, env: _cronitor._api.env };
                    const out = await Promise.resolve(capture.runContext.run(run, () => callback.apply(self, args)));
                    // Scrubbed before the cut, which could take away the name that marks a credential.
                    const message = typeof out == 'string' ? scrubText(out.slice(-3200)).slice(-1600) : null;
                    try {
                        await monitor.ping({ state: _cronitor.Monitor.State.COMPLETE, message, series });
                    } catch (_) {
                        // ignore ping failures
                    }
                    return out;
                } catch (err) {
                    const alreadySent = capture.consumeSent(err);
                    try {
                        await monitor.ping({ state: _cronitor.Monitor.State.FAIL, message: err, series });
                    } catch (_) {
                        // ignore ping failures
                    }
                    const canCapture = shouldCapture && Boolean(_cronitor._transport && _cronitor._transport._credentials());
                    if (canCapture && !alreadySent) {
                        const eventId = capture.captureException(_cronitor, err, {
                            monitor: key,
                            series,
                            mechanism: 'cronitor.wrap',
                            handled: false,
                        });
                        // A failed job is often the last thing a process does, so the event
                        // has to be on the wire before the caller can exit.
                        if (eventId) await _cronitor.flush();
                    }
                    if (rethrow) {
                        if (alreadySent || canCapture) {
                            capture.markSent(err);
                            capture.markSentPrimitive(err);
                        }
                        throw err;
                    }
                }
            });
        };
    };

    // Returns the library with its scheduling entry points replaced by monitored ones. They keep the
    // library's own signature; the monitor key is the job's name option or the name of its function.
    this.wraps = function (lib) {
        const _cronitor = this;
        const monitored = (callback, name) => (typeof callback === 'function'
            ? _cronitor.wrap(jobKey(name, callback), callback, SCHEDULED_JOB_OPTIONS)
            : callback);
        const dropIn = (replacements) => {
            const wrapped = Object.create(lib);
            for (const [name, value] of Object.entries(replacements)) {
                Object.defineProperty(wrapped, name, { value, enumerable: true, writable: true, configurable: true });
            }
            return wrapped;
        };

        // https://bun.com/docs/runtime/cron
        if (typeof lib.cron === 'function') {
            let cron = lib.cron;
            if (!cron[MONITORED_MARK]) {
                cron = new Proxy(lib.cron, {
                    get: (target, property) => (property === MONITORED_MARK ? true : target[property]),
                    // Bun.cron(path, schedule, title) registers a job with the operating system: there is
                    // no function to monitor in this process.
                    apply: (target, thisArg, [schedule, handler, options, ...rest]) =>
                        target.call(lib, schedule, monitored(handler, options && options.name), options, ...rest),
                });
                try {
                    lib.cron = cron;
                } catch (_) {
                    // A read-only library object keeps its own cron; the returned one is monitored.
                }
            }
            return dropIn({ cron });
        }

        // https://github.com/node-cron/node-cron
        if (lib.schedule) {
            this.schedule = function (key, schedule, cb, options) {
                const job = this.wrap(key, cb, SCHEDULED_JOB_OPTIONS);
                return lib.schedule(schedule, job, options);
            };
            return dropIn({
                schedule: (expression, callback, options) =>
                    lib.schedule(expression, monitored(callback, options && options.name), options),
            });
        } else if (lib.job || lib.CronJob) { // https://github.com/kelektiv/node-cron
            this.job = function (key, schedule, cb) {
                const wrapped = this.wrap(key, cb, SCHEDULED_JOB_OPTIONS);
                // cron 3 and later export the CronJob class and no job() factory.
                return lib.job ? lib.job(schedule, wrapped) : new lib.CronJob(schedule, wrapped);
            };

            this.schedule = function (key, schedule, cb) {
                const job = this.job(key, schedule, cb);
                job.start();
            };

            const withMonitoredTick = (params) => ({ ...params, onTick: monitored(params.onTick, params.name) });
            const isParams = (value) => value !== null && typeof value === 'object' && 'onTick' in value;
            class CronJob extends lib.CronJob {
                constructor(cronTime, onTick, ...rest) {
                    // cron 2 also accepts one object of parameters.
                    if (isParams(cronTime)) super(withMonitoredTick(cronTime));
                    else super(cronTime, monitored(onTick), ...rest);
                }
            }
            if (typeof lib.CronJob.from === 'function') {
                CronJob.from = (params) => lib.CronJob.from(withMonitoredTick(params));
            }
            return dropIn({ CronJob });
        } else {
            throw new Errors.ConfigError(`Unsupported library ${lib.name}`);
        }

    };

    this.newSeries = () => {
        return Math.abs((Math.random() * 0xFFFFFFFF << 0)).toString(16).padStart(8, '0');
    };
}

Cronitor.MonitorNotCreated = Errors.MonitorNotCreated;
Cronitor.ConfigError = Errors.ConfigError;
Cronitor.InvalidMonitor = Errors.InvalidMonitor;
Cronitor.ErrorAppNotFound = Errors.ErrorAppNotFound;
Cronitor.ErrorGroupNotFound = Errors.ErrorGroupNotFound;

module.exports = Cronitor;
// expose constructor as a named property to enable mocking with Sinon.JS
module.exports.Cronitor = Cronitor;
module.exports.Monitorio = Cronitor;
module.exports.default = Cronitor;
