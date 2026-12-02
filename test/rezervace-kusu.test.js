// Rezervace k vyzkoušení s podrženým kusem (lib/rezervaceKusu.js, napojení v index.js),
// informace u tlačítka Do košíku a okno rezervace v e-shopu, Uvolnit kus v adminu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const rk = require('../lib/rezervaceKusu');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';
const KOREN = path.join(__dirname, '..');
const cist = f => fs.readFileSync(path.join(KOREN, f), 'utf8');
const ESHOP = cist('eshop.html');
const ADMIN = cist('admin.html');
const INDEX = cist('index.js');

function vytahnout(html, nazev) {
  const start = html.indexOf(`function ${nazev}(`);
  assert.ok(start !== -1, nazev);
  let hloubka = 0;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    if (html[i] === '{') hloubka++;
    else if (html[i] === '}' && --hloubka === 0) return (html.slice(start - 6, start) === 'async ' ? 'async ' : '') + html.slice(start, i + 1);
  }
  throw new Error('konec ' + nazev);
}

test('bota z požadavku: bez boty null, jinak ověřené id a velikost', () => {
  assert.equal(rk.botaZPozadavku({ slot_id: 1 }), null);
  assert.deepEqual(rk.botaZPozadavku({ produkt_id: 12, velikost: 27 }), { produkt_id: 12, velikost: '27' });
  assert.deepEqual(rk.botaZPozadavku({ produkt_id: '12', velikost: '27,5' }), { produkt_id: 12, velikost: '27.5' });
  for (const spatne of [{ produkt_id: 0, velikost: 27 }, { produkt_id: 12 }, { produkt_id: 12, velikost: '27; DROP' }, { velikost: 27 }, { produkt_id: 1.5, velikost: 27 }]) {
    assert.ok(rk.botaZPozadavku(spatne).chyba, JSON.stringify(spatne));
  }
});

test('poznámka rezervace: bota na prvním řádku, poznámka zákaznice pod ní', () => {
  assert.equal(rk.poznamkaSBotou('Froddo Classic, vel. 27', ''), '👟 K vyzkoušení: Froddo Classic, vel. 27 – kus vám podržíme do konce dne termínu.');
  assert.equal(rk.poznamkaSBotou('Froddo Classic, vel. 27', ' i o číslo větší ').split('\n')[1], 'i o číslo větší');
  assert.equal(rk.popisBoty({ znacka: 'Froddo', nazev: 'Classic' }, '27'), 'Froddo Classic, vel. 27');
});

