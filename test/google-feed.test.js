// Feed pro Google Merchant Center (scripts/web/googleFeed.js): položka = velikost se stabilním ID,
// odkazem s předvybranou velikostí, cenou a dostupností ze stejného exportu jako produktové stránky.
// Data modelu Bobux ROVER ARTIC navy odpovídají veřejnému exportu z 8. 12. 2026 (model 189).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { DOMParser } = require('@xmldom/xmldom');

const { sestavitExport, platnyGtin } = require('../lib/katalogExport');
const googleFeed = require('../scripts/web/googleFeed');
const katalog = require('../scripts/web/katalog');
const { main } = require('../scripts/web/sestavit-web');

const FOTO = 'https://res.cloudinary.com/oyilaxn3/image/upload/f_auto,q_auto,w_1000,c_limit/v1793357305/detskekrucky/products/1042/';
function radkyDb() {
  const bobux = (produkt_id, velikost, pocet_kusu, jine = {}) => ({ produkt_id, model_id: 189, kategorie: 'zimni-obuv', cena: 1241, cena_puvodni: 1379, popis: produkt_id === 1042 ? 'Bobux Rover Arctic je letošní novinka z kolekce podzim/zima.\nPodšívka z merino vlny.' : '', velikost, pocet_kusu, dostupnost: 'skladem', delka_mm: 100 + velikost, ean: null, ...jine });
  return {
    kategorie: [{ slug: 'zimni-obuv', nazev: 'Zimní obuv', popis: '', poradi: 1, obrazek_url: null }],
    modely: [{ id: 189, slug: 'bobux-rover-artic-navy', znacka: 'Bobux', nazev: 'ROVER ARTIC navy', kategorie: 'zimni-obuv', barefoot: true, sirka: ['normalni'], nart: ['stredni', 'vysoky'], zapinani: ['suchy_zip'], membrana: false, material: 'kuze', opatek: 'mekky', pohlavi: 'vse', dominantni_palec: 'vhodna', proc_jsme_vybrali: [] }],
    produkty: [bobux(1042, 18, 1), bobux(1043, 19, 1), bobux(1044, 20, 1), bobux(1046, 21, 0)],
    fotky: ['o2o11mricnettiu2kqse.png', 'eqbhd68foutrntf7nhhj.png', 'mvyyny0rnr8lch5kxetm.png'].map((u, i) => ({ id: i + 1, produkt_id: 1042, url: FOTO + u, alt: '', is_primary: i === 0, position: i })),
    presmerovani: []
  };
}
// Věkové skupiny: SKUPINY_ZIVE = nastavení majitelky na Renderu 8. 12. 2026 (překryvy jsou skutečné);
// SKUPINY_TEST = vymyšlené skupiny jen pro testy mechaniky feedu (Bobux 18–25 v nich má jasný věk)
const SKUPINY_ZIVE = [{ nazev: 'První krůčky', od: 17, do: 23 }, { nazev: 'Batolata', od: 22, do: 25 }, { nazev: 'Předškoláci', od: 26, do: 32 }, { nazev: 'Školáci', od: 32, do: 42 }];
const SKUPINY_TEST = [{ nazev: 'Batolata', od: 17, do: 25 }, { nazev: 'Školáci', od: 26, do: 42 }];
const feedZ = (data, predchozi = null, moznosti = {}) => googleFeed.sestavitFeed(data, predchozi, { vekoveSkupiny: SKUPINY_TEST, ...moznosti });
const exportZ = (upravit = d => d) => ({ ...sestavitExport(upravit(radkyDb())), vygenerovano: '2026-12-08T12:00:00.000Z' });
const polozka = (feed, id) => feed.polozky.find(p => p.id === id);
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const uklid = d => fs.rmSync(d, { recursive: true, force: true });

