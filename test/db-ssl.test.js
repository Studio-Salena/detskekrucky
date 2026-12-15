const test = require('node:test');
const assert = require('node:assert/strict');
const { sslNastaveni } = require('../lib/dbSsl');
const cert = n => `-----BEGIN CERTIFICATE-----\nMIIBkTCB+wIJAL${n}\n-----END CERTIFICATE-----`;

test('bez DATABASE_CA zůstává dosavadní chování', () => {
  assert.deepEqual(sslNastaveni({}), { rejectUnauthorized: false });
});
test('s DATABASE_CA se certifikát ověřuje, více certifikátů (obnova) i zalomení \\n', () => {
  const U = 'postgres://u:p@203.0.113.5:5432/db';
  const s = sslNastaveni({ DATABASE_URL: U, DATABASE_CA: cert('A') + '\n' + cert('B') });
  assert.equal(s.rejectUnauthorized, true); assert.equal(s.ca.length, 2); assert.equal(typeof s.checkServerIdentity, 'function');
  assert.equal(sslNastaveni({ DATABASE_URL: U, DATABASE_CA: cert('A').replace(/\n/g, '\\n') }).ca.length, 1, 'jednořádková hodnota z Renderu');
});
test('neplatná hodnota DATABASE_CA zastaví start (nikdy tiché vypnutí ověřování)', () => {
  assert.throws(() => sslNastaveni({ DATABASE_CA: 'nesmysl' }), /neobsahuje žádný certifikát/);
  assert.throws(() => sslNastaveni({ DATABASE_CA: cert('A') }), /hostitele/);
});

// Skutečné spojení klienta pg na falešný server se souhlasem SSL: správný certifikát a hostitel projdou TLS,
// cizí certifikát i cizí hostitel skončí chybou ověření (rejectUnauthorized zůstává true).
const net = require('net'), tlsm = require('tls'), fsm = require('fs'), os = require('os'), pth = require('path'), cp = require('child_process');
const { Client } = require('pg');
function certPro(dir, nazev, ip) {
  const k = pth.join(dir, nazev + '.key'), c = pth.join(dir, nazev + '.crt');
  cp.execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=' + ip, '-addext', 'subjectAltName=IP:' + ip, '-keyout', k, '-out', c], { stdio: 'ignore' });
  return { key: fsm.readFileSync(k), cert: fsm.readFileSync(c) };
}
async function spoj(srv, ca, hostVUrl) {
  const server = net.createServer((s) => { s.once('data', () => { s.write('S'); const t = new tlsm.TLSSocket(s, { isServer: true, key: srv.key, cert: srv.cert }); t.on('error', () => {}); t.on('data', () => t.destroy()); }); s.on('error', () => {}); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const ssl = sslNastaveni({ DATABASE_CA: ca.toString(), DATABASE_URL: `postgres://u:p@${hostVUrl}:${port}/db` });
  const c = new Client({ host: '127.0.0.1', port, user: 'u', password: 'p', database: 'db', ssl, connectionTimeoutMillis: 4000 });
  let chyba = null;
  try { await c.connect(); } catch (e) { chyba = e; }
  server.close();
  return chyba;
}
test('TLS ověřuje skutečného hostitele, ne „localhost“', async (t) => {
  const dir = fsm.mkdtempSync(pth.join(os.tmpdir(), 'dkssl-'));
  const ok = certPro(dir, 'ok', '127.0.0.1'), cizi = certPro(dir, 'cizi', '127.0.0.1'), jinaIp = certPro(dir, 'jina', '10.9.9.9');
  const e1 = await spoj(ok, ok.cert, '127.0.0.1');
  assert.ok(!e1 || !/certificate|altnames|self.signed|localhost/i.test(e1.message), 'správný cert a hostitel: ' + (e1 && e1.message));
  const e2 = await spoj(cizi, ok.cert, '127.0.0.1');
  assert.ok(e2 && /certificate|self.signed|verify/i.test(e2.message), 'cizí certifikát musí selhat: ' + (e2 && e2.message));
  const e3 = await spoj(jinaIp, jinaIp.cert, '127.0.0.1');
  assert.ok(e3 && /altnames|does not match/i.test(e3.message), 'cizí hostitel musí selhat: ' + (e3 && e3.message));
});