test('index.js: rezervace drží kus v jedné transakci, zrušení a uvolnění ho vrací, propadlé se uvolňují', () => {
  const post = INDEX.slice(INDEX.indexOf("app.post('/api/rezervace',"), INDEX.indexOf("app.post('/api/rezervace/:id/uvolnit-kus'"));
  // pořadí zámků: termín -> sklad, vše před COMMIT
  assert.ok(post.indexOf('FOR UPDATE') < post.indexOf('podrzetKus(client, bota)'));
  assert.ok(post.indexOf('zapsatPodrzeni(') < post.indexOf("COMMIT"));
  assert.match(post, /e instanceof rezervaceKusu\.ChybaRezervace\) return res\.status\(e\.status\)/);
  assert.doesNotMatch(post, /res\.status\(500\)\.json\(\{ chyba: e\.message \}\)/);
  const zruseni = INDEX.slice(INDEX.indexOf("app.post('/rezervace/zrusit/:token'"), INDEX.indexOf("app.patch('/api/rezervace/:id/stav'"));
  assert.match(zruseni, /uvolnitKus\(client, rez\.rows\[0\]\.id, 'zrusena'\)/);
  const patch = INDEX.slice(INDEX.indexOf("app.patch('/api/rezervace/:id/stav'"), INDEX.indexOf('vsePripraveno().then'));
  assert.match(patch, /if \(stav === 'zrusena'\) \{[\s\S]*uvolnitKus\(client, rez\.rows\[0\]\.id, 'zrusena'\)/);
  assert.match(INDEX, /app\.post\('\/api\/rezervace\/:id\/uvolnit-kus', vyzadovatAdmina,/);
  assert.match(INDEX, /setInterval\(uvolnitPropadleRezervace, 15 \* 60 \* 1000\)\.unref\(\)/);
  assert.match(INDEX, /await rezervaceKusu\.migrovat\(pool\);/);
});

test('e-shop: informace u Do košíku odpovídají VOP a řídí se vybranou velikostí', () => {
  const vop = cist('obchodni-podminky.html');
  assert.match(vop, /Zboží skladem odešleme do 2 pracovních dnů od připsání platby \(u dobírky od přijetí objednávky\), zboží „u dodavatele“ do 7–14 dnů/);
  const prvky = {};
  const el = id => (prvky[id] = prvky[id] || { hidden: false, textContent: '' });
  const sandbox = {
    document: { getElementById: el },
    nastaveniDopravy: { metody: [{ kod: 'zasilkovna' }, { kod: 'osobni_odber' }] },
    jeSkladem: v => v.dostupnost !== 'dodavatel',
    jeBota: () => true,
    aktivniProdukt: { velikosti: [{ velikost: 26, dostupnost: 'skladem' }, { velikost: 27, dostupnost: 'dodavatel' }] },
    vybranaVelikost: null
  };
  vm.createContext(sandbox);
  vm.runInContext(vytahnout(ESHOP, 'vykreslitVyhodyDetailu'), sandbox);
  vm.runInContext('vykreslitVyhodyDetailu()', sandbox);
  assert.equal(prvky.detailVyhodaProdejna.hidden, false);
  assert.equal(prvky.detailVyhodaOdber.hidden, false);
  assert.match(prvky.detailVyhodaOdeslani.textContent, /do 2 pracovních dnů \(na dobírku od objednání, převodem od připsání platby\)/);
  sandbox.vybranaVelikost = 27; // jen u dodavatele: nejde vyzkoušet, jiná lhůta
  vm.runInContext('vykreslitVyhodyDetailu()', sandbox);
  assert.equal(prvky.detailVyhodaProdejna.hidden, true);
  assert.match(prvky.detailVyhodaOdeslani.textContent, /u dodavatele – odešleme ji do 7–14 dnů/);
  sandbox.nastaveniDopravy = { metody: [{ kod: 'zasilkovna' }] }; // osobní odběr vypnutý -> bez "0 Kč"
  sandbox.vybranaVelikost = 26;
  vm.runInContext('vykreslitVyhodyDetailu()', sandbox);
  assert.equal(prvky.detailVyhodaOdber.hidden, true);
  // statické texty u tlačítka
  const blok = ESHOP.slice(ESHOP.indexOf('id="detailVyhody"'), ESHOP.indexOf('id="detailNozicka"'));
  assert.match(blok, /Skladem na prodejně v Hulíně<\/strong> – můžete si <span id="detailVyhodaCo">boty<\/span> nezávazně rezervovat a přijít vyzkoušet<span id="detailVyhodaOdber"> \(osobní odběr 0 Kč\)<\/span>/);
  assert.match(blok, /Nevhodnou velikost můžete vrátit do 14 dnů\./);
  assert.doesNotMatch(blok, /vyměnit|12:00/);
  assert.match(blok, /onclick="otevritRezervaciBoty\(\)"/);
  // vykreslí se při otevření detailu i výběru velikosti
  assert.match(vytahnout(ESHOP, 'vybrVelikost'), /vykreslitVyhodyDetailu\(\);\s*\}$/);
  const detail = ESHOP.slice(ESHOP.indexOf('function openDetail('), ESHOP.indexOf('function prepnoutMereni('));
  assert.match(detail, /vykreslitVyhodyDetailu\(\);\s*modal\.classList\.add\('open'\);/);
});

test('e-shop: volné termíny jen budoucí a neobsazené, seřazené', () => {
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(vytahnout(ESHOP, 'denTerminu') + '\n' + vytahnout(ESHOP, 'volneTerminy'), sandbox);
  // DATE ze serveru v UTC (Render) i v českém čase (půlnoc = 23:00Z předchozího dne)
  assert.equal(vm.runInContext('denTerminu("2026-12-04T00:00:00.000Z")', sandbox), '2026-12-04');
  assert.equal(vm.runInContext('denTerminu("2026-12-03T23:00:00.000Z")', sandbox), '2026-12-04');
  assert.equal(vm.runInContext('denTerminu("2026-12-04")', sandbox), '2026-12-04');
  const sloty = [
    { id: 1, datum: '2026-12-02T00:00:00.000Z', cas_od: '09:00:00', obsazeno: false },
    { id: 2, datum: '2026-12-01T23:00:00.000Z', cas_od: '14:00:00', obsazeno: false },
    { id: 3, datum: '2026-12-05', cas_od: '10:00:00', obsazeno: true },
    { id: 4, datum: '2026-12-04', cas_od: '10:00:00', obsazeno: false },
    { id: 5, datum: '2026-12-01', cas_od: '10:00:00', obsazeno: false },
    { id: 6, datum: '2026-12-03', cas_od: '08:30:00', obsazeno: false }
  ];
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('volneTerminy', sandbox)(sloty, '2026-12-02', '11:30'))).map(s => s.id), [2, 6, 4]);
  assert.deepEqual(JSON.parse(JSON.stringify(vm.runInContext('volneTerminy', sandbox)(null, '2026-12-02', '11:30'))), []);
});

