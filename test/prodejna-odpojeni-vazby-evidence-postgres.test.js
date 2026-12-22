// Regrese ke skutečnému produkčnímu omylu (#403/#7/#408): lzeVratitPenez u ÚČTENKY
// S EVIDENCÍ PLATEB (platby.typ='prijem', ne jen vratky.castka) počítala "už vráceno"
// z tabulky platby, kterou dřívější "dočasné vynulování vratky.castka" vůbec neovlivní
// - oprava TÉŽE vratky na jinou částku pak byla odmítnuta, protože se její vlastní
// starý záznam počítal jako cizí překážka. Předchozí testy (prodejna-odpojeni-vazby-
// postgres.test.js, prodejna-zruseni-zapoctu-postgres.test.js) vytvářely #403 syrovým
// INSERTem bez evidence (větev "bez evidence" čte vratky.castka přímo, tam vynulování
// fungovalo) - tahle mezera v pokrytí testu skutečnou chybu nenašla. Tenhle test založí
// #403 přes SKUTEČNÝ prodej (POST /), aby vznikla evidence, a ověří: oprava na SPRÁVNOU
// částku (692 Kč) teď projde, a genuinně nedostatečný strop (jiná skutečná vratka na
// #403) se pořád správně odmítne.
//
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL: odpojení vazby - limit účtenky S EVIDENCÍ plateb (ne jen vratky.castka)', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'odpevid_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 8 });
  const puvodniLog = console.log; console.log = () => {};
  try {
    await pool.query(`
      CREATE TABLE zakaznici (id SERIAL PRIMARY KEY, jmeno TEXT);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, nazev TEXT, cena NUMERIC, cena_pred_slevou INTEGER);
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT);
      CREATE TABLE objednavky_polozky (objednavka_id INTEGER, produkt_id INTEGER, velikost TEXT, pocet INTEGER);
      CREATE TABLE sklad (produkt_id INTEGER, velikost TEXT, pocet_kusu INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (produkt_id, velikost));
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY, produkt_id INTEGER, velikost TEXT, typ TEXT, pocet INTEGER, poznamka TEXT, vytvoreno TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE nastaveni (klic TEXT PRIMARY KEY, hodnota JSONB);
      INSERT INTO produkty (nazev, cena) VALUES ('Sněhule SNOWY B', 692), ('Jiná bota', 120);
      INSERT INTO sklad VALUES (1, '26', 1), (2, '26', 5);
    `);
    const router = nacistRouterSMocky('../routes/prodejna.js', { '../db/pool': pool });
    assert.equal(await vsePripraveno(20000), true);
    await require('../lib/evidencePlateb').migrovat(pool);

    const zavolat = async (metoda, cesta, body, params = {}) => { const res = vytvoritRes(); await najitHandler(router, metoda, cesta)({ body, params, query: {} }, res); return res; };
    const prodat = body => zavolat('post', '/', body);
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const evidence = require('../lib/evidencePlateb');

    // ── #403: SKUTEČNÝ prodej přes POST / (vzniká platby.typ='prijem' - evidovaná účtenka) ──
    let r = await prodat({ klic: 'test-p403-evidence', platba: 'hotovost', hotovost_prijato: 692, celkem: 692,
      polozky: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }] });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const p403 = r.body.id;
    assert.equal((await q("SELECT COUNT(*)::int AS n FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 AND typ='prijem'", [p403]))[0].n, 1, 'evidence prijmu musí existovat - jinak test neověří tu správnou větev');

    // ── výměna: vratka #7 (572 Kč) ↔ nová účtenka #408 (zápočet) ──
    r = await zavolat('post', '/vymeny', {
      prodej_id: p403, vracene: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 120 }], zapocet: 692, platba: 'hotovost'
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratka7Id = r.body.vratka.id, prodej408Id = r.body.prodej.id;
    assert.equal(Number(r.body.vratka.castka), 572);

    // ── první (chybná) oprava zápočtu - cena omylem 692 místo 120, vratka necháno 572 ──
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 692, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratka7Id) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.equal(Number(r.body.vratka.castka), 572);

    // ── druhá oprava (odpojit): #408 → 120 Kč hotově, vratka #7 → 692 Kč karta.
    //    PŘED opravou chyby v lzeVratitPenez by tohle spadlo na "nejvýš 120 Kč" (692 prijato
    //    - 572 vlastní vraceno z evidence, vynulování vratky.castka na to nemá vliv) ──
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 120, platba: 'hotovost', castka: 692, zpusob_vraceni: 'karta' }, { vratka_id: String(vratka7Id) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body), 'limit musí vyjmout vlastní dřívější vrácení téhle vratky z evidence, ne jen z vratky.castka');
    assert.deepEqual([Number(r.body.prodej.celkem), r.body.prodej.platba], [120, 'hotovost']);
    assert.deepEqual([Number(r.body.vratka.castka), r.body.vratka.zpusob_vraceni, r.body.vratka.vymena_prodej_id], [692, 'karta', null]);

    // evidence #403: prijem 692 beze změny (oprava se netýká #403, jen #408/vratky #7)
    assert.deepEqual(await q("SELECT typ, castka::int FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 ORDER BY id", [p403]), [{ typ: 'prijem', castka: 692 }]);
    // evidence vratky #7: storno 572 hotovost → storno 572 karta → nové vraceni 692 karta
    assert.deepEqual(await q("SELECT typ, castka::int, zpusob FROM platby WHERE zdroj_typ='vratka' AND zdroj_id=$1 ORDER BY id", [vratka7Id]),
      [{ typ: 'vraceni', castka: 572, zpusob: 'hotovost' }, { typ: 'storno_vraceni', castka: 572, zpusob: 'hotovost' },
       { typ: 'vraceni', castka: 572, zpusob: 'karta' }, { typ: 'storno_vraceni', castka: 572, zpusob: 'karta' },
       { typ: 'vraceni', castka: 692, zpusob: 'karta' }]);

    // ── Druhý případ ze stejné výchozí situace: GENUINNĚ nedostatečný strop (jiná SKUTEČNÁ
    //    vratka na #403, ne vlastní) se musí pořád odmítnout, ne jen "vlastní vynulování" projít vždy ──
    r = await prodat({ klic: 'test-p403b-evidence', potvrdit_duplicitu: true, platba: 'hotovost', hotovost_prijato: 692, celkem: 692,
      polozky: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }] });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const p403b = r.body.id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: p403b, vracene: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 120 }], zapocet: 692, platba: 'hotovost'
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratkaBId = r.body.vratka.id;
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 692, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaBId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    // nezávislá SKUTEČNÁ vratka 90 Kč hotově na #403b (jiný důvod, jiná vratka, s evidencí
    // jako by vznikla přes POST /vratky) - opravdu ubrala z limitu
    const vratkaJinaId = (await q(
      `INSERT INTO vratky (prodej_id, polozky, castka, duvod, zpusob_vraceni) VALUES ($1, '[]', 90, 'reklamace', 'hotovost') RETURNING id`,
      [p403b]))[0].id;
    await evidence.zapsatPlatbu(pool, { klic: 'jina-vratka-403b', typ: 'vraceni', castka: 90, zpusob: 'hotovost',
      okolnosti: 'prodejna', kontaktni: true, zdroj_typ: 'vratka', zdroj_id: vratkaJinaId });
    // teď smí jít vrátit penězi na #403b nejvýš 692-90=602 - požadovaných 692 musí selhat
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 120, platba: 'hotovost', castka: 692, zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaBId) });
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.match(r.body.chyba, /nejvýš 602 Kč/, r.body.chyba);
    // a 602 už projde
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 120, platba: 'hotovost', castka: 602, zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaBId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
