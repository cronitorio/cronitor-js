const { expect } = require('chai');
const http = require('http');
const net = require('net');
const guard = require('./support/network-guard');

describe('Test network guard', () => {
    it('refuses a connection to a host that is not loopback and records it', async () => {
        // 192.0.2.1 is a documentation address (RFC 5737): nothing is listening there.
        const error = await new Promise((resolve) => {
            http.get('http://192.0.2.1:8080/').on('error', resolve);
        });
        expect(error.code).to.equal('ERR_TEST_NETWORK_BLOCKED');
        const socketError = await new Promise((resolve) => {
            net.connect({ host: 'cronitor.link', port: 443 }).on('error', resolve);
        });
        expect(socketError.code).to.equal('ERR_TEST_NETWORK_BLOCKED');
        expect(guard.takeAttempts()).to.deep.equal(['192.0.2.1:8080', 'cronitor.link:443']);
    });

    it('lets a connection to a loopback server through', async () => {
        const server = http.createServer((req, res) => res.end('ok'));
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const status = await new Promise((resolve, reject) => {
                http.get(`http://127.0.0.1:${server.address().port}/`, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
            });
            expect(status).to.equal(200);
            expect(guard.takeAttempts()).to.deep.equal([]);
        } finally {
            server.close();
        }
    });
});
