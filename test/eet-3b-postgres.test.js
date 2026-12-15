// EET etapa 3B proti SKUTEČNÉMU PostgreSQL (metodika FS „Popis položek datové zprávy“ v1.0,
// 5. 10. 2026, kap. 12–14 na str. 10–15 a kap. 4 Storno a oprava na str. 25–27):
//   - nabití a čerpání se posuzují SAMOSTATNĚ: zaplacený kredit čerpaný u pultu je cerp_zuct
//     i když byl poukaz koupen na dálku (str. 12–13 „za předpokladu, že je provedena kontaktním způsobem“),
//   - uplatnění poukazu při objednání na webu (i s osobním odběrem) kontaktní není,
//   - kombinovaná platba = jedna zpráva, celk = součet (str. 10, příklad 2),
//   - vratka čerpání zpět na kartu = záporné celk i cerp (str. 14–15, příklad 3),
//   - vratka peněz za zboží, které se platilo i kreditem = jen záporné celk, bez cerp / urceno (str. 15 upozornění),
//   - nepoužité položky se do XML neposílají (str. 4), opakování nic nezdvojí.
// Odpovědi FS nejsou potřeba (nic se neodesílá). Jen s TEST_PG_URL (dočasná DB, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL EET 3B: nabití a čerpání samostatně, vratky, kombinované platby, XML bez nepoužitých položek', { skip: preskocit, timeout: 120000 }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'eet3b_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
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
    nacist('promo'); nacist('poukazoveKarty'); nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);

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

    // ═══ 1) Nabití na dálku, čerpání u pultu: samostatné posouzení ═══
    // poukaz zaplacený převodem (bez osobního kontaktu) = nabití se neeviduje
    const dalka = (await vydat('b3-dalka-1', { hodnota: 1000, platba: 'prevod' })).body;
    assert.equal((await udalostiDokladu('prodej', dalka.prodej.id)).length, 0, 'nabití na dálku není evidovaná tržba');
    // jeho kredit je ZAPLACENÝ a čerpání u pultu je kontaktní → cerp_zuct + celk_trzba (bez urceno_cerp_zuct)
    let res = await prodat({ klic: 'b3-cerp-dalka-1', platba: 'poukaz', poukaz_kod: dalka.kod, polozky: [polozka(2, 300)] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const cerpDalka = res.body;
    assert.deepEqual((await udalostiDokladu('prodej', cerpDalka.id)).map(castky), [['ceka', 300, null, 300]]);
    // opakované odeslání čerpání nic nezdvojí
    const pred = await pocetUdalosti();
    res = await prodat({ klic: 'b3-cerp-dalka-1', platba: 'poukaz', poukaz_kod: dalka.kod, polozky: [polozka(2, 300)] });
    assert.equal(res.body.opakovane, true);
    assert.equal(await pocetUdalosti(), pred);
    // e-shopový poukaz zaplacený kartou online (na dálku) se také čerpá u pultu jako zaplacený kredit
    const ep = (await zavolat(poukazy, 'post', '/', { body: { klic: 'b3-eshop-1', hodnota: 500, zakoupeno_kde: 'eshop', admin_verze: 2 } })).body;
    res = await zavolat(poukazy, 'post', '/:id/platba', { params: { id: String(ep.id) }, body: { klic: 'b3-eshop-platba-1', zpusob: 'karta_online', kontakt: 'dalka' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal((await udalostiDokladu('poukaz', ep.id)).length, 0, 'platba kartou online se neeviduje');
    res = await prodat({ klic: 'b3-cerp-eshop-1', platba: 'poukaz', poukaz_kod: ep.kod, polozky: [polozka(2, 500)] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('prodej', res.body.id)).map(castky), [['ceka', 500, null, 500]]);

    // ═══ 2) Osobní odběr: uplatnění poukazu při objednání na webu není kontaktní ═══
    const pkOdber = (await vydat('b3-odber-pk', { hodnota: 500, platba: 'hotovost' })).body;
    assert.deepEqual((await udalostiDokladu('prodej', pkOdber.prodej.id)).map(castky), [['ceka', 500, 500, null]], 'nabití u pultu = celk + urceno');
    const pocetPredObj = await pocetUdalosti();
    res = await zavolat(objednavky, 'post', '/', { body: { jmeno: 'Jana Nováková', email: 'jana@example.invalid', telefon: '777 123 456', ulice: 'Hlavní 1', mesto: 'Hulín', psc: '768 24',
      doprava: 'osobni_odber', platba: 'na_prodejne', polozky: [{ produkt_id: 1, velikost: 24, pocet: 1 }], poukaz_kod: pkOdber.kod } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const objId = res.body.objednavka_id;
    assert.deepEqual(await q("SELECT kontaktni, eet_pravidlo FROM kredit_pohyby WHERE typ = 'cerpani' AND zdroj_typ = 'objednavka' AND zdroj_id = $1", [objId]),
      [{ kontaktni: false, eet_pravidlo: 'neeviduje' }]);
    assert.equal(await pocetUdalosti(), pocetPredObj, 'uplatnění na webu tržbu netvoří (ani čerpání, ani událost k rozhodnutí)');
    // zbytek 500 Kč zaplacený na prodejně v hotovosti je kontaktní tržba: jen doplatek, bez cerp_zuct
    res = await zavolat(objednavky, 'post', '/:id/platby', { params: { id: String(objId) }, body: { klic: 'b3-odber-doplatek', zpusob: 'hotovost' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('objednavka', objId)).map(castky), [['ceka', 500, null, null]]);

    // ═══ 3) Kombinovaná platba: jedna zpráva, celk = peníze + čerpání (str. 10 příklad 2, str. 13 příklad 1) ═══
    const pkKomb = (await vydat('b3-komb-pk', { hodnota: 500, platba: 'hotovost' })).body;
    res = await prodat({ klic: 'b3-komb-1', platba: 'poukaz', poukaz_kod: pkKomb.kod, doplatek_platba: 'karta', polozky: [polozka(1, 1000)] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const komb = res.body;
    const uKomb = await udalostiDokladu('prodej', komb.id);
    assert.deepEqual(uKomb.map(castky), [['ceka', 1000, null, 500]], 'jedna zpráva: 500 kartou + 500 čerpání');

    // ═══ 4) Vratky ═══
    // 4a) vratka čerpání zpět na kartu: záporné celk i cerp (str. 15), právě jednou
    const vr = (await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'b3-vratka-cerp', prodej_id: cerpDalka.id, polozky: [vratit(2)], castka: 0 } })).body;
    res = await zavolat(poukazy, 'post', '/:id/pripsat', { params: { id: String(dalka.id) }, body: { klic: 'b3-pripsani-1', castka: 300, vratka_id: vr.id } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('vratka', vr.id)).map(castky), [['ceka', -300, null, -300]]);
    res = await zavolat(poukazy, 'post', '/:id/pripsat', { params: { id: String(dalka.id) }, body: { klic: 'b3-pripsani-1', castka: 300, vratka_id: vr.id } });
    assert.equal((await udalostiDokladu('vratka', vr.id)).length, 1, 'opakování nic nezdvojí');
    // 4b) vratka PENĚZ za zboží, které se platilo i kreditem (kombinovaná platba z bodu 3): peníze 500 Kč kartou
    // = jen záporné celk_trzba (str. 15 „Upozornění“), kredit 500 Kč jde zpět na kartu = −500 celk i cerp
    const vrKomb = (await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'b3-vratka-komb', prodej_id: komb.id, polozky: [vratit(1)], castka: 500, zpusob_vraceni: 'karta' } }));
    assert.equal(vrKomb.statusCode, 200, JSON.stringify(vrKomb.body));
    assert.deepEqual((await udalostiDokladu('vratka', vrKomb.body.id)).map(castky), [['ceka', -500, null, null]], 'peníze místo kreditu: jen celk, bez cerp / urceno');
    res = await zavolat(poukazy, 'post', '/:id/pripsat', { params: { id: String(pkKomb.id) }, body: { klic: 'b3-pripsani-2', castka: 500, vratka_id: vrKomb.body.id } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual((await udalostiDokladu('vratka', vrKomb.body.id)).map(castky).sort(), [['ceka', -500, null, -500], ['ceka', -500, null, null]].sort());
    // 4c) peníze za poukaz (nenabité zpět) nad rámec peněz z dokladu: nejde (zákon i VOP – poukaz nelze směnit za hotovost)
    res = await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'b3-vratka-moc', prodej_id: cerpDalka.id, polozky: [vratit(2)], castka: 300, zpusob_vraceni: 'hotovost' } });
    assert.equal(res.statusCode, 400);
    // 4d) vratka převodem za evidovanou platbu u pultu = dobrovolná evidence (str. 25), zachovaná z etapy 3A
    const kartou = (await prodat({ klic: 'b3-karta', platba: 'karta', polozky: [polozka(2, 500)] })).body;
    res = await zavolat(prodejna, 'post', '/vratky', { body: { klic: 'b3-vratka-prevod', prodej_id: kartou.id, polozky: [vratit(2)], castka: 500, zpusob_vraceni: 'prevod' } });
    assert.deepEqual((await udalostiDokladu('vratka', res.body.id)).map(castky), [['ceka', -500, null, null]]);

    // ═══ 5) XML: nepoužité položky se neposílají, žádné nuly (str. 4) ═══
    const zprava = require('../lib/eetZprava');
    const k = konfigTest();
    const obalka = u => zprava.sestavitObalku({ hlavicka: { uuid: require('crypto').randomUUID(), datOdesl: u.dat_trzby, prvni: true }, data: udalosti.datovaZprava(u), certPem: k.certPem, klicPem: k.klicPem }).xml;
    const dataTag = xml => xml.match(/<eet:Data[^>]*\/>/)[0];
    const xCerp = dataTag(obalka(uKomb[0]));
    assert.match(xCerp, /celk_trzba="1000\.00"/);
    assert.match(xCerp, /cerp_zuct="500\.00"/);
    assert.doesNotMatch(xCerp, /urceno_cerp_zuct/);
    const xNabiti = dataTag(obalka((await udalostiDokladu('prodej', pkOdber.prodej.id))[0]));
    assert.match(xNabiti, /urceno_cerp_zuct="500\.00"/);
    assert.doesNotMatch(xNabiti, /[^_]cerp_zuct/);
    const xPenize = dataTag(obalka((await udalostiDokladu('vratka', vrKomb.body.id)).find(u => Number(u.cerp_zuct || 0) === 0)));
    assert.match(xPenize, /celk_trzba="-500\.00"/);
    assert.doesNotMatch(xPenize, /cerp_zuct/);
    for (const u of await q('SELECT * FROM eet_udalosti')) {
      assert.doesNotMatch(dataTag(obalka(u)), /(cerp_zuct|urceno_cerp_zuct)="-?0\.00"/, 'nulová hodnota se neposílá');
    }
    // datum tržby je pevné (okamžik operace, ne okamžik odeslání): druhé sestavení dá stejné dat_trzby
    const u0 = uKomb[0];
    assert.match(dataTag(obalka(u0)), new RegExp(`dat_trzby="${u0.dat_trzby.replace(/[+]/g, '\\+')}"`));
    // EET zůstává vypnuté v produkci: bez konfigurace nic nevzniká
    udalosti.nastavitKonfiguraci(null);
    const bez = await pocetUdalosti();
    res = await prodat({ klic: 'b3-vypnuto', platba: 'hotovost', polozky: [polozka(1, 1000)] });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(await pocetUdalosti(), bez, 'vypnuté EET událost nezaloží');
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(null);
    await pool.end().catch(() => {});
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
