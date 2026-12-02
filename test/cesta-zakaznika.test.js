// Cesta zákazníka k objednávce: pravidla (lib/cestaZakaznika.js), záznam a přehled
// (routes/navstevnost.js, proti PostgreSQL jen s TEST_PG_URL), skript na stránkách,
// napojení e-shopu a záložka v adminu (Reporty -> Cesta k objednávce).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const cesta = require('../lib/cestaZakaznika');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';
process.env.ADMIN_HESLO = process.env.ADMIN_HESLO || 'test-heslo';

const KOREN = path.join(__dirname, '..');
const cist = f => fs.readFileSync(path.join(KOREN, f), 'utf8');
const ADMIN = cist('admin.html');
const ESHOP = cist('eshop.html');
const PAYLOAD = '<img src=x onerror=alert(1)>';
const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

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

test('události: jen známé druhy a ověřené údaje, chyba jen se známým druhem', () => {
  assert.deepEqual(cesta.normalizovatUdalost({ udalost: 'kosik', produkt: 'froddo-classic', produkt_id: 12, velikost: 27, hodnota: 1290 }), {
    udalost: 'kosik', produkt: 'froddo-classic', produkt_id: 12, velikost: '27', krok: null, doprava: null, platba: null,
    chyba_druh: null, chyba_text: null, hodnota: 1290
  });
  assert.equal(cesta.normalizovatUdalost({ udalost: 'velikost', velikost: 27.5 }).velikost, '27.5');
  assert.equal(cesta.normalizovatUdalost({ udalost: 'velikost', velikost: '26/27' }).velikost, '26/27');
  assert.equal(cesta.normalizovatUdalost({ udalost: 'velikost', velikost: PAYLOAD }).velikost, null);
  const u = cesta.normalizovatUdalost({ udalost: 'krok', krok: 2, doprava: 'zasilkovna', platba: 'prevod', produkt: PAYLOAD, produkt_id: -1 });
  assert.deepEqual([u.krok, u.doprava, u.platba, u.produkt, u.produkt_id], [2, 'zasilkovna', 'prevod', null, null]);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'krok', krok: 4 }), null);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'krok' }), null);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'krok', krok: 1, doprava: 'Zásilkovna; DROP' }).doprava, null);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'chyba', druh: 'nesmysl', text: 'x' }), null);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'chyba', druh: 'validace', text: 'Zadejte PSČ' }).chyba_druh, 'validace');
  // dokončenou objednávku smí zapsat jen server, ne prohlížeč
  assert.equal(cesta.normalizovatUdalost({ udalost: 'objednavka' }), null);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'objednavka', hodnota: 1290.4 }, { zServeru: true }).hodnota, 1290);
  assert.equal(cesta.normalizovatUdalost({ udalost: 'kosik' }, { zServeru: true }), null);
  for (const spatne of [null, 'kosik', [], { udalost: ['kosik'] }, { udalost: '__proto__' }]) assert.equal(cesta.normalizovatUdalost(spatne), null);
});

test('text chyby: bez e-mailů, telefonů, HTML a řídicích znaků, nejvýš 200 znaků', () => {
  assert.equal(cesta.ocistitText('Zákazník jana.novak@seznam.cz zadal telefon +420 777 123 456\n<b>x</b>'), 'Zákazník [e-mail] zadal telefon [číslo] x');
  assert.equal(cesta.ocistitText('Velikost 27 (skladem 3 ks)'), 'Velikost 27 (skladem 3 ks)');
  assert.equal(cesta.ocistitText('a'.repeat(500)).length, 200);
  assert.equal(cesta.ocistitText('   '), null);
  assert.equal(cesta.ocistitText(42), null);
});

test('druh chyby podle odpovědi serveru na odeslání objednávky', () => {
  assert.equal(cesta.druhChybyServeru(409, { chyba: 'x', zmeny: [] }), 'zmena_ceny');
  assert.equal(cesta.druhChybyServeru(400, { chyba: 'Froddo (vel. 27) se mezitím vyprodala.' }), 'sklad');
  assert.equal(cesta.druhChybyServeru(400, { chyba: 'Pro doručení Zásilkovnou nejprve vyberte výdejní místo.' }), 'vydejni_misto');
  assert.equal(cesta.druhChybyServeru(400, { chyba: 'Platnost poukazu vypršela.' }), 'poukaz');
  assert.equal(cesta.druhChybyServeru(400, { chyba: 'Slevový kód už neplatí.' }), 'promo');
  assert.equal(cesta.druhChybyServeru(400, { chyba: 'Zadejte prosím platné PSČ.' }), 'validace');
  assert.equal(cesta.druhChybyServeru(500, { chyba: 'Objednávku se teď nepodařilo uložit.' }), 'server');
  assert.equal(cesta.druhChybyServeru(429, null), 'server');
});

test('předchozí období: stejně dlouhé, těsně před zvoleným', () => {
  assert.deepEqual(cesta.predchoziObdobi('2026-12-01', '2026-12-31'), { od: '2026-10-31', do: '2026-11-30' });
  assert.deepEqual(cesta.predchoziObdobi('2026-03-01', '2026-03-07'), { od: '2026-02-22', do: '2026-02-28' });
  assert.deepEqual(cesta.predchoziObdobi('2026-12-02', '2026-12-02'), { od: '2026-12-01', do: '2026-12-01' });
});

