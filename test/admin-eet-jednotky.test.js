// Zobrazení obou evidenčních jednotek EET (prodejna + e-shop) a stavu dohledu v adminu
// (Účetnictví → EET). Bez DB a prohlížeče - jen kontrola kódu stránky; skutečná data
// vrací GET /api/eet/stav (routes/eet.js, lib/eetKonfigurace.js popis()).
'use strict';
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

test('Účetnictví → EET zobrazuje obě evidenční jednotky (prodejna i e-shop)', () => {
  const f = funkce('nacistEet');
  // vlastní e-shop jednotka (proměnné EET_ID_PROVOZ_ESHOP/EET_ID_POKL_ESHOP nastavené) se pozná
  // podle rozdílu od prodejní jednotky - popis() v lib/eetKonfigurace.js jinak vrací stejné hodnoty
  assert.match(f, /k\.id_provoz_eshop !== k\.id_provoz \|\| k\.id_pokl_eshop !== k\.id_pokl/);
  assert.match(f, /evidenční jednotka \(e-shop\)/);
  assert.match(f, /e-shop: stejná jednotka jako prodejna/);
  // obě větve (čeká na zapnutí i zapnuto) jednotky zobrazují, ne jen ta aktivní
  assert.match(f, /ceka_na_zapnuti[\s\S]*jednotkyText\(k\)[\s\S]*eetZapnuto[\s\S]*jednotkyText\(k\)/);
});

test('Účetnictví → EET zobrazuje stav dohledu (dřív nebylo vidět vůbec)', () => {
  const f = funkce('nacistEet');
  assert.match(f, /s\.dohled/);
  assert.match(f, /Dohled: neběží \(server ho nespustil\)/);
  assert.match(f, /dohled\.bezi/);
  assert.match(f, /dohled\.jen_log/);
});
