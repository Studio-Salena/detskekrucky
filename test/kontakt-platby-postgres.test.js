// Etapa 1 rozlišení okolností platby pro EET: sloupec platby.kontakt_zdroj, výslovný `kontakt`
// ('osobni' / 'dalka') od klienta, odvozená hodnota pro staré klienty, historie beze změny.
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce). EET je vypnuté.
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const evidence = require('../lib/evidencePlateb');

test('urcitKontakt: výslovný údaj, odvozená hodnota, hotovost vždy', () => {
  assert.deepEqual(evidence.urcitKontakt({ zpusob: 'qr', odvozeno: true }), { kontaktni: true, kontakt_zdroj: 'odvozeno' });
  assert.deepEqual(evidence.urcitKontakt({ zpusob: 'prevod', kontakt: '', odvozeno: false }), { kontaktni: false, kontakt_zdroj: 'odvozeno' });
  assert.deepEqual(evidence.urcitKontakt({ zpusob: 'prevod', kontakt: 'osobni', odvozeno: false }), { kontaktni: true, kontakt_zdroj: 'zadano' });
  assert.deepEqual(evidence.urcitKontakt({ zpusob: 'qr', kontakt: 'dalka', odvozeno: true }), { kontaktni: false, kontakt_zdroj: 'zadano' });
  assert.throws(() => evidence.urcitKontakt({ zpusob: 'hotovost', kontakt: 'dalka', odvozeno: true }), e => e.status === 400);
  assert.throws(() => evidence.urcitKontakt({ zpusob: 'qr', kontakt: 'online', odvozeno: true }), e => e.status === 400);
});

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL kontext platby: migrace 2×, historie NULL, výslovný × odvozený, storno dědí, idempotence', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'kontakt_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const puvodniKlic = process.env.ZASILKOVNA_API_KLIC;
  delete process.env.ZASILKOVNA_API_KLIC;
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
    `);
    const mocky = { '../db/pool': pool, './emaily': new Proxy({}, { get: () => async () => {} }) };
    const prodejna = nacistRouterSMocky('../routes/prodejna.js', mocky); assert.equal(await vsePripraveno(20000), true);
    const poukazy = nacistRouterSMocky('../routes/poukazy.js', mocky); assert.equal(await vsePripraveno(20000), true);
    const objednavky = nacistRouterSMocky('../routes/objednavky.js', mocky); assert.equal(await vsePripraveno(20000), true);
    nacistRouterSMocky('../routes/promo.js', mocky); assert.equal(await vsePripraveno(20000), true);
    const ev = nacistRouterSMocky('../routes/evidencePlateb.js', mocky); assert.equal(await vsePripraveno(20000), true);
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    let ip = 0;
    const zavolat = async (router, metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.8.8.' + (++ip), ...req }, res);
      return res;
    };

    // Historie: platba z doby před sloupcem zůstane s NULL i po opakované migraci
    await q('ALTER TABLE platby DROP COLUMN kontakt_zdroj');
    await q("INSERT INTO platby (klic, typ, castka, zpusob, okolnosti, kontaktni, prijato_at, zdroj_typ) VALUES ('historie-1', 'prijem', 100, 'qr', 'prodejna', true, NOW(), 'volna')");
    for (let i = 0; i < 2; i++) await evidence.migrovat(pool);
    assert.equal((await q("SELECT kontakt_zdroj, kontaktni FROM platby WHERE klic = 'historie-1'"))[0].kontakt_zdroj, null);
    assert.equal((await q("SELECT COUNT(*)::int n FROM pg_constraint WHERE conname = 'platby_kontakt_zdroj_check' AND conrelid = 'platby'::regclass"))[0].n, 1);

    // Volná platba: starý klient (bez kontaktu) = dosavadní odvození, nový klient = výslovně
    const volna = async (klic, telo) => zavolat(ev, 'post', '/volna', { body: { klic, castka: 500, ...telo } });
    const radek = async klic => (await q('SELECT kontaktni, okolnosti, kontakt_zdroj FROM platby WHERE klic = $1', ['volna:' + klic]))[0];
    assert.equal((await volna('v-qr-stary', { zpusob: 'qr' })).statusCode, 200);
    assert.deepEqual(await radek('v-qr-stary'), { kontaktni: true, okolnosti: 'prodejna', kontakt_zdroj: 'odvozeno' });
    assert.equal((await volna('v-qr-dalka', { zpusob: 'qr', kontakt: 'dalka' })).statusCode, 200);
    assert.deepEqual(await radek('v-qr-dalka'), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'zadano' });
    assert.equal((await volna('v-prevod-osobni', { zpusob: 'prevod', kontakt: 'osobni' })).statusCode, 200);
    assert.deepEqual(await radek('v-prevod-osobni'), { kontaktni: true, okolnosti: 'prodejna', kontakt_zdroj: 'zadano' });
    assert.equal((await volna('v-prevod-stary', { zpusob: 'prevod' })).statusCode, 200);
    assert.deepEqual(await radek('v-prevod-stary'), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'odvozeno' });
    assert.equal((await volna('v-hot-dalka', { zpusob: 'hotovost', kontakt: 'dalka' })).statusCode, 400);
    assert.equal((await volna('v-spatne', { zpusob: 'qr', kontakt: 'x' })).statusCode, 400);
    assert.equal((await q("SELECT COUNT(*)::int n FROM platby WHERE klic IN ('volna:v-hot-dalka', 'volna:v-spatne')"))[0].n, 0);
    // Idempotence: stejný klíč se stejným tělem vrátí tutéž platbu, jiný kontakt = 409
    const a = await volna('v-qr-dalka', { zpusob: 'qr', kontakt: 'dalka' });
    assert.equal(a.statusCode, 200);
    assert.equal((await volna('v-qr-dalka', { zpusob: 'qr', kontakt: 'osobni' })).statusCode, 409);
    assert.equal((await q("SELECT COUNT(*)::int n FROM platby WHERE klic = 'volna:v-qr-dalka'"))[0].n, 1);

    // Storno dědí zdroj kontextu (historická NULL zůstává NULL)
    const storna = await evidence.stornovatPrijmy(pool, { zdroj_typ: 'volna', zdroj_id: null, klicPrefix: 'test-storno', poznamka: 'x' });
    assert.deepEqual(storna, []);
    const puvodni = (await q("SELECT * FROM platby WHERE klic IN ('historie-1', 'volna:v-qr-dalka') ORDER BY id"));
    for (const p of puvodni) {
      const s = await evidence.zapsatPlatbu(pool, { klic: 'storno:' + p.id, typ: 'storno_prijmu', castka: p.castka, zpusob: p.zpusob, okolnosti: p.okolnosti,
        kontaktni: p.kontaktni, kontakt_zdroj: p.kontakt_zdroj, zdroj_typ: p.zdroj_typ, zdroj_id: p.zdroj_id, opravuje_id: p.id });
      assert.equal(s.kontakt_zdroj, p.kontakt_zdroj);
    }

    // Osobní odběr: výslovný údaj přebije odvození, bez údaje platí staré chování
    const objednavka = async (platba = 'na_prodejne', doprava = 'osobni_odber') => (await q(
      "INSERT INTO objednavky (stav, celkem, doprava, platba) VALUES ('nova', 800, $1, $2) RETURNING id", [doprava, platba]))[0].id;
    const platbaObj = async (klic, telo, id) => zavolat(objednavky, 'post', '/:id/platby', { params: { id: String(id) }, body: { klic, ...telo } });
    const dosl = async klic => (await q('SELECT kontaktni, okolnosti, kontakt_zdroj FROM platby WHERE klic = $1', ['objednavka-platba:' + klic]))[0];
    let id = await objednavka();
    assert.equal((await platbaObj('o-qr-stary', { zpusob: 'qr' }, id)).statusCode, 200);
    assert.deepEqual(await dosl('o-qr-stary'), { kontaktni: true, okolnosti: 'osobni_odber', kontakt_zdroj: 'odvozeno' });
    id = await objednavka();
    assert.equal((await platbaObj('o-qr-dalka', { zpusob: 'qr', kontakt: 'dalka' }, id)).statusCode, 200);
    assert.deepEqual(await dosl('o-qr-dalka'), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'zadano' });
    id = await objednavka();
    assert.equal((await platbaObj('o-prevod-osobni', { zpusob: 'prevod', kontakt: 'osobni' }, id)).statusCode, 200);
    assert.deepEqual(await dosl('o-prevod-osobni'), { kontaktni: true, okolnosti: 'osobni_odber', kontakt_zdroj: 'zadano' });
    id = await objednavka();
    assert.equal((await platbaObj('o-prevod-stary', { zpusob: 'prevod' }, id)).statusCode, 200);
    assert.deepEqual(await dosl('o-prevod-stary'), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'odvozeno' });
    id = await objednavka('prevod', 'zasilkovna');
    assert.equal((await platbaObj('o-eshop-osobni', { zpusob: 'prevod', kontakt: 'osobni' }, id)).statusCode, 400);
    assert.equal((await platbaObj('o-eshop-stary', { zpusob: 'prevod' }, id)).statusCode, 200);
    assert.deepEqual(await dosl('o-eshop-stary'), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'odvozeno' });

    // Poukaz z e-shopu: QR z e-mailu na dálku (výslovně), online karta bez údaje = odvozeno
    const zadost = async (klic) => (await zavolat(poukazy, 'post', '/zadost', { body: { eshop_verze: 2, klic, hodnota: 500, kupujici_jmeno: 'Test', kupujici_email: 't@example.invalid' } })).body;
    const uhrada = async (zadostBody, klic, telo) => zavolat(poukazy, 'post', '/:id/platba', { params: { id: String(zadostBody.poukaz_id) }, body: { klic, ...telo } });
    let z = await zadost('zadost-kontakt-1');
    assert.equal((await uhrada(z, 'p-qr-dalka', { zpusob: 'qr', kontakt: 'dalka' })).statusCode, 200);
    assert.deepEqual((await q("SELECT kontaktni, okolnosti, kontakt_zdroj FROM platby WHERE klic = $1", ['poukaz:' + z.poukaz_id + ':platba']))[0], { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'zadano' });
    z = await zadost('zadost-kontakt-2');
    assert.equal((await uhrada(z, 'p-online-stary', { zpusob: 'karta_online' })).statusCode, 200);
    assert.deepEqual((await q("SELECT kontaktni, okolnosti, kontakt_zdroj FROM platby WHERE klic = $1", ['poukaz:' + z.poukaz_id + ':platba']))[0], { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'odvozeno' });
    z = await zadost('zadost-kontakt-3');
    assert.equal((await uhrada(z, 'p-qr-stary', { zpusob: 'qr' })).statusCode, 200);
    assert.deepEqual((await q("SELECT kontaktni, kontakt_zdroj FROM platby WHERE klic = $1", ['poukaz:' + z.poukaz_id + ':platba']))[0], { kontaktni: true, kontakt_zdroj: 'odvozeno' });
    // Pokladna: výchozí = osobní kontakt (odvozeno), výslovný údaj ho přebije, hotovost na dálku nejde
    await q("INSERT INTO produkty (nazev, znacka, cena) VALUES ('Bota', 'Z', 500)");
    await q("INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '24', 50)");
    const prodat = body => zavolat(prodejna, 'post', '/', { body: { potvrdit_duplicitu: true, polozky: [{ produkt_id: 1, nazev: 'Bota', velikost: '24', pocet: 1, cena: 500 }], ...body } });
    const prodejRadek = async klic => (await q('SELECT kontaktni, okolnosti, kontakt_zdroj FROM platby WHERE klic = $1', ['prodej:' + klic + ':prijem']))[0];
    { const r = await prodat({ klic: 'pos-karta-stary', platba: 'karta' }); assert.equal(r.statusCode, 200, JSON.stringify(r.body)); }
    assert.deepEqual(await prodejRadek('pos-karta-stary'), { kontaktni: true, okolnosti: 'prodejna', kontakt_zdroj: 'odvozeno' });
    assert.equal((await prodat({ klic: 'pos-qr-osobni', platba: 'qr', kontakt: 'osobni' })).statusCode, 200);
    assert.deepEqual(await prodejRadek('pos-qr-osobni'), { kontaktni: true, okolnosti: 'prodejna', kontakt_zdroj: 'zadano' });
    assert.equal((await prodat({ klic: 'pos-qr-dalka', platba: 'qr', kontakt: 'dalka' })).statusCode, 200);
    assert.deepEqual(await prodejRadek('pos-qr-dalka'), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'zadano' });
    { const r = await prodat({ klic: 'pos-hotovost-1', platba: 'hotovost' }); assert.equal(r.statusCode, 200, JSON.stringify(r.body)); }
    assert.deepEqual(await prodejRadek('pos-hotovost-1'), { kontaktni: true, okolnosti: 'prodejna', kontakt_zdroj: 'odvozeno' });
    const pred = (await q('SELECT COUNT(*)::int n FROM prodejna_prodeje'))[0].n;
    assert.equal((await prodat({ klic: 'pos-hot-dalka', platba: 'hotovost', kontakt: 'dalka' })).statusCode, 400);
    assert.equal((await prodat({ klic: 'pos-spatne', platba: 'karta', kontakt: 'x' })).statusCode, 400);
    assert.equal((await q('SELECT COUNT(*)::int n FROM prodejna_prodeje'))[0].n, pred);
    assert.equal((await prodat({ klic: 'pos-qr-dalka', platba: 'qr', kontakt: 'dalka' })).body.opakovane, true);
    assert.equal((await prodat({ klic: 'pos-qr-dalka', platba: 'qr', kontakt: 'osobni' })).statusCode, 409);

    // Vydání poukazu u pultu: výslovný kontakt přebije odvození z platby
    const vydat = async (klic, telo) => zavolat(poukazy, 'post', '/', { body: { klic, hodnota: 500, zakoupeno_kde: 'prodejna', ...telo } });
    const vydaniRadek = async () => (await q("SELECT kontaktni, okolnosti, kontakt_zdroj FROM platby WHERE klic LIKE 'poukaz:%:prijem' ORDER BY id DESC LIMIT 1"))[0];
    assert.equal((await vydat('vydani-poukazu-1', { platba: 'qr', kontakt: 'dalka' })).statusCode, 200);
    assert.deepEqual(await vydaniRadek(), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'zadano' });
    assert.equal((await vydat('vydani-poukazu-2', { platba: 'prevod' })).statusCode, 200);
    assert.deepEqual(await vydaniRadek(), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'odvozeno' });
    assert.equal((await vydat('vydani-poukazu-3', { platba: 'hotovost', kontakt: 'dalka' })).statusCode, 400);
    // Výměna: doplatek 200 Kč má vlastní okolnosti, hotovost na dálku nejde
    const vymena = async (klic, prodejKlic, telo) => {
      const prodej = (await q('SELECT id FROM prodejna_prodeje WHERE klic = $1', [prodejKlic]))[0];
      return zavolat(prodejna, 'post', '/vymeny', { body: { klic, prodej_id: prodej.id, vracene: [{ produkt_id: 1, nazev: 'Bota', velikost: '24', pocet: 1, cena: 500 }],
        nove: [{ produkt_id: 1, nazev: 'Bota', velikost: '24', pocet: 1, cena: 700 }], zapocet: 500, ...telo } });
    };
    const vymenaRadek = async prodejId => (await q('SELECT kontaktni, okolnosti, kontakt_zdroj, castka::int c FROM platby WHERE klic = $1', ['prodej:vymena-' + prodejId + ':prijem']))[0];
    let vy = await vymena('vymena-kontakt-1', 'pos-karta-stary', { platba: 'qr', kontakt: 'dalka' });
    assert.equal(vy.statusCode, 200, JSON.stringify(vy.body));
    assert.deepEqual(await vymenaRadek(vy.body.prodej.id), { kontaktni: false, okolnosti: 'eshop', kontakt_zdroj: 'zadano', c: 200 });
    vy = await vymena('vymena-kontakt-2', 'pos-qr-osobni', { platba: 'karta' });
    assert.deepEqual(await vymenaRadek(vy.body.prodej.id), { kontaktni: true, okolnosti: 'prodejna', kontakt_zdroj: 'odvozeno', c: 200 });
    vy = await vymena('vymena-kontakt-3', 'pos-hotovost-1', { platba: 'hotovost', kontakt: 'dalka' });
    assert.equal(vy.statusCode, 400);

    // Vratky dědí okolnosti z původní platby (ne ze způsobu vrácení); opakování nic nezdvojí
    const vratka = (klic, prodejKlic, telo) => q('SELECT id FROM prodejna_prodeje WHERE klic = $1', [prodejKlic]).then(r => zavolat(prodejna, 'post', '/vratky', { body: { klic, prodej_id: r[0].id,
      polozky: [{ produkt_id: 1, velikost: '24', pocet: 1 }], castka: 500, ...telo } }));
    const vratkaRadek = async id => (await q('SELECT kontaktni, okolnosti, vraci_id FROM platby WHERE klic = $1', ['vratka:' + id + ':vraceni']))[0];
    assert.equal((await prodat({ klic: 'pos-karta-vratka', platba: 'karta', kontakt: 'osobni' })).statusCode, 200);
    let vr = await vratka('vratka-kontakt-1', 'pos-karta-vratka', { zpusob_vraceni: 'prevod' });
    assert.equal(vr.statusCode, 200, JSON.stringify(vr.body));
    const vr1 = await vratkaRadek(vr.body.id);
    assert.equal(vr1.kontaktni, true); assert.equal(vr1.okolnosti, 'prodejna'); assert.ok(vr1.vraci_id);
    vr = await vratka('vratka-kontakt-2', 'pos-qr-dalka', { zpusob_vraceni: 'hotovost' });
    assert.equal((await vratkaRadek(vr.body.id)).kontaktni, false);
    const opak = await vratka('vratka-kontakt-1', 'pos-karta-vratka', { zpusob_vraceni: 'prevod' });
    assert.equal(opak.body.id, vr1 && (await q("SELECT zdroj_id FROM platby WHERE klic LIKE 'vratka:%:vraceni' AND vraci_id = $1", [vr1.vraci_id]))[0].zdroj_id);
    assert.equal((await q('SELECT COUNT(*)::int n FROM platby WHERE vraci_id = $1', [vr1.vraci_id]))[0].n, 1);
    // Platba objednávky přijatá na dálku a vrácená hotově zůstává na dálku
    const objDalka = (await q("SELECT zdroj_id FROM platby WHERE klic = 'objednavka-platba:o-qr-dalka'"))[0].zdroj_id;
    let ov = await zavolat(objednavky, 'post', '/:id/platby/vraceni', { params: { id: String(objDalka) }, body: { klic: 'obj-vraceni-kontakt', zpusob: 'hotovost', castka: 800 } });
    assert.equal(ov.statusCode, 200, JSON.stringify(ov.body));
    assert.equal((await q("SELECT kontaktni FROM platby WHERE klic = 'objednavka-vraceni:obj-vraceni-kontakt'"))[0].kontaktni, false);

    // Čerpání poukazu při osobním odběru: uplatnění na webu = bez osobního kontaktu, i při osobním odběru; událost nevzniká
    const pk = (await vydat('vydani-poukazu-4', { platba: 'hotovost' })).body;
    const objPk = await zavolat(objednavky, 'post', '/', { body: { jmeno: 'Jana Nováková', email: 'jana@example.invalid', telefon: '777 123 456', ulice: 'Hlavní 1', mesto: 'Hulín', psc: '768 24',
      doprava: 'osobni_odber', platba: 'na_prodejne', polozky: [{ produkt_id: 1, velikost: 24, pocet: 1 }], poukaz_kod: pk.kod } });
    assert.equal(objPk.statusCode, 200, JSON.stringify(objPk.body));
    const cerp = (await q("SELECT kontaktni, eet_pravidlo FROM kredit_pohyby WHERE typ = 'cerpani' AND zdroj_typ = 'objednavka' ORDER BY id DESC LIMIT 1"))[0];
    assert.deepEqual(cerp, { kontaktni: false, eet_pravidlo: 'neeviduje' });
    // EET zůstává vypnuté: žádná událost
    assert.equal((await q('SELECT COUNT(*)::int n FROM eet_udalosti'))[0].n, 0);
  } finally {
    console.log = puvodniLog;
    if (puvodniKlic !== undefined) process.env.ZASILKOVNA_API_KLIC = puvodniKlic;
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