// Položky z vygenerovaného XML (přes skutečný XML parser - feed musí být platné XML)
function polozkyXml(text) {
  const chyby = [];
  const doc = new DOMParser({ onError: (u, m) => { if (u !== 'warning') chyby.push(m); } }).parseFromString(text, 'text/xml');
  assert.deepEqual(chyby, [], 'feed není platné XML');
  const G = 'http://base.google.com/ns/1.0';
  return Array.from(doc.getElementsByTagName('item')).map(item => {
    const o = {};
    for (const el of Array.from(item.childNodes).filter(n => n.nodeType === 1)) {
      assert.equal(el.namespaceURI, G);
      if (el.localName === 'additional_image_link') (o.additional_image_link = o.additional_image_link || []).push(el.textContent);
      else o[el.localName] = el.textContent;
    }
    return o;
  });
}

test('Bobux velikost 20 (skladem) a 21 (vyprodaná): stabilní ID, odkaz s velikostí, cena, dostupnost, bez EAN', () => {
  const feed = feedZ(exportZ());
  assert.deepEqual(feed.chyby, []);
  const xml = polozkyXml(feed.xml);
  const v20 = xml.find(p => p.id === 'DK-189-20');
  const v21 = xml.find(p => p.id === 'DK-189-21');
  assert.deepEqual(v20, {
    id: 'DK-189-20',
    item_group_id: 'DK-189',
    title: 'Bobux ROVER ARTIC navy, velikost 20',
    description: 'Bobux Rover Arctic je letošní novinka z kolekce podzim/zima. Podšívka z merino vlny.',
    link: 'https://www.detskekrucky.cz/produkt/bobux-rover-artic-navy/?velikost=20',
    image_link: FOTO + 'o2o11mricnettiu2kqse.png',
    additional_image_link: [FOTO + 'eqbhd68foutrntf7nhhj.png', FOTO + 'mvyyny0rnr8lch5kxetm.png'],
    availability: 'in_stock',
    price: '1379.00 CZK',
    sale_price: '1241.00 CZK',
    condition: 'new',
    brand: 'Bobux',
    google_product_category: '187',
    product_type: 'Zimní obuv',
    size: '20',
    size_system: 'EU',
    gender: 'unisex',
    age_group: 'toddler'
  });
  assert.equal(v21.availability, 'out_of_stock');
  assert.equal(v21.link, 'https://www.detskekrucky.cz/produkt/bobux-rover-artic-navy/?velikost=21');
  assert.equal(v21.price, '1379.00 CZK');
  assert.equal(v21.sale_price, '1241.00 CZK');
  assert.equal(v21.item_group_id, 'DK-189');
  assert.ok(!('gtin' in v20) && !('gtin' in v21), 'EAN ve skladu není - gtin se nevymýšlí');
  assert.deepEqual(xml.map(p => p.id), ['DK-189-18', 'DK-189-19', 'DK-189-20', 'DK-189-21']);
  assert.doesNotMatch(feed.xml, /<g:availability_date>|backorder|20\d\d-\d\d-\d\dT/); // bez času vygenerování (jinak nasazení každou hodinu)
});

test('ID položky se nemění s cenou, skladem ani slugem (sloučení / přejmenování modelu)', () => {
  const a = feedZ(exportZ());
  const b = feedZ(exportZ(r => {
    r.modely[0].slug = 'bobux-rover-arctic-navy';
    r.produkty.forEach(p => { p.cena = 1100; p.pocet_kusu = 5; });
    return r;
  }));
  assert.deepEqual(b.polozky.map(p => p.id), a.polozky.map(p => p.id));
  assert.equal(polozka(b, 'DK-189-21').link, 'https://www.detskekrucky.cz/produkt/bobux-rover-arctic-navy/?velikost=21');
});

