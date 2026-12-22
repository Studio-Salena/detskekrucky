// POST /api/prodejna/vymeny/:vratka_id/odpojit (routes/prodejna.js) proti SKUTEČNÉMU
// PostgreSQL. Reálný případ (vratka #7 ↔ účtenka #408, původní účtenka #403): zápočet
// byl už jednou zrušen (zrusit-zapocet), ale do formuláře se tenkrát omylem zapsala
// cena PŮVODNÍ položky (692 Kč) místo skutečné ceny nové (120 Kč), a vratka si
// ponechala svou starou castka (563 Kč) místo skutečně vrácené částky (692 Kč).
// Odkaz na výměnu navíc zůstal, i když doklady už mají být nezávislé.
//
// Ověřuje: dopočet ceny/mezisoučtu/celkem účtenky, novou castka+zpusob_vraceni
// vratky, zrušení vazby (vymena_prodej_id → NULL), evidenci plateb (storno +
// nové zápisy, bez duplicit), limit PŮVODNÍ účtenky #403 vůči NOVÉ částce (ne
// vůči staré 563 Kč), že sklad se nehýbe, že uzávěrka (hotovostVPokladne z
// admin.html) počítá správně po odpojení, že oprava je nejvýš jednou (duplicita
// = 400) a že EET zámek funguje.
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

function nacistHotovostVPokladne() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
  const a = html.indexOf('function hotovostVPokladne(');
  const kod = html.slice(a, html.indexOf('\n}\n', a) + 2);
  return new Function(kod + '; return hotovostVPokladne;')();
}

