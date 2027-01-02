#!/usr/bin/env node
// Ověření, že se do databáze skutečně PŘESTALO zapisovat (krok 2.5/6 kola B: "zastavit
// Render", "ověřit, že už nepřibývají nové řádky" - docs/stehovani-na-vps.md).
// Je to doplněk k ručnímu zastavení Renderu, ne náhrada - potvrzuje, že zastavení
// skutečně zabralo, dřív než se spustí finální pg_dump.
//
// Použití (DATABASE_URL se nikam nevypisuje, jen se připojí):
//   node scripts/overeni-zastaveni-zapisu.js "postgres://..." [interval_s] [role]
//   nebo: DATABASE_URL=postgres://... node scripts/overeni-zastaveni-zapisu.js
//
// Dělá JEN čtení (SELECT) - žádný zápis, žádná změna dat. Funguje na produkci i na kopii.
//
// Co kontroluje:
//   1. pg_stat_activity: aktivní připojení od aplikační role (mimo toto vlastní připojení) -
//      pokud Render/backend běží, uvidí se tu i bez jediného zápisu.
//   2. Dva snímky (count, MAX(id)) klíčových tabulek s odstupem $interval_s (výchozí 60 s) -
//      jakákoli změna = ještě se zapisuje.
// Výsledek PROŠLO jen když OBOJÍ sedí. Jinak nenulový kód a STOP na stderr.
'use strict';
const { Pool } = require('pg');

const url = process.argv[2] || process.env.DATABASE_URL;
const INTERVAL_S = Number(process.argv[3] || process.env.INTERVAL_S || 60);
const ROLE = process.argv[4] || process.env.APP_DB_ROLE || 'detskekrucky';

// Tabulky, do kterých běžný provoz (e-shop, pokladna, admin, rezervace, EET, návštěvnost)
// zapisuje nejčastěji - pokrývá všechny hlavní cesty zápisu, ne jen objednávky.
const TABULKY = [
  'objednavky', 'prodejna_prodeje', 'sklad', 'darkove_poukazy', 'kredit_pohyby',
  'platby', 'vratky', 'zasilky', 'rezervace', 'poradna_zadosti', 'navstevy',
  'eet_udalosti', 'promo_pouziti',
];

function konec(zprava, kod = 2) { console.error('STOP: ' + zprava); process.exit(kod); }
if (!url) konec('Zadejte DATABASE_URL (argument nebo proměnná prostředí).');
if (!Number.isFinite(INTERVAL_S) || INTERVAL_S < 1) konec('interval_s musí být kladné číslo sekund.');

const pool = new Pool({ connectionString: url, application_name: 'overeni-zastaveni-zapisu' });
const cekat = s => new Promise(r => setTimeout(r, s * 1000));

async function existuje(tabulka) {
  const r = await pool.query(
    "SELECT 1 FROM information_schema.tables WHERE table_schema=current_schema() AND table_name=$1",
    [tabulka]
  );
  return r.rowCount > 0;
}

async function snimek(seznam) {
  const out = {};
  for (const t of seznam) {
    try {
      const r = await pool.query(`SELECT count(*)::text AS n, MAX(id)::text AS maxid FROM ${t}`);
      out[t] = { n: r.rows[0].n, maxid: r.rows[0].maxid };
    } catch (e) {
      // tabulka bez sloupce "id" (nebo jiný problém) - zkusit aspoň počet řádků
      try {
        const r = await pool.query(`SELECT count(*)::text AS n FROM ${t}`);
        out[t] = { n: r.rows[0].n, maxid: null };
      } catch (e2) {
        out[t] = { chyba: e2.message };
      }
    }
  }
  return out;
}

async function aktivniPripojeni() {
  const r = await pool.query(
    `SELECT pid, usename, state, now() - query_start AS doba, left(query, 120) AS dotaz
       FROM pg_stat_activity
      WHERE usename = $1 AND pid <> pg_backend_pid()`,
    [ROLE]
  );
  return r.rows;
}

(async () => {
  const existujici = [];
  for (const t of TABULKY) { if (await existuje(t)) existujici.push(t); }
  if (existujici.length === 0) konec('Žádná ze sledovaných tabulek v databázi neexistuje - zkontrolujte připojení.');

  console.log(`Sledované tabulky (${existujici.length}): ${existujici.join(', ')}`);
  console.log(`Role aplikace: ${ROLE}; interval mezi snímky: ${INTERVAL_S} s`);

  const pripojeniPred = await aktivniPripojeni();
  const pred = await snimek(existujici);
  console.log(`První snímek hotov (${new Date().toISOString()}). Čekám ${INTERVAL_S} s...`);
  await cekat(INTERVAL_S);
  const pripojeniPo = await aktivniPripojeni();
  const po = await snimek(existujici);

  const zmeny = [];
  for (const t of existujici) {
    const a = pred[t], b = po[t];
    if (a.chyba || b.chyba) { zmeny.push(`${t}: chyba čtení (${a.chyba || b.chyba})`); continue; }
    if (a.n !== b.n) zmeny.push(`${t}: počet řádků ${a.n} → ${b.n}`);
    if (a.maxid !== b.maxid) zmeny.push(`${t}: MAX(id) ${a.maxid} → ${b.maxid}`);
  }

  const bezicPripojeni = pripojeniPo.length > 0 ? pripojeniPo : pripojeniPred;
  const zprava = {
    cas: new Date().toISOString(),
    interval_s: INTERVAL_S,
    role: ROLE,
    aktivni_pripojeni_pred: pripojeniPred.length,
    aktivni_pripojeni_po: pripojeniPo.length,
    zmeny_tabulek: zmeny,
    snimek_pred: pred,
    snimek_po: po,
  };

  await pool.end();

  if (zmeny.length === 0 && pripojeniPred.length === 0 && pripojeniPo.length === 0) {
    console.log('\n✔ ŽÁDNÉ ZÁPISY ANI AKTIVNÍ PŘIPOJENÍ OD APLIKACE - bezpečné pokračovat (kolo B / krok 6).');
    console.log(JSON.stringify(zprava, null, 2));
    process.exit(0);
  }

  console.error('\n✗ ZASTAVENÍ ZÁPISŮ SE NEPOTVRDILO:');
  if (bezicPripojeni.length > 0) {
    console.error(`  Aktivní připojení role "${ROLE}": ${bezicPripojeni.length} (Render/backend pravděpodobně ještě běží)`);
    for (const r of bezicPripojeni) console.error(`    pid ${r.pid}, stav ${r.state}, doba ${r.doba}, dotaz: ${r.dotaz}`);
  }
  for (const z of zmeny) console.error(`  ${z}`);
  console.error('\nNEPOKRAČOVAT v kole B / kroku 6, dokud se tohle nevyjasní.');
  console.error(JSON.stringify(zprava, null, 2));
  process.exit(1);
})().catch(e => { konec('neočekávaná chyba: ' + e.message); });