test('„u dodavatele“ se do feedu nedává (chybí ověřený termín odeslání)', () => {
  const feed = feedZ(exportZ(r => {
    r.produkty.push({ ...r.produkty[0], produkt_id: 1047, velikost: 22, pocet_kusu: 0, dostupnost: 'dodavatel' });
    return r;
  }));
  assert.equal(polozka(feed, 'DK-189-22'), undefined);
  assert.equal(feed.pocty.vynechano_dodavatel, 1);
  assert.equal(feed.pocty.polozky, 4);
  // model jen u dodavatele: žádná položka
  const jen = feedZ(exportZ(r => { r.produkty.forEach(p => { p.pocet_kusu = 0; p.dostupnost = 'dodavatel'; }); return r; }));
  assert.match(jen.chyby.join(), /žádnou položku/);
});

test('EAN: jen platný a přiřazený konkrétní velikosti; feed i strukturovaná data stránky', () => {
  const d = exportZ(r => {
    const vel = v => r.produkty.find(p => p.velikost === v);
    vel(18).ean = '8590000000008';                      // platný
    vel(19).ean = '8590000000001';                      // chybná kontrolní číslice
    vel(20).ean = '2312345678906';                      // vnitřní kód obchodu (prefix 2x, jako naše dárkové karty)
    vel(21).ean = ' 4006381333931 ';                    // platný, s mezerami ze skeneru
    return r;
  });
  const feed = feedZ(d);
  assert.deepEqual(feed.polozky.map(p => [p.id, p.gtin]), [['DK-189-18', '8590000000008'], ['DK-189-19', null], ['DK-189-20', null], ['DK-189-21', '4006381333931']]);
  assert.equal(feed.pocty.s_gtin, 2);
  assert.match(feed.xml, /<g:gtin>8590000000008<\/g:gtin>/);
  assert.doesNotMatch(feed.xml, /8590000000001|2312345678906/);
  const html = katalog.strankaProduktu(d.modely[0], { kategorie: new Map([['zimni-obuv', d.kategorie[0]]]), modely: d.modely, indexovat: true });
  const skupina = JSON.parse(html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/)[1]);
  assert.deepEqual(skupina.hasVariant.map(v => [v.sku, v.gtin]), [['DK-189-18', '8590000000008'], ['DK-189-19', undefined], ['DK-189-20', undefined], ['DK-189-21', '4006381333931']]);
});

test('EAN, který nejde jednoznačně přiřadit velikosti, se nepoužije', () => {
  // stejný EAN u dvou velikostí (zkopírovaný řádek)
  let d = exportZ(r => { r.produkty[0].ean = '8590000000008'; r.produkty[1].ean = '8590000000008'; return r; });
  assert.deepEqual(d.modely[0].velikosti.map(v => v.gtin), [null, null, null, null]);
  // duplicitní řádek stejné velikosti s jiným platným EAN
  d = exportZ(r => { r.produkty[2].ean = '8590000000008'; r.produkty.push({ ...r.produkty[2], produkt_id: 1099, pocet_kusu: 0, ean: '4006381333931' }); return r; });
  assert.equal(d.modely[0].velikosti.find(v => v.velikost === 20).gtin, null);
  // duplicitní řádek se stejným EAN nevadí
  d = exportZ(r => { r.produkty[2].ean = '8590000000008'; r.produkty.push({ ...r.produkty[2], produkt_id: 1099, pocet_kusu: 0 }); return r; });
  assert.equal(d.modely[0].velikosti.find(v => v.velikost === 20).gtin, '8590000000008');
});

test('platnyGtin: kontrolní číslice, délky 8/12/13/14, vnitřní a kupónové prefixy', () => {
  assert.equal(platnyGtin('8590000000008'), '8590000000008');
  assert.equal(platnyGtin('96385074'), '96385074');
  assert.equal(platnyGtin('036000291452'), '036000291452');
  assert.equal(platnyGtin('10012345678902'), '10012345678902');
  for (const spatny of [null, '', 'abc', '8590000000001', '0000000000000', '123456789', '2312345678906', '0212345678909', '9912345678904', '200000000000'.padEnd(13, '7')]) {
    assert.equal(platnyGtin(spatny), null, String(spatny));
  }
});

