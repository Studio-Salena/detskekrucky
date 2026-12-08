// Otevírací doba z adminu v úvodní stránce pro vyhledávače (scripts/web/oteviraciDoba.js) a její
// napojení na hodinové sestavení webu (scripts/web/sestavit-web.js). Bez sítě ven: data ze souborů
// a z místního serveru.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const o = require('../scripts/web/oteviraciDoba');
const { sestavitExport } = require('../lib/katalogExport');
const { main } = require('../scripts/web/sestavit-web');

const INDEX = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');
const ADMIN = {
  pondeli: '9:00 - 11:30; 13:00 - 16:30', utery: '9:00 - 11:30; 15:00 - 16:30', streda: '9:00 - 11:30; 13:00 - 15:00',
  ctvrtek: '9:00 - 11:30; 13:00 - 16:30', patek: '9:00 - 11:30; 13:00 - 15:00', sobota: '9:00 - 11:00', nedele: 'dle rezervací'
};

const jsonLdProdejny = html => [...html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g)]
  .map(b => JSON.parse(b[1])).find(b => b['@type'] === 'ShoeStore');
function tabulka(html, id) {
  const m = html.match(new RegExp(`<table id="${id}"[^>]*>([\\s\\S]*?)</table>`));
  return Object.fromEntries([...m[1].matchAll(/<tr[^>]*>\s*<td[^>]*>([^<]*)<\/td>\s*<td[^>]*>([^<]*)<\/td>/g)].map(r => [r[1].trim(), r[2].trim()]));
}
function hodinyZLd(html) {
  const vysledek = {};
  for (const s of jsonLdProdejny(html).openingHoursSpecification) {
    for (const den of [].concat(s.dayOfWeek)) (vysledek[den] = vysledek[den] || []).push(`${s.opens}-${s.closes}`);
  }
  return vysledek;
}

// --- převod textu z adminu ----------------------------------------------------------
test('převod: časové úseky v různých zápisech, text bez čísel = zavřeno', () => {
  assert.deepEqual(o.rozebratDen('9:00 - 11:30; 13:00 - 16:30').intervaly, [['09:00', '11:30'], ['13:00', '16:30']]);
  assert.deepEqual(o.rozebratDen('13.00–16.00, 8.30—11.00').intervaly, [['08:30', '11:00'], ['13:00', '16:00']]);
  assert.deepEqual(o.rozebratDen('9:00-11:30 a 13:00-15:00').intervaly, [['09:00', '11:30'], ['13:00', '15:00']]);
  for (const zavreno of ['dle rezervací', 'Zavřeno', '', '   ', undefined, null]) assert.deepEqual(o.rozebratDen(zavreno).intervaly, [], String(zavreno));
});

test('převod: text, který nejde spolehlivě převést, je chyba (ne zavřeno ani hádání)', () => {
  for (const t of ['zavřeno do 5. 1.', '9-12', '9:00 - 11:30 a dle domluvy', '12:00 - 9:00', '25:00 - 26:00', '9:00 - 12:00; 11:00 - 13:00', 42, 'x'.repeat(101) + '1']) {
    assert.ok(o.rozebratDen(t).chyba, String(t));
  }
  assert.match(o.prevest({ ...ADMIN, sobota: 'zavřeno do 5. 1.' }).chyby.join(), /Sobota/);
  assert.match(o.prevest(Object.fromEntries(Object.keys(ADMIN).map(k => [k, 'zavřeno']))).chyby.join(), /ani jeden den/);
  assert.ok(o.prevest(null).chyby.length);
  assert.ok(o.prevest(['x']).chyby.length);
});

// --- vložení do stránky -------------------------------------------------------------
test('dnešní otevírací doba z adminu dá přesně současnou stránku (první nasazení nic nemění)', () => {
  const { dny, chyby } = o.prevest(ADMIN);
  assert.deepEqual(chyby, []);
  assert.equal(o.vlozit(INDEX, dny), INDEX);
});