test('e-shop: rezervace posílá botu a velikost, kontroluje údaje a nic osobního nehlásí do měření', () => {
  const otevrit = vytahnout(ESHOP, 'otevritRezervaciBoty');
  assert.match(otevrit, /if \(!vel\) \{[\s\S]*Nejdříve prosím vyberte velikost/);
  assert.match(otevrit, /if \(!jeSkladem\(vel\)\)/);
  const odeslat = vytahnout(ESHOP, 'odeslatRezervaciBoty');
  assert.match(odeslat, /produkt_id: vel\.produkt_id, velikost: vel\.velikost/);
  assert.match(odeslat, /webova_stranka: document\.getElementById\('rezBotyWeb'\)\.value/);
  assert.match(odeslat, /TELEFON_RE\.test\(telefon\)/);
  assert.match(odeslat, /EMAIL_RE\.test\(email\)/);
  assert.match(odeslat, /hlasit\('rezervace', \{ produkt: produkt\.slug \|\| undefined, produkt_id: vel\.produkt_id, velikost: vel\.velikost \}\)/);
  assert.match(ESHOP, /id="modalRezervaceBoty"[\s\S]*obchodni-podminky\.html#gdpr[\s\S]*class="honeypot-pole"/);
});

test('admin: u rezervace bota a stav kusu, tlačítko Uvolnit kus; pohyby skladu s rezervací', () => {
  const render = vytahnout(ADMIN, 'renderRezervace');
  assert.match(render, /r\.kus_drzen \? `<button class="btn btn-outline btn-sm" onclick="uvolnitKusRezervace\(\$\{r\.id\}\)"/);
  assert.match(render, /escH\(r\.bota\)/);
  assert.match(vytahnout(ADMIN, 'uvolnitKusRezervace'), /'\/rezervace\/' \+ id \+ '\/uvolnit-kus', \{ method: 'POST' \}/);
  assert.match(ADMIN, /rezervace:'📅 Podrženo \(rezervace\)', rezervace_vraceni:'↩️ Z rezervace zpět'/);
});

test('PostgreSQL: podržení kusu, vyprodáno, zrušení jen jednou, ruční uvolnění, propadlé, hláška pokladny', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'rezkustest_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}` });
  try {
    await pool.query(`
      CREATE TABLE rezervace_sloty (id SERIAL PRIMARY KEY, datum DATE NOT NULL, cas_od TIME, cas_do TIME, obsazeno BOOLEAN DEFAULT FALSE);
      CREATE TABLE rezervace (id SERIAL PRIMARY KEY, slot_id INTEGER REFERENCES rezervace_sloty(id), jmeno TEXT, telefon TEXT, email TEXT, poznamka TEXT, stav TEXT DEFAULT 'cekajici');
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, nazev TEXT, znacka TEXT, na_eshopu BOOLEAN DEFAULT true);
      CREATE TABLE sklad (produkt_id INT, velikost REAL, pocet_kusu INT, dostupnost TEXT DEFAULT 'skladem');
      CREATE TABLE pohyby_skladu (id SERIAL PRIMARY KEY, produkt_id INT, velikost TEXT, typ TEXT, pocet INT, poznamka TEXT);
      INSERT INTO produkty (nazev, znacka, na_eshopu) VALUES ('Classic', 'Froddo', true), ('Skrytá', 'X', false);
      INSERT INTO sklad VALUES (1, 27.5, 1, 'skladem'), (1, 28, 5, 'dodavatel'), (2, 27, 3, 'skladem');
      INSERT INTO rezervace_sloty (datum, cas_od, cas_do) VALUES
        ((NOW() AT TIME ZONE 'Europe/Prague')::date + 1, '10:00', '10:30'),
        ((NOW() AT TIME ZONE 'Europe/Prague')::date + 1, '11:00', '11:30'),
        ((NOW() AT TIME ZONE 'Europe/Prague')::date - 1, '10:00', '10:30');`);
    await rk.migrovat(pool);
    await rk.migrovat(pool); // opakovaně bez chyby
    const sklad = async (id, vel) => Number((await pool.query('SELECT pocet_kusu FROM sklad WHERE produkt_id = $1 AND velikost = $2', [id, vel])).rows[0].pocet_kusu);
    // stejný průběh jako POST /api/rezervace v index.js
    const rezervovat = async (slot, bota) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await c.query('SELECT * FROM rezervace_sloty WHERE id = $1 FOR UPDATE', [slot]);
        const popis = await rk.podrzetKus(c, bota);
        const r = (await c.query('INSERT INTO rezervace (slot_id, jmeno, poznamka) VALUES ($1, $2, $3) RETURNING *', [slot, 'Jana Nováková', rk.poznamkaSBotou(popis, '')])).rows[0];
        await rk.zapsatPodrzeni(c, r, bota, popis);
        await c.query('COMMIT');
        return r.id;
      } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
    };
    const vTransakci = async fn => { const c = await pool.connect(); try { await c.query('BEGIN'); const v = await fn(c); await c.query('COMMIT'); return v; } finally { c.release(); } };

    const id1 = await rezervovat(1, rk.botaZPozadavku({ produkt_id: 1, velikost: 27.5 }));
    assert.equal(await sklad(1, 27.5), 0);
    const r1 = (await pool.query('SELECT * FROM rezervace WHERE id = $1', [id1])).rows[0];
    assert.deepEqual([r1.produkt_id, r1.velikost, r1.bota, r1.kus_drzen], [1, '27.5', 'Froddo Classic, vel. 27.5', true]);
    assert.match(r1.poznamka, /^👟 K vyzkoušení: Froddo Classic, vel\. 27\.5/);
    // poslední kus je podržený: druhá rezervace neprojde a nic se neuloží
    await assert.rejects(rezervovat(2, { produkt_id: 1, velikost: '27.5' }), e => e instanceof rk.ChybaRezervace && e.status === 409 && /vyprodala/.test(e.message));
    await assert.rejects(rezervovat(2, { produkt_id: 1, velikost: '28' }), /jen u dodavatele/);
    await assert.rejects(rezervovat(2, { produkt_id: 2, velikost: '27' }), /není v nabídce/);
    await assert.rejects(rezervovat(2, { produkt_id: 9, velikost: '27' }), /není v nabídce/);
    assert.equal(Number((await pool.query('SELECT COUNT(*) FROM rezervace')).rows[0].count), 1);
    // pokladna: kdo kus drží
    assert.deepEqual((await rk.drzeneKusy(pool, 1, 27.5)).map(d => d.jmeno), ['Jana Nováková']);

    // zrušení vrátí kus přesně jednou
    assert.equal(await vTransakci(c => rk.uvolnitKus(c, id1, 'zrusena')), true);
    assert.equal(await vTransakci(c => rk.uvolnitKus(c, id1, 'zrusena')), false);
    assert.equal(await sklad(1, 27.5), 1);
    assert.equal((await pool.query('SELECT kus_uvolneni FROM rezervace WHERE id = $1', [id1])).rows[0].kus_uvolneni, 'rezervace zrušena');
    assert.deepEqual((await rk.drzeneKusy(pool, 1, 27.5)), []);

    // ruční uvolnění (zákaznice přišla) a propadlý termín
    const id2 = await rezervovat(2, { produkt_id: 1, velikost: '27.5' });
    assert.equal(await vTransakci(c => rk.uvolnitKus(c, id2, 'rucne')), true);
    const id3 = await rezervovat(3, { produkt_id: 1, velikost: '27.5' }); // včerejší termín (v aplikaci ho e-shop nenabídne)
    assert.equal(await sklad(1, 27.5), 0);
    assert.equal(await rk.uvolnitPropadle(pool), 1);
    assert.equal(await rk.uvolnitPropadle(pool), 0);
    assert.equal(await sklad(1, 27.5), 1);
    assert.equal((await pool.query('SELECT kus_uvolneni FROM rezervace WHERE id = $1', [id3])).rows[0].kus_uvolneni, 'skončil den termínu');

    const pohyby = (await pool.query('SELECT typ, pocet, poznamka FROM pohyby_skladu ORDER BY id')).rows;
    assert.deepEqual(pohyby.map(p => p.typ), ['rezervace', 'rezervace_vraceni', 'rezervace', 'rezervace_vraceni', 'rezervace', 'rezervace_vraceni']);
    assert.equal(pohyby[0].poznamka, `Rezervace k vyzkoušení #${id1}`);
    assert.equal(pohyby[1].poznamka, `Rezervace #${id1}: rezervace zrušena`);
  } finally {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