test('PostgreSQL: odpojení vazby výměny po dřívější opravě zápočtu se špatnými částkami', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'odpvazby_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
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

    // ── Vznik (#403 → vratka #7 ↔ účtenka #408), zadáno jako zápočet ──
    const p403 = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 692, 692, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }])])).rows[0].id;
    let r = await zavolat('post', '/vymeny', {
      prodej_id: p403, vracene: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 120 }], zapocet: 692, platba: 'hotovost'
    });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const vratka7Id = r.body.vratka.id, prodej408Id = r.body.prodej.id;
    assert.deepEqual([Number(r.body.vratka.castka), r.body.vratka.zpusob_vraceni], [572, 'hotovost'], '692 - 120 = 572 (zápočet 120, vraceno 572)');

    // ── První oprava (zrusit-zapocet), ale omylem se zadala PŮVODNÍ cena 692 Kč
    //    místo skutečné ceny nové boty (120 Kč) - zápočet zruší, ale cena zůstane špatně ──
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 692, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratka7Id) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepEqual([Number(r.body.prodej.celkem), Number(r.body.prodej.vymena_castka), r.body.prodej.platba], [692, 0, 'hotovost'], 'přesně reálný chybný stav ze snímků: #408 = 692 Kč hotově');
    assert.deepEqual([Number(r.body.vratka.castka), r.body.vratka.zpusob_vraceni, Number(r.body.vratka.vymena_prodej_id)], [572, 'karta', prodej408Id], 'vratka necháno 572 Kč (stará castka), jen způsob karta');

    // ── Druhá oprava (odpojit): doplní skutečné hodnoty - účtenka 120 Kč, vratka 692 Kč,
    //    a odkaz úplně zruší ──
    const pohybyPred = await pohybyPocet();
    const skladPred = await q('SELECT produkt_id, pocet_kusu FROM sklad ORDER BY produkt_id');
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 120, platba: 'hotovost', castka: 692, zpusob_vraceni: 'karta' }, { vratka_id: String(vratka7Id) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    assert.deepEqual([Number(r.body.prodej.celkem), Number(r.body.prodej.mezisoucet), r.body.prodej.platba], [120, 120, 'hotovost'], 'účtenka #408 opravena na skutečných 120 Kč hotově');
    assert.deepEqual([Number(r.body.vratka.castka), r.body.vratka.zpusob_vraceni, r.body.vratka.vymena_prodej_id], [692, 'karta', null], 'vratka #7 opravena na skutečných 692 Kč na kartu, BEZ vazby (vymena_prodej_id = null)');

    // ── Evidence plateb: storno chybných zápisů + nové se skutečností, bez duplicit ──
    const prijemPo = await q("SELECT typ, castka, zpusob FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 ORDER BY id", [prodej408Id]);
    assert.deepEqual(prijemPo.map(p => [p.typ, Number(p.castka), p.zpusob]), [['prijem', 692, 'hotovost'], ['storno_prijmu', 692, 'hotovost'], ['prijem', 120, 'hotovost']]);
    const vraceniPo = await q("SELECT typ, castka, zpusob FROM platby WHERE zdroj_typ='vratka' AND zdroj_id=$1 ORDER BY id", [vratka7Id]);
    assert.deepEqual(vraceniPo.map(p => [p.typ, Number(p.castka), p.zpusob]), [['vraceni', 572, 'hotovost'], ['storno_vraceni', 572, 'hotovost'], ['vraceni', 572, 'karta'], ['storno_vraceni', 572, 'karta'], ['vraceni', 692, 'karta']]);

    // ── Sklad beze změny (zboží se fyzicky přesunulo už při původní výměně) ──
    assert.equal(await pohybyPocet(), pohybyPred, 'žádný nový pohyb skladu');
    assert.deepEqual(await q('SELECT produkt_id, pocet_kusu FROM sklad ORDER BY produkt_id'), skladPred, 'stav skladu beze změny');

    // ── Historie: oba kroky zalogované, žádný DELETE ──
    const opravy = await q('SELECT COUNT(*)::int n FROM prodejna_opravy WHERE prodej_id=$1 AND vratka_id=$2', [prodej408Id, vratka7Id]);
    assert.equal(opravy[0].n, 2, 'zrusit-zapocet i odpojit se zalogovaly zvlášť');
    assert.equal((await q('SELECT COUNT(*)::int n FROM prodejna_prodeje WHERE id=$1', [prodej408Id]))[0].n, 1);
    assert.equal((await q('SELECT COUNT(*)::int n FROM vratky WHERE id=$1', [vratka7Id]))[0].n, 1);

    // ── Uzávěrka (admin.html hotovostVPokladne): bez vazby, podle vymena_castka/celkem/
    //    platba/zpusob_vraceni - kartou vrácené peníze nesnižují hotovost v pokladně ──
    const hotovostVPokladne = nacistHotovostVPokladne();
    const kU = hotovostVPokladne(120, [{ celkem: Number(r.body.prodej.celkem), vymena_castka: 0 }], [{ zpusob_vraceni: r.body.vratka.zpusob_vraceni, castka: Number(r.body.vratka.castka) }]);
    assert.deepEqual([kU.vracenoHotove, kU.vymenyZapocet, kU.vPokladne], [0, 0, 120], 'odpojená vazba se v uzávěrce chová jako dva nezávislé doklady');

    // ── Limit PŮVODNÍ účtenky #403 se ověřuje vůči NOVÉ částce, ne vůči staré (572 Kč) ──
    const p403b = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 692, 692, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }])])).rows[0].id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: p403b, vracene: [{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 692 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 120 }], zapocet: 692, platba: 'hotovost'
    });
    const vratkaBId = r.body.vratka.id;
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 692, platba: 'hotovost', zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaBId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    // Mezitím vznikne NEZÁVISLÁ vratka penězi na #403b (jiná položka, např. reklamace) -
    // stará castka (572) by se do zbylého prostoru vešla, nová (692) už ne.
    await pool.query(`INSERT INTO vratky (prodej_id, polozky, castka, duvod, zpusob_vraceni) VALUES ($1, $2, 90, 'jiná vratka', 'hotovost')`,
      [p403b, JSON.stringify([{ produkt_id: 1, nazev: 'Sněhule SNOWY B', velikost: '26', pocet: 1, cena: 90 }])]);
    // Zbývá na #403b bez téhle vratky: 692 - 90 = 602 Kč. Stará castka 572 by prošla,
    // ale požadovaná NOVÁ castka 692 ne - ověřuje se právě NOVÁ hodnota.
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 120, platba: 'hotovost', castka: 692, zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaBId) });
    assert.equal(r.statusCode, 409, JSON.stringify(r.body));
    assert.match(r.body.chyba, /nejvýš 602 Kč/);
    // Nic se nezapsalo, castka zůstala původních 572 (dočasná nula z kontroly se vrátila), vazba trvá
    assert.equal(Number((await q('SELECT castka FROM vratky WHERE id=$1', [vratkaBId]))[0].castka), 572);
    assert.equal((await q('SELECT vymena_prodej_id FROM vratky WHERE id=$1', [vratkaBId]))[0].vymena_prodej_id !== null, true);
    // Se starou (menší) castka by to prošlo - potvrzuje, že se fakt kontroluje NOVÁ hodnota, ne stará
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 120, platba: 'hotovost', castka: 572, zpusob_vraceni: 'karta' }, { vratka_id: String(vratkaBId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));

    // ── EET zámek: doklady z data pod zámkem jde opravit jen navázaným zámkem ──
    const p403c = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 300, 300, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Zámek bota', velikost: '26', pocet: 1, cena: 300 }])])).rows[0].id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: p403c, vracene: [{ produkt_id: 1, nazev: 'Zámek bota', velikost: '26', pocet: 1, cena: 300 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 50 }], zapocet: 300, platba: 'hotovost'
    });
    const vratkaCId = r.body.vratka.id;
    r = await zavolat('post', '/vymeny/:vratka_id/zrusit-zapocet', { index: 0, cena: 300, platba: 'hotovost', zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratkaCId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));
    const puvodniZamek = process.env.EET_ZAMEK_OD;
    process.env.EET_ZAMEK_OD = '2020-01-01';
    try {
      r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 300, platba: 'hotovost', castka: 300, zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratkaCId) });
      assert.equal(r.statusCode, 409, JSON.stringify(r.body));
      assert.equal(r.body.chyba, require('../lib/eetZamek').CHYBA_ZAMKU);
    } finally {
      if (puvodniZamek === undefined) delete process.env.EET_ZAMEK_OD; else process.env.EET_ZAMEK_OD = puvodniZamek;
    }
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 300, platba: 'hotovost', castka: 300, zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratkaCId) });
    assert.equal(r.statusCode, 200, JSON.stringify(r.body));

    // ── Duplicita: podruhé na STEJNOU vratku už není co odpojit (vazba je null) ──
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 1, platba: 'hotovost', castka: 1, zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratka7Id) });
    assert.equal(r.statusCode, 400);
    assert.match(r.body.chyba, /není navázaná na výměnu/);
    // a hodnoty zůstaly z úspěšné opravy, ne z odmítnutého druhého pokusu
    assert.equal(Number((await q('SELECT celkem FROM prodejna_prodeje WHERE id=$1', [prodej408Id]))[0].celkem), 120);

    // ── Podmínka: dokud zápočet není zrušený (vymena_castka > 0), odpojit odmítne ──
    const p403d = (await pool.query(`INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet, sleva)
      VALUES ('hotovost', $1, 200, 200, 0) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Nehotovo bota', velikost: '26', pocet: 1, cena: 200 }])])).rows[0].id;
    r = await zavolat('post', '/vymeny', {
      prodej_id: p403d, vracene: [{ produkt_id: 1, nazev: 'Nehotovo bota', velikost: '26', pocet: 1, cena: 200 }],
      nove: [{ produkt_id: 2, nazev: 'Jiná bota', velikost: '26', pocet: 1, cena: 50 }], zapocet: 200, platba: 'hotovost'
    });
    const vratkaDId = r.body.vratka.id;
    r = await zavolat('post', '/vymeny/:vratka_id/odpojit', { index: 0, cena: 50, platba: 'hotovost', castka: 150, zpusob_vraceni: 'hotovost' }, { vratka_id: String(vratkaDId) });
    assert.equal(r.statusCode, 409);
    assert.match(r.body.chyba, /nevyřešený zápočet/);

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

// Oprávnění administrátora
test('POST /vymeny/:vratka_id/odpojit je za router.use(vyzadovatAdmina) - chráněné admin heslem', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'routes', 'prodejna.js'), 'utf8');
  const adminIdx = src.indexOf('router.use(vyzadovatAdmina)');
  const routeIdx = src.indexOf("router.post('/vymeny/:vratka_id/odpojit'");
  assert.ok(adminIdx >= 0, 'router.use(vyzadovatAdmina) nenalezeno');
  assert.ok(routeIdx >= 0, 'nová route nenalezena');
  assert.ok(adminIdx < routeIdx, 'nová route musí být definovaná AŽ ZA router.use(vyzadovatAdmina)');
});