test('trychtýř: kdo došel dál, prošel i předchozími kroky; úbytek, největší odchod a nedokončené košíky', () => {
  // 100 jen e-shop, 50 prohlíželo botu, 20 skončilo s košíkem, 10 otevřelo košík,
  // 5 skončilo v kroku 1, 5 dokončilo nákup
  const pocty = cesta.poctyZUrovni([
    { uroven: 1, pocet: 100 }, { uroven: 2, pocet: 50 }, { uroven: 3, pocet: 20 },
    { uroven: 4, pocet: 10 }, { uroven: 5, pocet: 5 }, { uroven: 9, pocet: 5 }
  ]);
  assert.deepEqual(pocty, { eshop: 190, produkt: 90, kosik: 40, kosik_otevren: 20, krok1: 10, krok2: 5, krok3: 5, odeslano: 5, objednavka: 5 });
  const t = cesta.sestavitTrychtyr(pocty, { eshop: 95, objednavka: 2 });
  assert.equal(t.kroky.length, cesta.KROKY.length);
  assert.deepEqual(t.kroky[0], { klic: 'eshop', nazev: 'Navštívili e-shop', pocet: 190, z_prvniho: 100, z_predchoziho: null, odesli: null, pocet_predchozi: 95 });
  const kosik = t.kroky.find(k => k.klic === 'kosik');
  assert.deepEqual([kosik.z_prvniho, kosik.z_predchoziho, kosik.odesli], [21.1, 44.4, 50]);
  assert.equal(t.kroky.find(k => k.klic === 'objednavka').pocet_predchozi, 2);
  // prohlížení bez košíku je běžné - největší odchod se hledá až od košíku dál
  assert.deepEqual(t.nejvetsi_odchod, { klic: 'kosik_otevren', z: 'Přidali do košíku', odesli: 20, procent: 50 });
  assert.equal(t.nedokonceno, 35);
  assert.equal(t.nedokonceno_procent, 87.5);
  const prazdny = cesta.sestavitTrychtyr(cesta.poctyZUrovni([]));
  assert.equal(prazdny.nedokonceno_procent, null);
  assert.equal(prazdny.nejvetsi_odchod, null);
  assert.equal(prazdny.kroky[0].z_prvniho, null);
});

const DOPRAVA_ODCHODY = {
  zdarmaOd: 2000,
  ceny: { zasilkovna: 79, ceska_posta: 89, osobni_odber: 0 },
  nazvy: { zasilkovna: 'Zásilkovna', ceska_posta: 'Česká pošta', osobni_odber: 'Osobní odběr' },
  vzdyZdarma: ['osobni_odber']
};

test('odchody s košíkem: skupiny po krocích, doprava pod hranicí zdarma, chyby a postřehy v běžné řeči', () => {
  const radky = [
    { uroven: 3, hodnota: 1290, chyby: [] },
    { uroven: 3, hodnota: 990, chyby: [] },
    { uroven: 5, doprava: 'zasilkovna', platba: 'prevod', hodnota: 1500, chyby: ['vydejni_misto'] },
    { uroven: 5, doprava: 'zasilkovna', platba: 'dobirka', hodnota: 1800, chyby: [] },
    { uroven: 5, doprava: 'osobni_odber', platba: 'na_prodejne', hodnota: 1000, chyby: [] }, // osobní odběr je vždy zdarma
    { uroven: 6, doprava: 'ceska_posta', platba: 'prevod', hodnota: 2500, chyby: ['validace', 'validace'] },
    { uroven: 8, doprava: 'zasilkovna', platba: 'prevod', hodnota: 1290, chyby: ['server'] }
  ];
  const o = cesta.sestavitOdchody(radky, DOPRAVA_ODCHODY, { kosik: 30, krok1: 10, krok2: 4 });
  assert.equal(o.celkem, 7);
  assert.equal(o.malo_dat, true);
  assert.deepEqual(o.skupiny.map(s => [s.klic, s.pocet]), [['kosik', 2], ['kosik_otevren', 0], ['krok1', 3], ['krok2', 1], ['krok3', 0], ['odeslano', 1]]);
  const kosik = o.skupiny[0];
  assert.deepEqual([kosik.dosli, kosik.kosik_prumer, kosik.dopravy, kosik.pod_zdarma, kosik.chybelo_prumer], [30, 1140, [], null, null]);
  const k1 = o.skupiny.find(s => s.klic === 'krok1');
  assert.deepEqual([k1.dosli, k1.kosik_prumer, k1.s_chybou, k1.pod_zdarma, k1.chybelo_prumer], [10, 1433, 1, 2, 350]);
  assert.deepEqual(k1.dopravy, [
    { kod: 'zasilkovna', nazev: 'Zásilkovna', cena: 79, pocet: 2 },
    { kod: 'osobni_odber', nazev: 'Osobní odběr', cena: 0, pocet: 1 }
  ]);
  assert.deepEqual(k1.chyby, [{ druh: 'vydejni_misto', nazev: 'Výdejní místo', pocet: 1 }]);
  // stejný druh chyby u jednoho člověka se počítá jednou; nad hranicí zdarma dopravu neplatí
  const k2 = o.skupiny.find(s => s.klic === 'krok2');
  assert.deepEqual([k2.chyby[0].pocet, k2.pod_zdarma, k2.chybelo_prumer], [1, 0, null]);
  assert.deepEqual(o.postrehy, [
    'Nejčastěji: odešli u výběru dopravy a platby (3 lidé z 7).',
    'U výběru dopravy a platby odešli 3 lidé z 10, kteří se k němu dostali (30 %). 2 z nich by platili dopravu – do dopravy zdarma jim chybělo průměrně 350 Kč. Jeden z nich narazil na chybu (výdejní místo).',
    '3 lidé z 7 před odchodem narazili na chybu – podrobnosti jsou v tabulce chyb níže.',
    'Pozor: 1 člověk objednávku odeslal, ale nevznikla.'
  ]);
});