test('starší export bez model_id: feed se nesestaví (chyba), položky bez fotky se vynechají', () => {
  const bezId = exportZ();
  delete bezId.modely[0].model_id;
  assert.match(feedZ(bezId).chyby.join(), /1 modelů nemá model_id \(např\. "bobux-rover-artic-navy"\)/);
  const bezFotky = exportZ(r => { r.fotky = []; return r; });
  const feed = feedZ(bezFotky);
  assert.equal(feed.pocty.vynechano_bez_fotky, 4);
  assert.match(feed.chyby.join(), /žádnou položku/);
});

test('kontrola poklesu feedu proti minulému nasazení', () => {
  const minule = { pocty: { feed_polozky: 10 } };
  assert.match(feedZ(exportZ(), minule).chyby.join(), /ubylo z 10 na 4/);
  assert.deepEqual(feedZ(exportZ(), minule, { povolitPokles: true }).chyby, []);
  assert.deepEqual(feedZ(exportZ(), { pocty: { feed_polozky: 5 } }).chyby, []);
});

test('XML: nebezpečné znaky v datech se escapují, neplatné znaky XML zmizí', () => {
  const feed = feedZ(exportZ(r => { r.modely[0].nazev = 'Rover <b>"A&B"</b>\u0001'; r.produkty[0].popis = 'Popis ]]> & <script>'; return r; }));
  const xml = polozkyXml(feed.xml);
  assert.equal(xml[0].title, 'Bobux Rover <b>"A&B"</b>, velikost 18');
  assert.equal(xml[0].description, 'Popis ]]> & <script>');
});

// --- produktová stránka: předvýběr velikosti z odkazu feedu -------------------------------
// Vložený skript stránky spuštěný nad minimálním DOM (bez sítě: dočtení z API selže a zůstane stav ze sestavení)
function spustitStranku(html, hledani, odpovedApi = null) {
  const prvky = {};
  const li = [...html.matchAll(/<li class="(\w+)" data-velikost="(\d+)"/g)].map(m => {
    const atributy = { 'data-velikost': m[2] };
    const tridy = new Set([m[1]]);
    return {
      atributy, tridy,
      getAttribute: k => atributy[k], setAttribute: (k, v) => { atributy[k] = String(v); }, removeAttribute: k => { delete atributy[k]; },
      classList: { toggle: (t, ano) => (ano ? tridy.add(t) : tridy.delete(t)) }
    };
  });
  const prvek = jmeno => (prvky[jmeno] = prvky[jmeno] || { hidden: jmeno === 'data-vybrana' || jmeno === 'data-puvodni', textContent: '', className: '', href: '/eshop.html?produkt=bobux-rover-artic-navy', remove() {} });
  const document = {
    querySelector: s => ({ '[data-vybrana]': 1, '[data-cena]': 1, '[data-puvodni]': 1, '[data-koupit]': 1, '[data-dostupnost]': 1, '[data-nakup]': 1, '[data-dotaz]': 1 }[s] ? prvek(s.slice(1, -1)) : null),
    querySelectorAll: s => (s === '[data-velikosti] li' ? li : [])
  };
  const skript = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).find(s => s.includes('VYBRANA'));
  let odpoved;
  const hotovo = new Promise(r => { odpoved = r; });
  const fetch = () => (odpovedApi ? Promise.resolve({ status: 200, ok: true, json: () => Promise.resolve(odpovedApi) }) : Promise.reject(new Error('offline')));
  vm.runInNewContext(skript, { document, location: { search: hledani }, URLSearchParams, fetch, Number, Promise });
  setTimeout(odpoved, 20);
  return hotovo.then(() => ({ prvky, li }));
}

