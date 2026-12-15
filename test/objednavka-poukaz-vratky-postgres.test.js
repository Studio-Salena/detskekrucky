// Etapa 4B: vratky objednávek hrazených poukazem u pultu (osobní odběr): strop peněz, obnova zaplaceného kreditu na původní poukaz
// s vazbou na objednávku, EET storno (záporné celk i cerp), idempotence, souběh, odmítnutí nepodporovaných variant, zrušení po vratce.
// Jen s TEST_PG_URL (dočasná DB, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL etapa 4B: vratky objednávek hrazených poukazem u pultu', { skip: preskocit, timeout: 120000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'p4b_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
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

    // 1) objednávka uhrazená JEN kreditem: peníze se vrátit nedají, kredit zpět na kartu (záporné celk i cerp)
    const pkA = (await vydat('p4b-klic-pka', { hodnota: 1000, platba: 'hotovost' })).body;
    const o1 = await objSPolozkami([[1, 1000]]);
    assert.equal((await platit(o1, { klic: 'p4b-klic-o1', zpusob: 'poukaz', poukaz_kod: pkA.ean })).statusCode, 200);
    assert.deepEqual(await poukazRadek(pkA.id), { z: 0, stav: 'pouzity' });
    const sklad0 = await skladKusu(1);
    let res = await vratka('p4b-klic-v1p', o1, [vratit(1)], 100, 'hotovost');
    assert.equal(res.statusCode, 400, 'čistě kreditní objednávka: penězi se nevrací nic'); assert.match(res.body.chyba, /nejvýš 0 Kč/);
    assert.equal(await skladKusu(1), sklad0, 'odmítnutá vratka nezapsala nic (sklad)');
    res = await vratka('p4b-klic-v1', o1, [vratit(1)], 0);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const v1 = res.body;
    assert.equal(await skladKusu(1), sklad0 + 1, 'vratka vrátila kus na sklad');
    assert.equal((await udalostiDokladu('vratka', v1.id)).length, 0, 'vratka bez peněz a bez připsání tržbu netvoří');
    res = await pripsat(pkA, 'p4b-klic-p1', 1000, v1.id);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await poukazRadek(pkA.id), { z: 1000, stav: 'aktivni' });
    assert.deepEqual((await udalostiDokladu('vratka', v1.id)).map(castky), [['ceka', -1000, null, -1000]], 'str. 14–15: záporné celk i cerp');
    // idempotence a strop: stejný klíč nic nezdvojí, další připsání nad rámec čerpání nejde
    res = await pripsat(pkA, 'p4b-klic-p1', 1000, v1.id);
    assert.equal(res.statusCode, 200); assert.equal(res.body.opakovane, true);
    assert.equal(await pohybyPripsani(pkA), 1);
    assert.equal((await pripsat(pkA, 'p4b-klic-p1b', 1, v1.id)).statusCode, 400);
    assert.deepEqual(await poukazRadek(pkA.id), { z: 1000, stav: 'aktivni' });
    // opětovná vratka téhož zboží nejde (zboží už je vráceno)
    assert.equal((await vratka('p4b-klic-v1b', o1, [vratit(1)], 0)).statusCode, 400);
    // objednávku s vratkou nejde zrušit, kredit se nevrátí podruhé; vratka na zrušenou objednávku nejde
    res = await zavolat(objednavky, 'patch', '/:id/stav', { params: { id: String(o1) }, body: { stav: 'zrusena' } });
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.deepEqual(await poukazRadek(pkA.id), { z: 1000, stav: 'aktivni' });

    // 2) kombinovaná platba 1500 = poukaz 1000 + doplatek kartou 500: částečné obnovení kreditu + vratka peněz
    const pkB = (await vydat('p4b-klic-pkb', { hodnota: 1000, platba: 'hotovost' })).body;
    const o2 = await objSPolozkami([[1, 1000], [2, 500]]);
    res = await platit(o2, { klic: 'p4b-klic-o2', zpusob: 'poukaz', poukaz_kod: pkB.kod, doplatek: 'karta', kontakt: 'osobni' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('objednavka', o2)).map(castky), [['ceka', 1500, null, 1000]]);
    res = await vratka('p4b-klic-v2', o2, [vratit(1)], 0);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const v2 = res.body;
    const kreditInfo = async vratkaId => (await zavolat(poukazy, 'get', '/vratka/:vratkaId/kredit', { params: { vratkaId: String(vratkaId) } })).body.poukazy.map(p => [p.cerpano, p.vraceno, p.lze, p.lze_podporovano]);
    assert.deepEqual(await kreditInfo(v2.id), [[1000, 0, 1000, 1000]], 'čerpáno, vráceno, nejvýš vratné (UI)');
    assert.equal((await pripsat(pkB, 'p4b-klic-p2a', 600, v2.id)).statusCode, 200);
    assert.deepEqual(await kreditInfo(v2.id), [[1000, 600, 400, 400]]);
    assert.deepEqual(await poukazRadek(pkB.id), { z: 600, stav: 'aktivni' }, 'částečné obnovení');
    assert.equal((await pripsat(pkB, 'p4b-klic-p2b', 500, v2.id)).statusCode, 400, 'zbývá vrátit jen 400');
    assert.equal((await pripsat(pkB, 'p4b-klic-p2c', 400, v2.id)).statusCode, 200);
    assert.deepEqual(await poukazRadek(pkB.id), { z: 1000, stav: 'aktivni' });
    assert.deepEqual(await kreditInfo(v2.id), [[1000, 1000, 0, 0]], 'už není co vracet');
    assert.deepEqual((await udalostiDokladu('vratka', v2.id)).map(castky).sort(), [['ceka', -400, null, -400], ['ceka', -600, null, -600]].sort());
    // peníze: nejvýš 500 skutečně přijatých kartou (ne 1000+), převodem = dobrovolná evidence ze 3A
    res = await vratka('p4b-klic-v2m', o2, [vratit(2)], 600, 'karta');
    assert.equal(res.statusCode, 400); assert.match(res.body.chyba, /nejvýš 500 Kč/);
    res = await vratka('p4b-klic-v2m2', o2, [vratit(2)], 500, 'prevod');
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('vratka', res.body.id)).map(castky), [['ceka', -500, null, null]], 'peníze: jen celk, bez cerp');
    assert.equal((await vratka('p4b-klic-v2m3', o2, [vratit(2)], 1, 'karta')).statusCode, 400);

    // 3) souběh: dvě připsání téže vratky najednou – dohromady nejvýš čerpáno
    const pkC = (await vydat('p4b-klic-pkc', { hodnota: 1000, platba: 'hotovost' })).body;
    const o3 = await objSPolozkami([[1, 1000]]);
    assert.equal((await platit(o3, { klic: 'p4b-klic-o3', zpusob: 'poukaz', poukaz_kod: pkC.kod })).statusCode, 200);
    const v3 = (await vratka('p4b-klic-v3', o3, [vratit(1)], 0)).body;
    const soubeh = await Promise.all([pripsat(pkC, 'p4b-klic-s1', 600, v3.id), pripsat(pkC, 'p4b-klic-s2', 600, v3.id)]);
    assert.deepEqual(soubeh.map(r => r.statusCode).sort(), [200, 400]);
    assert.deepEqual(await poukazRadek(pkC.id), { z: 600, stav: 'aktivni' });

    // 4) nepodporované varianty se odmítnou a nic nezapíšou: darovaný kredit, jiný poukaz než použitý
    const dar = (await vydat('p4b-klic-dar', { hodnota: 500, druh: 'dar' })).body;
    const o4 = await objSPolozkami([[2, 500]]);
    assert.equal((await platit(o4, { klic: 'p4b-klic-o4', zpusob: 'poukaz', poukaz_kod: dar.kod })).statusCode, 200);
    const v4 = (await vratka('p4b-klic-v4', o4, [vratit(2)], 0)).body;
    const eventyPred = await pocetUdalosti();
    assert.deepEqual(await kreditInfo(v4.id), [[500, 0, 500, 0]], 'darovaný kredit: UI nabídne 0');
    res = await pripsat(dar, 'p4b-klic-p4', 500, v4.id);
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    assert.deepEqual(await poukazRadek(dar.id), { z: 0, stav: 'pouzity' });
    assert.equal(await pohybyPripsani(dar), 0);
    assert.equal(await pocetUdalosti(), eventyPred);
    res = await pripsat(pkA, 'p4b-klic-p4x', 100, v4.id);
    assert.equal(res.statusCode, 400, 'z tohoto poukazu se na objednávku nečerpalo'); assert.match(res.body.chyba, /nečerpalo/);

    // 4b) selhání a opakování: vratka už existuje (zboží na skladu), připsání selže celé – stejný klíč jde po opravě použít znovu
    const pkE = (await vydat('p4b-klic-pke', { hodnota: 1000, platba: 'hotovost' })).body;
    const o6 = await objSPolozkami([[1, 1000]]);
    assert.equal((await platit(o6, { klic: 'p4b-klic-o6', zpusob: 'poukaz', poukaz_kod: pkE.kod })).statusCode, 200);
    const sklad6 = await skladKusu(1);
    const v6 = (await vratka('p4b-klic-v6', o6, [vratit(1)], 0)).body;
    assert.equal(await skladKusu(1), sklad6 + 1);
    res = await pripsat(pkE, 'p4b-klic-r1', 1500, v6.id);
    assert.equal(res.statusCode, 400);
    assert.deepEqual(await poukazRadek(pkE.id), { z: 0, stav: 'pouzity' }, 'selhání nic nezapsalo');
    assert.equal(await pohybyPripsani(pkE), 0);
    res = await pripsat(pkE, 'p4b-klic-r1', 1000, v6.id);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal((await pripsat(pkE, 'p4b-klic-r1', 1000, v6.id)).body.opakovane, true);
    assert.equal(await pohybyPripsani(pkE), 1);
    assert.deepEqual(await poukazRadek(pkE.id), { z: 1000, stav: 'aktivni' });
    assert.deepEqual((await udalostiDokladu('vratka', v6.id)).map(castky), [['ceka', -1000, null, -1000]]);

    // 5) účetnictví: vratky.castka = jen peníze; Kontrola plateb bez rozdílů
    assert.equal(Number((await q('SELECT COALESCE(SUM(castka),0) s FROM vratky'))[0].s), 500, 'vrácené peníze, kredit se do vratek.castka nepočítá');
    const kontrola = await zavolat(evRouter, 'get', '/kontrola', {});
    assert.deepEqual(kontrola.body.rozdily, [], JSON.stringify(kontrola.body.rozdily));

    // 5b) výjimka Kontroly plateb neskrývá skutečnou nesrovnalost: objednávka označená jako zaplacená bez jakékoli úhrady, i s vratkou
    const o7 = await objSPolozkami([[2, 500]]);
    await q("UPDATE objednavky SET stav = 'zaplacena' WHERE id = $1", [o7]);
    assert.equal((await vratka('p4b-klic-v7', o7, [vratit(2)], 0)).statusCode, 200);
    const kontrola3 = await zavolat(evRouter, 'get', '/kontrola', {});
    assert.deepEqual(kontrola3.body.rozdily.map(r => r.doklad), ['objednávka #' + o7], JSON.stringify(kontrola3.body.rozdily));
    await q("UPDATE objednavky SET stav = 'nova' WHERE id = $1", [o7]);

    // 6) EET vypnuté: stejné operace zapíšou evidenci kreditu, ale žádnou událost
    udalosti.nastavitKonfiguraci(null);
    const pkD = (await vydat('p4b-klic-pkd', { hodnota: 500, platba: 'hotovost' })).body;
    const o5 = await objSPolozkami([[2, 500]]);
    assert.equal((await platit(o5, { klic: 'p4b-klic-o5', zpusob: 'poukaz', poukaz_kod: pkD.kod })).statusCode, 200);
    const v5 = (await vratka('p4b-klic-v5', o5, [vratit(2)], 0)).body;
    const pred = await pocetUdalosti();
    assert.equal((await pripsat(pkD, 'p4b-klic-p5', 500, v5.id)).statusCode, 200);
    assert.deepEqual(await poukazRadek(pkD.id), { z: 500, stav: 'aktivni' });
    assert.equal(await pocetUdalosti(), pred, 'bez EET žádná událost');
    assert.equal(await pohybyPripsani(pkD), 1);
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
