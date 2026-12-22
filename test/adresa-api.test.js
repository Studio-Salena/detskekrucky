// Adresa backendu je všude jen https://api.detskekrucky.cz (DNS u Forpsi).
// Díky tomu jde backend přestěhovat (Render → VPS) jen změnou DNS a vrátit stejně.
// Přímá adresa Renderu v kódu by po vypnutí Renderu rozbila web nebo e-maily.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const KOREN = path.join(__dirname, '..');
const PRESKOCIT = new Set(['node_modules', '.git', 'docs', 'test', '_site', '.claude']);
// Seznam vlastních domén pro návštěvnost (odkazující stránka) - starou adresu tam nechat neškodí
const POVOLENO = new Set([path.join('lib', 'navstevnost.js')]);

function soubory(adr, rel = '') {
  const vysledek = [];
  for (const polozka of fs.readdirSync(adr, { withFileTypes: true })) {
    if (PRESKOCIT.has(polozka.name)) continue;
    const r = path.join(rel, polozka.name);
    if (polozka.isDirectory()) vysledek.push(...soubory(path.join(adr, polozka.name), r));
    else if (/\.(html|js|yml|json)$/.test(polozka.name)) vysledek.push(r);
  }
  return vysledek;
}

test('kód nevolá Render přímo, jen api.detskekrucky.cz', () => {
  const nalezeno = soubory(KOREN)
    .filter(r => !POVOLENO.has(r))
    .filter(r => /onrender\.com/.test(fs.readFileSync(path.join(KOREN, r), 'utf8')));
  assert.deepStrictEqual(nalezeno, []);
});

test('e-shop, admin i web volají api.detskekrucky.cz', () => {
  for (const r of ['eshop.html', 'admin.html', 'index.html', 'navstevnost.js', 'mobilni-sken.html']) {
    assert.match(fs.readFileSync(path.join(KOREN, r), 'utf8'), /https:\/\/api\.detskekrucky\.cz\/api/, r);
  }
});
