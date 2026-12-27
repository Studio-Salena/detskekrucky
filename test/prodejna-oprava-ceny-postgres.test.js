// PUT /api/prodejna/:id/polozka-cena (routes/prodejna.js): dodatečná oprava ceny
// položky zapomenuté na pokladně (cena 0 Kč) proti SKUTEČNÉMU PostgreSQL.
// Ověřuje přepočet mezisoučtu/celkem, zápis příjmu do evidence plateb a zamítnutí
// u účtenky placené/zápočtené poukazem nebo výměnou.
//
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL: oprava ceny položky u už uložené účtenky (zapomenutá cena na pokladně)', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'oprcena_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  try {
    await pool.query(`
      CREATE TABLE zakaznici (id SERIAL PRIMARY KEY, jmeno TEXT);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, nazev TEXT, cena NUMERIC, cena_pred_slevou INTEGER);
      CREATE TABLE sklad (id SERIAL PRIMARY KEY, produkt_id INTEGER REFERENCES produkty(id), velikost TEXT, pocet_kusu INTEGER, UNIQUE (produkt_id, velikost));
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY, produkt_id INTEGER, velikost TEXT, typ TEXT, pocet INTEGER, poznamka TEXT, datum TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT DEFAULT 'nova');
      CREATE TABLE objednavky_polozky (id SERIAL PRIMARY KEY, objednavka_id INTEGER, produkt_id INTEGER, velikost TEXT, pocet INTEGER);
      CREATE TABLE poukazove_karty (id SERIAL PRIMARY KEY, cislo TEXT, ean TEXT, zablokovana BOOLEAN DEFAULT false, aktualni_poukaz_id INTEGER);
      CREATE TABLE darkove_poukazy (id SERIAL PRIMARY KEY, kod TEXT, ean TEXT, hodnota NUMERIC, zustatek NUMERIC, stav TEXT, platnost_do DATE, karta_id INTEGER);
      CREATE TABLE poukazy_pouziti (id SERIAL PRIMARY KEY, poukaz_id INTEGER, castka NUMERIC, objednavka_id INTEGER, prodej_id INTEGER);
      CREATE TABLE nastaveni (klic TEXT PRIMARY KEY, hodnota JSONB);
      INSERT INTO produkty (nazev, cena) VALUES ('Sněhule SNOWY B', 692);
      INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '26', 10);
    `);
    const prodejna = nacistRouterSMocky('../routes/prodejna.js', { '../db/pool': pool });
    assert.equal(await vsePripraveno(20000), true);
    await require('../lib/evidencePlateb').migrovat(pool);

    const zavolat = async (metoda, cesta, req = {}) => { const res = vytvoritRes(); await najitHandler(prodejna, metoda, cesta)({ params: {}, query: {}, ...req }, res); return res; };
    const prodat = body => zavolat('post', '/', { body });
    const q = async (sql, p) => (await pool.query(sql, p)).rows;

    // ── 1) Prodej zadaný se zapomenutou cenou 0 Kč ──
    let res = await prodat({ klic: 'oprava-ceny-1', platba: 'hotovost', polozky: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 0 }] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const prodejId = res.body.id;
    assert.equal(Number(res.body.celkem), 0);
    assert.equal((await q("SELECT COUNT(*)::int n FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 AND typ='prijem'", [prodejId]))[0].n, 0, 'u nulové ceny se příjem nezapisuje');

    // ── 2) Oprava ceny na 692 Kč – přepočet celkem a zápis příjmu do evidence ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejId) }, body: { index: 0, cena: 692, oprava_klic: 'test-oprava-klic-1' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.celkem), 692);
    assert.equal(Number(res.body.mezisoucet), 692);
    assert.equal(res.body.polozky[0].cena, 692);
    const prijmy = await q("SELECT castka, zpusob, kontaktni FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 AND typ='prijem'", [prodejId]);
    assert.deepEqual(prijmy.map(p => [Number(p.castka), p.zpusob, p.kontaktni]), [[692, 'hotovost', true]]);
    const opravy = await q('SELECT * FROM prodejna_opravy WHERE prodej_id = $1', [prodejId]);
    assert.equal(opravy.length, 1, 'oprava se zaloguje do prodejna_opravy');

    // ── 3) Druhá oprava (např. ještě upřesnění ceny) – stornuje předchozí příjem, zapíše nový ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejId) }, body: { index: 0, cena: 700, oprava_klic: 'test-oprava-klic-2' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.celkem), 700);
    const prijmy2 = (await q("SELECT typ, castka FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 ORDER BY id", [prodejId]));
    assert.deepEqual(prijmy2.map(p => p.typ), ['prijem', 'storno_prijmu', 'prijem']);

    // ── 4) Neplatný index položky ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejId) }, body: { index: 5, cena: 100, oprava_klic: 'test-oprava-klic-3' } });
    assert.equal(res.statusCode, 400);

    // ── 5) U účtenky placené poukazem jde oprava ceny takto zamítnout ──
    const poukazProdej = (await pool.query(
      `INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet) VALUES ('poukaz', $1, 500, 500) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 500 }])]
    )).rows[0];
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(poukazProdej.id) }, body: { index: 0, cena: 600, oprava_klic: 'test-oprava-klic-4' } });
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

// Atomicita a opakovatelnost migrace prodejna_oprav_klice (2026-12-23):
// initTabulky() v routes/prodejna.js zakládá tabulku v JEDNOM vícepříkazovém
// pool.query() bez explicitního BEGIN/COMMIT - spoléhá na to, že PostgreSQL
// takové volání provede jako jednu implicitní transakci (selže-li cokoliv
// v něm, nic z něj se nepoužije). Ověřeno nejdřív obecně, pak na skutečné
// migraci spuštěné dvakrát za sebou (musí jít spustit opakovaně).
test('PostgreSQL: migrace prodejna_oprav_klice je atomická a jde spustit opakovaně', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'oprcena_mig_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 5 });
  const puvodniLog = console.log; console.log = () => {};
  try {
    // ── Obecně: chyba v jednom vícepříkazovém volání zruší i úspěšné příkazy před ní ──
    await assert.rejects(pool.query(`CREATE TABLE atomicita_test (id INT); SELECT 1/0;`));
    const existuje = (await pool.query('SELECT to_regclass($1) AS r', [`${schema}.atomicita_test`])).rows[0].r;
    assert.equal(existuje, null, 'chyba v jednom volání vrátila i předchozí úspěšný CREATE TABLE');

    // ── Skutečná migrace spuštěná dvakrát (nacistRouterSMocky znovu zavolá initTabulky) ──
    await pool.query(`
      CREATE TABLE zakaznici (id SERIAL PRIMARY KEY);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, nazev TEXT, cena NUMERIC, cena_pred_slevou INTEGER);
      CREATE TABLE sklad (id SERIAL PRIMARY KEY, produkt_id INTEGER, velikost TEXT, pocet_kusu INTEGER);
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY);
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT DEFAULT 'nova');
      CREATE TABLE objednavky_polozky (id SERIAL PRIMARY KEY);
      CREATE TABLE poukazove_karty (id SERIAL PRIMARY KEY);
      CREATE TABLE darkove_poukazy (id SERIAL PRIMARY KEY);
      CREATE TABLE poukazy_pouziti (id SERIAL PRIMARY KEY);
      CREATE TABLE nastaveni (klic TEXT PRIMARY KEY, hodnota JSONB);
    `);
    nacistRouterSMocky('../routes/prodejna.js', { '../db/pool': pool });
    nacistRouterSMocky('../routes/prodejna.js', { '../db/pool': pool });
    assert.equal(await vsePripraveno(20000), true);

    const sloupce = (await pool.query(
      "SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='prodejna_oprav_klice' ORDER BY column_name",
      [schema]
    )).rows.map(r => r.column_name);
    assert.deepEqual(sloupce.sort(), ['klic', 'otisk', 'prodej_id', 'vysledek', 'vytvoreno'].sort());
    const pocetTabulek = (await pool.query(
      "SELECT COUNT(*)::int n FROM information_schema.tables WHERE table_schema=$1 AND table_name='prodejna_oprav_klice'",
      [schema]
    )).rows[0].n;
    assert.equal(pocetTabulek, 1, 'opakovaná migrace tabulku nezdvojí ani nespadne');

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
