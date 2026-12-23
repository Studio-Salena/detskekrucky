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

    // ── 5) Chybějící oprava_klic = 400 (klient musí obnovit stránku a získat nový klíč) ──
    res = await zavolat('put', '/:id/polozka-cena', { params: { id: String(id) }, body: { index: 0, cena: 135 } });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));

    console.log = puvodniLog;
  } finally {
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
