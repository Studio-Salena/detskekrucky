// Reálný scénář: samostatná účtenka (po odpojení od výměny) má zapsanou chybnou
// cenu položky (120 Kč místo 129 Kč, hotovost). Ověřuje PUT /:id/polozka-cena
// proti SKUTEČNÉMU PostgreSQL: přepočet celkem, evidence plateb (storno+nový
// příjem se zachovaným původním datem prodeje), audit v prodejna_opravy, dopad
// na "uzávěrku" (součet celkem po dni, +9 Kč), že se sklad ani vratky nehýbou,
// a že opakované odeslání STEJNÉ opravy (dvojklik) zůstane beze změny (žádné
// zdvojení částky v evidenci).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL: oprava ceny 120 → 129 Kč na samostatné účtence (#408)', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'opr408_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  try {
    await pool.query(`
      CREATE TABLE zakaznici (id SERIAL PRIMARY KEY, jmeno TEXT);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, nazev TEXT, cena NUMERIC, cena_pred_slevou INTEGER);
      CREATE TABLE sklad (id SERIAL PRIMARY KEY, produkt_id INTEGER REFERENCES produkty(id), velikost TEXT, pocet_kusu INTEGER, UNIQUE (produkt_id, velikost));
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY, produkt_id INTEGER, velikost TEXT, typ TEXT, pocet INTEGER, poznamka TEXT, datum TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT DEFAULT 'nova');
      CREATE TABLE objednavky_polozky (id SERIAL PRIMARY KEY, objednavka_id INTEGER, produkt_id INTEGER, velikost TEXT, pocet INTEGER);
      CREATE TABLE poukazove_karty (id SERIAL PRIMARY KEY, cislo TEXT, ean TEXT, zablokovana BOOLEAN DEFAULT false, aktualni_poukaz_id INTEGER);
      CREATE TABLE darkove_poukazy (id SERIAL PRIMARY KEY, kod TEXT, ean TEXT, hodnota NUMERIC, zustatek NUMERIC, stav TEXT, platnost_do DATE, karta_id INTEGER);
      CREATE TABLE poukazy_pouziti (id SERIAL PRIMARY KEY, poukaz_id INTEGER, castka NUMERIC, objednavka_id INTEGER, prodej_id INTEGER);
      CREATE TABLE nastaveni (klic TEXT PRIMARY KEY, hodnota JSONB);
      INSERT INTO produkty (nazev, cena) VALUES ('Ponožky', 129);
      INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, 'uni', 20);
    `);
    const prodejna = nacistRouterSMocky('../routes/prodejna.js', { '../db/pool': pool });
    assert.equal(await vsePripraveno(20000), true);
    await require('../lib/evidencePlateb').migrovat(pool);

    const zavolat = async (metoda, cesta, req = {}) => { const res = vytvoritRes(); await najitHandler(prodejna, metoda, cesta)({ params: {}, query: {}, ...req }, res); return res; };
    const prodat = body => zavolat('post', '/', { body });
    const q = async (sql, p) => (await pool.query(sql, p)).rows;

    // ── 1) Samostatný prodej za chybných 120 Kč hotově (jako skutečná #408 z 21.12.) ──
    let res = await prodat({
      klic: 'test-408-chybna-cena', platba: 'hotovost', hotovost_prijato: 120, celkem: 120,
      polozky: [{ produkt_id: 1, nazev: 'Ponožky', velikost: 'uni', pocet: 1, cena: 120 }],
    });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    const id = res.body.id;
    assert.equal(Number(res.body.celkem), 120);
    const pohybyPred = (await q('SELECT COUNT(*)::int n FROM pohyby_skladu'))[0].n;
    // Skutečné datum prodeje (přidělené serverem) - oprava ceny ho nesmí změnit
    const datumProdeje = (await q('SELECT datum FROM prodejna_prodeje WHERE id = $1', [id]))[0].datum;

    // ── 2) Oprava ceny 120 → 129 Kč ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(id) }, body: { index: 0, cena: 129, oprava_klic: 'test-408-oprava-1' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.celkem), 129);
    assert.equal(Number(res.body.mezisoucet), 129);

    // ── Datum prodeje se opravou nemění (audit + evidence drží PŮVODNÍ datum) ──
    const prodejPoOprave = (await q('SELECT datum FROM prodejna_prodeje WHERE id = $1', [id]))[0];
    assert.equal(new Date(prodejPoOprave.datum).toISOString(), new Date(datumProdeje).toISOString());

    // ── Evidence plateb: storno 120 Kč + nový příjem 129 Kč, obojí hotovost, s původním datem prodeje ──
    const platby = await q("SELECT typ, castka, zpusob, prijato_at FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 ORDER BY id", [id]);
    assert.deepEqual(platby.map(p => [p.typ, Number(p.castka), p.zpusob]), [
      ['prijem', 120, 'hotovost'],
      ['storno_prijmu', 120, 'hotovost'],
      ['prijem', 129, 'hotovost'],
    ]);
    // Storno má svůj vlastní čas (kdy se oprava dělala) - jen OBA příjmy (původní
    // i opravený) musí nést datum SKUTEČNÉHO prodeje, aby patřily do uzávěrky dne prodeje
    for (const p of platby.filter(p => p.typ === 'prijem')) {
      assert.equal(new Date(p.prijato_at).toISOString(), new Date(datumProdeje).toISOString());
    }
    const netto = platby.reduce((s, p) => s + (p.typ === 'prijem' ? Number(p.castka) : -Number(p.castka)), 0);
    assert.equal(netto, 129, 'evidence po opravě odpovídá skutečně přijatým penězům');

    // ── Auditní historie: oprava zalogovaná s původní cenou/celkem ──
    const opravy = await q('SELECT popis, puvodni FROM prodejna_opravy WHERE prodej_id = $1', [id]);
    assert.equal(opravy.length, 1);
    assert.match(opravy[0].popis, /120.*129|120 Kč.*129 Kč/);
    assert.equal(Number(opravy[0].puvodni.celkem), 120);

    // ── Sklad i vratky zůstávají nedotčené (účtenka #408 i vratka #7 nemají s tímto nic společného) ──
    assert.equal((await q('SELECT COUNT(*)::int n FROM pohyby_skladu'))[0].n, pohybyPred, 'oprava ceny nehýbe skladem');
    assert.equal((await q('SELECT COUNT(*)::int n FROM vratky WHERE prodej_id = $1', [id]))[0].n, 0, 'oprava ceny nezakládá ani neovlivňuje žádnou vratku');

    // ── "Uzávěrka" dne prodeje: součet celkem hotovostních prodejů se zvýší o přesně +9 Kč ──
    const soucetPoOprave = (await q("SELECT COALESCE(SUM(celkem),0)::numeric AS s FROM prodejna_prodeje WHERE platba='hotovost' AND datum::date = $1::date", [datumProdeje]))[0].s;
    assert.equal(Number(soucetPoOprave), 129);
    assert.equal(Number(soucetPoOprave) - 120, 9, 'uzávěrka dne se zvýší přesně o rozdíl 129 - 120 = 9 Kč');

    // ── 3) Ochrana proti duplicitě (oprava_klic): stejný klíč + stejné údaje (dvojklik/retry
    //      po výpadku) vrátí uložený výsledek BEZE ZMĚNY - nevznikne žádný nový storno/příjem ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(id) }, body: { index: 0, cena: 129, oprava_klic: 'test-408-oprava-1' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.celkem), 129, 'opakované odeslání stejného klíče vrátí stejný výsledek');
    assert.equal(res.body.opakovane, true, 'odpověď je označená jako opakovaná (replay), ne nový zápis');
    const platby2 = await q("SELECT typ, castka FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1", [id]);
    assert.equal(platby2.length, 3, 'stejný klíč nezaloží žádný další řádek evidence (žádné zdvojení)');
    const opravy2 = (await q('SELECT COUNT(*)::int n FROM prodejna_opravy WHERE prodej_id = $1', [id]))[0].n;
    assert.equal(opravy2, 1, 'stejný klíč nezaloží druhý auditní záznam');

    // ── 4) Stejný klíč s JINÝMI údaji (např. jiná cena) = 409, nic se neuloží ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(id) }, body: { index: 0, cena: 135, oprava_klic: 'test-408-oprava-1' } });
    assert.equal(res.statusCode, 409, JSON.stringify(res.body));
    const platby3 = await q("SELECT typ, castka FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1", [id]);
    assert.equal(platby3.length, 3, 'odmítnutý pokus s jinými údaji nic nezapíše');

    // ── 5) Chybějící oprava_klic (stará otevřená verze adminu z doby před tímto
    //      nasazením, která klíč ještě neposílá) = 400, nic se nezapíše, klient
    //      ví, že má obnovit stránku ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(id) }, body: { index: 0, cena: 135 } });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    const platby4 = await q("SELECT typ, castka FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1", [id]);
    assert.equal(platby4.length, 3, 'stará verze bez klíče nic nezapíše (zamítnuto ještě před transakcí)');

    // ── 6) Souběžné požadavky se STEJNÝM klíčem a STEJNÝMI údaji (skutečný souběh,
    //      ne jen sekvenční retry - např. dvě karty/taby se stejným podkladem
    //      odešlou těsně po sobě): zapíše se to přesně JEDNOU, druhý dostane replay ──
    const prodejSoubeh1 = (await pool.query(
      `INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet) VALUES ('hotovost', $1, 200, 200) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Ponožky', velikost: 'uni', pocet: 1, cena: 200 }])]
    )).rows[0];
    const [sa, sb] = await Promise.all([
      zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejSoubeh1.id) }, body: { index: 0, cena: 250, oprava_klic: 'test-408-soubeh-stejny' } }),
      zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejSoubeh1.id) }, body: { index: 0, cena: 250, oprava_klic: 'test-408-soubeh-stejny' } }),
    ]);
    assert.equal(sa.statusCode, 200, JSON.stringify(sa.body));
    assert.equal(sb.statusCode, 200, JSON.stringify(sb.body));
    assert.equal(Number(sa.body.celkem), 250);
    assert.equal(Number(sb.body.celkem), 250);
    assert.equal([sa.body.opakovane, sb.body.opakovane].filter(Boolean).length, 1, 'právě jeden ze dvou souběžných požadavků dostal replay');
    const platbySoubeh1 = await q("SELECT typ FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1", [prodejSoubeh1.id]);
    assert.equal(platbySoubeh1.length, 1, 'souběžný stejný klíč zapsal evidenci jen jednou (účtenka vložená přímo přes SQL neměla žádný starší příjem ke stornování)');
    const opravySoubeh1 = (await q('SELECT COUNT(*)::int n FROM prodejna_opravy WHERE prodej_id = $1', [prodejSoubeh1.id]))[0].n;
    assert.equal(opravySoubeh1, 1, 'souběžný stejný klíč zaloguje opravu jen jednou');

    // ── 7) Souběžné požadavky se STEJNÝM klíčem, ale RŮZNÝMI údaji (zneužití/chyba
    //      klienta) - jen jeden smí uspět, druhý 409, bez zdvojení ani nekonzistence ──
    const prodejSoubeh2 = (await pool.query(
      `INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet) VALUES ('hotovost', $1, 300, 300) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Ponožky', velikost: 'uni', pocet: 1, cena: 300 }])]
    )).rows[0];
    const [sc, sd] = await Promise.all([
      zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejSoubeh2.id) }, body: { index: 0, cena: 310, oprava_klic: 'test-408-soubeh-jiny' } }),
      zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejSoubeh2.id) }, body: { index: 0, cena: 320, oprava_klic: 'test-408-soubeh-jiny' } }),
    ]);
    const kody = [sc.statusCode, sd.statusCode].sort();
    assert.deepEqual(kody, [200, 409], 'z dvou souběžných požadavků se stejným klíčem a jinými údaji uspěje přesně jeden');
    const uspesny = sc.statusCode === 200 ? sc : sd;
    const prodejSoubeh2Po = (await q('SELECT celkem FROM prodejna_prodeje WHERE id = $1', [prodejSoubeh2.id]))[0];
    assert.equal(Number(prodejSoubeh2Po.celkem), Number(uspesny.body.celkem), 'výsledná cena odpovídá přesně tomu požadavku, co uspěl');
    const opravySoubeh2 = (await q('SELECT COUNT(*)::int n FROM prodejna_opravy WHERE prodej_id = $1', [prodejSoubeh2.id]))[0].n;
    assert.equal(opravySoubeh2, 1, 'odmítnutý souběžný pokus se stejným klíčem nic nepřidal do historie');

    // ── 8) Zastaralá cena: druhý admin vychází ze staré hodnoty (neobnovil si
    //      stránku po opravě prvního), ale server vždy počítá z AKTUÁLNÍHO
    //      řádku (FOR UPDATE) - žádná ztracená aktualizace, auditní "puvodni"
    //      odpovídá SKUTEČNÉ předchozí ceně, ne tomu, co druhý admin viděl ──
    const prodejStary = (await pool.query(
      `INSERT INTO prodejna_prodeje (platba, polozky, celkem, mezisoucet) VALUES ('hotovost', $1, 120, 120) RETURNING id`,
      [JSON.stringify([{ produkt_id: 1, nazev: 'Ponožky', velikost: 'uni', pocet: 1, cena: 120 }])]
    )).rows[0];
    // Admin A opraví 120 → 129 (oba admini viděli původně 120)
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejStary.id) }, body: { index: 0, cena: 129, oprava_klic: 'test-408-stary-a' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    // Admin B (neobnovil stránku, pořád "vidí" 120) zadá svou vlastní cílovou cenu 135
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(prodejStary.id) }, body: { index: 0, cena: 135, oprava_klic: 'test-408-stary-b' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(Number(res.body.celkem), 135, 'poslední zadaná cena je konečná - žádná ztracená aktualizace');
    const opravyStary = await q('SELECT puvodni FROM prodejna_opravy WHERE prodej_id = $1 ORDER BY id', [prodejStary.id]);
    assert.equal(opravyStary.length, 2);
    assert.equal(Number(opravyStary[0].puvodni.celkem), 120, 'první oprava má jako "puvodni" skutečných 120 Kč');
    assert.equal(Number(opravyStary[1].puvodni.celkem), 129, 'druhá oprava má jako "puvodni" SKUTEČNÝCH 129 Kč (po A), ne 120 Kč, co si B pamatoval ze staré stránky');
    const plPoStary = await q("SELECT typ, castka FROM platby WHERE zdroj_typ='prodej' AND zdroj_id=$1 ORDER BY id", [prodejStary.id]);
    const nettoStary = plPoStary.reduce((s, p) => s + (p.typ === 'prijem' ? Number(p.castka) : -Number(p.castka)), 0);
    assert.equal(nettoStary, 135, 'evidence po obou opravách odpovídá skutečně přijatým penězům, i když B vycházel ze zastaralé ceny');

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
