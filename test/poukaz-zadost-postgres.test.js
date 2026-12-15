// Žádost o poukaz z e-shopu proti SKUTEČNÉMU PostgreSQL: neaktivní poukaz + trvalá vazba
// v jedné transakci, idempotence žádosti i úhrady, zamítnutí a opakovaná migrace nad
// historickými daty.
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce).
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL žádost o poukaz: neaktivní poukaz, vazba, idempotence, úhrada, zamítnutí, migrace', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'zadost_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 15 });
  const puvodniLog = console.log; console.log = () => {};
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
    const q = async (sql, p) => (await pool.query(sql, p)).rows;
    const maily = [];
    let emailSpadne = false;
    const emaily = new Proxy({}, { get: (_, jmeno) => async (data, priloha) => { if (emailSpadne) throw new Error('Resend 500'); maily.push({ jmeno, data, priloha }); } });
    const mocky = { '../db/pool': pool, './emaily': emaily };
    const nacist = r => nacistRouterSMocky('../routes/' + r + '.js', mocky);
    const udalosti = require('../lib/eetUdalosti');
    udalosti.nastavitKonfiguraci(konfigTest());
    const prodejna = nacist('prodejna'); assert.equal(await vsePripraveno(20000), true);
    await q("INSERT INTO produkty (nazev, znacka, cena) VALUES ('Sandál', 'Značka', 500)");
    await q("INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES (1, '25', 100)");
    let poukazy = nacist('poukazy'); assert.equal(await vsePripraveno(20000), true);
    const objednavky = nacist('objednavky'); nacist('promo'); assert.equal(await vsePripraveno(20000), true);
    nacist('poukazoveKarty'); assert.equal(await vsePripraveno(20000), true);
    const evidence = nacist('evidencePlateb'); assert.equal(await vsePripraveno(20000), true);

    let ip = 0;
    const zavolat = async (metoda, cesta, req = {}) => {
      const res = vytvoritRes();
      await najitHandler(poukazy, metoda, cesta)({ params: {}, query: {}, ip: '10.6.6.' + (++ip), ...req }, res);
      return res;
    };

    // Historická data: žádost a poukaz bez nových sloupců musí migrace nechat být
    await q("INSERT INTO poukazy_zadosti (hodnota, kupujici_jmeno, kupujici_email, vzhled) VALUES (500, 'Stará', 'stara@example.test', 'vanocni')");
    await q('ALTER TABLE poukazy_zadosti DROP COLUMN poukaz_id, DROP COLUMN venovano_od');
    await q('ALTER TABLE darkove_poukazy DROP COLUMN venovano_od');
    for (let i = 0; i < 2; i++) { poukazy = nacist('poukazy'); assert.equal(await vsePripraveno(20000), true); }
    const stara = (await q('SELECT * FROM poukazy_zadosti'))[0];
    assert.deepEqual([stara.vzhled, stara.poukaz_id, stara.venovano_od, stara.stav], ['vanocni', null, null, 'nova']);

    // Žádost: dvojí odeslání se stejným klíčem = jeden poukaz, jedny platební pokyny
    const telo = { eshop_verze: 2, klic: 'zadost-klic-0001', hodnota: 1000, kupujici_jmeno: 'Jana', kupujici_email: 'jana@example.test', pro_koho: 'Elišku', venovano_od: 'babičky', vzhled: 'vanocni' };
    const [a, b] = await Promise.all([zavolat('post', '/zadost', { body: telo }), zavolat('post', '/zadost', { body: telo })]);
    assert.deepEqual([a.statusCode, b.statusCode], [200, 200], JSON.stringify([a.body, b.body]));
    assert.equal(a.body.id, b.body.id);
    const poukazeRadky = await q('SELECT * FROM darkove_poukazy');
    assert.equal(poukazeRadky.length, 1);
    const p = poukazeRadky[0];
    assert.deepEqual([p.stav, p.platba_stav, p.vzhled, p.venovano_od, p.poznamka], ['ceka_na_platbu', 'ceka', 'klasicky', 'babičky', 'Pro: Elišku']);
    assert.equal(a.body.poukaz_id, p.id);
    assert.equal(maily.filter(m => m.jmeno === 'odeslat_platebni_pokyny_poukaz').length, 1);

    // Jména delší než 30 znaků server odmítne a nic nezaloží
    for (const pole of ['pro_koho', 'venovano_od']) {
      assert.equal((await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-dlouha-' + pole, [pole]: 'x'.repeat(31) } })).statusCode, 400, pole);
    }
    assert.equal((await zavolat('post', '/', { body: { hodnota: 500, platba: 'hotovost', poznamka: 'Pro: ' + 'x'.repeat(31) } })).statusCode, 400);
    assert.equal((await q('SELECT * FROM darkove_poukazy')).length, 1);

    // Nezaplacený nejde ověřit ani vydat kód
    assert.equal((await zavolat('get', '/overit/:kod', { params: { kod: p.kod } })).statusCode, 400);
    assert.equal(maily.filter(m => m.jmeno === 'odeslat_poukaz_zakaznikovi').length, 0);

    // Unikátní vazba: druhá žádost na tentýž poukaz neprojde
    await assert.rejects(q("INSERT INTO poukazy_zadosti (hodnota, kupujici_jmeno, kupujici_email, poukaz_id) VALUES (1, 'x', 'x', $1)", [p.id]), /unique|duplicate/i);

    // Opětovné pokyny nic nezaloží
    assert.equal((await zavolat('post', '/:id/platebni-pokyny', { params: { id: String(p.id) } })).statusCode, 200);
    assert.equal((await q('SELECT COUNT(*)::int n FROM darkove_poukazy'))[0].n, 1);

    // Úhrada: opakování se stejným klíčem = jedna platba; jiný klíč = 409
    const uhrada = klic => zavolat('post', '/:id/platba', { params: { id: String(p.id) }, body: { klic, zpusob: 'prevod' } });
    assert.equal((await uhrada('uhrada-klic-0001')).statusCode, 200);
    assert.equal((await uhrada('uhrada-klic-0001')).body.opakovane, true);
    assert.equal((await uhrada('uhrada-klic-0002')).statusCode, 409);
    assert.deepEqual(await q("SELECT zdroj_typ, castka::int c FROM platby WHERE typ = 'prijem'"), [{ zdroj_typ: 'prodej', c: 1000 }]);
    assert.equal((await q('SELECT stav FROM poukazy_zadosti WHERE id = $1', [a.body.id]))[0].stav, 'vyrizena');
    assert.equal((await zavolat('get', '/overit/:kod', { params: { kod: p.kod } })).statusCode, 200);
    assert.equal((await zavolat('post', '/:id/platebni-pokyny', { params: { id: String(p.id) } })).statusCode, 409);

    // Účtenka jako u původního toku; Kontrola plateb bez rozdílů
    const prodeje = () => q('SELECT * FROM prodejna_prodeje ORDER BY id');
    const uctenka = (await prodeje())[0];
    assert.equal((await prodeje()).length, 1, 'opakované potvrzení nesmí založit druhou účtenku');
    assert.deepEqual([Number(uctenka.celkem), uctenka.platba], [1000, 'prevod']);
    assert.equal((await q('SELECT vydano_prodej_id FROM darkove_poukazy WHERE id = $1', [p.id]))[0].vydano_prodej_id, uctenka.id);
    const kontrola = async () => { const res = vytvoritRes(); await najitHandler(evidence, 'get', '/kontrola')({ params: {}, query: {} }, res); return res.body.rozdily; };

    // Částečné a potom plné čerpání v pokladně: do tržeb se podruhé nezapočte
    const prodat = async (klic, cena) => {
      const res = vytvoritRes();
      await najitHandler(prodejna, 'post', '/')({ params: {}, query: {}, body: { klic, potvrdit_duplicitu: true, platba: 'poukaz', poukaz_kod: p.kod, polozky: [{ produkt_id: 1, nazev: 'Sandál', velikost: '25', pocet: 1, cena }] } }, res);
      assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    };
    for (const [klic, cena, zbytek, stav] of [['cerpani-cast-1', 400, 600, 'aktivni'], ['cerpani-plne-1', 600, 0, 'pouzity']]) {
      await prodat(klic, cena);
      const po = (await q('SELECT zustatek::int, stav FROM darkove_poukazy WHERE id = $1', [p.id]))[0];
      assert.deepEqual([po.zustatek, po.stav], [zbytek, stav]);
    }
    const pouziti = (await zavolat('get', '/pouziti/vse')).body;
    assert.deepEqual(pouziti.map(x => x.zapocitano_pri_vydani), [true, true]);
    assert.deepEqual(await kontrola(), []);

    // EET beze změny pravidel: převod se neeviduje, hotově u pultu = tržba určená k čerpání
    assert.equal((await q('SELECT COUNT(*)::int n FROM eet_udalosti'))[0].n, 2, 'jen dvě čerpání, úhrada převodem bez události');
    const z3 = (await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-klic-0003' } })).body;
    const hot = await zavolat('post', '/:id/platba', { params: { id: String(z3.poukaz_id) }, body: { klic: 'uhrada-klic-0003', zpusob: 'hotovost' } });
    assert.equal(hot.statusCode, 200, JSON.stringify(hot.body));
    const u = await q("SELECT celk_trzba::int c, urceno_cerp_zuct::int u FROM eet_udalosti WHERE zdroj_typ = 'prodej' AND zdroj_id = $1", [hot.body.vydano_prodej_id]);
    assert.deepEqual(u, [{ c: 1000, u: 1000 }]);
    assert.equal((await q("SELECT COUNT(*)::int n FROM eet_udalosti WHERE zdroj_typ = 'poukaz'"))[0].n, 0);
    assert.deepEqual(await kontrola(), []);

    // Volná platba (hotově u pultu) přiřazená žádosti: jedna účtenka, žádná nová platba ani EET
    const volat = async (router, metoda, cesta, req) => { const res = vytvoritRes(); await najitHandler(router, metoda, cesta)({ params: {}, query: {}, ip: '10.6.7.' + (++ip), ...req }, res); assert.equal(res.statusCode, 200, JSON.stringify(res.body)); return res.body; };
    const pocty = async () => (await q('SELECT (SELECT COUNT(*) FROM platby)::int p, (SELECT COUNT(*) FROM eet_udalosti)::int e, (SELECT COUNT(*) FROM prodejna_prodeje)::int u'))[0];
    const z4 = (await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-klic-0004' } })).body;
    const volna = await volat(evidence, 'post', '/volna', { body: { klic: 'volna-klic-0001', zpusob: 'hotovost', castka: 1000, ucel: 'poukaz' } });
    const predV = await pocty();
    const telV = { params: { id: String(z4.poukaz_id) }, body: { klic: 'uhrada-volna-0001', platba_id: volna.id } };
    const v1 = (await zavolat('post', '/:id/platba', telV)).body;
    assert.equal((await zavolat('post', '/:id/platba', telV)).body.opakovane, true);
    assert.deepEqual(await pocty(), { p: predV.p, e: predV.e, u: predV.u + 1 });
    assert.deepEqual(await q('SELECT celkem::int c, platba FROM prodejna_prodeje WHERE id = $1', [v1.vydano_prodej_id]), [{ c: 1000, platba: 'hotovost' }]);
    assert.deepEqual(await kontrola(), []);
    const nahled = await volat(poukazy, 'get', '/:id/vraceni', { params: { id: String(z4.poukaz_id) } });
    assert.equal(nahled.lze, 1000, JSON.stringify(nahled));

    // Čerpání v e-shopu (částečné) a kombinované v pokladně (poukaz + doplatek)
    const nakup = (kod, pocet) => volat(objednavky, 'post', '/', { body: { jmeno: 'Jana Nováková', email: 'jana@example.test', telefon: '777123456', ulice: 'Dlouhá 1', mesto: 'Hulín', psc: '76824', doprava: 'osobni_odber', platba: 'prevod', poukaz_kod: kod, polozky: [{ produkt_id: 1, velikost: '25', pocet }] } });
    const zustatek = async id => (await q('SELECT zustatek::int z, stav FROM darkove_poukazy WHERE id = $1', [id]))[0];
    await nakup(v1.kod, 1);
    assert.deepEqual(await zustatek(z4.poukaz_id), { z: 500, stav: 'aktivni' });
    await volat(prodejna, 'post', '/', { body: { klic: 'cerpani-kombi-1', potvrdit_duplicitu: true, platba: 'poukaz', poukaz_kod: v1.kod, doplatek_platba: 'hotovost', polozky: [{ produkt_id: 1, nazev: 'Sandál', velikost: '25', pocet: 1, cena: 800 }] } });
    assert.deepEqual(await zustatek(z4.poukaz_id), { z: 0, stav: 'pouzity' });

    // E-shop kombinovaně: celý poukaz a zbytek se doplácí
    const z5 = (await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-klic-0005' } })).body;
    const v2 = await volat(poukazy, 'post', '/:id/platba', { params: { id: String(z5.poukaz_id) }, body: { klic: 'uhrada-klic-0005', zpusob: 'prevod' } });
    const obj = await nakup(v2.kod, 3);
    assert.deepEqual(await zustatek(z5.poukaz_id), { z: 0, stav: 'pouzity' });
    assert.equal((await q('SELECT celkem::int c FROM objednavky ORDER BY id DESC LIMIT 1'))[0].c, 500, JSON.stringify(obj));

    // Tržby: účtenky = 4 poukazy + jen doplatek; žádné čerpání se nezapočte podruhé
    assert.equal((await q('SELECT SUM(celkem)::int s FROM prodejna_prodeje WHERE platba <> \'poukaz\''))[0].s, 4 * 1000 + 300);
    assert.ok((await zavolat('get', '/pouziti/vse')).body.every(x => x.zapocitano_pri_vydani || x.prodej_id));
    assert.deepEqual(await kontrola(), []);

    // Volná platba z dřívějšího dne: přiřazení k poukazu z e-shopu je zatím zablokované, nic se nezapíše
    const z6 = (await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-klic-0006' } })).body;
    const stara2 = await volat(evidence, 'post', '/volna', { body: { klic: 'volna-klic-0006', zpusob: 'prevod', castka: 1000, prijato_at: new Date(Date.now() - 3 * 86400000).toISOString() } });
    const pred6 = await pocty();
    const r6 = await zavolat('post', '/:id/platba', { params: { id: String(z6.poukaz_id) }, body: { klic: 'uhrada-volna-0006', platba_id: stara2.id } });
    assert.equal(r6.statusCode, 409, JSON.stringify(r6.body));
    assert.deepEqual(await pocty(), pred6);
    assert.equal((await q('SELECT COUNT(*)::int n FROM platby_prirazeni WHERE poukaz_id = $1', [z6.poukaz_id]))[0].n, 0);
    assert.equal((await q('SELECT stav FROM darkove_poukazy WHERE id = $1', [z6.poukaz_id]))[0].stav, 'ceka_na_platbu');

    // PDF: opakované odeslání aktivního poukazu bez nové platby, účtenky a aktivace
    const cekat = async podminka => { for (let i = 0; i < 100 && !(await podminka()); i++) await new Promise(ok => setTimeout(ok, 20)); assert.ok(await podminka()); };
    const z7 = (await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-klic-0007' } })).body;
    const id7 = String(z7.poukaz_id);
    const radek7 = async () => (await q('SELECT * FROM darkove_poukazy WHERE id = $1', [id7]))[0];
    assert.equal((await zavolat('post', '/:id/poslat', { params: { id: id7 } })).statusCode, 409, 'nezaplacený poslat nejde');
    const puvodniFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('', { status: 500 });
    await q("INSERT INTO nastaveni (klic, hodnota) VALUES ('poukazVzhled', $1)", [JSON.stringify({ klasicky: { url: 'https://res.cloudinary.com/demo/image/upload/p.png' } })]);
    await volat(poukazy, 'post', '/:id/platba', { params: { id: id7 }, body: { klic: 'uhrada-klic-0007', zpusob: 'prevod' } });
    // obrázek nejde stáhnout: kód odejde bez PDF, chyba se zapíše
    await cekat(async () => !!(await radek7()).odeslani_chyba);
    assert.match((await radek7()).odeslani_chyba, /PDF/);
    assert.equal(maily.filter(m => m.jmeno === 'odeslat_poukaz_zakaznikovi').at(-1).priloha, null);
    assert.ok((await radek7()).kod_odeslan_at);
    const pred7 = await pocty(), maily7 = maily.length;
    assert.equal((await zavolat('post', '/:id/poslat', { params: { id: id7 } })).statusCode, 502);
    assert.equal(maily.length, maily7, 'ruční odeslání bez PDF nepošle nic');
    globalThis.fetch = async () => new Response(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64'));
    try {
      emailSpadne = true;
      assert.equal((await zavolat('post', '/:id/poslat', { params: { id: id7 } })).statusCode, 502);
      assert.match((await radek7()).odeslani_chyba, /E-mail/);
      emailSpadne = false;
      assert.equal((await zavolat('post', '/:id/poslat', { params: { id: id7 } })).statusCode, 200);
    } finally { globalThis.fetch = puvodniFetch; }
    assert.match(maily.at(-1).priloha.filename, /\.pdf$/);
    assert.equal(Buffer.from(maily.at(-1).priloha.content, 'base64').subarray(0, 5).toString(), '%PDF-');
    assert.equal((await radek7()).odeslani_chyba, null);
    assert.deepEqual(await pocty(), pred7);

    // Zamítnutí zruší neaktivní poukaz, zaplacený nechá
    const z2 = (await zavolat('post', '/zadost', { body: { ...telo, klic: 'zadost-klic-0002' } })).body;
    assert.equal((await zavolat('patch', '/zadosti/:id/stav', { params: { id: String(z2.id) }, body: { stav: 'zamitnuta' } })).statusCode, 200);
    assert.equal((await q('SELECT stav FROM darkove_poukazy WHERE id = $1', [z2.poukaz_id]))[0].stav, 'zruseny');
    await zavolat('patch', '/zadosti/:id/stav', { params: { id: String(a.body.id) }, body: { stav: 'zamitnuta' } });
    assert.equal((await q('SELECT stav FROM darkove_poukazy WHERE id = $1', [p.id]))[0].stav, 'pouzity');

    // Blokace nových žádostí při nasazení: 503 s hláškou, nic se nezaloží ani neodešle
    const predBlokaci = (await q('SELECT COUNT(*)::int AS n FROM darkove_poukazy'))[0].n, mailyPred = maily.length;
    const zadostB = { eshop_verze: 2, klic: 'blokace-klic-0001', hodnota: 500, kupujici_jmeno: 'Eva', kupujici_email: 'eva@example.test' };
    process.env.POUKAZY_ZADOSTI_VYPNUTE = 'true';
    try {
      const r = await zavolat('post', '/zadost', { body: zadostB });
      assert.equal(r.statusCode, 503);
      assert.match(r.body.chyba, /pozastavené/);
    } finally { delete process.env.POUKAZY_ZADOSTI_VYPNUTE; }
    assert.equal((await q('SELECT COUNT(*)::int AS n FROM darkove_poukazy'))[0].n, predBlokaci);
    assert.equal(maily.length, mailyPred);
    assert.equal((await zavolat('post', '/zadost', { body: zadostB })).statusCode, 200, 'po vypnutí blokace žádost projde');

    // Stará stránka e-shopu (bez eshop_verze) nic nezaloží ani neodešle
    const predStarou = (await q('SELECT COUNT(*)::int AS n FROM poukazy_zadosti'))[0].n, mailyStara = maily.length;
    const stara409 = await zavolat('post', '/zadost', { body: { ...zadostB, eshop_verze: undefined, klic: 'stara-stranka-1' } });
    assert.equal(stara409.statusCode, 409);
    assert.match(stara409.body.chyba, /Obnovte/);
    assert.equal((await q('SELECT COUNT(*)::int AS n FROM poukazy_zadosti'))[0].n, predStarou);
    assert.equal(maily.length, mailyStara);

    // Staré okno adminu (bez admin_verze) žádný e-shopový poukaz nevydá; prodejna bez omezení
    const pocetPoukazu = async () => (await q('SELECT COUNT(*)::int AS n FROM darkove_poukazy'))[0].n;
    const vydani = { hodnota: 500, zakoupeno_kde: 'eshop', kupujici_email: 'eva@example.test', platba: 'prevod', vzhled: 'klasicky' };
    const predVydanim = await pocetPoukazu();
    const odmitnuto = await zavolat('post', '/', { body: { ...vydani, klic: 'stary-admin-0001' } });
    assert.equal(odmitnuto.statusCode, 409, JSON.stringify(odmitnuto.body));
    assert.match(odmitnuto.body.chyba, /Obnovte/);
    assert.equal(await pocetPoukazu(), predVydanim);
    assert.equal((await zavolat('post', '/', { body: { ...vydani, zakoupeno_kde: 'prodejna', platba: 'hotovost', klic: 'prodejna-0001' } })).statusCode, 200);

    // Žádost s předpřipraveným poukazem druhý nedostane
    const linked = (await q('SELECT id FROM poukazy_zadosti WHERE poukaz_id IS NOT NULL ORDER BY id DESC LIMIT 1'))[0];
    assert.equal((await zavolat('post', '/', { body: { ...vydani, admin_verze: 2, zadost_id: linked.id, klic: 'vazba-linked-1' } })).statusCode, 409);

    // Starší žádost: souběžná vydání dvěma klíči = právě jeden poukaz s vazbou
    const [starsi] = await q("INSERT INTO poukazy_zadosti (hodnota, kupujici_jmeno, kupujici_email) VALUES (500, 'Eva', 'eva@example.test') RETURNING id");
    const predSoubehem = await pocetPoukazu();
    const oba = await Promise.all(['soubeh-klic-0001', 'soubeh-klic-0002'].map(klic => zavolat('post', '/', { body: { ...vydani, admin_verze: 2, zadost_id: starsi.id, klic } })));
    assert.deepEqual(oba.map(r => r.statusCode).sort(), [200, 409], JSON.stringify(oba.map(r => r.body)));
    assert.equal(await pocetPoukazu(), predSoubehem + 1);
    const [po1] = await q('SELECT stav, poukaz_id FROM poukazy_zadosti WHERE id = $1', [starsi.id]);
    assert.deepEqual([po1.stav, po1.poukaz_id], ['vyrizena', oba.find(r => r.statusCode === 200).body.id]);
    // Opakování úspěšného klíče vrátí tentýž poukaz
    const vitez = oba[0].statusCode === 200 ? 'soubeh-klic-0001' : 'soubeh-klic-0002';
    const znovu = await zavolat('post', '/', { body: { ...vydani, admin_verze: 2, zadost_id: starsi.id, klic: vitez } });
    assert.equal(znovu.body.id, po1.poukaz_id, JSON.stringify(znovu.body));

    // Opakovaný nákup stejného zákazníka za stejnou částku (ruční vydání bez žádosti) projde
    assert.equal((await zavolat('post', '/', { body: { ...vydani, admin_verze: 2, klic: 'opakovany-nakup-1' } })).statusCode, 200);
    // Plastová karta admin_verze nepotřebuje (řeší ji vlastní pravidla karet)
    const karta = await zavolat('post', '/', { body: { ...vydani, karta_ean: 'neznama-karta', klic: 'karta-klic-0001' } });
    assert.equal(karta.statusCode, 400);
    assert.match(karta.body.chyba, /Karta nebyla nalezena/);
  } finally {
    require('../lib/eetUdalosti').nastavitKonfiguraci(null);
    console.log = puvodniLog;
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
