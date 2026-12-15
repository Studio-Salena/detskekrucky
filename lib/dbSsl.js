// TLS k produkční databázi. Bez DATABASE_CA zůstává dosavadní chování (šifrování bez ověření certifikátu);
// s DATABASE_CA (PEM veřejného certifikátu serveru, i více certifikátů za sebou při obnově) se certifikát i adresa OVĚŘUJÍ.
// Certifikát musí mít adresu serveru v subjectAltName (docs/bezpecnostni-incident-db-2026-12.md).
'use strict';

function sslNastaveni(env = process.env) {
  const surove = String(env.DATABASE_CA || '').trim();
  if (!surove) return { rejectUnauthorized: false };
  const pem = surove.replace(/\\n/g, '\n');
  const certy = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!certy || !certy.length) throw new Error('DATABASE_CA neobsahuje žádný certifikát v PEM – ověřování TLS databáze nejde zapnout.');
  return { ca: certy, rejectUnauthorized: true };
}

module.exports = { sslNastaveni };
