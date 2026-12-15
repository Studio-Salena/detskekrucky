// Náhled univerzálního poukazu (SVG) musí kreslit totéž co PDF a neuhrazený poukaz nejde tisknout.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { jsPDF } = require('jspdf');
const JsBarcode = require('jsbarcode');
const Sablona = require('../poukaz-sablona');

function fonty() {
  const okno = {};
  for (const f of ['DejaVuSans-normal.js', 'DejaVuSans-bold.js']) vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'fonts', f), 'utf8'), { window: okno });
  return { normal: okno.DEJAVU_SANS_NORMAL_B64, bold: okno.DEJAVU_SANS_BOLD_B64 };
}

test('náhled: stejné hodnoty jako PDF, EAN uprostřed rámečku', () => {
  const poukaz = { hodnota: 1000, poznamka: 'Pro: <Eliška>', venovano_od: 'babičky', platnost_do: '2027-12-15', ean: '2100000000005' };
  const svg = Sablona.svgPoukazu({ jsPDF, JsBarcode, fonty: fonty(), obrazekUrl: 'poukaz-univerzalni.jpg', poukaz });
  for (const text of ['1 000 Kč', '&lt;Eliška&gt;', 'babičky', '15. 12. 2027', '2100000000005']) assert.ok(svg.includes('>' + text + '<'), text);
  const pole = svg.match(/<rect x="([\d.]+)" y="([\d.]+)" width="([\d.]+)" height="([\d.]+)" fill="rgb\(255,255,255\)"/).slice(1).map(Number);
  assert.ok(Math.abs((pole[0] + pole[2] / 2) / 210 - 0.663) < 0.002, 'vodorovně');
  assert.ok(Math.abs((pole[1] + pole[3] / 2) / 140 - 0.74) < 0.005, 'svisle');
  assert.ok(!Sablona.svgPoukazu({ jsPDF, JsBarcode, fonty: fonty(), obrazekUrl: 'x', poukaz, sEanem: false }).includes('<rect'));
});

test('admin: každý tisk poukazu nejdřív odmítne neuhrazený', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  for (const fn of ['tisknoutPoukaz', 'tisknoutVanocniPoukaz', 'tisknoutPoukazEAN', 'stitekEanPoukazu']) {
    const telo = html.slice(html.indexOf('function ' + fn + '('), html.indexOf('function ' + fn + '(') + 300);
    assert.match(telo, /blokovatTisk\(/, fn);
  }
});

test('admin: nadpis podle stavu poukazu', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  const radek = zacatek => html.split(/\r?\n/).find(r => r.startsWith(zacatek));
  const nadpis = vm.runInNewContext(radek('const jeNeuhrazeny') + '\n' + radek('const nadpisPoukazu') + '\nnadpisPoukazu');
  assert.equal(nadpis({ stav: 'ceka_na_platbu', platba_stav: 'ceka' }), '⏳ Poukaz čeká na úhradu');
  assert.equal(nadpis({ stav: 'zruseny', platba_stav: 'ceka' }), '🎁 Poukaz zrušen');
  assert.equal(nadpis({ stav: 'aktivni', platba_stav: 'zaplaceno' }), '🎁 Poukaz vydán');
});

test('admin: neuhrazený poukaz tisk zablokuje, uhrazený ne', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
  const od = html.indexOf('const jeNeuhrazeny');
  let hlasek = 0;
  const blok = vm.runInNewContext(html.slice(od, html.indexOf('function nahledUniverzalnihoPoukazu', od)) + '\nblokovatTisk', { alert: () => hlasek++ });
  assert.equal(blok({ stav: 'ceka_na_platbu', platba_stav: 'ceka' }), true);
  assert.equal(blok({ stav: 'zruseny', platba_stav: 'ceka' }), true);
  assert.equal(blok({ stav: 'aktivni', platba_stav: 'zaplaceno' }), false);
  assert.equal(hlasek, 2);
});

test('30 znaků v poli Pro i Věnováno od se vejde celých a čitelně', () => {
  const jmeno = 'pro vnučku Elišku a Šimonka ♥♥';
  assert.equal(jmeno.length, 30);
  const svg = Sablona.svgPoukazu({ jsPDF, JsBarcode, fonty: fonty(), obrazekUrl: 'x', poukaz: { hodnota: 500, poznamka: 'Pro: ' + jmeno, venovano_od: jmeno } });
  assert.equal(svg.split('>' + jmeno + '<').length - 1, 2);
});
