// Dohled nad EET (lib/eetDohled.js) – izolovaně, bez skutečné PostgreSQL a bez aktivace
// produkčního EET: falešná DB (jen eet_dohled a dotazy, které zjistit() skutečně pokládá)
// a mockované odesílání. Cíl: anti-flood se řídí klíčem problému a EET_DOHLED_OPAKOVAT_H,
// ne zněním textu (viz oprava – dřív se počet v textu měnil skoro každou kontrolu a
// upozornění tím obcházelo EET_DOHLED_OPAKOVAT_H).
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Dohled, vybratKOdeslani, spustitHlavni } = require('../lib/eetDohled');

// ═══ A) vybratKOdeslani – čistá funkce, žádná DB ani e-mail ═══
test('vybratKOdeslani: podle klíče a EET_DOHLED_OPAKOVAT_H, ne podle textu', () => {
  const ted = new Date('2026-01-10T12:00:00Z');
  const opakovatMs = 12 * 3600e3;
  const d = (over) => new Map([['x', {
    klic: 'x', zavaznost: 'varovani', aktivni: true,
    odeslano_at: new Date(ted.getTime() - 1 * 3600e3).toISOString(), ...over
  }]]);

  assert.equal(vybratKOdeslani([{ klic: 'x', zavaznost: 'varovani', text: 'a' }], new Map(), ted, opakovatMs).length, 1,
    'nový problém se oznámí hned');

  assert.deepEqual(vybratKOdeslani([{ klic: 'x', zavaznost: 'varovani', text: 'jiný počet' }], d(), ted, opakovatMs), [],
    'jen jiné znění textu (počet) uvnitř okna se neposílá znovu');

  assert.equal(vybratKOdeslani(
    [{ klic: 'x', zavaznost: 'varovani', text: 'a' }],
    d({ odeslano_at: new Date(ted.getTime() - 13 * 3600e3).toISOString() }), ted, opakovatMs
  ).length, 1, 'po uplynutí EET_DOHLED_OPAKOVAT_H se připomene');

  assert.equal(vybratKOdeslani([{ klic: 'x', zavaznost: 'kriticke', text: 'a' }], d(), ted, opakovatMs).length, 1,
    'zvýšení závažnosti (varování → kritické) se oznámí hned, i uvnitř okna');

  assert.deepEqual(vybratKOdeslani(
    [{ klic: 'x', zavaznost: 'varovani', text: 'a' }], d({ zavaznost: 'kriticke' }), ted, opakovatMs
  ), [], 'snížení závažnosti samo o sobě okno neobchází');

  assert.equal(vybratKOdeslani([{ klic: 'x', zavaznost: 'varovani', text: 'a' }], d({ aktivni: false }), ted, opakovatMs).length, 1,
    'návrat dřív vyřešeného problému se oznámí hned');
});

// ═══ B) Dohled.kontrola() nad falešnou DB (jen eet_dohled + dotazy ze zjistit()) ═══
function vytvoritFakeDb(stav) {
  let radky = new Map();
  return {
    async connect() {
      let pending = null;
      return {
        async query(sql, params = []) {
          if (sql === 'BEGIN') { pending = new Map([...radky].map(([k, v]) => [k, { ...v }])); return {}; }
          if (sql === 'COMMIT') { radky = pending; pending = null; return {}; }
          if (sql === 'ROLLBACK') { pending = null; return {}; }
          if (sql.startsWith('SELECT pg_advisory_xact_lock')) return {};
          if (sql.includes('FROM eet_udalosti WHERE prostredi = $1')) {
            return { rows: [{ chyby: stav.chyby || 0, stare: stav.stare || 0, nejstarsi: stav.nejstarsi || null,
              po_lhute: stav.po_lhute || 0, blizi_se: stav.blizi_se || 0, rozhodnuti: stav.rozhodnuti || 0 }] };
          }
          if (sql.includes('eic IS DISTINCT FROM $2')) return { rows: [{ n: stav.jine || 0 }] };
          if (sql.includes('WITH od AS')) return { rows: Array.from({ length: stav.nepokryte || 0 }, (_, i) => ({ id: i })) };
          if (sql === 'SELECT * FROM eet_dohled') return { rows: [...pending.values()] };
          if (sql.startsWith('INSERT INTO eet_dohled')) {
            const [klic, zavaznost, text, tedIso, sel] = params;
            const stary = pending.get(klic);
            pending.set(klic, { klic, zavaznost, text, aktivni: true, vyreseno_at: null, naposledy_videno_at: tedIso,
              poprve_at: stary && stary.aktivni ? stary.poprve_at : tedIso,
              odeslano_at: sel ? tedIso : (stary ? stary.odeslano_at : null) });
            return {};
          }
          if (sql.startsWith('UPDATE eet_dohled SET aktivni = false')) {
            const [klic, tedIso] = params;
            const r = pending.get(klic);
            if (r) { r.aktivni = false; r.vyreseno_at = tedIso; }
            return {};
          }
          throw new Error('Neočekávaný dotaz ve FakeDb: ' + sql);
        },
        release() {}
      };
    }
  };
}

