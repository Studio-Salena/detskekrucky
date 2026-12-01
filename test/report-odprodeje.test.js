// Reporty -> Odprodej: výpočet (lib/reportOdprodeje.js), route a záložka v adminu.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sestavitReport, porovnatVelikosti, OSTATNI, BEZ_KATEGORIE } = require('../lib/reportOdprodeje');

const KOREN = path.join(__dirname, '..');
const cist = f => fs.readFileSync(path.join(KOREN, f), 'utf8');

const KATEGORIE = [
  { slug: 'sandalky', nazev: 'Sandálky', poradi: 2 },
  { slug: 'zimni', nazev: 'Zimní boty', poradi: 1 }
];

test('odprodej: e-shop a prodejna, průměr kusů i hodnoty, sleva rozpočítaná na položky', () => {
  const r = sestavitReport({
    eshop: [
      // objednávka 1: 2 páry, sleva z kódu 200 Kč
      { objednavka_id: 1, promo_sleva: '200', produkt_id: 10, kategorie: 'zimni', velikost: '25', pocet: 1, cena: '1200' },
      { objednavka_id: 1, promo_sleva: '200', produkt_id: 11, kategorie: 'sandalky', velikost: '26', pocet: 1, cena: '800' }
    ],
    prodejna: [
      // účtenka: 1 pár bez slevy
      { id: 5, sleva: '0', polozky: [{ produkt_id: 10, velikost: '25', pocet: 1, cena: 1000, nazev: 'Zimní' }] },
      // prodej poukazu - není nákup zboží
      { id: 6, sleva: '0', polozky: [{ nazev: 'Dárkový poukaz', typ: 'poukaz', pocet: 1, cena: 1000, poukaz_kod: 'ABC' }] },
      // ruční položka bez produktu + pár ve slevě 10 %
      { id: 7, sleva: '100', polozky: [{ nazev: 'Ponožky', pocet: 2, cena: 100 }, { produkt_id: 11, velikost: '26', pocet: 1, cena: 800 }] }
    ],
    vratky: [{ id: 1, polozky: [{ produkt_id: 10, velikost: '25', pocet: 1, cena: 1000 }] }],
    produkty: [{ id: 10, kategorie: 'zimni' }, { id: 11, kategorie: 'sandalky' }],
    kategorie: KATEGORIE
  });

  assert.equal(r.souhrn.nakupy, 3);
  assert.equal(r.souhrn.kusy, 6); // 2 + 1 + (2 ponožky + 1 pár)
  assert.equal(r.souhrn.hodnota, 1800 + 1000 + 900);
  assert.equal(r.souhrn.prumer_kusu, 2);
  assert.equal(r.souhrn.prumer_hodnota, Math.round(3700 / 3));
  assert.deepEqual(
    { n: r.souhrn.eshop.nakupy, k: r.souhrn.eshop.prumer_kusu, h: r.souhrn.eshop.prumer_hodnota },
    { n: 1, k: 2, h: 1800 });
  assert.deepEqual(
    { n: r.souhrn.prodejna.nakupy, k: r.souhrn.prodejna.prumer_kusu, h: r.souhrn.prodejna.prumer_hodnota },
    { n: 2, k: 2, h: 950 });
  assert.deepEqual(r.souhrn.rozlozeni, { jeden: 1, dva: 1, tri_a_vic: 1 });
  assert.deepEqual(r.souhrn.vraceno, { vratky: 1, kusy: 1, hodnota: 1000 });

  const radek = (k, v) => r.radky.find(x => x.kategorie === k && x.velikost === v);
  assert.deepEqual(radek('zimni', '25'), { kategorie: 'zimni', velikost: '25', kusy_eshop: 1, kusy_prodejna: 1, trzba: 1080 + 1000, vraceno: 1 });
  assert.equal(radek('sandalky', '26').trzba, 720 + 720);
  assert.equal(radek(OSTATNI, '').kusy_prodejna, 2);
  assert.equal(radek(OSTATNI, '').trzba, 180);

  // pořadí kategorií podle nastavení, ostatní na konci
  assert.deepEqual(r.kategorie.map(k => k.nazev), ['Zimní boty', 'Sandálky', 'Ostatní (položky bez produktu)']);
  assert.deepEqual(r.velikosti, ['25', '26']);
});

