const { expect } = require('chai');
const capture = require('../lib/capture');
const Cronitor = require('../lib/cronitor');

// CPU time of this process, so a busy machine does not change the result.
function cpuMs(fn) {
    const before = process.cpuUsage();
    fn();
    const used = process.cpuUsage(before);
    return (used.user + used.system) / 1000;
}

// Text an attacker controls ends up in err.stack through the error message. Each shape is the start
// of something that looks like a stack frame and never completes one.
const HOSTILE_LINES = {
    'at + spaces': (n) => `at ${' '.repeat(n)}`,
    'at + tabs': (n) => `at ${'\t'.repeat(n)}`,
    'at x + spaces': (n) => `at x${' '.repeat(n)}`,
    'at + "a ("': (n) => `at ${'a ('.repeat(n / 3)}`,
    'at f ( + "x:1:"': (n) => `at f (${'x:1:'.repeat(n / 4)}`,
    'at + "1:"': (n) => `at ${'1:'.repeat(n / 2)}`,
    'at f + "("': (n) => `at f ${'('.repeat(n)}`,
    'at + "a (b) "': (n) => `at ${'a (b) '.repeat(n / 6)}`,
    'at + "async "': (n) => `at ${'async '.repeat(n / 6)}`,
    'at f (a:1:1 + ") "': (n) => `at f (a:1:1${') '.repeat(n / 2)}`,
    'at f (file:/// + "%2F"': (n) => `at f (file:///${'%2F'.repeat(n / 3)}:1:1)`,
    'at + "a (b) " + :1:1': (n) => `at ${'a (b) '.repeat(n / 6)}:1:1`,
};