test('Dohled.kontrola(): anti-flood u kolísajícího počtu, eskalace, vyřešení, návrat, výpadek e-mailu, více příjemců', async () => {
  const stav = { chyby: 1, stare: 3, nejstarsi: new Date('2026-01-10T10:00:00Z').toISOString() };
  const db = vytvoritFakeDb(stav);
  let ted = new Date('2026-01-10T12:00:00Z');
  const konfig = { prostredi: 'produkce', testovaci: false, eic: '123', idProvoz: '1', idPokl: '1',
    jednotkaProdejna: { idProvoz: '1', idPokl: '1' }, jednotkaEshop: { idProvoz: '1', idPokl: '1' }, certPlatnyDo: null };
  const zachycene = [];
  let selhat = false;
  const dohled = new Dohled({
    db, log: { log() {}, error() {}, warn() {} }, ted: () => ted,
    zdroj: () => ({ konfig, chybaKonfigurace: null, frontaBezi: true }),
    nastaveni: { prijemci: ['a@example.invalid', 'b@example.invalid'], intervalMin: 15, stariMin: 15, lhutaH: 12, certDni: 30, opakovatH: 12 },
    odeslat: async zprava => { if (selhat) throw new Error('výpadek e-mailu'); zachycene.push(zprava); return { kanal: 'zachyceno' }; }
  });

  let v = await dohled.kontrola();
  assert.equal(zachycene.length, 1, 'první výskyt obou problémů se oznámí hned');
  assert.deepEqual(zachycene[0].prijemci, ['a@example.invalid', 'b@example.invalid'], 'oba příjemci dostanou zprávu');
  assert.deepEqual(new Set(v.odeslano_upozorneni), new Set(['chyby', 'neodeslane']));

  // jen se mění počet (text), závažnost stejná, čas neuplynul → anti-flood: neposílat znovu
  stav.stare = 7;
  v = await dohled.kontrola();
  assert.equal(zachycene.length, 1, 'pouhá změna počtu v textu nevyvolá nový e-mail');
  assert.deepEqual(v.odeslano_upozorneni, []);

  // po EET_DOHLED_OPAKOVAT_H se trvající problém připomene
  ted = new Date(ted.getTime() + 13 * 3600e3);
  v = await dohled.kontrola();
  assert.equal(zachycene.length, 2, 'připomenutí po 12 h');

  // vyřešení (chyby zmizí) se oznámí jednou
  stav.chyby = 0;
  v = await dohled.kontrola();
  assert.deepEqual(v.vyreseno, ['chyby']);
  assert.match(zachycene[2].text, /Vyřešeno:[\s\S]*chyb/);

  // návrat vyřešeného problému se oznámí hned, bez čekání na okno
  stav.chyby = 2;
  v = await dohled.kontrola();
  assert.ok(v.odeslano_upozorneni.includes('chyby'), 'návrat problému se oznámí ihned');
  assert.equal(zachycene.length, 4);

  // výpadek doručení e-mailu: nic se neoznačí jako odeslané, příští kontrola to zkusí znovu
  stav.rozhodnuti = 2; // nový problém, aby bylo co posílat
  selhat = true;
  await assert.rejects(dohled.kontrola(), /výpadek e-mailu/);
  selhat = false;
  v = await dohled.kontrola();
  assert.ok(v.odeslano_upozorneni.includes('rozhodnuti'), 'po výpadku se zkusí odeslat znovu, ne přeskočí');
  assert.equal(zachycene.length, 5);
});

test('Dohled.kontrola(): bez příjemce jen log, žádný e-mail', async () => {
  const stav = { rozhodnuti: 1 };
  const db = vytvoritFakeDb(stav);
  const logy = [];
  const konfig = { prostredi: 'produkce', testovaci: false, eic: '123', idProvoz: '1', idPokl: '1',
    jednotkaProdejna: { idProvoz: '1', idPokl: '1' }, jednotkaEshop: { idProvoz: '1', idPokl: '1' }, certPlatnyDo: null };
  const dohled = new Dohled({
    db, log: { log() {}, error() {}, warn: m => logy.push(m) }, ted: () => new Date('2026-01-10T12:00:00Z'),
    zdroj: () => ({ konfig, chybaKonfigurace: null, frontaBezi: true }),
    nastaveni: { prijemci: [], intervalMin: 15, stariMin: 15, lhutaH: 12, certDni: 30, opakovatH: 12 }
  });
  const v = await dohled.kontrola();
  assert.equal(v.kanal, 'log');
  assert.match(logy[0], /^\[EET dohled\]/);
});

// ═══ C) vypnuté EET: dohled se vůbec nespustí, na DB nesahá ═══
test('spustitHlavni: bez EET_PROSTREDI se nespustí a na DB vůbec nesáhne', async () => {
  const puvodni = process.env.EET_PROSTREDI;
  delete process.env.EET_PROSTREDI;
  const otravnaDb = {
    connect() { throw new Error('dohled neměl sahat na DB'); },
    query() { throw new Error('dohled neměl sahat na DB'); }
  };
  try {
    const vysledek = await spustitHlavni(otravnaDb, { log() {}, error() {}, warn() {} });
    assert.equal(vysledek, null);
  } finally {
    if (puvodni === undefined) delete process.env.EET_PROSTREDI; else process.env.EET_PROSTREDI = puvodni;
  }
});