test('změna v adminu se propíše do JSON-LD i obou tabulek, zbytek stránky beze změny', () => {
  const nova = { ...ADMIN, sobota: '8:30 - 12:00', streda: 'zavřeno', nedele: '' };
  const html = o.vlozit(INDEX, o.prevest(nova).dny);
  const ld = hodinyZLd(html);
  assert.deepEqual(ld.Saturday, ['08:30-12:00']);
  assert.equal(ld.Wednesday, undefined);
  assert.equal(ld.Sunday, undefined);
  assert.deepEqual(ld.Tuesday, ['09:00-11:30', '15:00-16:30']);
  for (const id of ['oteviraci-tabulka', 'oh-table']) {
    const t = tabulka(html, id);
    assert.equal(t['Sobota'], '8:30 - 12:00');
    assert.equal(t['Středa'], 'zavřeno');
    assert.equal(t['Neděle'], '—');
  }
  assert.match(html, /<tr id="oh-5"><td style="padding:3px 10px 3px 0; font-weight:700; color:var\(--brown-dark\);">Sobota<\/td><td style="color:var\(--text-light\);">8:30 - 12:00<\/td><\/tr>/);
  // mimo otevírací dobu se nic nezměnilo
  const bezHodin = h => h.replace(/"openingHoursSpecification":[\s\S]*?\n\s*\]/, '').replace(/<table id="(oteviraci-tabulka|oh-table)"[\s\S]*?<\/table>/g, '');
  assert.equal(bezHodin(html), bezHodin(INDEX));
});

test('HTML z adminu se v tabulce nevykoná', () => {
  const html = o.vlozit(INDEX, o.prevest({ ...ADMIN, nedele: '<img src=x onerror=alert(1)>' }).dny);
  assert.doesNotMatch(html, /<img src=x/);
  assert.equal(tabulka(html, 'oh-table')['Neděle'], '&lt;img src=x onerror=alert(1)&gt;');
});

test('stránka bez očekávaných míst = chyba sestavení, ne tichý průchod', () => {
  const dny = o.prevest(ADMIN).dny;
  assert.throws(() => o.vlozit(INDEX.replace('"openingHoursSpecification"', '"x"'), dny), /openingHoursSpecification/);
  assert.throws(() => o.vlozit(INDEX.replace('id="oh-table"', 'id="jina"'), dny), /oh-table/);
  assert.throws(() => o.vlozit(INDEX.replace('<td>Sobota</td>', '<td>Sobotka</td>'), dny), /oteviraci-tabulka.*7 dnů/);
});

// --- sestavení webu -----------------------------------------------------------------
const tmp = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const uklid = d => fs.rmSync(d, { recursive: true, force: true });
const exportKatalogu = () => ({
  ...sestavitExport({
    kategorie: [{ slug: 'celorocni-boticky', nazev: 'Celoroční botičky', popis: '', poradi: 1, obrazek_url: null }],
    modely: [{ id: 1, slug: 'froddo-autumn', znacka: 'Froddo', nazev: 'Autumn', kategorie: 'celorocni-boticky', pohlavi: 'vse', sirka: [], nart: [], zapinani: [], proc_jsme_vybrali: [] }],
    produkty: [{ produkt_id: 10, model_id: 1, kategorie: 'celorocni-boticky', cena: 1490, cena_puvodni: null, popis: '', velikost: 24, pocet_kusu: 2, dostupnost: 'skladem' }],
    // s fotkou - bez ní by byl feed pro Google Merchant Center prázdný a sestavení by skončilo chybou
    fotky: [{ id: 1, produkt_id: 10, url: 'https://res.cloudinary.com/x/image/upload/a.jpg', alt: '', is_primary: true, position: 0 }], presmerovani: []
  }),
  vygenerovano: '2026-11-30T12:00:00.000Z'
});

async function sestavit({ admin, predchozi, env = {}, oteviraci }) {
  const obal = tmp('dk-oteviraci-');
  const soubor = (jmeno, data) => { const p = path.join(obal, jmeno); fs.writeFileSync(p, JSON.stringify(data)); return p; };
  const vystup = path.join(obal, '_site');
  const githubOutput = path.join(obal, 'output.txt');
  fs.writeFileSync(githubOutput, '');
  const argv = [vystup, '--katalog', soubor('export.json', exportKatalogu()), '--min-modelu', '1',
    '--oteviraci', oteviraci || soubor('oteviraci.json', admin),
    '--vekove-skupiny', soubor('vekove-skupiny.json', { vekoveSkupiny: [{ nazev: 'První krůčky', od: 17, do: 21 }, { nazev: 'Batolata', od: 22, do: 25 }, { nazev: 'Předškoláci', od: 26, do: 30 }, { nazev: 'Školáci', od: 31, do: 42 }] })];
  if (predchozi) argv.push('--predchozi', soubor('minule.json', predchozi));
  const log = [], chyby = [];
  const kod = await main(argv, { log: t => log.push(t), chyba: t => chyby.push(t), env: { GITHUB_OUTPUT: githubOutput, ...env }, nacitani: { pokusy: 2, prodleva: 10, casovyLimit: 800 } });
  const index = fs.existsSync(path.join(vystup, 'index.html')) ? fs.readFileSync(path.join(vystup, 'index.html'), 'utf8') : '';
  const manifest = fs.existsSync(path.join(vystup, 'katalog-verze.json')) ? JSON.parse(fs.readFileSync(path.join(vystup, 'katalog-verze.json'), 'utf8')) : null;
  return { kod, index, manifest, obal, log: log.join('\n'), chyby: chyby.join('\n'), output: fs.readFileSync(githubOutput, 'utf8') };
}

