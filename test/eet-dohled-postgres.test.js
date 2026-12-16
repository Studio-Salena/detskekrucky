// Dohled nad EET (lib/eetDohled.js) proti SKUTEČNÉ PostgreSQL: dva scénáře, které potřebují
// opravdový advisory lock a transakce, ne mock – perzistence stavu po "restartu" (nová
// instance Dohled nad stejnou DB) a souběh dvou kontrol nad stejným problémem. Žádné
// skutečné e-maily ani EET zprávy, EET se neaktivuje (chybaKonfigurace = EET nikdy neběží).
// Spouští se jen s TEST_PG_URL (dočasná testovací databáze, nikdy produkce).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL EET dohled: perzistence po restartu a souběh kontrol (reálný advisory lock)', { skip: preskocit, timeout: 60000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'eetd_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  try {
    const { Dohled, migrovat } = require('../lib/eetDohled');
    await migrovat(pool);
    const tichyLog = { log() {}, error() {}, warn() {} };
    const nastaveni = { prijemci: ['a@example.invalid'], intervalMin: 15, stariMin: 15, lhutaH: 12, certDni: 30, opakovatH: 12 };

    // ═══ A) perzistence po "restartu" – nová instance Dohled nad stejnou DB ═══
    // (chybaKonfigurace = EET se vůbec nevyhodnocuje, nic se neaktivuje; zjistit() se zastaví
    // hned u klíče 'konfigurace', jediný real dotaz navíc je eet_dohled + advisory lock)
    let ted = new Date('2026-02-01T10:00:00Z');
    const zachyceneA = [];
    const zdrojA = () => ({ konfig: null, chybaKonfigurace: 'testovací problém A', frontaBezi: true });
    const odeslatA = async z => { zachyceneA.push(z); return { kanal: 'zachyceno' }; };

    const d1 = new Dohled({ db: pool, nastaveni, log: tichyLog, ted: () => ted, zdroj: zdrojA, odeslat: odeslatA });
    let v = await d1.kontrola();
    assert.equal(zachyceneA.length, 1, 'první výskyt se oznámí');
    assert.deepEqual(v.odeslano_upozorneni, ['konfigurace']);

    // "restart" procesu = zcela nová instance (jiné posledni/posledniChyba v paměti), stejná DB
    const d2 = new Dohled({ db: pool, nastaveni, log: tichyLog, ted: () => ted, zdroj: zdrojA, odeslat: odeslatA });
    v = await d2.kontrola();
    assert.equal(zachyceneA.length, 1, 'po "restartu" se stejný problém znovu neposílá - stav drží DB, ne proces');
    assert.deepEqual(v.odeslano_upozorneni, [], 'anti-flood stav přežívá restart (dohled v nové instanci ho vidí z DB)');

    // ═══ B) souběh dvou kontrol nad stejným (teď už starým) problémem po uplynutí okna ═══
    ted = new Date(ted.getTime() + 20 * 3600e3); // > EET_DOHLED_OPAKOVAT_H (12 h) od posledního odeslání
    const zachyceneB = [];
    const zdrojB = () => ({ konfig: null, chybaKonfigurace: 'testovací problém B (souběh)', frontaBezi: true });
    const odeslatB = async z => { zachyceneB.push(z); return { kanal: 'zachyceno' }; };
    const novaInstance = () => new Dohled({ db: pool, nastaveni, log: tichyLog, ted: () => ted, zdroj: zdrojB, odeslat: odeslatB });

    const [vA, vB] = await Promise.all([novaInstance().kontrola(), novaInstance().kontrola()]);
    assert.equal(zachyceneB.length, 1, 'souběžné kontroly stejného problému pošlou jen jeden e-mail - advisory lock je serializuje');
    const poslanoCelkem = vA.odeslano_upozorneni.length + vB.odeslano_upozorneni.length;
    assert.equal(poslanoCelkem, 1, 'jen jedna ze souběžných kontrol se "přihlásí" jako odesílatel, druhá vidí už odeslaný stav');
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
