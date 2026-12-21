// Formulář „🔧 Opravit na samostatnou vratku a prodej“ (admin.html) nahrazuje
// řadu promptů - tenhle test ověří výpočet náhledu přímo na konkrétním scénáři
// (vratka 563 Kč na kartu, nový prodej 692 Kč hotově) a prázdný/neplatný vstup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

function nacistPrepocitatOpravuZapoctu() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
  const a = html.indexOf('function prepocitatOpravuZapoctu(');
  const b = html.indexOf('\nasync function potvrditOpravuZapoctu');
  const kod = html.slice(a, b);
  const pomocne = `
    const PLATBA_POPISKY = { hotovost:'Hotovost', karta:'Karta', qr:'QR', poukaz:'Poukaz', prevod:'Převod', vymena:'Výměna' };
    const platbaLabel = p => PLATBA_POPISKY[p] || (p || '—');
    const ZPUSOB_VRACENI = { hotovost:'hotově', karta:'na kartu', qr:'QR', prevod:'převodem', vymena:'výměna' };
    const kcFmt = n => Number(n).toLocaleString('cs-CZ') + ' Kč';
    const escH = s => String(s || '');
  `;
  return new Function('document', 'vratkyData', 'prodejnaData', 'oprStavZapoctu', pomocne + kod + '; return prepocitatOpravuZapoctu();');
}

function falesnyDokument(hodnoty) {
  return { getElementById: id => ({ value: hodnoty[id], hidden: false }) };
}

test('prepocitatOpravuZapoctu: scénář vratka 563 Kč na kartu, nový prodej 692 Kč hotově', () => {
  const spustit = nacistPrepocitatOpravuZapoctu();
  const v = { id: 7, castka: 563, zpusob_vraceni: 'hotovost' };
  const p = { id: 408, polozky: [{ nazev: 'Sněhule', velikost: '26', pocet: 1, cena: 129 }], sleva: 0, vymena_castka: 129, celkem: 0, platba: 'vymena' };
  const dokument = falesnyDokument({ oprIndex: '0', oprCena: '692', oprPlatba: 'hotovost', oprZpusobVraceni: 'karta' });
  const vysledek = spustit(dokument, [v], [p], { vratkaId: 7, prodejId: 408 });
  assert.deepEqual(vysledek, { index: 0, cena: 692, platba: 'hotovost', zpusobVraceni: 'karta', celkem: 692 });
});

test('prepocitatOpravuZapoctu: prázdná cena je neplatná (vrací null, ne 0 Kč)', () => {
  const spustit = nacistPrepocitatOpravuZapoctu();
  const v = { id: 7, castka: 563, zpusob_vraceni: 'hotovost' };
  const p = { id: 408, polozky: [{ nazev: 'Sněhule', velikost: '26', pocet: 1, cena: 129 }], sleva: 0, vymena_castka: 129, celkem: 0, platba: 'vymena' };
  const dokument = falesnyDokument({ oprIndex: '0', oprCena: '', oprPlatba: 'hotovost', oprZpusobVraceni: 'karta' });
  const vysledek = spustit(dokument, [v], [p], { vratkaId: 7, prodejId: 408 });
  assert.equal(vysledek, null);
});

test('prepocitatOpravuZapoctu: cena nižší než sleva je odmítnuta', () => {
  const spustit = nacistPrepocitatOpravuZapoctu();
  const v = { id: 7, castka: 563, zpusob_vraceni: 'hotovost' };
  const p = { id: 408, polozky: [{ nazev: 'Sněhule', velikost: '26', pocet: 1, cena: 129 }], sleva: 100, vymena_castka: 129, celkem: 0, platba: 'vymena' };
  const dokument = falesnyDokument({ oprIndex: '0', oprCena: '50', oprPlatba: 'hotovost', oprZpusobVraceni: 'karta' });
  const vysledek = spustit(dokument, [v], [p], { vratkaId: 7, prodejId: 408 });
  assert.equal(vysledek, null);
});

// ── Nová výměna: žádná varianta předvolená, obsah se odemkne až po výběru ──
function nacistPrepnoutTypVymeny() {
  const html = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8').replace(/\r\n/g, '\n');
  const a = html.indexOf('function prepnoutTypVymeny(');
  const b = html.indexOf('\nfunction otevritVymenu(');
  const kod = html.slice(a, b);
  return new Function('document', kod + '; prepnoutTypVymeny();');
}

function falesnyDokumentTyp(zvolenaHodnota) {
  const hidden = {};
  return {
    stav: hidden,
    querySelector: sel => (sel === 'input[name="vymenaTyp"]:checked' && zvolenaHodnota) ? { value: zvolenaHodnota } : null,
    getElementById: id => ({ set hidden(v) { hidden[id] = v; }, get hidden() { return hidden[id]; } })
  };
}

test('prepnoutTypVymeny: bez výběru je obsah i tlačítko Uložit skryté, hint vidět', () => {
  const dokument = falesnyDokumentTyp(null);
  nacistPrepnoutTypVymeny()(dokument);
  assert.equal(dokument.stav.vymenaVyberHint, false);
  assert.equal(dokument.stav.vymenaZapocetObsah, true);
  assert.equal(dokument.stav.vymenaSamostatneInfo, true);
  assert.equal(dokument.stav.vymenaUlozitBtn, true);
});

test('prepnoutTypVymeny: výběr "zapocet" odemkne jen zápočtový obsah', () => {
  const dokument = falesnyDokumentTyp('zapocet');
  nacistPrepnoutTypVymeny()(dokument);
  assert.equal(dokument.stav.vymenaVyberHint, true);
  assert.equal(dokument.stav.vymenaZapocetObsah, false);
  assert.equal(dokument.stav.vymenaSamostatneInfo, true);
  assert.equal(dokument.stav.vymenaUlozitBtn, false);
});

test('prepnoutTypVymeny: výběr "samostatne" ukáže jen info box, ne tlačítko Uložit', () => {
  const dokument = falesnyDokumentTyp('samostatne');
  nacistPrepnoutTypVymeny()(dokument);
  assert.equal(dokument.stav.vymenaVyberHint, true);
  assert.equal(dokument.stav.vymenaZapocetObsah, true);
  assert.equal(dokument.stav.vymenaSamostatneInfo, false);
  assert.equal(dokument.stav.vymenaUlozitBtn, true);
});
