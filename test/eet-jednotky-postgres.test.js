// Dvě evidenční jednotky EET (docs/eet-dve-jednotky-navrh.md, upřesněno docs/eet-rozhodnuti.md
// bod 8–9, 2026-12-27): mapování podle SKUTEČNÉHO přijetí platby (kontaktní = u pultu =
// prodejna), ne podle původu dokladu (prodejna/objednávka/poukaz). Objednávka z e-shopu
// uhrazená na pokladně i poukaz koupený v e-shopu a aktivovaný u pultu musí dopadnout na
// jednotku PRODEJNY, přestože vznikly jako e-shop doklad – „samotný původ objednávky
// nerozhoduje“. SKUTEČNÁ VRATKA (vraceni, vraci_id) se řídí stejně - místem AKTUÁLNÍHO
// vrácení (Metodický pokyn EET 2.0 str. 50), NE zděděnou kontaktností původní platby -
// kontaktnost vratky nastavuje lib/routes/prodejna.js a routes/objednavky.js podle
// SKUTEČNÉHO způsobu vrácení (!naDalku), ne podle kontextVraceni().kontaktni (ten už se
// pro kontaktnost nepoužívá, jen pro popisný štítek okolnosti). Jen OPRAVA chybně zapsané
// operace (storno_prijmu/storno_vraceni/storno_cerpani, opravuje_id) dědí jednotku PŮVODNÍ
// události beze změny – metodicky zatím neověřeno, mimo rozsah téhle úpravy.
// Nekontaktní platby (převod) se dál vůbec neevidují – to se touto změnou nemění.
//
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest, falesnyFs } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL EET: dvě jednotky (prodejna/e-shop) podle skutečného přijetí platby', { skip: preskocit, timeout: 60000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'eetj_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const tichyLog = { log() {}, warn() {}, error() {} };
  const udalosti = require('../lib/eetUdalosti');
  const { Fronta } = require('../lib/eetFronta');
  // Jednotky VĚDOMĚ odlišné (jinak by test nic nedokázal): prodejna '11'/'POKL-1' (konfigTest
  // výchozí), e-shop jiná – ověřuje se, že se použije pokaždé, co má dopadnout na prodejnu.
  const konfig = konfigTest({ jednotkaEshop: { idProvoz: '712161', idPokl: 'ESHOP-1' } });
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
      INSERT INTO produkty (nazev, znacka, cena) VALUES ('Bota', 'Značka', 1000), ('Sandál', 'Značka', 500);
      INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '24', 200), (2, '25', 200);
    `);
    const mocky = { '../db/pool': pool, './emaily': new Proxy({}, { get: () => async () => {} }) };
    const nacist = r => nacistRouterSMocky('../routes/' + r + '.js', mocky);
    const prodejna = nacist('prodejna'); assert.equal(await vsePripraveno(20000), true);
    const poukazy = nacist('poukazy'); assert.equal(await vsePripraveno(20000), true);
    const objednavky = nacist('objednavky'); assert.equal(await vsePripraveno(20000), true);
    nacist('promo'); nacist('poukazoveKarty'); assert.equal(await vsePripraveno(20000), true);
    nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);

    const zavolat = async (router, metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.6.6.' + Math.floor(Math.random() * 250), ...req }, res);
      return res;
    };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const prodat = body => zavolat(prodejna, 'post', '/', { body: { potvrdit_duplicitu: true, ...body } });
    const polozka = (produkt, cena, pocet = 1) => ({ produkt_id: produkt, nazev: produkt === 1 ? 'Bota' : 'Sandál', velikost: produkt === 1 ? '24' : '25', pocet, cena });
    const vratit = p => ({ produkt_id: p, velikost: p === 1 ? '24' : '25', pocet: 1 });
    const jednotkaUdalosti = async (typ, id) => {
      const u = await udalosti.stavDokladu(pool, typ, id);
      const radky = await Promise.all(u.map(x => q('SELECT * FROM eet_udalosti WHERE id = $1', [x.id]).then(a => a[0])));
      return radky.map(r => [r.id_provoz, r.id_pokl, Number(r.celk_trzba)]);
    };

    // ── 1) Prodej v pokladně: kontaktní, musí dopadnout na jednotku PRODEJNY ──
    let res = await prodat({ klic: 'jedn-prodej-1', platba: 'hotovost', polozky: [polozka(1, 1000)] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('prodej', res.body.id), [['11', 'POKL-1', 1000]]);

    // ── 2) Objednávka z E-SHOPU, ale uhrazená AŽ NA POKLADNĚ (osobní odběr + na_prodejne):
    //      dopadá na PRODEJNU, přestože doklad je „objednavka“ – původ nerozhoduje ──
    const obj = (await q("INSERT INTO objednavky (stav, celkem, doprava, platba) VALUES ('nova', 1200, 'osobni_odber', 'na_prodejne') RETURNING id"))[0];
    res = await zavolat(objednavky, 'post', '/:id/platby', { params: { id: String(obj.id) }, body: { klic: 'jedn-obj-1', zpusob: 'hotovost', castka: 1200 } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('objednavka', obj.id), [['11', 'POKL-1', 1200]], 'e-shop uhrazeno na pokladně = jednotka prodejny, ne e-shopu');

    // ── 2b) stejná objednávka, ale zaplacená PŘEVODEM (na dálku): se dnes vůbec neeviduje –
    //       pravidlo evidovatelnosti se touto změnou nemění, tedy žádná jednotka e-shopu navíc ──
    const objPrevod = (await q("INSERT INTO objednavky (stav, celkem, doprava, platba) VALUES ('nova', 500, 'osobni_odber', 'na_prodejne') RETURNING id"))[0];
    res = await zavolat(objednavky, 'post', '/:id/platby', { params: { id: String(objPrevod.id) }, body: { klic: 'jedn-obj-prevod-1', zpusob: 'prevod', castka: 500 } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('objednavka', objPrevod.id), [], 'platba na dálku se dál vůbec neeviduje (ne nová jednotka e-shopu navíc)');

    // ── 3) Vratka prodeje z bodu 1, peníze vrácené HOTOVĚ (u pultu): jednotka PRODEJNY –
    //      podle AKTUÁLNÍHO způsobu vrácení, ne zděděná z prodeje (shodou okolností stejná,
    //      protože hotovost je taky kontaktní) ──
    res = await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'jedn-vratka-1', prodej_id: (await q('SELECT id FROM prodejna_prodeje ORDER BY id DESC LIMIT 1'))[0].id, castka: 1000, zpusob_vraceni: 'hotovost', polozky: [vratit(1)] } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('vratka', res.body.id), [['11', 'POKL-1', -1000]], 'vratka hotově = jednotka prodejny (aktuální místo vrácení)');

    // ── 3b) Druhý prodej (Sandál), peníze vrácené PŘEVODEM (na dálku): dobrovolná evidence
    //      (docs/eet-rozhodnuti.md oddíl 7, str. 25) platí dál, ale jednotka je E-SHOP, protože
    //      TOHLE vrácení proběhlo na dálku – kdyby se kontaktnost dědila z prodeje (jako dřív),
    //      vyšla by chybně PRODEJNA i tady ──
    res = await prodat({ klic: 'jedn-prodej-2', platba: 'hotovost', polozky: [polozka(2, 500)] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('prodej', res.body.id), [['11', 'POKL-1', 500]]);
    const prodej2Id = (await q('SELECT id FROM prodejna_prodeje ORDER BY id DESC LIMIT 1'))[0].id;
    res = await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'jedn-vratka-prevod-1', prodej_id: prodej2Id, castka: 500, zpusob_vraceni: 'prevod', polozky: [vratit(2)] } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('vratka', res.body.id), [['712161', 'ESHOP-1', -500]],
      'vratka převodem = jednotka e-shopu (aktuální místo vrácení), i když prodej byl kontaktní u pultu');

    // ── 4) Poukaz KOUPENÝ v e-shopu (čeká na platbu, zatím žádná událost), aktivovaný
    //      AŽ hotovostí u pultu: dopadá na PRODEJNU, přestože zakoupeno_kde='eshop' ──
    const ep = (await zavolat(poukazy, 'post', '/', { body: { klic: 'jedn-poukaz-1', hodnota: 500, zakoupeno_kde: 'eshop', admin_verze: 2 } })).body;
    assert.deepEqual(await jednotkaUdalosti('poukaz', ep.id), [], 'poukaz čekající na platbu zatím žádnou tržbu netvoří');
    res = await zavolat(poukazy, 'post', '/:id/platba', { params: { id: String(ep.id) }, body: { klic: 'jedn-poukaz-platba-1', zpusob: 'hotovost' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('poukaz', ep.id), [['11', 'POKL-1', 500]], 'poukaz z e-shopu aktivovaný u pultu = jednotka prodejny');

    // ── 5) Odstoupení od toho poukazu (vrácení peněz): záporná tržba, STEJNÁ jednotka ──
    res = await zavolat(poukazy, 'post', '/:id/vraceni', { params: { id: String(ep.id) }, body: { klic: 'jedn-poukaz-vr-1', zpusob: 'hotovost', odstoupeno_dne: require('../lib/poukazPlatnost').dnesVPraze(), prevzato_dne: require('../lib/poukazPlatnost').dnesVPraze() } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('poukaz', ep.id), [['11', 'POKL-1', 500], ['11', 'POKL-1', -500]], 'vrácení peněz za poukaz dědí stejnou jednotku jako jeho aktivace');

    // ── 6) Opakované odesílání (retry fronty po výpadku): jednotka se NEPŘEPOČÍTÁVÁ,
    //      zůstává stejná přes víc pokusů (NEMENNE + DB trigger, beze změny touto úpravou) ──
    const fs1 = falesnyFs({ scenare: ['timeout', 'ok'] });
    const fronta = new Fronta({ db: pool, konfig, transport: fs1.transport, log: tichyLog, zamekMs: 500 });
    const prodejUdalost = (await q("SELECT id FROM eet_udalosti WHERE zdroj_typ = 'prodej' ORDER BY id LIMIT 1"))[0];
    const pred = (await q('SELECT id_provoz, id_pokl FROM eet_udalosti WHERE id = $1', [prodejUdalost.id]))[0];
    await fronta.odeslatIhned([prodejUdalost.id], { cekatMs: 3000 });
    // po neúspěchu je další pokus naplánovaný do budoucna (prodleva) - v testu to nečekáme,
    // jen posuneme dalsi_pokus_at na teď, stejně jako by to udělal čas
    await q('UPDATE eet_udalosti SET dalsi_pokus_at = now() WHERE id = $1', [prodejUdalost.id]);
    await fronta.odeslatIhned([prodejUdalost.id], { cekatMs: 3000 }); // 2. pokus po timeoutu
    const po = (await q('SELECT id_provoz, id_pokl, stav FROM eet_udalosti WHERE id = $1', [prodejUdalost.id]))[0];
    assert.deepEqual([po.id_provoz, po.id_pokl], [pred.id_provoz, pred.id_pokl], 'jednotka se při opakovaném odeslání nepřepočítává');
    assert.equal(po.stav, 'potvrzeno');
    const pokusy = await q('SELECT COUNT(*)::int n FROM eet_pokusy WHERE udalost_id = $1', [prodejUdalost.id]);
    assert.equal(pokusy[0].n, 2, 'proběhly dva pokusy (timeout, pak ok)');

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

// SKUTEČNÁ vratka se řídí AKTUÁLNÍ konfigurací (místem, kde k vrácení došlo TEĎ), i když se
// konfigurace mezitím od prodeje změnila (Metodický pokyn EET 2.0 str. 50) - na rozdíl od
// OPRAVY chybně zapsané operace (storno_prijmu/storno_vraceni/storno_cerpani), která dál
// dědí jednotku PŮVODNÍ události beze změny (metodicky neověřeno, mimo rozsah téhle úpravy).
// Jednou uložená jednotka je pak neměnná i přes opakované odeslání frontou po výpadku.
test('PostgreSQL EET: skutečná vratka se řídí AKTUÁLNÍ konfigurací (místem vrácení), ne tou, kterou měl původní prodej', { skip: preskocit, timeout: 60000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'eetj2_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const udalosti = require('../lib/eetUdalosti');
  const konfigPuvodni = konfigTest();
  udalosti.nastavitKonfiguraci(konfigPuvodni);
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
      INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '24', 200);
    `);
    const mocky = { '../db/pool': pool, './emaily': new Proxy({}, { get: () => async () => {} }) };
    const nacist = r => nacistRouterSMocky('../routes/' + r + '.js', mocky);
    const prodejna = nacist('prodejna'); assert.equal(await vsePripraveno(20000), true);
    nacist('poukazy'); nacist('objednavky'); nacist('promo'); nacist('poukazoveKarty');
    nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);

    const zavolat = async (router, metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.6.7.' + Math.floor(Math.random() * 250), ...req }, res);
      return res;
    };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const polozka = (produkt, cena, pocet = 1) => ({ produkt_id: produkt, nazev: 'Bota', velikost: '24', pocet, cena });
    const jednotkaUdalosti = async (typ, id) => {
      const u = await udalosti.stavDokladu(pool, typ, id);
      const radky = await Promise.all(u.map(x => q('SELECT * FROM eet_udalosti WHERE id = $1', [x.id]).then(a => a[0])));
      return radky.map(r => [r.id_provoz, r.id_pokl, Number(r.celk_trzba)]);
    };

    // ── 1) Prodej v pokladně pod PŮVODNÍ konfigurací (jednotka prodejny '11'/'POKL-1') ──
    let res = await zavolat(prodejna, 'post', '/', { body: { klic: 'zmena-prodej-1', potvrdit_duplicitu: true, platba: 'hotovost', polozky: [polozka(1, 1000)] } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('prodej', res.body.id), [['11', 'POKL-1', 1000]]);
    const prodejId = (await q('SELECT id FROM prodejna_prodeje ORDER BY id DESC LIMIT 1'))[0].id;

    // ── 2) Konfigurace se MEZITÍM změní (jiná pokladna prodejny, jiná e-shop jednotka) –
    //      simuluje reálnou situaci, kdy se EET_ID_POKL apod. změní mezi prodejem a jeho opravou ──
    const konfigJiny = konfigTest({ jednotkaProdejna: { idProvoz: '99999999', idPokl: 'POKL-JINA' }, jednotkaEshop: { idProvoz: '712161', idPokl: 'ESHOP-JINY' } });
    udalosti.nastavitKonfiguraci(konfigJiny);

    // ── 3) Vratka TÉHOŽ prodeje pod ZMĚNĚNOU konfigurací hotově u pultu musí nést jednotku
    //      SOUČASNÉ konfigurace ('99999999'/'POKL-JINA'), NE tu, kterou měl původní prodej
    //      ('11'/'POKL-1') – vrácení probíhá teď, u téhle pokladny ──
    res = await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'zmena-vratka-1', prodej_id: prodejId, castka: 1000, zpusob_vraceni: 'hotovost', polozky: [{ produkt_id: 1, velikost: '24', pocet: 1 }] } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('vratka', res.body.id), [['99999999', 'POKL-JINA', -1000]],
      'vratka po změně konfigurace musí nést jednotku SOUČASNÉHO místa vrácení, ne tu, kterou měl původní prodej');

    // ── 4) Opakované odesílání frontou (výpadek, pak retry) – jednotka uložená v bodě 3
    //      ('99999999'/'POKL-JINA') zůstává NEMĚNNÁ přes víc pokusů, i přes fronta.odeslatIhned
    //      (NEMENNE + DB trigger), stejně jako u prodeje v jiném testu téhle sady ──
    const { Fronta } = require('../lib/eetFronta');
    const tichyLog = { log() {}, warn() {}, error() {} };
    const fs1 = falesnyFs({ scenare: ['timeout', 'ok'] });
    const fronta = new Fronta({ db: pool, konfig: konfigJiny, transport: fs1.transport, log: tichyLog, zamekMs: 500 });
    const vratkaUdalost = (await q("SELECT id FROM eet_udalosti WHERE zdroj_typ = 'vratka' ORDER BY id LIMIT 1"))[0];
    await fronta.odeslatIhned([vratkaUdalost.id], { cekatMs: 3000 });
    await q('UPDATE eet_udalosti SET dalsi_pokus_at = now() WHERE id = $1', [vratkaUdalost.id]);
    await fronta.odeslatIhned([vratkaUdalost.id], { cekatMs: 3000 }); // 2. pokus po timeoutu
    const po = (await q('SELECT id_provoz, id_pokl, stav FROM eet_udalosti WHERE id = $1', [vratkaUdalost.id]))[0];
    assert.deepEqual([po.id_provoz, po.id_pokl], ['99999999', 'POKL-JINA'], 'jednotka vratky se při retry nepřepočítává podle nejnovější konfigurace');
    assert.equal(po.stav, 'potvrzeno');

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(konfigPuvodni);
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('PostgreSQL EET: vratka prodeje bez PŮVODNÍ události (vznikl, když bylo EET vypnuté) se neeviduje, nespadne a nehledá jednotku k ničemu', { skip: preskocit, timeout: 60000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'eetj3_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const udalosti = require('../lib/eetUdalosti');
  const konfigPuvodni = konfigTest();
  udalosti.nastavitKonfiguraci(null); // EET vypnuté - jako historický prodej před zapnutím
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
      INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '24', 200);
    `);
    const mocky = { '../db/pool': pool, './emaily': new Proxy({}, { get: () => async () => {} }) };
    const nacist = r => nacistRouterSMocky('../routes/' + r + '.js', mocky);
    const prodejna = nacist('prodejna'); assert.equal(await vsePripraveno(20000), true);
    nacist('poukazy'); nacist('objednavky'); nacist('promo'); nacist('poukazoveKarty');
    nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);

    const zavolat = async (router, metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.6.8.' + Math.floor(Math.random() * 250), ...req }, res);
      return res;
    };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const polozka = (produkt, cena, pocet = 1) => ({ produkt_id: produkt, nazev: 'Bota', velikost: '24', pocet, cena });
    const jednotkaUdalosti = async (typ, id) => {
      const u = await udalosti.stavDokladu(pool, typ, id);
      const radky = await Promise.all(u.map(x => q('SELECT * FROM eet_udalosti WHERE id = $1', [x.id]).then(a => a[0])));
      return radky.map(r => [r.id_provoz, r.id_pokl, Number(r.celk_trzba)]);
    };

    // ── 1) Prodej u pultu, dokud bylo EET vypnuté – žádná eet_udalosti vůbec nevznikne ──
    let res = await zavolat(prodejna, 'post', '/', { body: { klic: 'bez-eet-prodej-1', potvrdit_duplicitu: true, platba: 'hotovost', polozky: [polozka(1, 1000)] } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const prodejId = (await q('SELECT id FROM prodejna_prodeje ORDER BY id DESC LIMIT 1'))[0].id;
    assert.equal((await q('SELECT COUNT(*) AS n FROM eet_udalosti'))[0].n, '0', 'bez konfigurace nesmí vzniknout žádná eet_udalosti');

    // ── 2) EET se teď zapne a zákaznice vrací zboží u pultu. Prodej nikdy neměl událost
    //      (evidovana() u lib/eetUdalosti.js vrátí false), takže vrácení peněz za NEevidovanou
    //      tržbu se - záměrně, podle existujícího pravidla "vrácení jen bylo-li evidováno" -
    //      také neeviduje: žádná událost, žádná chybná jednotka, žádný pád. urcitJednotku()
    //      se tu vůbec nevolá (eviduje zůstane false), takže jeho null-fallback u
    //      jednotkaPuvodniPlatby() na tenhle běžný případ ani nenarazí - jen ho chrání pro
    //      teoretickou nekonzistenci dat, ne pro historické prodeje bez EET ──
    udalosti.nastavitKonfiguraci(konfigPuvodni);
    res = await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'bez-eet-vratka-1', prodej_id: prodejId, castka: 1000, zpusob_vraceni: 'hotovost', polozky: [{ produkt_id: 1, velikost: '24', pocet: 1 }] } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await jednotkaUdalosti('vratka', res.body.id), [],
      'vrácení peněz za nikdy neevidovanou tržbu se nesmí evidovat ani omylem zařadit do nějaké jednotky');
    assert.equal((await q('SELECT COUNT(*) AS n FROM eet_udalosti'))[0].n, '0', 'ani teď nesmí vzniknout žádná eet_udalosti');

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(konfigPuvodni);
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
