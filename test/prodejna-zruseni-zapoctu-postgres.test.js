// POST /api/prodejna/vymeny/:vratka_id/zrusit-zapocet (routes/prodejna.js) proti
// SKUTEČNÉMU PostgreSQL. Reálný případ: výměna byla zadaná jako zápočet zboží
// (vratka 563 Kč, nová účtenka se zápočtem 129 Kč → celkem 0), ale ve skutečnosti
// šlo o dvě NEZÁVISLÉ platby – 563 Kč vráceno na kartu, nový nákup 692 Kč zaplacen
// hotově. Ověřuje: přepočet cen/celkem, opravu evidence plateb (storno + nové
// zápisy, bez duplicit), že vazba vymena_prodej_id zůstává jen informativní a
// nezpůsobí další zápočet v uzávěrce (hotovostVPokladne z admin.html), že sklad
// se nehýbe, že oprava je nejvýš jednou (409 podruhé) a že EET zámek/kontrola
// evidovaných událostí fungují.
//
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

// Stejná extrakce čisté funkce z admin.html jako v test/vymena.test.js - ověří, že
// se uzávěrka počítá jen z vymena_castka/celkem/platba/zpusob_vraceni, nikdy z
// informativní vazby vymena_prodej_id.
function nacistHotovostVPokladne() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
  const a = html.indexOf('function hotovostVPokladne(');
  const kod = html.slice(a, html.indexOf('\n}\n', a) + 2);
  return new Function(kod + '; return hotovostVPokladne;')();
}

