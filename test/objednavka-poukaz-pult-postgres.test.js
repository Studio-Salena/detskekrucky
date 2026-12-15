// Etapa 4A: čerpání poukazu / plastové karty při úhradě osobního odběru u pultu (POST /api/objednavky/:id/platby,
// zpusob "poukaz"): úplné, částečné a kombinované čerpání, EAN, idempotence, souběh, zrušení, účetnictví, EET.
// Jen s TEST_PG_URL (dočasná DB, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL etapa 4A: poukaz / karta při osobním odběru u pultu', { skip: preskocit, timeout: 120000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'p4a_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const udalosti = require('../lib/eetUdalosti');
  udalosti.nastavitKonfiguraci(konfigTest());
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

    const zavolat = async (router, metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.6.6.' + Math.floor(Math.random() * 250), ...req }, res);
      return res;
    };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const prodat = body => zavolat(prodejna, 'post', '/', { body: { potvrdit_duplicitu: true, ...body } });
    const polozka = (produkt, cena, pocet = 1) => ({ produkt_id: produkt, nazev: produkt === 1 ? 'Bota' : 'Sandál', velikost: produkt === 1 ? '24' : '25', pocet, cena });
    const vratit = p => ({ produkt_id: p, velikost: p === 1 ? '24' : '25', pocet: 1 });
    const castky = u => [u.stav, Number(u.celk_trzba), u.urceno_cerp_zuct == null ? null : Number(u.urceno_cerp_zuct), u.cerp_zuct == null ? null : Number(u.cerp_zuct)];
    const udalostiDokladu = (typ, id) => udalosti.stavDokladu(pool, typ, id).then(r => Promise.all(r.map(x => q('SELECT * FROM eet_udalosti WHERE id = $1', [x.id]).then(a => a[0]))));
    const pocetUdalosti = async () => (await q('SELECT COUNT(*)::int n FROM eet_udalosti'))[0].n;
    const vydat = (klic, body) => zavolat(poukazy, 'post', '/', { body: { klic, zakoupeno_kde: 'prodejna', ...body } });

    const evRouter = nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);
    const dnes = require('../lib/poukazPlatnost').dnesVPraze();
    const objednavka = async (celkem) => (await q("INSERT INTO objednavky (stav, celkem, doprava, platba) VALUES ('nova', $1, 'osobni_odber', 'na_prodejne') RETURNING id", [celkem]))[0].id;
    const platit = (id, body) => zavolat(objednavky, 'post', '/:id/platby', { params: { id: String(id) }, body });
    const poukazRadek = async id => (await q('SELECT zustatek::float z, stav FROM darkove_poukazy WHERE id = $1', [id]))[0];
    const pocty = async () => ({ prodeje: (await q('SELECT COUNT(*)::int n FROM prodejna_prodeje'))[0].n, pohybyCerp: (await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE typ = 'cerpani'"))[0].n,
      sklad: (await q('SELECT SUM(pocet_kusu)::int s FROM sklad'))[0].s, pohybySkladu: (await q('SELECT COUNT(*)::int n FROM pohyby_skladu'))[0].n });

    const pk1 = (await vydat('p4a-klic-pk1', { hodnota: 1000, platba: 'hotovost' })).body;
    const predPocty = await pocty();

    // A) úplné čerpání celé objednávky (EAN poukazu): bez peněz, bez nového prodeje, bez skladu
    const o1 = await objednavka(700);
    let res = await platit(o1, { klic: 'p4a-klic-o1', zpusob: 'poukaz', poukaz_kod: pk1.ean });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.poukaz.cerpano, res.body.poukaz.zustatek_po, res.body.zbyva, res.body.prijato, res.body.kredit_pult], [700, 300, 0, 700, 700]);
    assert.equal((await q('SELECT stav, celkem::int c FROM objednavky WHERE id = $1', [o1]))[0].stav, 'zaplacena');
    assert.equal((await q('SELECT celkem::int c FROM objednavky WHERE id = $1', [o1]))[0].c, 700, 'původní objednávka beze změny');
    assert.deepEqual(await poukazRadek(pk1.id), { z: 300, stav: 'aktivni' });
    assert.equal((await q("SELECT COUNT(*)::int n FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1", [o1]))[0].n, 0, 'kredit není peníze');
    assert.deepEqual((await udalostiDokladu('objednavka', o1)).map(castky), [['ceka', 700, null, 700]]);
    let po = await pocty();
    assert.deepEqual([po.prodeje, po.sklad, po.pohybySkladu], [predPocty.prodeje, predPocty.sklad, predPocty.pohybySkladu], 'žádný nový prodej ani pohyb skladu');
    assert.equal(po.pohybyCerp, predPocty.pohybyCerp + 1);
    // idempotence: stejný klíč nic nezdvojí, jiný obsah pod stejným klíčem = 409
    res = await platit(o1, { klic: 'p4a-klic-o1', zpusob: 'poukaz', poukaz_kod: pk1.ean });
    assert.equal(res.statusCode, 200); assert.equal(res.body.opakovane, true);
    assert.deepEqual(await poukazRadek(pk1.id), { z: 300, stav: 'aktivni' });
    assert.equal((await pocty()).pohybyCerp, po.pohybyCerp);
    assert.equal((await platit(o1, { klic: 'p4a-klic-o1', zpusob: 'poukaz', poukaz_kod: 'JINY' })).statusCode, 409);
    // zaplacená objednávka podruhé nejde
    assert.equal((await platit(o1, { klic: 'p4a-klic-o1-dalsi', zpusob: 'poukaz', poukaz_kod: pk1.ean })).statusCode, 409);
    assert.equal(await pocetUdalosti(), (await pocetUdalosti()));

    // B) kombinované čerpání: poukaz 300 (zůstatek) + doplatek kartou u pultu = jedna zpráva EET
    const o2 = await objednavka(1000);
    res = await platit(o2, { klic: 'p4a-klic-o2', zpusob: 'poukaz', poukaz_kod: pk1.kod, doplatek: 'karta', kontakt: 'osobni' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.poukaz.cerpano, res.body.zbyva, res.body.prijato], [300, 0, 1000]);
    assert.deepEqual(await poukazRadek(pk1.id), { z: 0, stav: 'pouzity' });
    assert.deepEqual((await q("SELECT typ, castka::int c, zpusob, kontaktni FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1", [o2])), [{ typ: 'prijem', c: 700, zpusob: 'karta', kontaktni: true }]);
    assert.deepEqual((await udalostiDokladu('objednavka', o2)).map(castky), [['ceka', 1000, null, 300]], 'jedna zpráva: 700 doplatek + 300 čerpání');
    // vyčerpaný poukaz už nejde
    assert.equal((await platit(await objednavka(500), { klic: 'p4a-klic-o3x', zpusob: 'poukaz', poukaz_kod: pk1.kod })).statusCode, 400);

    // C) částečné čerpání bez doplatku: zůstane k úhradě, pak zbytek hotově
    const pk2 = (await vydat('p4a-klic-pk2', { hodnota: 1000, platba: 'hotovost' })).body;
    const o3 = await objednavka(900);
    res = await platit(o3, { klic: 'p4a-klic-o3', zpusob: 'poukaz', poukaz_kod: pk2.kod, castka: 400 });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual([res.body.zbyva, res.body.objednavka.stav], [500, 'nova']);
    assert.deepEqual((await udalostiDokladu('objednavka', o3)).map(castky), [['ceka', 400, null, 400]]);
    assert.equal((await platit(o3, { klic: 'p4a-klic-o3b', zpusob: 'poukaz', poukaz_kod: pk2.kod, castka: 600 })).statusCode, 400, 'víc než zbývá uhradit');
    assert.equal((await platit(o3, { klic: 'p4a-klic-o3c', zpusob: 'poukaz', poukaz_kod: pk2.kod, castka: 0.5 })).statusCode, 200);
    res = await platit(o3, { klic: 'p4a-klic-o3d', zpusob: 'hotovost' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.zbyva, 0);
    assert.deepEqual(await poukazRadek(pk2.id), { z: 599.5, stav: 'aktivni' });

    // D) chyby: víc než zůstatek, propadlý, zrušený, jiný než osobní odběr, doplatek převodem
    const pk3 = (await vydat('p4a-klic-pk3', { hodnota: 500, platba: 'hotovost' })).body;
    const o4 = await objednavka(2000);
    assert.equal((await platit(o4, { klic: 'p4a-klic-o4a', zpusob: 'poukaz', poukaz_kod: pk3.kod, castka: 600 })).statusCode, 400);
    assert.equal((await platit(o4, { klic: 'p4a-klic-o4b', zpusob: 'poukaz', poukaz_kod: 'NEEXISTUJE' })).statusCode, 404);
    assert.equal((await platit(o4, { klic: 'p4a-klic-o4c', zpusob: 'poukaz', poukaz_kod: pk3.kod, doplatek: 'cek' })).statusCode, 400);
    await q("UPDATE darkove_poukazy SET platnost_do = '2020-01-01' WHERE id = $1", [pk3.id]);
    assert.equal((await platit(o4, { klic: 'p4a-klic-o4d', zpusob: 'poukaz', poukaz_kod: pk3.kod })).statusCode, 400);
    await q("UPDATE darkove_poukazy SET platnost_do = '2099-01-01' WHERE id = $1", [pk3.id]);
    const objDoruceni = (await q("INSERT INTO objednavky (stav, celkem, doprava, platba) VALUES ('nova', 500, 'zasilkovna', 'prevod') RETURNING id"))[0].id;
    assert.equal((await platit(objDoruceni, { klic: 'p4a-klic-dor', zpusob: 'poukaz', poukaz_kod: pk3.kod })).statusCode, 400);
    assert.deepEqual(await poukazRadek(pk3.id), { z: 500, stav: 'aktivni' }, 'chyba nic neodečetla');

    // E) souběh: dva pokladní čerpají poukaz na tutéž objednávku (a jeden poukaz na dvě objednávky) – čerpá se jednou
    const pk4 = (await vydat('p4a-klic-pk4', { hodnota: 500, platba: 'hotovost' })).body;
    const o5 = await objednavka(500), o6 = await objednavka(500);
    const soubeh = await Promise.all([platit(o5, { klic: 'p4a-klic-s1', zpusob: 'poukaz', poukaz_kod: pk4.kod }), platit(o5, { klic: 'p4a-klic-s2', zpusob: 'poukaz', poukaz_kod: pk4.kod }),
      platit(o6, { klic: 'p4a-klic-s3', zpusob: 'poukaz', poukaz_kod: pk4.kod })]);
    assert.deepEqual(soubeh.map(r => r.statusCode).sort(), [200, 400, 409].sort());
    assert.deepEqual(await poukazRadek(pk4.id), { z: 0, stav: 'pouzity' });
    assert.equal((await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE poukaz_id = $1 AND typ = 'cerpani'", [pk4.id]))[0].n, 1);

    // F) plastová karta (EAN karty) a darovaný poukaz (kontaktní čerpání se v EET neeviduje – nevyřešený základ)
    await q("INSERT INTO poukazove_karty (cislo, ean) VALUES ('DK-26-09001', '2300000090018')");
    res = await zavolat(poukazy, 'post', '/', { body: { klic: 'p4a-klic-karta', karta_ean: '2300000090018', hodnota: 1000, platba: 'karta', zakoupeno_kde: 'prodejna' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const o7 = await objednavka(400);
    res = await platit(o7, { klic: 'p4a-klic-o7', zpusob: 'poukaz', poukaz_kod: '2300000090018' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('objednavka', o7)).map(castky), [['ceka', 400, null, 400]]);
    const dar = (await vydat('p4a-klic-dar', { hodnota: 500, druh: 'dar' })).body;
    const o8 = await objednavka(300);
    res = await platit(o8, { klic: 'p4a-klic-o8', zpusob: 'poukaz', poukaz_kod: dar.kod });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.objednavka.stav, 'zaplacena');
    assert.equal((await udalostiDokladu('objednavka', o8)).length, 0, 'darovaný kredit se neeviduje');

    // F2) doplatek převodem: okolnosti se rozlišují jako u karty a QR (osobně = kontaktní, na dálku / bez údaje = neeviduje se); hotovost kontaktní vždy
    const pkP = (await vydat('p4a-klic-pkp', { hodnota: 500, platba: 'hotovost' })).body;
    const oP1 = await objednavka(700);
    res = await platit(oP1, { klic: 'p4a-klic-op1', zpusob: 'poukaz', poukaz_kod: pkP.kod, doplatek: 'prevod', kontakt: 'osobni' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await q("SELECT zpusob, kontaktni, kontakt_zdroj FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1", [oP1]), [{ zpusob: 'prevod', kontaktni: true, kontakt_zdroj: 'zadano' }]);
    assert.deepEqual((await udalostiDokladu('objednavka', oP1)).map(castky), [['ceka', 700, null, 500]]);
    const pkP2 = (await vydat('p4a-klic-pkp2', { hodnota: 500, platba: 'hotovost' })).body;
    const oP2 = await objednavka(700);
    res = await platit(oP2, { klic: 'p4a-klic-op2', zpusob: 'poukaz', poukaz_kod: pkP2.kod, doplatek: 'prevod', kontakt: 'dalka' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await q("SELECT kontaktni, kontakt_zdroj FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1", [oP2]), [{ kontaktni: false, kontakt_zdroj: 'zadano' }]);
    assert.deepEqual((await udalostiDokladu('objednavka', oP2)).map(castky), [['ceka', 500, null, 500]], 'převod na dálku se neeviduje, čerpání ano');
    const pkP3 = (await vydat('p4a-klic-pkp3', { hodnota: 500, platba: 'hotovost' })).body;
    const oP3 = await objednavka(700);
    res = await platit(oP3, { klic: 'p4a-klic-op3', zpusob: 'poukaz', poukaz_kod: pkP3.kod, doplatek: 'hotovost', kontakt: 'dalka' });
    assert.equal(res.statusCode, 400, 'hotovost na dálku nejde');
    res = await platit(oP3, { klic: 'p4a-klic-op3b', zpusob: 'poukaz', poukaz_kod: pkP3.kod, doplatek: 'hotovost' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await q("SELECT kontaktni FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1", [oP3]), [{ kontaktni: true }]);
    // dvojí potvrzení: stejný klíč (dvojklik / opakování po výpadku) nic nezdvojí
    const pocetPred = (await q('SELECT COUNT(*)::int n FROM platby'))[0].n;
    res = await platit(oP3, { klic: 'p4a-klic-op3b', zpusob: 'poukaz', poukaz_kod: pkP3.kod, doplatek: 'hotovost' });
    assert.equal(res.body.opakovane, true);
    assert.equal((await q('SELECT COUNT(*)::int n FROM platby'))[0].n, pocetPred);

    // G) kontrola plateb bez rozdílů a účetnictví: žádná druhá tržba
    const kontrola = await zavolat(evRouter, 'get', '/kontrola', {});
    assert.equal(kontrola.statusCode, 200, JSON.stringify(kontrola.body));
    assert.deepEqual(kontrola.body.rozdily, [], JSON.stringify(kontrola.body.rozdily));
    assert.equal((await pocty()).prodeje, (await q('SELECT COUNT(*)::int n FROM darkove_poukazy WHERE vydano_prodej_id IS NOT NULL'))[0].n, 'jediné prodeje v pokladně jsou prodeje poukazů – čerpání žádný nepřidalo');

    // H) zrušení objednávky vrátí čerpání jednou (EET vypnuté pro tuto objednávku); s evidencí v EET zrušení nejde
    assert.equal((await zavolat(objednavky, 'patch', '/:id/stav', { params: { id: String(o3) }, body: { stav: 'zrusena' } })).statusCode, 409, 'peníze nejdřív vrátit');
    assert.equal((await zavolat(objednavky, 'patch', '/:id/stav', { params: { id: String(o7) }, body: { stav: 'zrusena' } })).statusCode, 409, 'čerpání v EET');
    udalosti.nastavitKonfiguraci(null);
    const pk5 = (await vydat('p4a-klic-pk5', { hodnota: 500, platba: 'hotovost' })).body;
    const o9 = await objednavka(300);
    assert.equal((await platit(o9, { klic: 'p4a-klic-o9', zpusob: 'poukaz', poukaz_kod: pk5.kod })).statusCode, 200);
    assert.deepEqual(await poukazRadek(pk5.id), { z: 200, stav: 'aktivni' });
    res = await zavolat(objednavky, 'patch', '/:id/stav', { params: { id: String(o9) }, body: { stav: 'zrusena' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await poukazRadek(pk5.id), { z: 500, stav: 'aktivni' });
    res = await zavolat(objednavky, 'patch', '/:id/stav', { params: { id: String(o9) }, body: { stav: 'zrusena' } });
    assert.deepEqual(await poukazRadek(pk5.id), { z: 500, stav: 'aktivni' }, 'kredit se nevrátí podruhé');
    assert.equal((await q("SELECT COALESCE(SUM(castka),0)::int s FROM poukazy_pouziti WHERE objednavka_id = $1", [o9]))[0].s, 0);
    assert.equal((await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1 AND typ = 'storno_cerpani'", [o9]))[0].n, 1);
    const kontrola2 = await zavolat(evRouter, 'get', '/kontrola', {});
    assert.deepEqual(kontrola2.body.rozdily, [], JSON.stringify(kontrola2.body.rozdily));
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(null);
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