test('odprodej: prázdné období a produkt bez kategorie', () => {
  const prazdny = sestavitReport({ eshop: [], prodejna: [], vratky: [], produkty: [], kategorie: KATEGORIE });
  assert.equal(prazdny.souhrn.nakupy, 0);
  assert.equal(prazdny.souhrn.prumer_kusu, null);
  assert.equal(prazdny.souhrn.prumer_hodnota, null);
  assert.deepEqual(prazdny.radky, []);

  const r = sestavitReport({
    eshop: [{ objednavka_id: 1, promo_sleva: 0, produkt_id: 3, kategorie: null, velikost: ' 24 ', pocet: 2, cena: 500 }],
    prodejna: [{ id: 1, sleva: null, polozky: 'poškozený záznam' }],
    vratky: [],
    produkty: [],
    kategorie: KATEGORIE
  });
  assert.equal(r.souhrn.nakupy, 1);
  assert.equal(r.radky[0].kategorie, BEZ_KATEGORIE);
  assert.equal(r.radky[0].velikost, '24');
  assert.equal(r.kategorie[0].nazev, 'Bez kategorie');
});

test('odprodej: sleva nikdy nevyjde záporně a nepřesáhne hodnotu zboží', () => {
  const r = sestavitReport({
    eshop: [],
    prodejna: [{ id: 1, sleva: 5000, polozky: [{ produkt_id: 1, velikost: '30', pocet: 1, cena: 900 }] }],
    vratky: [], produkty: [{ id: 1, kategorie: 'zimni' }], kategorie: KATEGORIE
  });
  assert.equal(r.souhrn.hodnota, 0);
  assert.equal(r.radky[0].trzba, 0);
});

test('odprodej: velikosti se řadí číselně, text na konec', () => {
  assert.deepEqual(['30', 'S', '25.5', '9', '25', '26/27'].sort(porovnatVelikosti), ['9', '25', '25.5', '26/27', '30', 'S']);
});

test('odprodej: route je za heslem a zaregistrovaná, admin má záložku', () => {
  const route = cist('routes/reporty.js');
  assert.match(route, /router\.use\(vyzadovatAdmina\)/);
  assert.match(route, /stav <> 'zrusena'/);
  assert.match(cist('index.js'), /app\.use\('\/api\/reporty', reportyRoutes\)/);
  const admin = cist('admin.html');
  assert.match(admin, /showPage\('reporty',this,'odprodej'\)/);
  assert.match(admin, /<div data-pohled="odprodej">/);
  assert.match(admin, /\/reporty\/odprodej\?od=/);
});

const URL_DB = process.env.TEST_PG_URL;
process.env.ADMIN_HESLO = process.env.ADMIN_HESLO || 'test-heslo';

