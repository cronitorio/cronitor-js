// Child process for the process-listener tests:
//   node own-listener-child.js <uncaughtException|unhandledRejection> <mode> <errors> <sdk|plain> [ingestUrl]
// The program registers its own listener for the event (mode says how, and whether before or after
// the SDK is loaded), then raises <errors> errors 60 ms apart. Run with "plain" it does the same
// without the SDK, which is what the SDK run has to match.
const path = require('path');

const [eventName, mode, errorCount, variant, ingestUrl] = process.argv.slice(2);
const listener = (err) => console.log(`listener: ${err && err.message}`);
const register = (method) => process[method](eventName, listener);

if (mode === 'on-before') register('on');
if (mode === 'once-before') register('once');
if (mode === 'prepend-once-before') register('prependOnceListener');
if (variant === 'sdk') {
    require(path.join(__dirname, '..', '..', 'lib', 'cronitor.js'))({ ingestKey: 'a'.repeat(32), ingestUrl, breadcrumbs: false, dedupe: false });
}
if (mode === 'on-after') register('on');
if (mode === 'once-after') register('once');
if (mode === 'prepend-once-after') register('prependOnceListener');

for (let i = 1; i <= Number(errorCount); i += 1) {
    setTimeout(() => {
        const err = new Error(`boom ${i}`);
        if (eventName === 'uncaughtException') throw err;
        Promise.reject(err);
    }, 60 * i - 40);
    // Not after the last error: when that one ends the process, the SDK sends its event first, so
    // the moment of the exit differs from plain Node by the time of one request.
    if (i < Number(errorCount)) {
        setTimeout(() => console.log(`alive after ${i}`), 60 * i);
    }
}
// Keeps the process open long enough for a wrong crash to show.
setTimeout(() => {}, 60 * Number(errorCount) + 150);