test('sestavení: otevírací doba z adminu je ve stránce i v manifestu, změna v adminu vyvolá nasazení', async () => {
  const prvni = await sestavit({ admin: ADMIN });
  const stejna = await sestavit({ admin: ADMIN, predchozi: prvni.manifest, env: { JEN_PRI_ZMENE: 'true' } });
  const zmena = await sestavit({ admin: { ...ADMIN, sobota: '8:00 - 12:00' }, predchozi: prvni.manifest, env: { JEN_PRI_ZMENE: 'true' } });
  try {
    assert.equal(prvni.kod, 0, prvni.chyby);
    assert.deepEqual(prvni.manifest.oteviraci_doba, ADMIN);
    assert.equal(stejna.output, 'nasadit=false\n', 'beze změny se nenasazuje');
    assert.equal(zmena.kod, 0, zmena.chyby);
    assert.equal(zmena.output, 'nasadit=true\n');
    assert.deepEqual(hodinyZLd(zmena.index).Saturday, ['08:00-12:00']);
    assert.equal(tabulka(zmena.index, 'oteviraci-tabulka')['Sobota'], '8:00 - 12:00');
  } finally { [prvni, stejna, zmena].forEach(r => uklid(r.obal)); }
});

test('sestavení: nepřevoditelný text v adminu = poslední dobrá doba z minulého nasazení a varování', async () => {
  const minule = await sestavit({ admin: { ...ADMIN, sobota: '8:00 - 12:00' } });
  const r = await sestavit({ admin: { ...ADMIN, sobota: 'zavřeno do 5. 1.' }, predchozi: minule.manifest });
  try {
    assert.equal(r.kod, 0, r.chyby);
    assert.match(r.log, /Sobota: nejde převést/);
    assert.match(r.log, /poslední dobrá otevírací doba z minulého nasazení/);
    assert.deepEqual(hodinyZLd(r.index).Saturday, ['08:00-12:00']);
    assert.equal(tabulka(r.index, 'oh-table')['Sobota'], '8:00 - 12:00');
    assert.equal(r.manifest.oteviraci_doba.sobota, '8:00 - 12:00', 'manifest drží poslední dobrou dobu i pro další běh');
  } finally { uklid(minule.obal); uklid(r.obal); }
});

test('sestavení: nepřevoditelný text bez minulé doby = hodnoty z repozitáře, nasazení proběhne', async () => {
  const r = await sestavit({ admin: { ...ADMIN, pondeli: 'po domluvě 9-12' } });
  try {
    assert.equal(r.kod, 0, r.chyby);
    assert.match(r.log, /zůstávají hodnoty z repozitáře/);
    assert.deepEqual(hodinyZLd(r.index), hodinyZLd(INDEX));
    assert.equal(r.manifest.oteviraci_doba, null);
  } finally { uklid(r.obal); }
});

test('sestavení: otevírací dobu nejde načíst = chyba, nic se nenasadí (stránka by jinak spadla na starší hodnoty)', async () => {
  const server = await new Promise(res => { const s = http.createServer((q, a) => { a.writeHead(500); a.end(); }).listen(0, '127.0.0.1', () => res(s)); });
  try {
    const r = await sestavit({ oteviraci: `http://127.0.0.1:${server.address().port}/api/nastaveni/oteviraci-doba` });
    try {
      assert.equal(r.kod, 1);
      assert.match(r.chyby, /Otevírací doba se nepodařilo načíst: HTTP 500/);
      assert.equal(r.output, '');
    } finally { uklid(r.obal); }
  } finally { server.closeAllConnections(); server.close(); }
});

test('workflow: sestavení bere otevírací dobu z veřejného API a pouští tyto testy', () => {
  const wf = fs.readFileSync(path.join(__dirname, '..', '.github', 'workflows', 'static.yml'), 'utf8');
  assert.match(wf, /--oteviraci https:\/\/detskekrucky1\.onrender\.com\/api\/nastaveni\/oteviraci-doba/);
  assert.match(wf, /node --test [^\n]*test\/web-oteviraci-doba\.test\.js/);
});