test('API proti PostgreSQL: období v českém čase, bez zrušených, admin ochrana', { skip: URL_DB ? false : 'TEST_PG_URL není nastavená' }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'odprodejtest_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}` });
  const routePath = require.resolve('../routes/reporty.js');
  const poolPath = require.resolve('../db/pool');
  try {
    await pool.query(`
      CREATE TABLE kategorie (id SERIAL PRIMARY KEY, slug TEXT, nazev TEXT, poradi INTEGER);
      INSERT INTO kategorie (slug, nazev, poradi) VALUES ('zimni', 'Zimní boty', 1), ('sandalky', 'Sandálky', 2);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, kategorie TEXT);
      INSERT INTO produkty (id, kategorie) VALUES (1, 'zimni'), (2, 'sandalky');
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT, promo_sleva NUMERIC NOT NULL DEFAULT 0, vytvoreno TIMESTAMPTZ DEFAULT NOW());
      CREATE TABLE objednavky_polozky (id SERIAL PRIMARY KEY, objednavka_id INTEGER, produkt_id INTEGER, velikost TEXT, pocet INTEGER, cena NUMERIC);
      -- 1. 12. 2026 00:30 v Praze = 30. 11. 23:30 UTC -> patří do prosince
      INSERT INTO objednavky (id, stav, promo_sleva, vytvoreno) VALUES
        (1, 'nova', 100, '2026-11-30T23:30:00Z'), (2, 'zrusena', 0, '2026-12-01T10:00:00Z'), (3, 'nova', 0, '2026-11-30T22:30:00Z');
      INSERT INTO objednavky_polozky (objednavka_id, produkt_id, velikost, pocet, cena) VALUES
        (1, 1, '25', 1, 1000), (2, 1, '25', 5, 1000), (3, 2, '26', 1, 700);
      CREATE TABLE prodejna_prodeje (id SERIAL PRIMARY KEY, datum TIMESTAMPTZ NOT NULL DEFAULT NOW(), polozky JSONB NOT NULL, sleva NUMERIC DEFAULT 0);
      INSERT INTO prodejna_prodeje (datum, polozky, sleva) VALUES
        ('2026-12-02T09:00:00Z', '[{"produkt_id": 2, "velikost": "27", "pocet": 2, "cena": 600, "nazev": "Sandál"}]', 0),
        ('2026-12-02T10:00:00Z', '[{"nazev": "Poukaz", "typ": "poukaz", "pocet": 1, "cena": 500}]', 0);
      CREATE TABLE vratky (id SERIAL PRIMARY KEY, polozky JSONB NOT NULL, vytvoreno TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO vratky (polozky, vytvoreno) VALUES ('[{"produkt_id": 2, "velikost": "27", "pocet": 1, "cena": 600}]', '2026-12-03T09:00:00Z');`);
    delete require.cache[routePath];
    require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
    const router = require(routePath);
    const express = require('express');
    const app = express();
    app.use('/api/reporty', router);
    const server = app.listen(0);
    const url = `http://127.0.0.1:${server.address().port}/api/reporty/odprodej`;
    try {
      assert.equal((await fetch(`${url}?od=2026-12-01&do=2026-12-31`)).status, 403);
      const H = { 'x-admin-heslo': process.env.ADMIN_HESLO };
      assert.equal((await fetch(`${url}?od=2026-12-31&do=2026-12-01`, { headers: H })).status, 400);
      const r = await fetch(`${url}?od=2026-12-01&do=2026-12-31`, { headers: H });
      assert.equal(r.status, 200);
      const d = await r.json();
      assert.equal(d.souhrn.nakupy, 2);
      assert.equal(d.souhrn.kusy, 3);
      assert.equal(d.souhrn.hodnota, 900 + 1200);
      assert.equal(d.souhrn.prumer_kusu, 1.5);
      assert.equal(d.souhrn.prumer_hodnota, 1050);
      assert.deepEqual(d.souhrn.vraceno, { vratky: 1, kusy: 1, hodnota: 600 });
      assert.deepEqual(d.kategorie.map(k => k.nazev), ['Zimní boty', 'Sandálky']);
      assert.deepEqual(d.velikosti, ['25', '27']);
      const s27 = d.radky.find(x => x.velikost === '27');
      assert.deepEqual([s27.kusy_prodejna, s27.vraceno, s27.trzba], [2, 1, 1200]);
    } finally {
      server.close();
    }
  } finally {
    delete require.cache[poolPath];
    delete require.cache[routePath];
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});

