// scripts/overeni-zastaveni-zapisu.js proti SKUTEČNÉMU PostgreSQL (vlastní schéma):
// beze změny = PROŠLO (kód 0), zápis mezi snímky nebo aktivní připojení role = SELHALO
// (nenulový kód). Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Client } = require('pg');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';
const SKRIPT = path.join(__dirname, '..', 'scripts', 'overeni-zastaveni-zapisu.js');

function urlSeSchematem(schema) {
  const u = new URL(URL_DB);
  u.searchParams.set('options', `-c search_path=${schema}`);
  return u.toString();
}
function spustit(schema, intervalS, role) {
  const env = { ...process.env }; delete env.DATABASE_URL;
  const r = spawnSync(process.execPath, [SKRIPT, urlSeSchematem(schema), String(intervalS), role], { encoding: 'utf8', env, timeout: 60000 });
  return { kod: r.status, vystup: (r.stdout || '') + (r.stderr || '') };
}

test('beze změny a bez připojení role = PROŠLO', { skip: preskocit }, async () => {
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'zastaveni_ok_' + Date.now();
  try {
    await admin.query(`CREATE SCHEMA ${schema}; SET search_path = ${schema};
      CREATE TABLE navstevy (id SERIAL PRIMARY KEY);`);
    const r = spustit(schema, 2, 'role_co_neexistuje_' + Date.now());
    assert.equal(r.kod, 0, r.vystup);
    assert.match(r.vystup, /ŽÁDNÉ ZÁPISY ANI AKTIVNÍ PŘIPOJENÍ/);
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('zápis mezi snímky = SELHALO', { skip: preskocit }, async () => {
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'zastaveni_zapis_' + Date.now();
  try {
    await admin.query(`CREATE SCHEMA ${schema}; SET search_path = ${schema};
      CREATE TABLE navstevy (id SERIAL PRIMARY KEY);`);
    const beh = new Promise(resolve => {
      const { spawn } = require('node:child_process');
      const env = { ...process.env }; delete env.DATABASE_URL;
      const p = spawn(process.execPath, [SKRIPT, urlSeSchematem(schema), '3', 'role_co_neexistuje_' + Date.now()], { env });
      let out = '';
      p.stdout.on('data', d => out += d); p.stderr.on('data', d => out += d);
      p.on('close', kod => resolve({ kod, vystup: out }));
    });
    await new Promise(r => setTimeout(r, 1000));
    const vkladac = new Client({ connectionString: urlSeSchematem(schema) });
    await vkladac.connect();
    await vkladac.query('INSERT INTO navstevy DEFAULT VALUES');
    await vkladac.end();
    const r = await beh;
    assert.notEqual(r.kod, 0, r.vystup);
    assert.match(r.vystup, /navstevy: počet řádků/);
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('aktivní připojení sledované role = SELHALO i beze změny dat', { skip: preskocit }, async () => {
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'zastaveni_pripojeni_' + Date.now();
  const role = 'r_' + Date.now();
  try {
    await admin.query(`CREATE SCHEMA ${schema}; SET search_path = ${schema};
      CREATE TABLE navstevy (id SERIAL PRIMARY KEY);`);
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD 'test'`);
    await admin.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}; GRANT SELECT ON navstevy TO ${role};`);
    const u = new URL(urlSeSchematem(schema));
    u.username = role; u.password = 'test';
    const drzici = new Client({ connectionString: u.toString() });
    await drzici.connect();
    try {
      const r = spustit(schema, 2, role);
      assert.notEqual(r.kod, 0, r.vystup);
      assert.match(r.vystup, new RegExp(`Aktivní připojení role "${role}"`));
    } finally {
      await drzici.end();
    }
  } finally {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
  }
});