describe('Stack parsing', () => {
    describe('time', () => {
        const LIMIT_MS = 250;

        for (const [name, line] of Object.entries(HOSTILE_LINES)) {
            it(`parses a message line of "${name}" in linear time`, () => {
                // 1,000 characters took 1 to 2 seconds and 2,000 took 9 to 15 with the backtracking patterns.
                for (const n of [500, 1000, 1020, 2000, 100000]) {
                    const err = new Error(`Unknown command: x\n${line(n)}`);
                    const used = cpuMs(() => capture.parseStack(err.stack));
                    expect(used, `${name}, ${n} characters`).to.be.below(LIMIT_MS);
                }
            });
        }

        it('parses a message of 2,000 hostile lines in linear time', () => {
            for (const line of Object.values(HOSTILE_LINES)) {
                const err = new Error(`x\n${`${line(1000)}\n`.repeat(2000)}`);
                expect(cpuMs(() => capture.parseStack(err.stack))).to.be.below(LIMIT_MS);
            }
        });

        it('stops reading a stack once it has the frames it keeps', () => {
            const stack = `Error: x\n${'    at f (/app/a.js:1:1)\n'.repeat(400000)}`;
            let frames;
            expect(cpuMs(() => { frames = capture.parseStack(stack); })).to.be.below(LIMIT_MS);
            expect(frames).to.have.lengthOf(50);
        });

        it('captures an exception and a message with a hostile text without stalling', () => {
            const client = Cronitor({ ingestKey: 'ing_key', attachStacktrace: true, breadcrumbs: false, dedupe: false });
            client._transport.submitEvent = () => true;
            const cmd = `x\nat ${' '.repeat(1500)}`;
            expect(cpuMs(() => client.captureException(new Error(`Unknown command: ${cmd}`)))).to.be.below(LIMIT_MS);
            expect(cpuMs(() => client.captureMessage(`Unknown command: ${cmd}`))).to.be.below(LIMIT_MS);
        });

        it('keeps the other text handling of a capture linear', () => {
            for (const n of [1e3, 1e5, 1e6]) {
                expect(cpuMs(() => capture.snipLine('x'.repeat(n), n / 2)), `snipLine ${n}`).to.be.below(LIMIT_MS);
                expect(cpuMs(() => capture.deriveModule(`/${'a/'.repeat(n / 2)}node_modules/x.js`, '/')), `deriveModule ${n}`).to.be.below(LIMIT_MS);
                expect(cpuMs(() => capture.deriveModule(`/app/${'%41'.repeat(n / 3)}.js`, '/app')), `deriveModule escapes ${n}`).to.be.below(LIMIT_MS);
                expect(cpuMs(() => capture.deriveModule(`${'/.'.repeat(n / 2)}`, '/app')), `deriveModule dots ${n}`).to.be.below(LIMIT_MS);
                const frames = capture.parseStack(`Error: x\n    at ${'f.'.repeat(200)} (/app/${'.x/'.repeat(100)}a.js:1:1)`);
                expect(frames).to.have.lengthOf(1);
            }
        });
    });

    describe('frames', () => {
        const parse = (line) => capture.parseStack(`Error: x\n${line}`).map((f) => [f.function, f.abs_path, f.lineno, f.colno]);

        it('reads every frame form that V8 prints', () => {
            expect(parse('    at checkout (/app/src/orders.js:10:5)')).to.deep.equal([['checkout', '/app/src/orders.js', 10, 5]]);
            expect(parse('    at async checkout (/app/src/orders.js:10:5)')).to.deep.equal([['checkout', '/app/src/orders.js', 10, 5]]);
            expect(parse('    at /app/src/orders.js:10:5')).to.deep.equal([['?', '/app/src/orders.js', 10, 5]]);
            expect(parse('    at async /app/src/orders.js:10:5')).to.deep.equal([['?', '/app/src/orders.js', 10, 5]]);
            expect(parse('    at new Order (/app/src/orders.js:1:2)')).to.deep.equal([['new Order', '/app/src/orders.js', 1, 2]]);
            expect(parse('    at Object.<anonymous> (/app/main.js:1:2)')).to.deep.equal([['Object.?', '/app/main.js', 1, 2]]);
            expect(parse('    at Proxy.run [as start] (/app/main.js:7:8)')).to.deep.equal([['Proxy.run [as start]', '/app/main.js', 7, 8]]);
            expect(parse('    at load (file:///app/main.mjs:3:4)')).to.deep.equal([['load', '/app/main.mjs', 3, 4]]);
            expect(parse('    at run (C:\\app\\main.js:1:2)')).to.deep.equal([['run', 'C:\\app\\main.js', 1, 2]]);
            expect(parse('    at tpl (views/index.ejs:12)')).to.deep.equal([['tpl', 'views/index.ejs', 12, undefined]]);
            expect(parse('    at Array.map (<anonymous>)')).to.deep.equal([['Array.map', '<anonymous>', undefined, undefined]]);
            expect(parse('    at async Promise.all (index 0)')).to.deep.equal([['Promise.all', 'index 0', undefined, undefined]]);
            expect(parse('    at eval (eval at run (/app/main.js:3:1), <anonymous>:1:1)')).to.deep.equal([['eval', 'eval at run (/app/main.js:3:1), <anonymous>', 1, 1]]);
            expect(parse('    at async (/app/main.js:1:2)')).to.deep.equal([['async', '/app/main.js', 1, 2]]);
            expect(parse('    at checkout (/app/src/orders.js:10:5)\r')).to.deep.equal([['checkout', '/app/src/orders.js', 10, 5]]);
            expect(parse('\tat  spaced  name   (/app/a b/orders.js:10:5)  ')).to.deep.equal([['spaced  name', '/app/a b/orders.js', 10, 5]]);
        });

        it('skips lines that are not frames, and lines longer than 1,024 characters', () => {
            expect(parse('at')).to.deep.equal([]);
            expect(parse('attention (/app/a.js:1:2)')).to.deep.equal([]);
            expect(parse('    at checkout')).to.deep.equal([]);
            expect(parse('    at checkout (/app/a.js)x')).to.deep.equal([]);
            expect(parse('    at (/app/a.js:1:2)')).to.deep.equal([]);
            expect(parse('    at f (:1:2)')).to.deep.equal([['f', ':1', 2, undefined]]);
            expect(parse(`    at f (/app/${'a'.repeat(1002)}.js:1:2)`)).to.deep.equal([]);
            expect(parse(`    at f (/app/${'a'.repeat(1001)}.js:1:2)`)).to.have.lengthOf(1);
        });
    });
});