test('PostgreSQL: zrušení zápočtu výměny – dvě nezávislé platby místo zápočtu zboží', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'zrusenizap_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 5 });
  const puvodniLog = console.log; console.log = () => {};
  try {
    await pool.query(`
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT);
      CREATE TABLE objednavky_polozky (objednavka_id INTEGER, produkt_id INTEGER, velikost TEXT, pocet INTEGER);
      CREATE TABLE sklad (produkt_id INTEGER, velikost TEXT, pocet_kusu INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (produkt_id, velikost));
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY, produkt_id INTEGER, velikost TEXT, typ TEXT, pocet INTEGER, poznamka TEXT, vytvoreno TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO sklad VALUES (1, '26', 0), (2, '26', 5);
    `);
    const router = nacistRouterSMocky('../routes/prodejna.js', { '../db/pool': pool });
    assert.equal(await vsePripraveno(20000), true);
    await require('../lib/evidencePlateb').migrovat(pool);

    const zavolat = async (metoda, cesta, body, params = {}) => { const res = vytvoritRes(); await najitHandler(router, metoda, cesta)({ body, params, query: {} }, res); return res; };
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const pohybyPocet = async () => (await q('SELECT COUNT(*)::int AS n FROM pohyby_skladu'))[0].n;

    // ── Reálný případ (vratka #7 ↔ účtenka #408): zadáno jako výměna se zápočtem ──
    const puvodni = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 692, 692, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }])])).rows[0].id;

    const vracene = [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }];
    const nove = [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 129 }];
    let r = await zavolat('post', '/vymeny', { prodej_id: puvodni, vracene, nove, zapocet: 692, platba: 'hotovost' });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratkaId = r.body.vratka.id, prodejId = r.body.prodej.id;
    assert.deepEqual([Number(r.body.prodej.celkem), Number(r.body.prodej.vymena_castka), r.body.prodej.platba], [0, 129, 'vymena'], 'zadáno jako zápočet: celkem 0, zápočet 129');
    assert.deepEqual([Number(r.body.vratka.castka), r.body.vratka.zpusob_vraceni], [563, 'hotovost'], 'vrácený rozdíl 563 Kč, chybně jako hotovost');

    const pohybyPred = await pohybyPocet();
    const skladPred = await q('SELECT produkt_id, pocet_kusu FROM sklad ORDER BY produkt_id');
    const vraceniPred = await q("SELECT typ, castka, zpusob FROM platby WHERE zdroj_typ='vratka' AND zdroj_id=$1 ORDER BY id", [vratkaId]);
    assert.deepEqual(vraceniPred.map(p => [p.typ, Number(p.castka), p.zpusob]), [['vraceni', 563, 'hotovost']], 'evidence má chybný zápis vrácení jako hotovost');

    // ── Zrušení zápočtu: skutečnost = 563 Kč vráceno na kartu, nový nákup 692 Kč hotově ──
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 692, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepEqual([Number(r.body.prodej.celkem), Number(r.body.prodej.mezisoucet), Number(r.body.prodej.vymena_castka), r.body.prodej.platba],
      [692, 692, 0, 'hotovost'], 'účtenka: plná cena 692 Kč, bez zápočtu, skutečná platba hotově');
    assert.deepEqual([Number(r.body.vratka.castka), r.body.vratka.zpusob_vraceni, Number(r.body.vratka.vymena_prodej_id)],
      [563, 'karta', prodejId], 'vratka: 563 Kč beze změny, skutečný způsob karta, vazba zůstává informativně');

    // ── Evidence plateb: storno chybného + nový zápis, bez duplicit ──
    const vraceniPo = await q("SELECT typ, castka, zpusob, opravuje_id FROM platby WHERE zdroj_typ='vratka' AND zdroj_id=$1 ORDER BY id", [vratkaId]);
    assert.deepEqual(vraceniPo.map(p => [p.typ, Number(p.castka), p.zpusob]), [['vraceni', 563, 'hotovost'], ['storno_vraceni', 563, 'hotovost'], ['vraceni', 563, 'karta']]);
    assert.equal(vraceniPo[1].opravuje_id, (await q("SELECT id FROM platby WHERE zdroj_typ='vratka' AND zdroj_id=$1 AND typ='vraceni' ORDER BY id LIMIT 1", [vratkaId]))[0].id);
    const prijemPo = await q("SELECT typ, castka, zpusob FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 ORDER BY id", [prodejId]);
    assert.deepEqual(prijemPo.map(p => [p.typ, Number(p.castka), p.zpusob]), [['prijem', 692, 'hotovost']], 'u prodeje žádný starý příjem (doplatek byl 0) - jen jeden nový');

    // ── Sklad beze změny (zboží se fyzicky přesunulo už při původní výměně) ──
    assert.equal(await pohybyPocet(), pohybyPred, 'žádný nový pohyb skladu');
    assert.deepEqual(await q('SELECT produkt_id, pocet_kusu FROM sklad ORDER BY produkt_id'), skladPred, 'stav skladu beze změny');

    // ── Historie: oprava je zalogovaná, původní řádky zůstávají (žádný DELETE) ──
    const opravy = await q('SELECT * FROM prodejna_opravy WHERE prodej_id=$1 AND vratka_id=$2', [prodejId, vratkaId]);
    assert.equal(opravy.length, 1);
    assert.equal((await q('SELECT COUNT(*)::int n FROM prodejna_prodeje WHERE id=$1', [prodejId]))[0].n, 1);
    assert.equal((await q('SELECT COUNT(*)::int n FROM vratky WHERE id=$1', [vratkaId]))[0].n, 1);

    // ── Informativní vazba nezpůsobí další zápočet v uzávěrce (admin.html) ──
    const hotovostVPokladne = nacistHotovostVPokladne();
    const prodeje = [{ celkem: Number(r.body.prodej.celkem), vymena_castka: Number(r.body.prodej.vymena_castka) }];
    const vratky = [{ zpusob_vraceni: r.body.vratka.zpusob_vraceni, castka: Number(r.body.vratka.castka) }];
    const k = hotovostVPokladne(692, prodeje, vratky);
    assert.deepEqual([k.vracenoHotove, k.vymenyZapocet, k.vPokladne], [0, 0, 692], 'kartou vrácené peníze ani informativní vazba nesnižují hotovost v pokladně');

    // ── EET zámek (eetZamek.jeZamceny): doklady z data pod zámkem jde opravit jen navázaným
    //    záznamem, ne destruktivně - tahle oprava přepisuje částky přímo, takže musí být blokovaná ──
    const puvodni2 = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 500, 500, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 500 }])])).rows[0].id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: puvodni2, vracene: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 500 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 100 }], zapocet: 500, platba: 'hotovost'
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratka2Id = r.body.vratka.id;
    const puvodniZamek = process.env.EET_ZAMEK_OD;
    process.env.EET_ZAMEK_OD = '2020-01-01';
    try {
      r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 500, platba: 'hotovost', zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratka2Id) });
      assert.equal(r.statusCode, 409, JSON.stringify(r.body));
      assert.equal(r.body.chyba, require('../lib/eetZamek').CHYBA_ZAMKU);
    } finally {
      if (puvodniZamek === undefined) delete process.env.EET_ZAMEK_OD; else process.env.EET_ZAMEK_OD = puvodniZamek;
    }
    // bez zámku projde normálně (ověří, že 409 výš byl kvůli zámku, ne kvůli jiné chybě)
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 500, platba: 'hotovost', zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratka2Id) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));

    // ── Ochrana proti duplicitní opravě: podruhé už není co rušit ──
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 700, platba: 'karta', zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratkaId) });
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.match(r.body.chyba, /nemá žádný zápočet/);
    // a číselné hodnoty zůstaly z první (úspěšné) opravy, ne z odmítnutého druhého pokusu
    assert.equal(Number((await q('SELECT celkem FROM prodejna_prodeje WHERE id=$1', [prodejId]))[0].celkem), 692);

    // ── Zámky řádků při souběžné opravě: dva požadavky na STEJNOU vratku najednou
    //    smí uspět jen jednou (FOR UPDATE na vratku i prodej, stejné pořadí jako
    //    /vymeny/prevest - žádné riziko deadlocku), evidence nevznikne dvakrát ──
    await pool.query(`INSERT INTO sklad VALUES (3, '27', 5), (4, '27', 5)`);
    const puvodni3 = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 400, 400, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 3, nazev: 'Souběh bota', velikost: '27', pocet: 1, cena: 400 }])])).rows[0].id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: puvodni3, vracene: [{ produkt_id: 3, nazev: 'Souběh bota', velikost: '27', pocet: 1, cena: 400 }],
      nove: [{ produkt_id: 4, nazev: 'Souběh nová', velikost: '27', pocet: 1, cena: 50 }], zapocet: 400, platba: 'hotovost'
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratka3Id = r.body.vratka.id, prodej3Id = r.body.prodej.id;
    const vysledky = await Promise.all([1, 2].map(() =>
      zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 400, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratka3Id) })
    ));
    const stavy = vysledky.map(x => x.statusCode).sort();
    assert.deepEqual(stavy, [200, 409], 'ze dvou souběžných požadavků uspěje přesně jeden');
    assert.equal(Number((await q('SELECT vymena_castka FROM prodejna_prodeje WHERE id=$1', [prodej3Id]))[0].vymena_castka), 0);
    const vraceniSoubeh = await q("SELECT typ FROM platby WHERE zdroj_typ='vratka' AND zdroj_id=$1 ORDER BY id", [vratka3Id]);
    assert.deepEqual(vraceniSoubeh.map(x => x.typ), ['vraceni', 'storno_vraceni', 'vraceni'], 'oprava evidence proběhla jen jednou, i při souběhu');

    // ── Ověření skutečného limitu PŮVODNÍ účtenky (ne té nové se zápočtem): mezitím,
    //    co byla výměna zadaná jako zápočet, přišla NEZÁVISLE na jiné položce téže
    //    účtenky další vratka penězi - takže na opravu zápočtu už nezbývá tolik, kolik
    //    vratka při svém vzniku čerpala. Oprava musí tohle poznat a odmítnout (409),
    //    ne slepě přepsat zpusob_vraceni, jako by částka pořád seděla. ──
    const puvodni4 = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 300, 300, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Limit bota', velikost: '26', pocet: 1, cena: 300 }])])).rows[0].id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: puvodni4, vracene: [{ produkt_id: 1, nazev: 'Limit bota', velikost: '26', pocet: 1, cena: 300 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 50 }], zapocet: 300, platba: 'hotovost'
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratka4Id = r.body.vratka.id;
    assert.equal(Number(r.body.vratka.castka), 250, 'vrácený rozdíl 250 Kč (300 - 50)');
    // Nezávisle vznikne další vratka penězi na STEJNOU původní účtenku (jiná položka,
    // reálně třeba reklamace) - vyčerpá většinu zbylého prostoru 300 Kč.
    await pool.query(`INSERT INTO vratky (prodej_id, polozky, castka, duvod, zpusob_vraceni) VALUES ($1, $2, 80, 'jiná vratka', 'hotovost')`,
      [puvodni4, JSON.stringify([{ produkt_id: 1, nazev: 'Limit bota', velikost: '26', pocet: 1, cena: 80 }])]);
    // Bez téhle vratky (ta se při kontrole na chvíli vynuluje) zbývá na #puvodni4 už jen
    // 300 - 80 (ta druhá vratka) = 220 Kč - 250 Kč se tam nevejde.
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 350, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratka4Id) });
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.match(r.body.chyba, /nejvýš 220 Kč/);
    // Nic se nezapsalo ani nezůstalo rozsypané: vymena_castka pořád 50 (zápočet žije dál),
    // castka vratky pořád 250 (dočasná nula z kontroly se vrátila), žádná nová evidence.
    const zapocetProdejId = (await q('SELECT vymena_prodej_id FROM vratky WHERE id=$1', [vratka4Id]))[0].vymena_prodej_id;
    assert.equal(Number((await q('SELECT vymena_castka, celkem FROM prodejna_prodeje WHERE id=$1', [zapocetProdejId]))[0].vymena_castka), 50, 'zápočet 50 Kč zůstal nedotčen po odmítnuté opravě');
    assert.equal(Number((await q('SELECT castka FROM vratky WHERE id=$1', [vratka4Id]))[0].castka), 250, 'castka vratky se po odmítnutí vrátila na původních 250 Kč, ne na dočasnou nulu');
    const opravy4 = await q('SELECT COUNT(*)::int n FROM prodejna_opravy WHERE vratka_id=$1', [vratka4Id]);
    assert.equal(opravy4[0].n, 0, 'odmítnutá kontrola nic nezapsala do historie oprav');

    // ── Neexistující vratka / vratka bez výměny ──
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 1, platba: 'hotovost', zpusob_vraceni: 'hotovost' }, { vratka_id: '999999' });
    assert.equal(r.statusCode, 404);
    const vBezVymeny = (await pool.query(`INSERT INTO vratky (polozky, castka, duvod) VALUES ($1, 100, 'test') RETURNING id`, [JSON.stringify(vracene)])).rows[0].id;
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 1, platba: 'hotovost', zpusob_vraceni: 'hotovost' }, { vratka_id: String(vBezVymeny) });
    assert.equal(r.statusCode, 400);
    assert.match(r.body.chyba, /není výměna se zápočtem/);

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

// Oprávnění administrátora: celý routes/prodejna.js je chráněný jedním
// router.use(vyzadovatAdmina) na začátku souboru - nová route s tímhle testem
// ověří, že zůstala ZA ním (bez DB, čistě ze zdrojového textu).
test('POST /vymeny/:vratka_id/zrusit-zapocet je za router.use(vyzadovatAdmina) - chráněné admin heslem', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'prodejna.js'), 'utf8');
  const adminIdx = src.indexOf('router.use(vyzadovatAdmina)');
  const routeIdx = src.indexOf("router.post('/vymeny/:vratka_id/zrusit-zapocet'");
  assert.ok(adminIdx >= 0, 'router.use(vyzadovatAdmina) nenalezeno');
  assert.ok(routeIdx >= 0, 'nová route nenalezena');
  assert.ok(adminIdx < routeIdx, 'nová route musí být definovaná AŽ ZA router.use(vyzadovatAdmina)');
});