test('admin: nejprodávanější velikost podle kusů, shoda více velikostí, filtr kategorie', () => {
  const vm = require('node:vm');
  const html = cist('admin.html');
  const vytahnout = nazev => {
    const start = html.indexOf(`function ${nazev}(`);
    assert.ok(start !== -1, nazev);
    let h = 0;
    for (let i = html.indexOf('{', start); i < html.length; i++) {
      if (html[i] === '{') h++;
      else if (html[i] === '}' && --h === 0) return html.slice(start, i + 1);
    }
  };
  const prvky = {
    odpKategorieVyber: { value: '*', selectedOptions: [{ textContent: 'Zimní boty' }] },
    odpVelikosti: { innerHTML: '' },
    odpTopVelikosti: { innerHTML: '', hidden: true },
    odpTopKategorie: { innerHTML: '' }
  };
  const kontext = {
    document: { getElementById: id => prvky[id] },
    escH: s => String(s).replace(/</g, '&lt;'),
    kc: n => n + ' Kč',
    cisloCs: n => String(n),
    odpData: {
      kategorie: [{ klic: 'zimni', nazev: 'Zimní boty' }, { klic: 'sandalky', nazev: 'Sandálky' }, { klic: '__ostatni__', nazev: 'Ostatní' }],
      velikosti: ['24', '25', '26', '27'],
      radky: [
        { kategorie: 'zimni', velikost: '24', kusy_eshop: 1, kusy_prodejna: 0, trzba: 900, vraceno: 0 },
        { kategorie: 'zimni', velikost: '25', kusy_eshop: 2, kusy_prodejna: 3, trzba: 4000, vraceno: 0 },
        { kategorie: 'sandalky', velikost: '26', kusy_eshop: 0, kusy_prodejna: 5, trzba: 3000, vraceno: 1 },
        { kategorie: 'sandalky', velikost: '27', kusy_eshop: 0, kusy_prodejna: 2, trzba: 1000, vraceno: 0 }
      ]
    }
  };
  vm.createContext(kontext);
  vm.runInContext(['secistOdprodej', 'tabulkaOdprodeje', 'poradiVelikostiOdprodeje', 'vykreslitVelikostiOdprodeje', 'vykreslitTopVelikostiKategorii'].map(vytahnout).join('\n'), kontext);

  kontext.vykreslitVelikostiOdprodeje();
  const top = prvky.odpTopVelikosti;
  assert.equal(top.hidden, false);
  assert.match(top.innerHTML, /Nejprodávanější velikosti</, 'shoda 25 a 26 (5 ks) = obě');
  assert.match(top.innerHTML, /<div class="stat-value">25, 26<\/div>/);
  assert.match(top.innerHTML, /5 ks každá · 38 % prodaných kusů · další v pořadí: 27 \(2 ks\), 24 \(1 ks\)/);

  prvky.odpKategorieVyber.value = 'zimni';
  kontext.vykreslitVelikostiOdprodeje();
  assert.match(top.innerHTML, /Nejprodávanější velikost v kategorii Zimní boty/);
  assert.match(top.innerHTML, /<div class="stat-value">25<\/div>/);
  assert.match(top.innerHTML, /5 ks · 83 % prodaných kusů · další v pořadí: 24 \(1 ks\)/);

  prvky.odpKategorieVyber.value = 'nic';
  kontext.vykreslitVelikostiOdprodeje();
  assert.equal(top.hidden, true);

  // tabulka po kategoriích: nezávisí na výběru, řazení podle prodaných kusů, kategorie bez velikostí vynechaná
  kontext.vykreslitTopVelikostiKategorii();
  const t = prvky.odpTopKategorie.innerHTML;
  assert.ok(t.indexOf('Sandálky') < t.indexOf('Zimní boty'), 'sandálky 7 ks před zimními 6 ks');
  assert.match(t, /Sandálky<\/td>\s*<td><strong>26<\/strong> \(5 ks · 71 %\)<\/td>\s*<td>27 \(2 ks\)<\/td>\s*<td[^>]*>7 ks/);
  assert.match(t, /Zimní boty<\/td>\s*<td><strong>25<\/strong> \(5 ks · 83 %\)<\/td>\s*<td>24 \(1 ks\)<\/td>/);
  assert.ok(!t.includes('Ostatní'));
});
