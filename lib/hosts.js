// The hosts that receive pings and error events, and the order they are tried in.

const US = ['https://ingest.monitor.io', 'https://cronitor.link'];
const EU = ['https://eu.ingest.monitor.io', 'https://eu.cronitor.link'];
// cronitor.io takes pings and not error events.
const US_PINGS = [...US, 'https://cronitor.io'];

const DEFAULT_INGEST_URL = US[0];
const REMEMBER_MS = 5 * 60 * 1000;

// The host that a walk fell back to, and when: { host, at }.
let answered = null;

// The hosts for error events, given the ingest URL of the client without a trailing slash. Any
// URL that is not one of Cronitor's own hosts, such as a proxy, is the only host.
function eventHosts(base) {
    const url = base.toLowerCase();
    if (US.includes(url)) return US;
    if (EU.includes(url)) return EU;
    return [base];
}

function pingHosts(base) {
    const hosts = eventHosts(base);
    return hosts === US ? US_PINGS : hosts;
}

// Calls send(host) for one host after another until one of them gives an HTTP response, and
// settles as that call did. A host gave no response when send() rejects with an error that has
// no response. When no host gives one, rejects with the error of the last host.
//
// For 5 minutes after a fallback, a walk tries the host that answered first and then the others
// in the order of the list.
async function walk(hosts, send) {
    const remembered = answered && Date.now() - answered.at < REMEMBER_MS && hosts.includes(answered.host);
    const first = remembered ? answered.host : hosts[0];
    const order = [first, ...hosts.filter((host) => host !== first)];
    let index = 0;
    const remember = () => {
        if (index === 0) return;
        answered = order[index] === hosts[0] ? null : { host: order[index], at: Date.now() };
    };
    for (;;) {
        try {
            const response = await send(order[index]);
            remember();
            return response;
        } catch (err) {
            if (err && err.response) {
                remember();
            } else if (index + 1 < order.length) {
                index += 1;
                continue;
            }
            throw err;
        }
    }
}

function forget() {
    answered = null;
}

module.exports = { DEFAULT_INGEST_URL, eventHosts, pingHosts, walk, forget };