test('stránka z odkazu feedu: ?velikost=20 předvybere skladovou velikost, cenu a odkaz do e-shopu s velikostí', async () => {
  const d = exportZ();
  const html = katalog.strankaProduktu(d.modely[0], { kategorie: new Map([['zimni-obuv', d.kategorie[0]]]), modely: d.modely, indexovat: true });
  const { prvky, li } = await spustitStranku(html, '?velikost=20');
  assert.deepEqual(li.filter(x => x.tridy.has('vybrana')).map(x => x.atributy['data-velikost']), ['20']);
  assert.equal(li.find(x => x.tridy.has('vybrana')).atributy['aria-current'], 'true');
  assert.equal(prvky['data-vybrana'].hidden, false);
  assert.equal(prvky['data-vybrana'].textContent, 'Velikost 20: skladem');
  assert.equal(prvky['data-cena'].textContent, '1 241 Kč');
  assert.equal(prvky['data-puvodni'].textContent, '1 379 Kč');
  assert.equal(prvky['data-koupit'].href, '/eshop.html?produkt=bobux-rover-artic-navy&velikost=20');
});

test('stránka z odkazu feedu: ?velikost=21 (vyprodaná) ukáže stav, do e-shopu bez velikosti; po dočtení z API platí živý stav', async () => {
  const d = exportZ();
  const html = katalog.strankaProduktu(d.modely[0], { kategorie: new Map([['zimni-obuv', d.kategorie[0]]]), modely: d.modely, indexovat: true });
  let { prvky } = await spustitStranku(html, '?velikost=21');
  assert.equal(prvky['data-vybrana'].textContent, 'Velikost 21: vyprodáno – vyberte prosím jinou velikost');
  assert.equal(prvky['data-vybrana'].className, 'vybrana-velikost vyprodano');
  assert.equal(prvky['data-koupit'].href, '/eshop.html?produkt=bobux-rover-artic-navy');
  // mezitím naskladněno a zdraženo: stránka si dočte živý stav a předvýběr přepočítá
  const zive = exportZ(r => { r.produkty.forEach(p => { p.pocet_kusu = 2; p.cena = 1300; p.cena_puvodni = null; }); return r; }).modely[0];
  ({ prvky } = await spustitStranku(html, '?velikost=21', { model: zive }));
  assert.equal(prvky['data-vybrana'].textContent, 'Velikost 21: skladem');
  assert.equal(prvky['data-cena'].textContent, '1 300 Kč');
  assert.equal(prvky['data-puvodni'].hidden, true);
  assert.equal(prvky['data-koupit'].href, '/eshop.html?produkt=bobux-rover-artic-navy&velikost=21');
});

test('stránka bez ?velikost nebo s nesmyslnou velikostí nic nepředvybírá', async () => {
  const d = exportZ();
  const html = katalog.strankaProduktu(d.modely[0], { kategorie: new Map([['zimni-obuv', d.kategorie[0]]]), modely: d.modely, indexovat: true });
  for (const hledani of ['', '?velikost=99', '?velikost=abc', '?velikost=20.5']) {
    const { prvky, li } = await spustitStranku(html, hledani);
    assert.equal(li.some(x => x.tridy.has('vybrana')), false, hledani);
    assert.equal(prvky['data-vybrana'] ? prvky['data-vybrana'].hidden : true, true, hledani);
  }
});

// --- celé sestavení: feed na webu, nasazení při změně, výpadek API ---------------------------
async function sestavitS(argv, env = {}) {
  const obal = tmp('dk-feed-');
  const vystup = path.join(obal, '_site');
  const githubOutput = path.join(obal, 'output.txt');
  fs.writeFileSync(githubOutput, '');
  const chyby = [];
  const logy = [];
  const skupiny = path.join(obal, 'vekove-skupiny.json');
  fs.writeFileSync(skupiny, JSON.stringify({ vekoveSkupiny: env.SKUPINY || SKUPINY_TEST }));
  const kod = await main([vystup, '--min-modelu', '1', ...(argv.includes('--vekove-skupiny') ? [] : ['--vekove-skupiny', skupiny]), ...argv], { log: t => logy.push(t), chyba: t => chyby.push(t), env: { GITHUB_OUTPUT: githubOutput, ...env }, nacitani: { pokusy: 2, prodleva: 10, casovyLimit: 800 } });
  return { kod, vystup, obal, chyby: chyby.join('\n'), log: logy.join('\n'), output: fs.readFileSync(githubOutput, 'utf8') };
}
const zapsatExport = (soubor, data) => fs.writeFileSync(soubor, JSON.stringify(data));

