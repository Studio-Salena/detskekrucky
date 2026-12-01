// Zapnutí produkční evidence EET tlačítkem v adminu (POST /api/eet/zapnout) proti SKUTEČNÉMU
// PostgreSQL: před kliknutím se nic neeviduje (ani po restartu), kliknutí zapíše počátek jednou
// a navždy, potom se eviduje; vypnout ani posunout z aplikace nejde.
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL EET: zapnutí produkční evidence z adminu', { skip: preskocit, timeout: 120000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'eet_zap_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const tichyLog = { log() {}, warn() {}, error() {} };
  const udalosti = require('../lib/eetUdalosti');
  const eetFronta = require('../lib/eetFronta');
  // produkční konfigurace připravená k zapnutí v adminu (jako bez EET_PRODUKCE_OD na Renderu)
  const konfig = konfigTest({ prostredi: 'produkce', testovaci: false, produkceOd: null, zapnutiVAdminu: true, minDatTrzby: new Date('2026-11-01T00:00:00+01:00') });
  udalosti.nastavitKonfiguraci(konfig);
  try {
    await pool.query(`
      CREATE TABLE zakaznici (id SERIAL PRIMARY KEY, jmeno TEXT, email TEXT, telefon TEXT, ulice TEXT, mesto TEXT, psc TEXT);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, nazev TEXT, znacka TEXT, cena NUMERIC, na_eshopu BOOLEAN DEFAULT true, cena_pred_slevou INTEGER);
      CREATE TABLE sklad (id SERIAL PRIMARY KEY, produkt_id INTEGER REFERENCES produkty(id), velikost TEXT, pocet_kusu INTEGER, dostupnost TEXT DEFAULT 'skladem', UNIQUE (produkt_id, velikost));
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, zakaznik_id INTEGER REFERENCES zakaznici(id), stav TEXT DEFAULT 'nova',
        celkem NUMERIC, doprava TEXT, platba TEXT, poznamka TEXT, vytvoreno TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE objednavky_polozky (id SERIAL PRIMARY KEY, objednavka_id INTEGER REFERENCES objednavky(id), produkt_id INTEGER, velikost TEXT, pocet INTEGER, cena NUMERIC);
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY, produkt_id INTEGER, velikost TEXT, typ TEXT, pocet INTEGER, poznamka TEXT, datum TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE nastaveni (klic TEXT PRIMARY KEY, hodnota JSONB);
      INSERT INTO produkty (nazev, znacka, cena) VALUES ('Bota', 'Značka', 1000);
      INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '24', 100);
    `);
    const mocky = { '../db/pool': pool, './emaily': new Proxy({}, { get: () => async () => {} }) };
    const nacist = r => nacistRouterSMocky('../routes/' + r + '.js', mocky);
    const prodejna = nacist('prodejna'); assert.equal(await vsePripraveno(20000), true);
    nacist('poukazy'); nacist('promo'); nacist('poukazoveKarty'); assert.equal(await vsePripraveno(20000), true);
    nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);
    const eetRouter = nacist('eet');

    const zavolat = async (router, metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.6.6.' + Math.floor(Math.random() * 250), ...req }, res);
      return res;
    };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const prodat = klic => zavolat(prodejna, 'post', '/', { body: { potvrdit_duplicitu: true, klic, platba: 'hotovost', polozky: [{ produkt_id: 1, nazev: 'Bota', velikost: '24', pocet: 1, cena: 1000 }] } });
    const pocetUdalosti = async () => (await q('SELECT COUNT(*)::int n FROM eet_udalosti'))[0].n;
    const provoz = () => q(`SELECT zapnuto_od FROM eet_provoz WHERE prostredi = 'produkce'`);

    // ═══ 1) Start serveru: fronta běží, ale počátek se sám NEZAPÍŠE ═══
    const bezSite = async () => { throw new Error('test: bez sítě'); }; // produkční fronta v testu nikdy neodesílá
    const f = await eetFronta.spustitHlavni(pool, tichyLog);
    assert.ok(f, 'připravená konfigurace spustí frontu (kvůli ověření spojení)');
    f.transport = bezSite;
    assert.deepEqual(await provoz(), [], 'start serveru počátek evidence nezapíše');

    // ═══ 2) Před zapnutím: prodej se uloží, žádná událost; admin ukazuje „čeká na zapnutí“ ═══
    let res = await prodat('zap-pred-1');
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await pocetUdalosti(), 0, 'před zapnutím se neeviduje');
    assert.deepEqual(await provoz(), [], 'prodej počátek evidence nezapíše');
    res = await zavolat(eetRouter, 'get', '/stav');
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.ceka_na_zapnuti, true);
    assert.equal(res.body.konfigurace.zapnuto, false, 'zbytek adminu se chová jako vypnuté EET');
    assert.equal(res.body.konfigurace.eic, 'CZ00000019');
    assert.deepEqual(res.body.nepokryte, [], 'před zapnutím se nic nekontroluje ani nedoplňuje');

    // ═══ 3) Zapnutí jen s přesným potvrzením ═══
    for (const potvrzeni of [undefined, '', 'zapnout', 'ANO']) {
      res = await zavolat(eetRouter, 'post', '/zapnout', { body: { potvrzeni } });
      assert.equal(res.statusCode, 400, String(potvrzeni));
    }
    assert.deepEqual(await provoz(), []);
    // bez běžící fronty se nezapne (nic by se neodeslalo)
    eetFronta.nastavitHlavni(null);
    res = await zavolat(eetRouter, 'post', '/zapnout', { body: { potvrzeni: 'ZAPNOUT' } });
    assert.equal(res.statusCode, 409);
    assert.match(res.body.chyba, /Fronta/);
    eetFronta.nastavitHlavni(f);

    // transakce prodeje začatá PŘED kliknutím se neeviduje (stejně jako hlídá trigger)
    const souběh = await pool.connect();
    await souběh.query('BEGIN');
    await souběh.query('SELECT now()');
    await new Promise(r => setTimeout(r, 20));

    res = await zavolat(eetRouter, 'post', '/zapnout', { body: { potvrzeni: ' ZAPNOUT ' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.nove, true);
    const zapnutoOd = new Date(res.body.zapnuto_od);
    assert.equal((await provoz()).length, 1);

    assert.deepEqual(await udalosti.zaznamenat(souběh, { zdroj_typ: 'prodej', zdroj_id: 999, klic: 'soubeh' }), { hlavni: null, rozhodnuti: null });
    await souběh.query('ROLLBACK'); souběh.release();

    // ═══ 4) Po zapnutí se eviduje (produkční událost, čeká na odeslání) ═══
    res = await prodat('zap-po-1');
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const u = (await q('SELECT prostredi, stav, celk_trzba, vytvoreno FROM eet_udalosti'));
    assert.equal(u.length, 1);
    assert.equal(u[0].prostredi, 'produkce');
    assert.equal(Number(u[0].celk_trzba), 1000);
    assert.ok(new Date(u[0].vytvoreno) >= zapnutoOd);
    res = await zavolat(eetRouter, 'get', '/stav');
    assert.equal(res.body.ceka_na_zapnuti, false);
    assert.equal(res.body.konfigurace.zapnuto, true);
    assert.equal(new Date(res.body.konfigurace.produkce_od).getTime(), zapnutoOd.getTime());

    // ═══ 5) Druhé kliknutí nic nezmění; počátek nejde posunout ani smazat; restart ho zachová ═══
    res = await zavolat(eetRouter, 'post', '/zapnout', { body: { potvrzeni: 'ZAPNOUT' } });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.nove, false);
    assert.equal(new Date(res.body.zapnuto_od).getTime(), zapnutoOd.getTime());
    await assert.rejects(q(`UPDATE eet_provoz SET zapnuto_od = now() + interval '1 day' WHERE prostredi = 'produkce'`), /neměnný/);
    await assert.rejects(q(`DELETE FROM eet_provoz WHERE prostredi = 'produkce'`), /neměnný/);
    f.zastavit && await f.zastavit();
    const f2 = await eetFronta.spustitHlavni(pool, tichyLog);
    assert.ok(f2, 'restart po zapnutí: EET běží dál');
    f2.transport = bezSite;
    res = await prodat('zap-po-restartu-1');
    assert.equal(res.statusCode, 200);
    assert.equal(await pocetUdalosti(), 2, 'po restartu se eviduje dál (počátek je v databázi)');
    f2.zastavit && await f2.zastavit();

    // ═══ 6) Naplánovaná konfigurace (pevný EET_PRODUKCE_OD) tlačítko nepotřebuje a nepovolí ═══
    udalosti.nastavitKonfiguraci({ ...konfig, zapnutiVAdminu: false, produkceOd: zapnutoOd });
    eetFronta.nastavitHlavni({ stav: () => ({}), probudit() {} });
    res = await zavolat(eetRouter, 'post', '/zapnout', { body: { potvrzeni: 'ZAPNOUT' } });
    assert.equal(res.statusCode, 409);
    // vypnuté EET (bez konfigurace) tlačítko odmítne
    udalosti.nastavitKonfiguraci(null);
    res = await zavolat(eetRouter, 'post', '/zapnout', { body: { potvrzeni: 'ZAPNOUT' } });
    assert.equal(res.statusCode, 409);
    assert.match(res.body.chyba, /není na serveru připravené/);
  } finally {
    console.log = puvodniLog;
    eetFronta.nastavitHlavni(null);
    udalosti.nastavitKonfiguraci(null);
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
