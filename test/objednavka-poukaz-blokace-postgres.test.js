// Etapa 4B – blokace a stropy vratek proti SKUTEČNÉMU API (žádný mock): smíšený kredit (800 zaplacený + 200 darovaný), opakované
// částečné vratky, společný strop peněz a kreditu vůči hodnotě zboží, nedokončená kreditní vratka po restartu.
// Jen s TEST_PG_URL (dočasná DB, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL 4B: blokace smíšeného kreditu, opakované vratky, restart (skutečné API)', { skip: preskocit, timeout: 120000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'p4bb_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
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

    const pridatPolozky = async (id, polozky) => { for (const [p, cena] of polozky) await q("INSERT INTO objednavky_polozky (objednavka_id, produkt_id, velikost, pocet, cena) VALUES ($1,$2,$3,1,$4)", [id, p, p === 1 ? '24' : '25', cena]); };
    const objSPolozkami = async (polozky) => { const id = await objednavka(polozky.reduce((a, [, c]) => a + c, 0)); await pridatPolozky(id, polozky); return id; };
    const vratka = (klic, objId, polozky, castka = 0, zpusob) => zavolat(prodejna, 'post', '/vratky', { body: { klic, objednavka_id: objId, polozky, castka, ...(zpusob ? { zpusob_vraceni: zpusob } : {}) } });
    const pripsat = (pk, klic, castka, vratkaId) => zavolat(poukazy, 'post', '/:id/pripsat', { params: { id: String(pk.id) }, body: { klic, castka, vratka_id: vratkaId } });
    const skladKusu = async p => (await q('SELECT pocet_kusu FROM sklad WHERE produkt_id = $1', [p]))[0].pocet_kusu;
    const pohybyPripsani = async pk => (await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE poukaz_id = $1 AND typ = 'pripsani'", [pk.id]))[0].n;

    const kredit = require('../lib/kreditVklady');
    const kreditInfo = async (vratkaId, router = poukazy) => (await zavolat(router, 'get', '/vratka/:vratkaId/kredit', { params: { vratkaId: String(vratkaId) } })).body.poukazy.map(p => [p.cerpano, p.vraceno, p.lze, p.lze_podporovano]);
    await q("INSERT INTO poukazove_karty (cislo, ean) VALUES ('DK-26-09101', '2300000091015')");
    const vklady = async id => (await q('SELECT puvod, castka::int c FROM kredit_vklady WHERE poukaz_id = $1 ORDER BY id', [id]));
    const stavKreditu = async id => JSON.stringify([await poukazRadek(id), await pohybyPripsani({ id }), await vklady(id)]);

    // 1) smíšený kredit: karta nabitá 800 Kč (zaplaceno) + 200 Kč darovaných na tomtéž poukazu
    let res = await zavolat(poukazy, 'post', '/', { body: { klic: 'p4bb-klic-karta', karta_ean: '2300000091015', hodnota: 800, platba: 'hotovost', zakoupeno_kde: 'prodejna' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const pk = res.body;
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      const p = (await c.query('SELECT * FROM darkove_poukazy WHERE id = $1', [pk.id])).rows[0];
      await kredit.nabit(c, { poukaz: p, castka: 200, puvod: 'darovany', klic: 'p4bb-dar-nabiti', zdroj_typ: 'poukaz' });
      await c.query('UPDATE darkove_poukazy SET zustatek = zustatek + 200, hodnota = hodnota + 200 WHERE id = $1', [pk.id]);
      await c.query('COMMIT');
    } finally { c.release(); }
    assert.deepEqual(await vklady(pk.id), [{ puvod: 'zaplaceny', c: 800 }, { puvod: 'darovany', c: 200 }]);
    const o1 = await objSPolozkami([[1, 1000], [2, 500]]);
    res = await platit(o1, { klic: 'p4bb-klic-o1', zpusob: 'poukaz', poukaz_kod: '2300000091015', doplatek: 'karta', kontakt: 'osobni' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await q("SELECT p.puvod, c.castka::int AS c FROM kredit_casti c JOIN kredit_vklady p ON p.id = c.vklad_id WHERE c.smer = 'odber' ORDER BY c.id"), [{ puvod: 'zaplaceny', c: 800 }, { puvod: 'darovany', c: 200 }]);
    const vA = (await vratka('p4bb-klic-va', o1, [vratit(1)], 0)).body;
    assert.deepEqual(await kreditInfo(vA.id), [[1000, 0, 1000, 0]], 'vratné 0: blokovaná darovaná část se vrací jako první');
    const priznak = async id => ((await zavolat(prodejna, 'get', '/vratky/vse')).body.find(x => x.id === id) || {}).kredit_stav;
    assert.equal((await priznak(vA.id)).stav, 'pravne_blokovano', 'darovaný/smíšený kredit: odlišený právní blok, ne „čeká na kredit“');
    const pred = { kredit: await stavKreditu(pk.id), eventy: await pocetUdalosti(), pripsani: (await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE typ = 'pripsani'"))[0].n, pouziti: (await q('SELECT COUNT(*)::int n FROM poukazy_pouziti'))[0].n };
    const beze = async () => assert.deepEqual({ kredit: await stavKreditu(pk.id), eventy: await pocetUdalosti(), pripsani: (await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE typ = 'pripsani'"))[0].n, pouziti: (await q('SELECT COUNT(*)::int n FROM poukazy_pouziti'))[0].n }, pred, 'žádný zápis');
    res = await pripsat(pk, 'p4bb-klic-pa', 1000, vA.id);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body)); await beze();

    // 2) opakované částečné vratky blokaci neobejdou (stejná i jiná vratka téže objednávky, jiné částky, nový klíč)
    const vB = (await vratka('p4bb-klic-vb', o1, [vratit(2)], 500, 'karta')).body;
    pred.eventy = await pocetUdalosti(); // vratka peněz sama tvoří událost EET (záporné celk) – základ pro porovnání je až po ní
    for (const [v, castka] of [[vA, 1], [vA, 200], [vA, 201], [vA, 800], [vA, 999], [vB, 1], [vB, 200], [vB, 800], [vB, 1000]]) {
      res = await pripsat(pk, `p4bb-klic-opak-${v.id}-${castka}`, castka, v.id);
      assert.equal(res.statusCode, v === vA ? 409 : 400, `vratka ${v.id}, ${castka} Kč: ${JSON.stringify(res.body)}`); // vB: hodnota zboží už vyčerpaná penězi (společný strop)
    }
    await beze();
    assert.deepEqual(await kreditInfo(vA.id), [[1000, 0, 1000, 0]]);
    assert.deepEqual(await kreditInfo(vB.id), [[1000, 0, 1000, 0]]);

    // 3) nedokončená kreditní vratka po restartu: vratka je dohledatelná, údaje se načtou znovu, dokončení je bezpečné a jednou
    const pkR = (await vydat('p4bb-klic-pkr', { hodnota: 1000, platba: 'hotovost' })).body;
    const oR = await objSPolozkami([[1, 1000]]);
    assert.equal((await platit(oR, { klic: 'p4bb-klic-or', zpusob: 'poukaz', poukaz_kod: pkR.kod })).statusCode, 200);
    const vR = (await vratka('p4bb-klic-vr', oR, [vratit(1)], 0)).body;
    assert.equal((await pripsat(pkR, 'p4bb-klic-pr1', 600, vR.id)).statusCode, 200, 'odpověď se „ztratila“ (prohlížeč zavřen)');
    // restart: nová připojení a nové instance rout (stav je jen v databázi)
    await pool.end();
    const pool2 = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 5 });
    const mocky2 = { '../db/pool': pool2, './emaily': new Proxy({}, { get: () => async () => {} }) };
    const prodejna2 = nacistRouterSMocky('../routes/prodejna.js', mocky2); const poukazy2 = nacistRouterSMocky('../routes/poukazy.js', mocky2);
    assert.equal(await vsePripraveno(20000), true);
    const seznam = (await zavolat(prodejna2, 'get', '/vratky/vse', {})).body;
    const nalezena = seznam.find(v => v.id === vR.id);
    assert.ok(nalezena && nalezena.objednavka_id === oR && Number(nalezena.castka) === 0, 'vratka objednávky je po restartu v seznamu vratek');
    assert.deepEqual(await kreditInfo(vR.id, poukazy2), [[1000, 600, 400, 400]], 'UI po restartu ukáže už vráceno 600 a vratné 400');
    // opakování stejné částky s novým klíčem (prohlížeč o klíč přišel) nic nezdvojí – nad strop
    res = await zavolat(poukazy2, 'post', '/:id/pripsat', { params: { id: String(pkR.id) }, body: { klic: 'p4bb-klic-pr2', castka: 600, vratka_id: vR.id } });
    assert.equal(res.statusCode, 400);
    res = await zavolat(poukazy2, 'post', '/:id/pripsat', { params: { id: String(pkR.id) }, body: { klic: 'p4bb-klic-pr3', castka: 400, vratka_id: vR.id } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await pool2.query('SELECT zustatek::float z FROM darkove_poukazy WHERE id = $1', [pkR.id])).rows[0], { z: 1000 });
    assert.deepEqual(await kreditInfo(vR.id, poukazy2), [[1000, 1000, 0, 0]]);
    await pool2.end();
    await new Promise(r => setTimeout(r, 50));
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(null);
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});

// 4) Společný strop peněz a kreditu vůči hodnotě vráceného zboží po slevách (lib/vratkyStrop.js): peníze + kredit k vratce nejvýš hodnota
// vrácených položek, kumulativně přes vratky objednávky (množství hlídá overitVracenePolozky), v obou pořadích, při souběhu i opakování.
test('PostgreSQL 4B: společný strop peněžních a kreditních vratek vůči hodnotě zboží', { skip: preskocit, timeout: 120000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'p4bs_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const udalosti = require('../lib/eetUdalosti');
  udalosti.nastavitKonfiguraci(require('../test-helpers/eetFs').konfigTest());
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
    nacist('promo'); nacist('poukazoveKarty'); nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);
    const zavolat = async (router, metoda, cesta, req = {}) => { const res = vytvoritRes(); await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.7.7.' + Math.floor(Math.random() * 250), ...req }, res); return res; };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const vydat = (klic, body) => zavolat(poukazy, 'post', '/', { body: { klic, zakoupeno_kde: 'prodejna', ...body } });
    const polozky = async (id, pol) => { for (const [p, cena, pocet = 1] of pol) await q('INSERT INTO objednavky_polozky (objednavka_id, produkt_id, velikost, pocet, cena) VALUES ($1,$2,$3,$4,$5)', [id, p, p === 1 ? '24' : '25', pocet, cena]); };
    const vratit = (p, pocet = 1) => ({ produkt_id: p, velikost: p === 1 ? '24' : '25', pocet });
    const objednavka = async (pol, promoSleva = 0) => {
      const zbozi = pol.reduce((a, [, c, n = 1]) => a + c * n, 0);
      const id = (await q("INSERT INTO objednavky (stav, celkem, doprava, platba) VALUES ('nova', $1, 'osobni_odber', 'na_prodejne') RETURNING id", [zbozi - promoSleva]))[0].id;
      if (promoSleva) await q('UPDATE objednavky SET promo_sleva = $2 WHERE id = $1', [id, promoSleva]);
      await polozky(id, pol); return id;
    };
    const platit = (id, body) => zavolat(objednavky, 'post', '/:id/platby', { params: { id: String(id) }, body });
    const vratka = (klic, objId, pol, castka = 0, zpusob) => zavolat(prodejna, 'post', '/vratky', { body: { klic, objednavka_id: objId, polozky: pol, castka, ...(zpusob ? { zpusob_vraceni: zpusob } : {}) } });
    const pripsat = (pk, klic, castka, vratkaId) => zavolat(poukazy, 'post', '/:id/pripsat', { params: { id: String(pk.id) }, body: { klic, castka, vratka_id: vratkaId } });
    const info = async vratkaId => (await zavolat(poukazy, 'get', '/vratka/:vratkaId/kredit', { params: { vratkaId: String(vratkaId) } })).body;
    const sklad = async p => (await q('SELECT pocet_kusu FROM sklad WHERE produkt_id = $1', [p]))[0].pocet_kusu;
    const udalosti1 = async () => (await q('SELECT COUNT(*)::int n FROM eet_udalosti'))[0].n;
    const kreditCelkem = async pk => Number((await q('SELECT zustatek FROM darkove_poukazy WHERE id = $1', [pk.id]))[0].zustatek);
    const kreditovaObjednavka = async (pol, hodnotaPoukazu, doplatek, promo) => {
      const pk = (await vydat('p4bs-klic-pk-' + Math.random().toString(36).slice(2), { hodnota: hodnotaPoukazu, platba: 'hotovost' })).body;
      const o = await objednavka(pol, promo);
      const res = await platit(o, { klic: 'p4bs-klic-o-' + o, zpusob: 'poukaz', poukaz_kod: pk.kod, ...(doplatek ? { doplatek: 'karta', kontakt: 'osobni' } : {}) });
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
      return { pk, o };
    };

    // 1) původní chyba: Sandál za 500 Kč: peníze 500 Kč kartou + kredit nesmí překročit hodnotu zboží
    let { pk, o } = await kreditovaObjednavka([[1, 1000], [2, 500]], 1000, true);
    const sklad0 = await sklad(2), udalosti0 = await udalosti1();
    let res = await vratka('p4bs-klic-v1', o, [vratit(2)], 500, 'karta');
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const v1 = res.body;
    assert.equal(await sklad(2), sklad0 + 1);
    let st = await info(v1.id);
    assert.deepEqual([st.vratka.hodnota_zbozi, st.vratka.vraceno_penize, st.vratka.vraceno_kredit, st.vratka.zbyva_vratit], [500, 500, 0, 0], 'GET: zbývá vratné 0');
    for (const castka of [1, 500, 1000]) {
      res = await pripsat(pk, `p4bs-klic-p1-${castka}`, castka, v1.id);
      assert.equal(res.statusCode, 400, `${castka} Kč: ${JSON.stringify(res.body)}`);
    }
    assert.equal(await kreditCelkem(pk), 0, 'kredit se nezměnil');
    // peníze nad hodnotu zboží při vzniku vratky: odmítnuto před zápisem (sklad, vratky, EET beze změny)
    const vratekPred = (await q('SELECT COUNT(*)::int n FROM vratky'))[0].n, skladPred = await sklad(1), eventyPred = await udalosti1();
    res = await vratka('p4bs-klic-v1x', o, [vratit(1)], 1100, 'karta');
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.equal((await q('SELECT COUNT(*)::int n FROM vratky'))[0].n, vratekPred); assert.equal(await sklad(1), skladPred); assert.equal(await udalosti1(), eventyPred);

    // 2) obě pořadí více vratek jedné objednávky: kredit první (Bota 1 000), pak peníze (Sandál 500) – a obráceně na jiné objednávce
    ({ pk, o } = await kreditovaObjednavka([[1, 1000], [2, 500]], 1000, true));
    const vA = (await vratka('p4bs-klic-vA', o, [vratit(1)], 0)).body;
    assert.equal((await pripsat(pk, 'p4bs-klic-pA1', 1001, vA.id)).statusCode, 400);
    assert.equal((await pripsat(pk, 'p4bs-klic-pA2', 1000, vA.id)).statusCode, 200);
    assert.equal((await pripsat(pk, 'p4bs-klic-pA3', 1, vA.id)).statusCode, 400, 'hodnota Bot vyčerpána');
    assert.equal((await vratka('p4bs-klic-vB', o, [vratit(2)], 600, 'karta')).statusCode, 400, 'Sandál má hodnotu 500');
    assert.equal((await vratka('p4bs-klic-vB2', o, [vratit(2)], 500, 'karta')).statusCode, 200);
    assert.equal((await vratka('p4bs-klic-vB3', o, [vratit(2)], 0)).statusCode, 400, 'zboží už je vráceno (množství)');
    const { pk: pk2, o: o2 } = await kreditovaObjednavka([[1, 1000], [2, 500]], 1000, true);
    const vC = (await vratka('p4bs-klic-vC', o2, [vratit(2)], 500, 'karta')).body;    // peníze první
    const vD = (await vratka('p4bs-klic-vD', o2, [vratit(1)], 0)).body;               // pak kredit Botasu
    assert.equal((await pripsat(pk2, 'p4bs-klic-pD', 1000, vD.id)).statusCode, 200);
    assert.equal((await pripsat(pk2, 'p4bs-klic-pC', 1, vC.id)).statusCode, 400);
    assert.equal(await kreditCelkem(pk2), 1000);

    // 3) sleva akce se promítne: Bota 1000 + Sandál 500, sleva 150 Kč → zboží po slevě 1350, Bota 900
    ({ pk, o } = await kreditovaObjednavka([[1, 1000], [2, 500]], 1000, true, 150));
    const vS = (await vratka('p4bs-klic-vS', o, [vratit(1)], 0)).body;
    assert.equal((await info(vS.id)).vratka.hodnota_zbozi, 900);
    assert.equal((await pripsat(pk, 'p4bs-klic-pS1', 901, vS.id)).statusCode, 400);
    assert.equal((await pripsat(pk, 'p4bs-klic-pS2', 900, vS.id)).statusCode, 200);
    assert.equal((await info(vS.id)).vratka.zbyva_vratit, 0);

    // 4) množství položek: 2 kusy téhož zboží, vratky po jednom kuse – kumulativně nejvýš 2 × cena
    ({ pk, o } = await kreditovaObjednavka([[1, 600, 2]], 1500, false)); // 1200 Kč kreditem
    const vK1 = (await vratka('p4bs-klic-vK1', o, [vratit(1, 1)], 0)).body;
    assert.equal((await pripsat(pk, 'p4bs-klic-pK1', 601, vK1.id)).statusCode, 400, 'jeden kus = 600');
    assert.equal((await pripsat(pk, 'p4bs-klic-pK2', 600, vK1.id)).statusCode, 200);
    assert.equal((await vratka('p4bs-klic-vK2', o, [vratit(1, 2)], 0)).statusCode, 400, 'zbývá jen 1 kus');
    const vK3 = (await vratka('p4bs-klic-vK3', o, [vratit(1, 1)], 0)).body;
    assert.equal((await pripsat(pk, 'p4bs-klic-pK3', 600, vK3.id)).statusCode, 200);
    assert.equal(await kreditCelkem(pk), 1500 - 1200 + 1200);

    // 5) souběh a opakování: dvě souběžná připsání 300 + 300 k vratce za 500 Kč (kreditový strop poukazu by obě pustil)
    ({ pk, o } = await kreditovaObjednavka([[1, 1000], [2, 500]], 1500, false));
    const vP = (await vratka('p4bs-klic-vP', o, [vratit(2)], 0)).body;
    const soubeh = await Promise.all([pripsat(pk, 'p4bs-klic-s1', 300, vP.id), pripsat(pk, 'p4bs-klic-s2', 300, vP.id)]);
    assert.deepEqual(soubeh.map(r => r.statusCode).sort(), [200, 400]);
    assert.equal((await info(vP.id)).vratka.zbyva_vratit, 200);
    const klicOk = soubeh[0].statusCode === 200 ? 'p4bs-klic-s1' : 'p4bs-klic-s2';
    assert.equal((await pripsat(pk, klicOk, 300, vP.id)).body.opakovane, true, 'opakování téhož klíče nic nezdvojí');
    assert.equal((await q("SELECT COUNT(*)::int n FROM kredit_pohyby WHERE poukaz_id = $1 AND typ = 'pripsani'", [pk.id]))[0].n, 1);

    // 6) nedokončená vratka: GET ukazuje skutečně zbývající částku, dokončení po částech do hodnoty zboží
    assert.equal((await pripsat(pk, 'p4bs-klic-n1', 200, vP.id)).statusCode, 200);
    assert.equal((await pripsat(pk, 'p4bs-klic-n2', 1, vP.id)).statusCode, 400);
    st = await info(vP.id);
    assert.deepEqual([st.vratka.vraceno_kredit, st.vratka.zbyva_vratit, st.poukazy[0].vraceno], [500, 0, 500]);

    // 7) účetnictví: vratky.castka jen peníze; Kontrola plateb bez rozdílů; EET: kreditní vratka = záporné celk i cerp
    assert.equal(Number((await q('SELECT COALESCE(SUM(castka),0) s FROM vratky'))[0].s), 1500, 'jen peníze: 500 (v1) + 500 (vB2) + 500 (vC)');
    const ev = nacist('evidencePlateb');
    const kontrola = await zavolat(ev, 'get', '/kontrola', {});
    assert.deepEqual(kontrola.body.rozdily, [], JSON.stringify(kontrola.body.rozdily));
    const eventy = await q("SELECT celk_trzba::float c, cerp_zuct::float z FROM eet_udalosti u JOIN eet_udalosti_radky r ON r.udalost_id = u.id JOIN kredit_pohyby k ON k.id = r.kredit_pohyb_id AND k.zdroj_typ = 'vratka' AND k.zdroj_id = $1 ORDER BY u.id", [vP.id]);
    assert.deepEqual(eventy, [{ c: -300, z: -300 }, { c: -200, z: -200 }]);

    // 8) dopravné: oprávněné vrácení dopravy je mimo hodnotu zboží, nejde vrátit dvakrát, kredit zůstává do hodnoty zboží
    {
      const pkD = (await vydat('p4bs-klic-pkD', { hodnota: 1500, platba: 'hotovost' })).body;
      const oD = await objednavka([[1, 1000], [2, 500]]);
      await q('UPDATE objednavky SET celkem = 1579, doprava_cena = 79 WHERE id = $1', [oD]);
      const rp = await platit(oD, { klic: 'p4bs-klic-oD', zpusob: 'poukaz', poukaz_kod: pkD.kod, doplatek: 'karta', kontakt: 'osobni' });
      assert.equal(rp.statusCode, 200, JSON.stringify(rp.body));
      const vr = (klic, pol, castka, dopravne, zpusob = 'karta') => zavolat(prodejna, 'post', '/vratky', { body: { klic, objednavka_id: oD, polozky: pol, castka, dopravne, zpusob_vraceni: zpusob } });
      const pocetVratek = async () => (await q('SELECT COUNT(*)::int n FROM vratky WHERE objednavka_id = $1', [oD]))[0].n;
      // neplatné: dopravné víc než částka, záporné, nad zaplacenou dopravu
      for (const [d, c] of [[80, 79], [-1, 79], [100, 100]]) { assert.equal((await vr('p4bs-klic-dx' + d, [vratit(2)], c, d)).statusCode, 400, 'dopravné ' + d); }
      assert.equal(await pocetVratek(), 0);
      const d1 = await vr('p4bs-klic-d1', [vratit(2)], 79, 79);
      assert.equal(d1.statusCode, 200, JSON.stringify(d1.body));
      assert.equal(Number((await q('SELECT dopravne FROM vratky WHERE id = $1', [d1.body.id]))[0].dopravne), 79);
      assert.equal((await vr('p4bs-klic-d1', [vratit(2)], 79, 79)).body.opakovane, true, 'opakování téhož klíče');
      assert.equal(await pocetVratek(), 1);
      // dopravné podruhé (jiná vratka téže objednávky) = zamítnuto, nic se nezapsalo
      const sk = await sklad(1), ev0 = await udalosti1();
      assert.equal((await vr('p4bs-klic-d2', [vratit(1)], 79, 79)).statusCode, 400);
      assert.equal(await pocetVratek(), 1); assert.equal(await sklad(1), sk); assert.equal(await udalosti1(), ev0);
      // kredit k vratce se dopravným nezkrátí: Sandál 500 → 500 Kč kreditem, víc ne
      let st = await info(d1.body.id);
      assert.deepEqual([st.vratka.hodnota_zbozi, st.vratka.vraceno_penize, st.vratka.zbyva_vratit], [500, 0, 500]);
      assert.equal((await pripsat(pkD, 'p4bs-klic-dk1', 501, d1.body.id)).statusCode, 400);
      assert.equal((await pripsat(pkD, 'p4bs-klic-dk2', 500, d1.body.id)).statusCode, 200);
      // Bota: peníze 0, kredit až 1000
      const d3 = (await vratka('p4bs-klic-d3', oD, [vratit(1)], 0)).body;
      assert.equal((await pripsat(pkD, 'p4bs-klic-dk3', 1000, d3.id)).statusCode, 200);
      assert.equal((await pripsat(pkD, 'p4bs-klic-dk4', 1, d3.id)).statusCode, 400);
      // zboží penězi nad hodnotu zboží u kreditní objednávky dál nejde (strop zachován)
      const pkE = (await kreditovaObjednavka([[2, 500]], 500, false)).o;
      assert.equal((await vratka('p4bs-klic-dE', pkE, [vratit(2)], 100, 'karta')).statusCode, 400);
      // 9) trvalý příznak „čeká na vrácení kreditu“: viditelný v seznamu vratek do dokončení
      const prizn = async id => ((await zavolat(prodejna, 'get', '/vratky/vse')).body.find(x => x.id === id) || {}).kredit_stav;
      const pkF = (await vydat('p4bs-klic-pkF', { hodnota: 1000, platba: 'hotovost' })).body;
      const oF = await objednavka([[1, 250, 4]]);
      await q('UPDATE objednavky SET celkem = 1150, doprava_cena = 150 WHERE id = $1', [oF]);
      assert.equal((await platit(oF, { klic: 'p4bs-klic-oF', zpusob: 'poukaz', poukaz_kod: pkF.kod, doplatek: 'karta', kontakt: 'osobni' })).statusCode, 200);
      const vrF = (klic, castka, dopravne) => zavolat(prodejna, 'post', '/vratky', { body: { klic, objednavka_id: oF, polozky: [vratit(1)], castka, dopravne, zpusob_vraceni: 'karta' } });
      const f1 = (await vrF('p4bs-klic-f1', 50, 50)).body;
      const pz = await prizn(f1.id);
      assert.deepEqual([pz.stav, pz.zbyva_vratit], ['ceka_na_kredit', 250], 'dopravné se do hodnoty zboží nepočítá');
      // opakované částečné vratky dopravného do součtu zaplacené dopravy 150
      assert.equal((await vrF('p4bs-klic-f2', 50, 50)).statusCode, 200);
      assert.equal((await vrF('p4bs-klic-f3', 50, 50)).statusCode, 200);
      assert.equal((await vrF('p4bs-klic-f4', 1, 1)).statusCode, 400, 'dopravné nad zaplacenou dopravu');
      assert.equal(Number((await q('SELECT SUM(dopravne) s FROM vratky WHERE objednavka_id = $1', [oF]))[0].s), 150);
      // dokončení kreditem odstraní příznak
      assert.equal((await pripsat(pkF, 'p4bs-klic-fp', 250, f1.id)).statusCode, 200);
      assert.equal(await prizn(f1.id), null);
      assert.equal((await prizn((await q('SELECT id FROM vratky WHERE objednavka_id = $1 ORDER BY id DESC LIMIT 1', [oF]))[0].id)).stav, 'ceka_na_kredit');
      // souběh dopravného (dvakrát 100 z 150 u druhé objednávky) a duplicitní odeslání téhož klíče
      const oG = await objednavka([[1, 250, 4]]);
      await q('UPDATE objednavky SET celkem = 1150, doprava_cena = 150 WHERE id = $1', [oG]);
      assert.equal((await platit(oG, { klic: 'p4bs-klic-oG', zpusob: 'poukaz', poukaz_kod: (await vydat('p4bs-klic-pkG', { hodnota: 1000, platba: 'hotovost' })).body.kod, doplatek: 'karta', kontakt: 'osobni' })).statusCode, 200);
      const vrG = (klic, d) => zavolat(prodejna, 'post', '/vratky', { body: { klic, objednavka_id: oG, polozky: [vratit(1)], castka: d, dopravne: d, zpusob_vraceni: 'karta' } });
      const par = await Promise.all([vrG('p4bs-klic-g1', 100), vrG('p4bs-klic-g2', 100)]);
      assert.deepEqual(par.map(r => r.statusCode).sort(), [200, 400], 'souběh: jen jedna vratka dopravného 100 z 150');
      const dup = await Promise.all([vrG('p4bs-klic-g3', 50), vrG('p4bs-klic-g3', 50)]);
      assert.ok(dup.every(r => r.statusCode === 200), JSON.stringify(dup.map(r => r.body)));
      assert.equal((await q('SELECT COUNT(*)::int n FROM vratky WHERE objednavka_id = $1', [oG]))[0].n, 2, 'duplicitní klíč = jedna vratka');
      assert.equal(Number((await q('SELECT SUM(dopravne) s FROM vratky WHERE objednavka_id = $1', [oG]))[0].s), 150);
      const kontrola = await zavolat(nacist('evidencePlateb'), 'get', '/kontrola', {});
      assert.deepEqual(kontrola.body.rozdily, [], JSON.stringify(kontrola.body.rozdily));
    }
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(null);
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