test('sestavení: feed je na webu jako google-merchant.xml, prošel kontrolou odkazů a je v manifestu', async () => {
  const obal = tmp('dk-feed-export-');
  const soubor = path.join(obal, 'export.json');
  zapsatExport(soubor, exportZ());
  const r = await sestavitS(['--katalog', soubor]);
  try {
    assert.equal(r.kod, 0, r.chyby);
    const xml = polozkyXml(fs.readFileSync(path.join(r.vystup, 'google-merchant.xml'), 'utf8'));
    assert.equal(xml.length, 4);
    const manifest = JSON.parse(fs.readFileSync(path.join(r.vystup, 'katalog-verze.json'), 'utf8'));
    assert.equal(manifest.pocty.feed_polozky, 4);
    assert.deepEqual(manifest.feed, { polozky: 4, skladem: 3, vyprodano: 1, s_gtin: 0, vynechano_dodavatel: 0, vynechano_bez_fotky: 0, vynechano_bez_veku: 0, vynechano_bez_pohlavi: 0 });
    assert.match(r.log, /google-merchant\.xml: 4 velikostí \(3 skladem, 1 vyprodaných, 0 s GTIN\)/);
  } finally { uklid(obal); uklid(r.obal); }
});

test('sestavení: změna ceny i prodej posledního kusu se do feedu propíšou a web se nasadí; beze změny ne', async () => {
  const obal = tmp('dk-feed-export-');
  const soubor = path.join(obal, 'export.json');
  const manifest = path.join(obal, 'minule.json');
  zapsatExport(soubor, exportZ());
  const prvni = await sestavitS(['--katalog', soubor]);
  fs.copyFileSync(path.join(prvni.vystup, 'katalog-verze.json'), manifest);
  const dalsi = [];
  try {
    assert.equal(prvni.kod, 0, prvni.chyby);
    const beze = await sestavitS(['--katalog', soubor, '--predchozi', manifest], { JEN_PRI_ZMENE: 'true' });
    dalsi.push(beze);
    assert.equal(beze.output, 'nasadit=false\n');

    // změna ceny v adminu: velikost 20 za 1 190 Kč
    zapsatExport(soubor, exportZ(r => { r.produkty.find(p => p.velikost === 20).cena = 1190; return r; }));
    const cena = await sestavitS(['--katalog', soubor, '--predchozi', manifest], { JEN_PRI_ZMENE: 'true' });
    dalsi.push(cena);
    assert.equal(cena.kod, 0, cena.chyby);
    assert.equal(cena.output, 'nasadit=true\n');
    let xml = polozkyXml(fs.readFileSync(path.join(cena.vystup, 'google-merchant.xml'), 'utf8'));
    assert.equal(xml.find(p => p.id === 'DK-189-20').sale_price, '1190.00 CZK');
    assert.equal(xml.find(p => p.id === 'DK-189-19').sale_price, '1241.00 CZK');

    // prodej posledního kusu velikosti 20 (sklad 1 -> 0)
    zapsatExport(soubor, exportZ(r => { r.produkty.find(p => p.velikost === 20).pocet_kusu = 0; return r; }));
    const sklad = await sestavitS(['--katalog', soubor, '--predchozi', manifest], { JEN_PRI_ZMENE: 'true' });
    dalsi.push(sklad);
    assert.equal(sklad.kod, 0, sklad.chyby);
    assert.equal(sklad.output, 'nasadit=true\n');
    xml = polozkyXml(fs.readFileSync(path.join(sklad.vystup, 'google-merchant.xml'), 'utf8'));
    assert.equal(xml.find(p => p.id === 'DK-189-20').availability, 'out_of_stock');
    assert.equal(xml.find(p => p.id === 'DK-189-20').link, 'https://www.detskekrucky.cz/produkt/bobux-rover-artic-navy/?velikost=20');
  } finally { uklid(obal); uklid(prvni.obal); dalsi.forEach(x => uklid(x.obal)); }
});

