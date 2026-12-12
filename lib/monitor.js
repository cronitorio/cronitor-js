const qs = require('qs');
const Errors = require('./errors');
const yaml = require('js-yaml');
const { sdkConsole } = require('./breadcrumbs');
const { MAX_RESPONSE_BYTES } = require('./ingest');
const hosts = require('./hosts');
const { scrubText } = require('./scrub');

class Monitor {
    static get State() {
        return {
            RUN: 'run',
            COMPLETE: 'complete',
            FAIL: 'fail',
            OK: 'ok',
        };
    }

    static get requestType() {
        return {
            JSON: 'json',
            YAML: 'yaml',
        };
    }

    static async put(data, {rollback = false, format = Monitor.requestType.JSON} = {}) {

        if (format === Monitor.requestType.YAML) {
            return this.putYaml(yaml.dump({...data, rollback}))

        }

        // if a user passed a single monitor object, wrap it in an array
        if (!Array.isArray(data)) {
            data = [data];
        }

        try {
            const resp = await this._api.axios.put(this._api.monitorUrl(), {monitors: data, rollback});
            const monitors = resp.data.monitors.map((_m) => {
                const m = new Monitor(_m.key);
                m.data = _m;
                return m;
            });
            return monitors.length > 1 ? monitors : monitors[0];
        } catch (err) {
            throw new Errors.MonitorNotCreated(err.message);
        }
    }

    static async putYaml(payload) {
        try {
            const resp = await this._api.axios.put(
                this._api.monitorUrl(),
                payload,
                { headers: {'Content-Type': 'application/yaml'} }
            );
            return yaml.load(resp.data);
        } catch (err) {
            throw new Errors.MonitorNotCreated(err.message);
        }

    }

    constructor(key) {
        if (!key) throw new Errors.InvalidMonitor('A key is required.');

        this.key = key;
        this.data = null;
        this._api = this.constructor._api;
    }

    async loadData() {
        return this._api.axios
            .get(this._api.monitorUrl(this.key))
            .then((res) => {
                this.data = res.data;
                return this.data;
            })
            .catch(err => err.response);
    }

    async pause(hours) {
        try {
            await this._api.axios.get(`${this._api.monitorUrl(this.key)}/pause/${hours}`);
            return true;
        } catch (err) {
            sdkConsole.log(err);
            return false;
        }
    }

    async unpause() {
        return this.pause(0);
    }

    async ok(params) {
        return this.ping({ ...params, state: Monitor.State.OK });
    }

    async delete() {
        try {
            await this._api.axios.delete(this._api.monitorUrl(this.key));
            return true;
        } catch (err) {
            sdkConsole.error(err);
            return false;
        }
    }

    async ping(params = {}) {
        // The ping URL is made of the API key or the ingest key. Without one there is no monitor to
        // ping, and the text of the ping would go to a URL that cannot take it.
        const pingKey = this._api.pingKey;
        if (!pingKey) {
            if (!this._api.reportedMissingKey) {
                this._api.reportedMissingKey = true;
                sdkConsole.error('No API key or ingest key detected. Set the API key (MONITORIO_API_KEY) or ingestKey (MONITORIO_INGEST_KEY) to send telemetry pings.');
            }
            return false;
        }
        try {
            // Every host gets the query string of the first attempt, with its stamp.
            let query = null;
            const paramsSerializer = (toSerialize) => {
                if (query === null) {
                    query = qs.stringify(this._cleanParams(toSerialize), { arrayFormat: 'repeat', encode: false });
                }
                return query;
            };
            await hosts.walk(this._api.ingestHosts, (host) => this._api.axios.get(
                this._api.pingUrl(this.key, host), {
                    timeout: this._api.ingestTimeout,
                    maxContentLength: MAX_RESPONSE_BYTES,
                    // Basic auth with the key of the ping URL, in place of the header of REST API calls.
                    auth: { username: String(pingKey), password: '' },
                    params,
                    paramsSerializer,
                }));
            return true;
        } catch (err) {
            // The ping URL holds the key, and the error object carries that URL.
            const reason = [err && err.code, err && err.message].filter(Boolean).join(' ') || String(err);
            sdkConsole.error(`Cronitor ping for monitor ${this.key} failed: ${reason.split(String(pingKey)).join('<api key>')}`);
            return false;
        }
    }

    captureException(error, options = {}) {
        try {
            if (!this._api || typeof this._api.captureException !== 'function') {
                return null;
            }
            const opts = Object.assign({}, options, {
                monitor: this.key,
                env: (options && options.env !== undefined) ? options.env : this._api.env,
            });
            return this._api.captureException(error, opts);
        } catch (_) {
            return null;
        }
    }

    captureMessage(message, options = {}) {
        try {
            if (!this._api || typeof this._api.captureMessage !== 'function') {
                return null;
            }
            const opts = Object.assign({}, options, {
                monitor: this.key,
                env: (options && options.env !== undefined) ? options.env : this._api.env,
            });
            return this._api.captureMessage(message, opts);
        } catch (_) {
            return null;
        }
    }

    _cleanParams(params = {}) {

        let metric = null;
        let host = params.host || process.env.HOSTNAME || null;
        let series = params.series || null;
        let message = typeof params === 'string'
            ? params
            : params.message
                ? params.message
                : null;

        if (params.metrics) metric = Object.keys(params.metrics).map(key => `${key}:${params.metrics[key]}`);
        if (host) host = encodeURIComponent(host);
        // The message is often the text of an error or the output of a job: credentials are scrubbed
        // from it as they are from the text of an event.
        if (message) message = encodeURIComponent(scrubText(String(message)));
        if (series) series = encodeURIComponent(series);

        const allowedParams = {
            state: params.state || null,
            message: message,
            metric: metric,
            series: series,
            host: host,
            stamp: Date.now() / 1000,
            env: params.env || this._api.env,
        };

        Object.keys(allowedParams).forEach((key) => (allowedParams[key] == null) && delete allowedParams[key]);
        return allowedParams;
    }
}

module.exports = Monitor;
module.exports.default = Monitor;
