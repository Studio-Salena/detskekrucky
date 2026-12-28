// Tisk dokladu o vratce (i historické) z přehledu Prodejna → Vratky – bez DB a prohlížeče
// (jen kontrola kódu stránky). Hlavní požadavek: opakovaný tisk nic nezapisuje (jen čte data
// už načtená v prohlížeči + GET /poukazy/vratka/:id/kredit) a tiskový doklad správně rozliší
// samostatnou vratku, výměnu a kredit vrácený na poukaz.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
const funkce = jmeno => {
  const i = html.indexOf(`function ${jmeno}(`);
  assert.ok(i > 0, 'chybí funkce ' + jmeno);
  return html.slice(i, html.indexOf('\n}\n', i));
};

test('tlačítko Vytisknout vratku je v přehledu vratek u každého řádku (i bez vazby na objednávku/výměnu)', () => {
  assert.match(html, /onclick="tisknoutVratku\(\$\{Number\(v\.id\)\}\)"/);
});

test('tisk vratky jen čte – žádný POST/PUT/DELETE, žádné volání odeslatOperaci ani adminFetch s method', () => {
  const t = funkce('tisknoutVratku');
  const d = funkce('tiskVratkyData');
  for (const kod of [t, d]) {
    assert.doesNotMatch(kod, /method\s*:\s*['"](POST|PUT|DELETE)['"]/i);
    assert.doesNotMatch(kod, /odeslatOperaci/);
  }
  // jediné síťové volání je čtení stavu kreditu vratky
  assert.match(t, /adminFetch\(API \+ '\/poukazy\/vratka\/' \+ vratkaId \+ '\/kredit'\)/);
});

test('rozlišuje výměnu (podle vymena_prodej_id) od samostatné vratky', () => {
  const d = funkce('tiskVratkyData');
  assert.match(d, /const vymena = !!v\.vymena_prodej_id/);
  assert.match(d, /VÝMĚNA ZBOŽÍ/);
  assert.match(d, /VRÁCENÍ ZBOŽÍ/);
  assert.match(d, /Hodnota vráceného zboží/);
  assert.match(d, /Nové zboží – účtenka/);
});

test('u vratky bez výměny ukazuje odděleně peníze a kredit vrácený na poukaz', () => {
  const d = funkce('tiskVratkyData');
  assert.match(d, /Vráceno penězi/);
  assert.match(d, /Vráceno kreditem na poukaz/);
  assert.match(d, /Bez vrácení peněz/);
});

test('kredit se zjišťuje jen pro vratky objednávky bez vazby na prodej (ne u prodejních/výměnných vratek)', () => {
  const t = funkce('tisknoutVratku');
  assert.match(t, /if \(v\.objednavka_id && !v\.prodej_id\)/);
});

test('historická vratka bez zpusob_vraceni a bez kreditu se vytiskne bez pádu (neuvedeno)', () => {
  const d = funkce('tiskVratkyData');
  assert.match(d, /ZPUSOB_VRACENI\[v\.zpusob_vraceni\]\|\|'neuvedeno'/);
});
