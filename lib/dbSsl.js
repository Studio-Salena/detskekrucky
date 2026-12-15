// TLS k produkční databázi. Bez DATABASE_CA zůstává dosavadní chování (šifrování bez ověření certifikátu);
// s DATABASE_CA (PEM veřejného certifikátu serveru, i více certifikátů za sebou při obnově) se certifikát i adresa OVĚŘUJÍ.
// Certifikát musí mít adresu serveru v subjectAltName (docs/bezpecnostni-incident-db-2026-12.md).
'use strict';

const tls = require('tls');

// pg při spojení na IP adresu nepředá Node.js jméno serveru a Node pak kontroluje certifikát proti „localhost“
// (chyba „Host: localhost. is not cert's CN“). Proto se kontroluje proti skutečnému hostiteli z DATABASE_URL.
function hostitelDb(env) {
  try { return new URL(String(env.DATABASE_URL || '')).hostname.replace(/^\[|\]$/g, ''); } catch (e) { return ''; }
}

function sslNastaveni(env = process.env) {
  const surove = String(env.DATABASE_CA || '').trim();
  if (!surove) return { rejectUnauthorized: false };
  const pem = surove.replace(/\\n/g, '\n');
  const certy = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certy || !certy.length) throw new Error('DATABASE_CA neobsahuje žádný certifikát v PEM – ověřování TLS databáze nejde zapnout.');
  const host = hostitelDb(env);
  if (!host) throw new Error('DATABASE_CA je nastavena, ale DATABASE_URL nemá čitelného hostitele – identitu serveru nejde ověřit.');
  return { ca: certy, rejectUnauthorized: true, checkServerIdentity: (_, cert) => tls.checkServerIdentity(host, cert) };
}

module.exports = { sslNastaveni };