test('odchody s košíkem: bez dat, doprava zdarma vypnutá, nikdo neodešel u dopravy', () => {
  const prazdne = cesta.sestavitOdchody([], DOPRAVA_ODCHODY, {});
  assert.deepEqual([prazdne.celkem, prazdne.postrehy, prazdne.malo_dat], [0, [], true]);
  // bez hranice dopravy zdarma se "chybělo do zdarma" nepočítá
  const bezZdarma = cesta.sestavitOdchody([{ uroven: 5, doprava: 'zasilkovna', hodnota: 900, chyby: [] }], { ...DOPRAVA_ODCHODY, zdarmaOd: null }, { krok1: 1 });
  assert.deepEqual([bezZdarma.skupiny[2].pod_zdarma, bezZdarma.skupiny[2].chybelo_prumer], [0, null]);
  // všichni s dopravou zdarma: doprava je podle všeho neodradila
  const zdarma = cesta.sestavitOdchody([{ uroven: 5, doprava: 'zasilkovna', hodnota: 2400, chyby: [] }, { uroven: 5, doprava: 'zasilkovna', hodnota: 2100, chyby: [] }], DOPRAVA_ODCHODY, { krok1: 2 });
  assert.match(zdarma.postrehy[1], /odešli 2 lidé z 2, .*Dopravu zdarma už měli/);
  assert.equal(zdarma.postrehy[2], 'Nikdo z nich před odchodem nenarazil na chybu e-shopu.');
  // k dopravě došli, ale odešli až později
  const dal = cesta.sestavitOdchody(Array.from({ length: 12 }, () => ({ uroven: 6, doprava: 'zasilkovna', hodnota: 1000, chyby: [] })), DOPRAVA_ODCHODY, { krok1: 12 });
  assert.equal(dal.malo_dat, false);
  assert.match(dal.postrehy[1], /^U výběru dopravy a platby nikdo neodešel \(došlo k němu 12 lidí\)/);
  // událost "doprava" posílá prohlížeč při změně dopravy nebo platby
  assert.deepEqual(Object.values(cesta.normalizovatUdalost({ udalost: 'doprava', doprava: 'zasilkovna', platba: 'dobirka', hodnota: 1290 }))
    .filter(v => v !== null), ['doprava', 'zasilkovna', 'dobirka', 1290]);
});

test('výkon bot: přidání do košíku, konverze a upozornění "hodně zobrazení, málo prodejů"', () => {
  const r = cesta.sestavitProdukty([
    { produkt: 'hit', zobrazeni: 100, kosik: 30, prodano: 12, objednavky: 10 },
    { produkt: 'lezak', zobrazeni: 80, kosik: 4, prodano: 1, objednavky: 1 },
    { produkt: 'malo-dat', zobrazeni: 10, kosik: 0, prodano: 0, objednavky: 0 },
    { produkt: 'jen-prodej', zobrazeni: 0, kosik: 0, prodano: 2, objednavky: 2 }
  ]);
  const p = Object.fromEntries(r.map(x => [x.produkt, x]));
  assert.deepEqual([p.hit.do_kosiku_procent, p.hit.konverze_procent, p.hit.malo_prodeju], [30, 10, false]);
  assert.deepEqual([p.lezak.konverze_procent, p.lezak.malo_prodeju], [1.3, true]);
  assert.equal(p['malo-dat'].malo_prodeju, false); // pod 20 lidí se nesoudí
  assert.deepEqual([p['jen-prodej'].konverze_procent, p['jen-prodej'].malo_prodeju], [null, false]);
});

test('navstevnost.js: dkUdalost pošle událost na /udalost, prohlížeč majitelky nepočítá', () => {
  const kod = cist('navstevnost.js');
  function spustit(nepocitat) {
    const odeslano = [];
    const sandbox = {
      location: { pathname: '/eshop.html', search: '', href: 'https://www.detskekrucky.cz/eshop.html' },
      document: { referrer: '', querySelector: () => null },
      localStorage: { getItem: k => (nepocitat && k === 'dkNepocitatNavstevy' ? '1' : null) },
      URLSearchParams,
      fetch: (url, o) => { odeslano.push({ url, o, data: JSON.parse(o.body) }); return Promise.resolve(); }
    };
    sandbox.window = sandbox;
    vm.runInNewContext(kod, sandbox);
    return { odeslano, sandbox };
  }
  let { odeslano, sandbox } = spustit(false);
  sandbox.dkUdalost('kosik', { produkt: 'froddo-classic', velikost: 27 });
  // stejná adresa API jako záznam stránky, jen s /udalost
  assert.equal(odeslano[1].url, odeslano[0].url + '/udalost');
  assert.match(odeslano[0].url, /^https:\/\/[a-z0-9.-]+\/api\/navstevnost$/);
  assert.equal(odeslano[1].o.headers['Content-Type'], 'text/plain');
  assert.equal(odeslano[1].o.credentials, 'omit');
  assert.deepEqual(odeslano[1].data, { udalost: 'kosik', produkt: 'froddo-classic', velikost: 27 });
  ({ odeslano, sandbox } = spustit(true));
  sandbox.dkUdalost('kosik', {});
  assert.equal(odeslano.length, 0);
});