test('sestavení: výpadek exportu nebo neplatný feed = nic se nenasadí, na webu zůstane poslední platný feed', async () => {
  const obal = tmp('dk-feed-export-');
  const soubor = path.join(obal, 'export.json');
  const vysledky = [];
  try {
    // export nedostupný (adresa, která se nepřeloží / neodpovídá)
    let r = await sestavitS(['--katalog', 'http://127.0.0.1:9/api/katalog/export']);
    vysledky.push(r);
    assert.equal(r.kod, 1);
    assert.equal(r.output, '');
    assert.match(r.chyby, /na webu zůstává poslední nasazená verze/);

    // backend ještě starý (export bez model_id)
    const stary = exportZ();
    delete stary.modely[0].model_id;
    zapsatExport(soubor, stary);
    r = await sestavitS(['--katalog', soubor]);
    vysledky.push(r);
    assert.equal(r.kod, 1);
    assert.equal(r.output, '');
    assert.match(r.chyby, /Feed Google Merchant Center: .*nemá model_id/);
    assert.ok(!fs.existsSync(path.join(r.vystup, 'google-merchant.xml')));
  } finally { uklid(obal); vysledky.forEach(x => uklid(x.obal)); }
});

// --- věk a pohlaví jen z doloženého údaje (rozhodnutí 8. 12. 2026) ---------------------------
test('živé věkové skupiny: Bobux 18–21 je jen v „Prvních krůčcích“ (mohou být i pod 1 rok) - do feedu zatím nejde', () => {
  const feed = googleFeed.sestavitFeed(exportZ(), null, { vekoveSkupiny: SKUPINY_ZIVE });
  assert.equal(polozka(feed, 'DK-189-20'), undefined);
  assert.equal(polozka(feed, 'DK-189-21'), undefined);
  assert.match(feed.chyby.join(), /žádnou položku/);
  assert.match(feed.varovani.join(), /4 velikostí bot bez jasného věku/);
});

test('věk bot: jen Batolata = toddler a Školáci = kids; První krůčky, Předškoláci, překryvy a velikost mimo skupiny = bez věku', () => {
  const bota = { kategorie: 'zimni-obuv' };
  const vek = v => googleFeed.vekovaSkupina(bota, v, SKUPINY_ZIVE);
  assert.deepEqual([17, 21, 22, 23, 24, 25, 26, 31, 32, 33, 42, 16, 43].map(v => [v, vek(v)]), [
    [17, null], [21, null],          // První krůčky
    [22, null], [23, null],          // První krůčky + Batolata
    [24, 'toddler'], [25, 'toddler'],// Batolata
    [26, null], [31, null],          // Předškoláci
    [32, null],                      // Předškoláci + Školáci
    [33, 'kids'], [42, 'kids'],      // Školáci
    [16, null], [43, null]           // mimo skupiny
  ]);
  // přejmenovanou skupinu neznáme = bez věku; diakritika a velikost písmen nevadí
  assert.equal(googleFeed.vekovaSkupina(bota, 24, [{ nazev: 'Batolátka', od: 22, do: 25 }]), null);
  assert.equal(googleFeed.vekovaSkupina(bota, 24, [{ nazev: ' BATOLATA ', od: 22, do: 25 }]), 'toddler');
  assert.equal(googleFeed.vekovaSkupina(bota, 35, [{ nazev: 'skolaci', od: 31, do: 42 }]), 'kids');
});

