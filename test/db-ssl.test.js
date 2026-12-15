const test = require('node:test');
const assert = require('node:assert/strict');
const { sslNastaveni } = require('../lib/dbSsl');
const cert = n => `-----BEGIN CERTIFICATE-----\nMIIBkTCB+wIJAL${n}\n-----END CERTIFICATE-----`;

test('bez DATABASE_CA zůstává dosavadní chování', () => {
  assert.deepEqual(sslNastaveni({}), { rejectUnauthorized: false });
});
test('s DATABASE_CA se certifikát ověřuje, více certifikátů (obnova) i zalomení \\n', () => {
  const s = sslNastaveni({ DATABASE_CA: cert('A') + '\n' + cert('B') });
  assert.equal(s.rejectUnauthorized, true); assert.equal(s.ca.length, 2);
  assert.equal(sslNastaveni({ DATABASE_CA: cert('A').replace(/\n/g, '\\n') }).ca.length, 1, 'jednořádková hodnota z Renderu');
});
test('neplatná hodnota DATABASE_CA zastaví start (nikdy tiché vypnutí ověřování)', () => {
  assert.throws(() => sslNastaveni({ DATABASE_CA: 'nesmysl' }), /neobsahuje žádný certifikát/);
});