test('e-shop: hlásí velikost, košík, kroky, odeslání a chyby; dokončení zapisuje server', () => {
  assert.match(vytahnout(ESHOP, 'vybrVelikost'), /if \(odUzivatele && aktivniProdukt\) hlasit\('velikost'/);
  assert.match(ESHOP, /onclick="vybrVelikost\(\$\{vel\},this,true\)"/);
  // předvýběr jediné velikosti stránkou se jako výběr nepočítá
  assert.match(ESHOP, /vybrVelikost\(p\.velikosti\[0\]\.velikost, document\.querySelector\('#detailSizes \.size-btn'\)\);/);
  const addToCart = vytahnout(ESHOP, 'addToCart');
  assert.match(addToCart, /hlasit\('chyba', \{ \.\.\.udaje, druh: 'max_kusu'/);
  assert.match(addToCart, /ulozitKosik\(\);\s*hlasit\('kosik', udaje\);/);
  assert.match(vytahnout(ESHOP, 'openCart'), /if \(kosik\.length\) hlasit\('kosik_otevren'/);
  const krok = vytahnout(ESHOP, 'prejitNaKrok');
  assert.match(krok, /druh: 'vydejni_misto'/);
  assert.match(krok, /druh: 'validace', krok: 2/);
  assert.match(krok, /if \(krok >= 1 && krok <= 3\) hlasit\('krok'/);
  const odeslat = vytahnout(ESHOP, 'odeslatObjednavku');
  for (const druh of ['validace', 'vydejni_misto', 'souhlas', 'heslo', 'sit', 'server']) assert.match(odeslat, new RegExp(`druh: '${druh}'`), druh);
  assert.match(odeslat, /hlasit\('odeslano', \{ doprava, platba, hodnota: total \}\);\s*try \{/);
  assert.doesNotMatch(odeslat, /hlasit\('objednavka'/);
  // osobní údaje z formuláře do hlášení nejdou
  const volani = [...ESHOP.matchAll(/\bhlasit\('[^;]*\);/g)].map(m => m[0]).join('\n');
  for (const udaj of ['jmeno', 'email', 'telefon', 'ulice', 'mesto', 'psc', 'ucetHeslo']) assert.doesNotMatch(volani, new RegExp(`\\b${udaj}\\b`), udaj);
  assert.match(vytahnout(ESHOP, 'uplatnitPoukazEshop'), /druh: 'poukaz'/);
  assert.match(vytahnout(ESHOP, 'uplatnitPromoEshop'), /druh: 'promo'/);
  assert.match(vytahnout(ESHOP, 'nacistNastaveniDopravy'), /druh: 'doprava'/);
  assert.match(vytahnout(ESHOP, 'nacistProdukty'), /druh: 'katalog'/);
  // změna dopravy nebo platby zákazníkem (ne programová změna), nejvýš 10× za načtení
  assert.match(vytahnout(ESHOP, 'hlasitZmenuDopravy'), /if \(pocetHlaseniDopravy >= 10\) return;[\s\S]*hlasit\('doprava', \{ doprava: zvolenaDoprava\(\), platba: zvolenaPlatba\(\), hodnota: hodnotaKosiku\(\) \}\)/);
  assert.match(ESHOP, /\['chDoprava', 'chPlatba'\]\.forEach\(id => \{[\s\S]{0,120}addEventListener\('change', hlasitZmenuDopravy\)/);
});

test('e-shop: poškozený uložený košík ani zakázané úložiště stránku neshodí', () => {
  const zacatek = ESHOP.indexOf('let kosik = (() => {');
  assert.ok(zacatek !== -1);
  const kod = ESHOP.slice(zacatek, ESHOP.indexOf('let aktivniProdukt', zacatek)).replace('let kosik =', 'kosik =');
  // JSON tam a zpět: pole z jiného kontextu VM nejde porovnat přímo
  const spustit = getItem => JSON.parse(JSON.stringify(vm.runInNewContext(kod + '; kosik', { localStorage: { getItem } })));
  assert.deepEqual(spustit(() => '{rozbite'), []);
  assert.deepEqual(spustit(() => '{"a":1}'), []);
  assert.deepEqual(spustit(() => { throw new Error('SecurityError'); }), []);
  assert.deepEqual(spustit(() => null), []);
  assert.equal(spustit(() => JSON.stringify([{ id: 5, pocet: 1 }, null, { id: 6, pocet: 0 }, 'x'])).length, 1);
  assert.match(vytahnout(ESHOP, 'ulozitKosik'), /try \{ localStorage\.setItem\('kosik'/);
});

test('e-shop: vyprodané zboží při odeslání košík srovná se skladem', () => {
  const sandbox = { kosik: [{ id: 1, velikost: 27, pocet: 3 }, { id: 2, velikost: 30, pocet: 1 }], ulozeno: 0 };
  vm.createContext(sandbox);
  vm.runInContext('function ulozitKosik() { ulozeno++; } function vykreslitSouhrnObjednavky() {}\n' + vytahnout(ESHOP, 'upravitKosikPoVyprodani'), sandbox);
  assert.equal(vm.runInContext('upravitKosikPoVyprodani({ produkt_id: 1, velikost: 27, skladem: 2 })', sandbox), true);
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.kosik[0])), { id: 1, velikost: 27, pocet: 2, max: 2 });
  assert.equal(vm.runInContext('upravitKosikPoVyprodani({ produkt_id: 2, velikost: 30, skladem: 0 })', sandbox), true);
  assert.equal(sandbox.kosik.length, 1);
  assert.equal(vm.runInContext('upravitKosikPoVyprodani({ produkt_id: 9, velikost: 30, skladem: 0 })', sandbox), false);
  assert.equal(sandbox.ulozeno, 2);
});

test('admin: záložka Cesta k objednávce v Reportech a v menu', () => {
  const reporty = ADMIN.slice(ADMIN.indexOf('id="page-reporty"'), ADMIN.indexOf('id="page-ucetnictvi"'));
  assert.match(reporty, /data-cil="cesta"[^>]*>Cesta k objednávce<\/button>/);
  assert.match(reporty, /data-pohled="cesta"[\s\S]*id="cestaTrychtyr"[\s\S]*id="cestaOdchody"[\s\S]*id="cestaKontrola"[\s\S]*id="cestaChyby"[\s\S]*id="cestaProdukty"[\s\S]*id="cestaVelikosti"/);
  assert.match(ADMIN, /showPage\('reporty',this,'cesta'\)"><span class="nav-text">Cesta k objednávce<\/span>/);
  assert.match(vytahnout(ADMIN, 'loadReporty'), /loadCesta\(\);/);
});

test('admin: přehled cesty vykreslí trychtýř, srovnání, chyby, boty a velikosti escapovaně', async () => {
  const prvky = {};
  const prvek = id => (prvky[id] = prvky[id] || { innerHTML: '', textContent: '', value: id === 'cestaRazeniProduktu' ? 'zobrazeni' : '*', style: {}, options: [] });
  const sandbox = {
    API: 'https://api',
    document: { getElementById: prvek, querySelectorAll: () => [] },
    kc: n => Number(n).toLocaleString('cs-CZ') + ' Kč',
    adminFetch: async url => {
      (sandbox.volano = sandbox.volano || []).push(url);
      return { ok: true, json: async () => (url.includes('/kontrola') ? sandbox.kontrola : sandbox.odpoved) };
    }
  };
  vm.createContext(sandbox);
  const konst = ADMIN.match(/const cisloCs = [^\n]*/)[0];
  const procento = ADMIN.match(/const procentoCs = [^\n]*/)[0];
  vm.runInContext(['let cestaObdobi = "7"; let cestaPozadavek = 0; let cestaData = null;', konst, procento,
    ...['escH', 'escAttr', 'isoDatum', 'rozsahNavstevnosti', 'tabulkaNavstevnosti', 'zmenaCesty', 'loadCesta', 'vykreslitOdchodyCesty', 'vykreslitProduktyCesty', 'vykreslitVelikostiCesty', 'nactiKontroluObjednavek'].map(n => vytahnout(ADMIN, n))].join('\n'), sandbox);
  const [od, doDne] = vm.runInContext('rozsahNavstevnosti("7")', sandbox);
  const pocty = cesta.poctyZUrovni([{ uroven: 1, pocet: 60 }, { uroven: 2, pocet: 25 }, { uroven: 3, pocet: 8 }, { uroven: 7, pocet: 2 }, { uroven: 9, pocet: 5 }]);
  const pred = cesta.poctyZUrovni([{ uroven: 1, pocet: 50 }, { uroven: 9, pocet: 4 }]);
  sandbox.odpoved = {
    od, do: doDne, predchozi: cesta.predchoziObdobi(od, doDne),
    trychtyr: cesta.sestavitTrychtyr(pocty, pred), trychtyr_predchozi: cesta.sestavitTrychtyr(pred),
    odchody: cesta.sestavitOdchody([
      { uroven: 3, hodnota: 1290, chyby: [] },
      { uroven: 5, doprava: 'zasilkovna', hodnota: 1500, chyby: ['vydejni_misto'] }
    ], { ...DOPRAVA_ODCHODY, nazvy: { zasilkovna: PAYLOAD } }, pocty),
    odchody_predchozi: 1,
    objednavky: { pocet: 5, trzba: 6450 },
    produkty: cesta.sestavitProdukty([
      { produkt: 'froddo', znacka: 'Froddo', nazev: PAYLOAD, zobrazeni: 30, kosik: 9, prodano: 4, objednavky: 4 },
      { produkt: 'lezak', znacka: 'Bundgaard', nazev: 'Lezak', zobrazeni: 40, kosik: 1, prodano: 0, objednavky: 0 }
    ]).map(r => ({ ...r, zobrazeni_pred: 20, kosik_pred: 0, prodano_pred: 0 })),
    velikosti: [
      { kategorie: '*', velikost: '27', vybrali: 12, kosik: 6, prodano: 3, vybrali_pred: 6, kosik_pred: 0, prodano_pred: 0 },
      { kategorie: '*', velikost: '25', vybrali: 4, kosik: 1, prodano: 0, vybrali_pred: 0, kosik_pred: 0, prodano_pred: 0 },
      { kategorie: 'zimni', velikost: '27', vybrali: 5, kosik: 2, prodano: 1, vybrali_pred: 0, kosik_pred: 0, prodano_pred: 0 }
    ],
    kategorie: [{ slug: 'zimni', nazev: 'Zimní "boty"' }, { slug: 'letni', nazev: 'Letní' }],
    chyby_druhy: [{ chyba_druh: 'validace', nazev: 'Nevyplněné nebo chybné údaje', pocet: 6, lide: 4, pocet_pred: 2 }],
    chyby_celkem_pred: 2,
    chyby: [{ chyba_druh: 'validace', nazev: 'Nevyplněné nebo chybné údaje', chyba_text: PAYLOAD, krok: 2, pocet: 6, lide: 4, posledni: new Date().toISOString(), dopravy: ['zasilkovna'], platby: [] }],
    doprava_platba: [{ doprava: 'zasilkovna', platba: 'prevod', doprava_nazev: 'Zásilkovna', platba_nazev: 'Převodem (QR)', odeslali: 7, dokonceno: 5, chyby: 2 }]
  };
  sandbox.kontrola = { kontroly: [{ stav: 'ok', nazev: 'Doprava', text: 'Nabízí se: Zásilkovna' }, { stav: 'chyba', nazev: 'E-maily', text: PAYLOAD }] };
  await vm.runInContext('loadCesta()', sandbox);
  await new Promise(r => setImmediate(r));
  assert.ok(sandbox.volano.includes(`https://api/navstevnost/cesta?od=${od}&do=${doDne}`));
  const cs = n => n.toLocaleString('cs-CZ');
  assert.equal(prvky.cestaStatNavstevnici.textContent, cs(100));
  assert.match(prvky.cestaStatNavstevniciSub.innerHTML, /▲ \+85 %/); // 100 proti 54
  assert.match(prvky.cestaStatHotovoSub.innerHTML, /konverze 5 %/);
  assert.equal(prvky.cestaStatNedokonceno.textContent, `${cs(66.7)} %`);
  assert.equal((prvky.cestaTrychtyr.innerHTML.match(/class="trychtyr-radek"/g) || []).length, cesta.KROKY.length);
  assert.match(prvky.cestaNejvetsiOdchod.innerHTML, /„Přidali do košíku“/);
  // odchody s košíkem: upozornění na málo dat, postřehy, tabulka jen s neprázdnými kroky, escapovaně
  const odchody = prvky.cestaOdchody.innerHTML;
  assert.match(odchody, /⚠️ Zatím je to jen málo lidí \(2\)/);
  assert.match(odchody, /<li>Nejčastěji: přidali do košíku, ale košík už neotevřeli \(1 člověk z 2\)\.<\/li>/);
  assert.match(odchody, /Lidí s nedokončeným košíkem: 2 · předchozí období 1 <span class="zmena-minus">▲ \+100 %<\/span>/);
  assert.equal((odchody.match(/<tr>/g) || []).length, 3); // hlavička + 2 kroky
  assert.match(odchody, /do zdarma chybělo ⌀ 500 Kč/);
  assert.match(odchody, /Výdejní místo \(1\)/);
  assert.ok(!odchody.includes(PAYLOAD) && odchody.includes('&lt;img'));
  assert.match(prvky.cestaChybyDruhy.innerHTML, /▲ \+200 %/);
  assert.match(prvky.cestaChybyDruhy.innerHTML, /zmena-minus/); // víc chyb = špatně
  assert.ok(!prvky.cestaChyby.innerHTML.includes(PAYLOAD) && prvky.cestaChyby.innerHTML.includes('&lt;img'));
  assert.ok(!prvky.cestaProdukty.innerHTML.includes(PAYLOAD));
  assert.match(prvky.cestaProdukty.innerHTML, /⚠️ Bundgaard Lezak/);
  // jen kategorie, které mají data; uvozovky v atributu escapované
  assert.match(prvky.cestaKategorieVyber.innerHTML, /<option value="zimni">Zimní "boty"<\/option>/);
  assert.doesNotMatch(prvky.cestaKategorieVyber.innerHTML, /letni/);
  assert.match(prvky.cestaVelikosti.innerHTML, /<td>25<\/td>[\s\S]*<td>27 👑<\/td>/);
  assert.match(prvky.cestaDopravaPlatba.innerHTML, /Zásilkovna[\s\S]*Převodem/);
  // kontrola: chyby nahoře, text escapovaný
  assert.ok(prvky.cestaKontrola.innerHTML.indexOf('E-maily') < prvky.cestaKontrola.innerHTML.indexOf('Doprava'));
  assert.ok(!prvky.cestaKontrola.innerHTML.includes(PAYLOAD));
});

test('API proti PostgreSQL: události, zápis objednávky serverem, přehled cesty a kontrola', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'cestatest_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}` });
  const routePath = require.resolve('../routes/navstevnost.js');
  const poolPath = require.resolve('../db/pool');
  try {
    await pool.query(`
      CREATE TABLE modely (id SERIAL PRIMARY KEY, slug TEXT, znacka TEXT, nazev TEXT, kategorie TEXT);
      INSERT INTO modely (slug, znacka, nazev, kategorie) VALUES ('froddo-classic', 'Froddo', 'Classic', 'zimni');
      CREATE TABLE kategorie (slug TEXT, nazev TEXT, poradi INT);
      INSERT INTO kategorie VALUES ('zimni', 'Zimní', 1);
      CREATE TABLE produkty (id SERIAL PRIMARY KEY, znacka TEXT, nazev TEXT, cena NUMERIC, na_eshopu BOOLEAN DEFAULT true, model_id INT, kategorie TEXT);
      INSERT INTO produkty (znacka, nazev, cena, model_id) VALUES ('Froddo', 'Classic', 1290, 1), ('Froddo', 'Bez ceny', 0, 1);
      CREATE TABLE sklad (produkt_id INT, velikost NUMERIC, pocet_kusu INT, dostupnost TEXT);
      INSERT INTO sklad VALUES (1, 27, 3, 'skladem'), (2, 28, 1, 'skladem');
      CREATE TABLE objednavky (id SERIAL PRIMARY KEY, stav TEXT, celkem NUMERIC, vytvoreno TIMESTAMPTZ DEFAULT NOW());
      INSERT INTO objednavky (stav, celkem) VALUES ('nova', 1290), ('zrusena', 1290);
      CREATE TABLE objednavky_polozky (objednavka_id INT, produkt_id INT, velikost NUMERIC(4,1), pocet INT);
      INSERT INTO objednavky_polozky VALUES (1, 1, 27, 1), (2, 1, 27, 1);`);
    delete require.cache[routePath];
    require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: pool };
    const router = require(routePath);
    await require('../lib/startServeru').vsePripraveno();
    const express = require('express');
    const app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use('/api/navstevnost', router);
    app.post('/api/objednavky', router.sledovatOdeslaniObjednavky, (req, res) => {
      if (req.body.webova_stranka) return res.json({ objednavka_id: 0, celkem: 0 });
      if (req.body.vyprodat) return res.status(400).json({ chyba: 'Classic (vel. 27) se mezitím vyprodala. Kontakt eva@example.com' });
      res.json({ objednavka_id: 1, cislo: 2026001, celkem: 1369 });
    });
    const server = app.listen(0);
    const zaklad = `http://127.0.0.1:${server.address().port}/api`;
    const url = `${zaklad}/navstevnost`;
    const hlavicky = (ua, ip) => ({ 'Content-Type': 'text/plain', 'User-Agent': ua, 'X-Forwarded-For': ip });
    const stranka = (data, ua, ip) => fetch(url, { method: 'POST', headers: hlavicky(ua, ip), body: JSON.stringify(data) });
    const udalost = (data, ua, ip) => fetch(`${url}/udalost`, { method: 'POST', headers: hlavicky(ua, ip), body: JSON.stringify(data) });
    const objednat = (telo, ua, ip) => fetch(`${zaklad}/objednavky`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': ua, 'X-Forwarded-For': ip }, body: JSON.stringify(telo) });
    const pocet = async () => Number((await pool.query('SELECT COUNT(*) FROM eshop_udalosti')).rows[0].count);
    try {
      // A: celá cesta až po dokončenou objednávku
      await stranka({ stranka: '/eshop.html' }, CHROME, '10.0.0.1');
      await stranka({ stranka: '/eshop.html', produkt: 'froddo-classic' }, CHROME, '10.0.0.1');
      const r = await udalost({ udalost: 'velikost', produkt: 'froddo-classic', velikost: 27 }, CHROME, '10.0.0.1');
      assert.equal(r.status, 204);
      await udalost({ udalost: 'kosik', produkt: 'froddo-classic', produkt_id: 1, velikost: 27, hodnota: 1290 }, CHROME, '10.0.0.1');
      await udalost({ udalost: 'kosik_otevren', hodnota: 1290 }, CHROME, '10.0.0.1');
      for (const krok of [1, 2, 3]) await udalost({ udalost: 'krok', krok, doprava: 'zasilkovna', platba: 'prevod' }, CHROME, '10.0.0.1');
      await udalost({ udalost: 'odeslano', doprava: 'zasilkovna', platba: 'prevod', hodnota: 1290 }, CHROME, '10.0.0.1');
      const ok = await objednat({ doprava: 'zasilkovna', platba: 'prevod', jmeno: 'Jana Nováková', email: 'jana@example.com' }, CHROME, '10.0.0.1');
      assert.equal((await ok.json()).objednavka_id, 1); // odpověď objednávky se nemění
      // B: košík, údaje, chyba ve formuláři, odchod
      await stranka({ stranka: '/eshop.html', produkt: 'froddo-classic' }, IPHONE, '10.0.0.2');
      await udalost({ udalost: 'kosik', produkt: 'froddo-classic', produkt_id: 1, velikost: '27', hodnota: 1290 }, IPHONE, '10.0.0.2');
      await udalost({ udalost: 'krok', krok: 1, doprava: 'zasilkovna', platba: 'prevod', hodnota: 1290 }, IPHONE, '10.0.0.2');
      await udalost({ udalost: 'doprava', doprava: 'ceska_posta', platba: 'dobirka', hodnota: 1290 }, IPHONE, '10.0.0.2');
      await new Promise(res => setTimeout(res, 30)); // pořadí podle času: poslední zvolená doprava
      await udalost({ udalost: 'krok', krok: 2, doprava: 'ceska_posta', platba: 'dobirka' }, IPHONE, '10.0.0.2');
      await udalost({ udalost: 'chyba', druh: 'validace', krok: 2, doprava: 'ceska_posta', platba: 'dobirka', text: 'Zadejte prosím platné telefonní číslo (zadáno 777 123 456)' }, IPHONE, '10.0.0.2');
      // C: jen e-shop; D: e-shop a odmítnutá objednávka (vyprodáno)
      await stranka({ stranka: '/eshop.html' }, CHROME, '10.0.0.3');
      await stranka({ stranka: '/kategorie/' }, CHROME, '10.0.0.4');
      const spatne = await objednat({ vyprodat: true, doprava: 'zasilkovna', platba: 'prevod' }, CHROME, '10.0.0.4');
      assert.equal(spatne.status, 400);
      // nezapíše se: neznámá událost, objednávka od prohlížeče, robot, honeypot, nesmysl
      await udalost({ udalost: 'objednavka' }, CHROME, '10.0.0.5');
      await udalost({ udalost: 'smazat_vse' }, CHROME, '10.0.0.5');
      await udalost({ udalost: 'kosik' }, 'Mozilla/5.0 (compatible; Googlebot/2.1)', '10.0.0.6');
      await objednat({ webova_stranka: 'spam', doprava: 'zasilkovna' }, CHROME, '10.0.0.7');
      assert.equal((await fetch(`${url}/udalost`, { method: 'POST', headers: hlavicky(CHROME, '10.0.0.8'), body: 'nesmysl{' })).status, 204);
      // včerejšek pro srovnání s předchozím obdobím
      await pool.query(`INSERT INTO navstevy (den, stranka, zarizeni, navstevnik) VALUES ((NOW() AT TIME ZONE 'Europe/Prague')::date - 1, '/eshop.html', 'pocitac', 'vcera')`);

      for (let i = 0; i < 100 && await pocet() < 14; i++) await new Promise(res => setTimeout(res, 20));
      await new Promise(res => setTimeout(res, 100));
      const ulozene = (await pool.query('SELECT * FROM eshop_udalosti ORDER BY id')).rows;
      assert.equal(ulozene.length, 14);
      assert.ok(!JSON.stringify(ulozene).includes('10.0.0'));
      assert.ok(!JSON.stringify(ulozene).includes('example.com'));
      assert.ok(!JSON.stringify(ulozene).includes('Nováková'));
      const hotovo = ulozene.find(u => u.udalost === 'objednavka');
      assert.deepEqual([hotovo.doprava, hotovo.platba, hotovo.hodnota], ['zasilkovna', 'prevod', 1369]);
      const sklad = ulozene.find(u => u.chyba_druh === 'sklad');
      assert.equal(sklad.chyba_text, 'Classic (vel. 27) se mezitím vyprodala. Kontakt [e-mail]');
      assert.equal(ulozene.find(u => u.chyba_druh === 'validace').chyba_text, 'Zadejte prosím platné telefonní číslo (zadáno [číslo])');
      // stejný otisk jako návštěvnost - kroky jdou spojit s prohlížením
      const otiskA = (await pool.query("SELECT navstevnik FROM navstevy WHERE produkt = 'froddo-classic' AND zarizeni = 'pocitac'")).rows[0].navstevnik;
      assert.equal(hotovo.navstevnik, otiskA);

      const dnes = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
      const H = { 'x-admin-heslo': process.env.ADMIN_HESLO };
      assert.equal((await fetch(`${url}/cesta?od=${dnes}&do=${dnes}`)).status, 403);
      assert.equal((await fetch(`${url}/kontrola`)).status, 403);
      assert.equal((await fetch(`${url}/cesta?od=x&do=${dnes}`, { headers: H })).status, 400);
      const d = await (await fetch(`${url}/cesta?od=${dnes}&do=${dnes}`, { headers: H })).json();
      assert.deepEqual(Object.fromEntries(d.trychtyr.kroky.map(k => [k.klic, k.pocet])),
        { eshop: 4, produkt: 2, kosik: 2, kosik_otevren: 2, krok1: 2, krok2: 2, krok3: 1, odeslano: 1, objednavka: 1 });
      assert.equal(d.trychtyr.kroky[0].pocet_predchozi, 1);
      assert.equal(d.trychtyr.nedokonceno_procent, 50);
      assert.deepEqual(d.objednavky, { pocet: 1, trzba: 1290 });
      const froddo = d.produkty.find(p => p.produkt === 'froddo-classic');
      assert.deepEqual([froddo.nazev, froddo.zobrazeni, froddo.kosik, froddo.prodano, froddo.objednavky, froddo.konverze_procent], ['Classic', 2, 2, 1, 1, 50]);
      // velikost 27.0 ze sloupce objednávky = 27 z e-shopu; za všechny kategorie i po kategorii
      assert.deepEqual(d.velikosti.filter(v => v.velikost === '27').map(v => [v.kategorie, v.vybrali, v.kosik, v.prodano]).sort(),
        [['*', 1, 2, 1], ['zimni', 1, 2, 1]]);
      assert.deepEqual(d.chyby_druhy.map(c => [c.chyba_druh, c.pocet]).sort(), [['sklad', 1], ['validace', 1]]);
      assert.equal(d.chyby_druhy.find(c => c.chyba_druh === 'sklad').nazev, 'Zboží mezitím vyprodané');
      assert.deepEqual(d.doprava_platba.map(x => [x.doprava_nazev, x.platba_nazev, x.odeslali, x.dokonceno, x.chyby]), [['Zásilkovna', 'Převodem (QR)', 1, 1, 1], ['Česká pošta', 'Dobírka', 0, 0, 1]]);
      // odchody s košíkem: B došel k údajům, naposledy zvolil Českou poštu na dobírku, narazil na chybu
      assert.equal(d.odchody.celkem, 1);
      const k2 = d.odchody.skupiny.find(s => s.klic === 'krok2');
      assert.deepEqual([k2.pocet, k2.dosli, k2.kosik_prumer, k2.s_chybou, k2.pod_zdarma], [1, 2, 1290, 1, 1]);
      assert.deepEqual(k2.dopravy, [{ kod: 'ceska_posta', nazev: 'Česká pošta', cena: 89, pocet: 1 }]);
      assert.equal(k2.chybelo_prumer, 710);
      assert.equal(d.odchody_predchozi, 0);
      assert.deepEqual(d.kategorie.map(k => k.slug), ['zimni']);

      const k = await (await fetch(`${url}/kontrola`, { headers: H })).json();
      const najit = (nazev, stav) => k.kontroly.find(x => x.nazev === nazev && x.stav === stav);
      assert.ok(najit('Doprava', 'ok'));
      assert.ok(najit('Nabídka zboží', 'ok'));
      assert.match(najit('Nabídka zboží', 'chyba').text, /Froddo Bez ceny/);
      assert.ok(najit(process.env.RESEND_API_KEY ? 'E-maily' : 'E-maily', process.env.RESEND_API_KEY ? 'ok' : 'chyba'));
      assert.ok(najit('Chyby za 24 hodin', 'ok')); // sklad a validace nejsou technické chyby
      assert.ok(najit('Poslední objednávka', 'info'));

      // stromeček (QR kód na náměstí): celkem od začátku měření, po dnech, dnešek zvlášť
      await pool.query(`INSERT INTO navstevy (den, stranka, zarizeni, navstevnik) VALUES
        ('2026-12-01', '/stromecek/', 'mobil', 'a'), ('2026-12-01', '/stromecek/', 'mobil', 'a'), ('2026-12-01', '/stromecek/', 'mobil', 'b'),
        ((NOW() AT TIME ZONE 'Europe/Prague')::date, '/stromecek/', 'mobil', 'a')`);
      assert.equal((await fetch(`${url}/stromecek`)).status, 403);
      const st = await (await fetch(`${url}/stromecek`, { headers: H })).json();
      assert.deepEqual([st.od, st.lide, st.otevreno, st.dnes.lide, st.dnes.otevreno], ['2026-12-01', 3, 4, 1, 1]);
      assert.deepEqual(st.dny[0], { den: '2026-12-01', lide: 2, otevreno: 3 });
    } finally {
      server.close();
    }
  } finally {
    delete require.cache[routePath];
    delete require.cache[poolPath];
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  }
});