test('věk capáčků z měsíců: jen když celý rozsah leží v jedné skupině Googlu', () => {
  const cap = { kategorie: 'capacky' };
  const vek = v => googleFeed.vekovaSkupina(cap, v, []);
  assert.deepEqual([6, 12, 18, 24, 2, 3, 9, 13].map(v => [v, vek(v)]), [
    [6, null],         // 0–6 měsíců: newborn i infant
    [12, 'infant'],    // 6–12
    [18, 'toddler'],   // 12–18
    [24, 'toddler'],   // 18–24
    [2, 'newborn'],    // 2 měsíce
    [3, null],         // přesně na hranici newborn / infant
    [9, 'infant'],
    [13, 'toddler']
  ]);
});

test('model bez vyplněného pohlaví se do feedu nedá (nic se nedosazuje), vyplněné se převede', () => {
  let feed = feedZ(exportZ(r => { r.modely[0].pohlavi = null; return r; }));
  assert.match(feed.varovani.join(), /4 velikostí bot u modelů bez vyplněného pohlaví/);
  assert.match(feed.chyby.join(), /žádnou položku/);
  feed = feedZ(exportZ(r => { r.modely[0].pohlavi = 'holcicka'; return r; }));
  assert.deepEqual([...new Set(feed.polozky.map(p => p.gender))], ['female']);
});

test('bez věkových skupin feed nevznikne; sestavení bez --vekove-skupiny nebo s nedostupnými skupinami skončí chybou', async () => {
  assert.match(googleFeed.sestavitFeed(exportZ()).chyby.join(), /Chybí platné věkové skupiny/);
  assert.match(googleFeed.sestavitFeed(exportZ(), null, { vekoveSkupiny: [{ nazev: 'X', od: 'a', do: 2 }] }).chyby.join(), /Chybí platné věkové skupiny/);
  const obal = tmp('dk-feed-export-');
  const soubor = path.join(obal, 'export.json');
  zapsatExport(soubor, exportZ());
  const vysledky = [];
  try {
    const r = await sestavitS(['--katalog', soubor, '--vekove-skupiny', 'http://127.0.0.1:9/api/modely/nastaveni-katalogu']);
    vysledky.push(r);
    assert.equal(r.kod, 1);
    assert.equal(r.output, '');
    assert.match(r.chyby, /Věkové skupiny se nepodařilo načíst/);
    const { main: hlavni } = require('../scripts/web/sestavit-web');
    const chyby = [];
    const kod = await hlavni([path.join(obal, '_site'), '--katalog', soubor, '--min-modelu', '1'], { log: () => {}, chyba: t => chyby.push(t), env: {} });
    assert.equal(kod, 1);
    assert.match(chyby.join('\n'), /Chybí --vekove-skupiny/);
  } finally { uklid(obal); vysledky.forEach(x => uklid(x.obal)); }
});

test('sestavení se živými skupinami: vynechané velikosti jsou v manifestu a logu', async () => {
  const obal = tmp('dk-feed-export-');
  const soubor = path.join(obal, 'export.json');
  // Bobux (bez věku) + stejný model ve velikosti 24 (Batolata), aby feed nebyl prázdný
  zapsatExport(soubor, exportZ(r => { r.produkty.push({ ...r.produkty[0], produkt_id: 1050, velikost: 24, pocet_kusu: 1 }); return r; }));
  const r = await sestavitS(['--katalog', soubor], { SKUPINY: SKUPINY_ZIVE });
  try {
    assert.equal(r.kod, 0, r.chyby);
    const manifest = JSON.parse(fs.readFileSync(path.join(r.vystup, 'katalog-verze.json'), 'utf8'));
    assert.equal(manifest.feed.polozky, 1);
    assert.equal(manifest.feed.vynechano_bez_veku, 4);
    assert.match(r.log, /4 bez jasného věku, 0 bez pohlaví/);
    const xml = polozkyXml(fs.readFileSync(path.join(r.vystup, 'google-merchant.xml'), 'utf8'));
    assert.deepEqual(xml.map(p => [p.id, p.age_group, p.gender]), [['DK-189-24', 'toddler', 'unisex']]);
  } finally { uklid(obal); uklid(r.obal); }
});
