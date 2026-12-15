// Společný strop vratky objednávky: peníze + kredit vrácený na poukaz nejvýš hodnota vrácených položek PO SLEVÁCH.
//   hodnota položky = cena z objednávky × kusy × (zboží − sleva akce) / zboží   (cena z objednávky, ne z klienta)
// Strop je na každou vratku (množství položek hlídá `overitVracenePolozky` kumulativně přes všechny vratky objednávky),
// takže součet všech vratek objednávky nikdy nepřekročí hodnotu vráceného zboží. Samostatné stropy zůstávají:
// peníze ≤ přijaté peníze (`lzeVratitPenez`), kredit ≤ čerpáno z poukazu (`/pripsat`).
// Volat v transakci, objednávka je zamčená (FOR UPDATE) – stejný zámek jako vznik vratky a zrušení objednávky.
// Dopravné (`vratky.dopravne`, část peněz vratky) se do stropu nepočítá a hlídá se zvlášť (nejvýš zaplacená doprava, kumulativně).
// Strop se vynucuje u objednávek s evidovaným kreditem poukazu (u ostatních může vratka peněz zahrnovat i dopravu).
'use strict';

const kc = n => Math.round(Number(n) * 100) / 100;
const PENIZE = ['hotovost', 'karta', 'qr', 'prevod'];

async function maKreditniEvidenci(db, objednavkaId) {
  return (await db.query("SELECT 1 FROM kredit_pohyby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1 AND typ = 'cerpani' LIMIT 1", [objednavkaId])).rows.length > 0;
}

// Hodnota vrácených položek po slevách; null = nejde ocenit (položka mimo objednávku)
async function hodnotaPolozek(db, objednavkaId, polozky) {
  const o = (await db.query('SELECT promo_sleva FROM objednavky WHERE id = $1', [objednavkaId])).rows[0];
  if (!o) return null;
  const radky = (await db.query('SELECT produkt_id, velikost, pocet, cena FROM objednavky_polozky WHERE objednavka_id = $1', [objednavkaId])).rows;
  const zbozi = radky.reduce((a, r) => a + Number(r.pocet) * Number(r.cena), 0);
  const koef = zbozi > 0 ? Math.max(0, (zbozi - Number(o.promo_sleva || 0)) / zbozi) : 1;
  const sku = new Map(); // průměrná jednotková cena variantu (řádky stejné varianty se slučují)
  for (const r of radky) {
    const k = `${r.produkt_id}_${r.velikost}`, x = sku.get(k) || { kusu: 0, hodnota: 0 };
    x.kusu += Number(r.pocet); x.hodnota += Number(r.pocet) * Number(r.cena); sku.set(k, x);
  }
  let celkem = 0;
  for (const p of polozky || []) {
    const x = sku.get(`${p.produkt_id}_${p.velikost}`);
    if (!x || !x.kusu) return null;
    celkem += Number(p.pocet) * (x.hodnota / x.kusu) * koef;
  }
  return kc(celkem);
}

// Stav vratky objednávky: hodnota zboží po slevách, už vráceno penězi a kreditem, zbývá vratné
async function stavVratky(db, vratkaId) {
  const v = (await db.query('SELECT id, objednavka_id, prodej_id, castka, dopravne, zpusob_vraceni, polozky FROM vratky WHERE id = $1', [vratkaId])).rows[0];
  if (!v || !v.objednavka_id || v.prodej_id) return null;
  const hodnota = await hodnotaPolozek(db, v.objednavka_id, v.polozky);
  if (hodnota == null) return null;
  const penize = PENIZE.includes(v.zpusob_vraceni) ? kc(Number(v.castka) - Number(v.dopravne || 0)) : 0; // dopravné není hodnota zboží
  const kredit = kc((await db.query("SELECT COALESCE(SUM(castka), 0) AS s FROM kredit_pohyby WHERE zdroj_typ = 'vratka' AND zdroj_id = $1 AND typ = 'pripsani'", [vratkaId])).rows[0].s);
  return { vratka: v, hodnota, penize, kredit, zbyva: Math.max(0, kc(hodnota - penize - kredit)) };
}

// Poukazy, ze kterých se objednávka platila: čerpáno, už vráceno, vratné a podporované (jen zaplacený kredit)
async function poukazyVratky(pool, objednavkaId) {
  const kredit = require('./kreditVklady');
  const kcx = kc;
  const radky = (await pool.query("SELECT DISTINCT k.poukaz_id FROM kredit_pohyby k WHERE k.zdroj_typ = 'objednavka' AND k.zdroj_id = $1 AND k.typ = 'cerpani' ORDER BY k.poukaz_id", [objednavkaId])).rows;
  const poukazy = [];
  for (const { poukaz_id } of radky) {
    const p = (await pool.query('SELECT id, kod, ean, hodnota, zustatek, stav FROM darkove_poukazy WHERE id = $1', [poukaz_id])).rows[0];
    if (!p) continue;
    const x = (await pool.query(`SELECT
        (SELECT COALESCE(SUM(CASE k.typ WHEN 'cerpani' THEN k.castka ELSE -k.castka END), 0) FROM kredit_pohyby k
          WHERE k.poukaz_id = $1 AND k.zdroj_typ = 'objednavka' AND k.zdroj_id = $2 AND k.typ IN ('cerpani', 'storno_cerpani')) AS cerpano,
        (SELECT COALESCE(SUM(k.castka), 0) FROM kredit_pohyby k JOIN vratky r2 ON r2.id = k.zdroj_id
          WHERE k.typ = 'pripsani' AND k.zdroj_typ = 'vratka' AND k.poukaz_id = $1 AND r2.objednavka_id = $2) AS vraceno`, [p.id, objednavkaId])).rows[0];
    const cerpano = kcx(x.cerpano), vraceno = kcx(x.vraceno);
    const lze = Math.max(0, kcx(cerpano - vraceno));
    let podporovano = 0, zbyva = lze;
    for (const z of await kredit.vratitelneCasti(pool, p.id, objednavkaId, 'objednavka')) {
      if (zbyva <= 0 || kredit.zakladVkladu(z) !== 'zaplaceny') break;
      const c2 = kcx(Math.min(z.volno, zbyva)); podporovano = kcx(podporovano + c2); zbyva = kcx(zbyva - c2);
    }
    poukazy.push({ id: p.id, kod: p.kod, ean: p.ean, stav: p.stav, hodnota: Number(p.hodnota), zustatek: Number(p.zustatek), cerpano, vraceno, lze, lze_podporovano: Math.floor(podporovano) });
  }
  return poukazy;
}

// Trvalý příznak nedokončené vratky objednávky hrazené poukazem (odvozený z dat, nic se neukládá):
//   null = hotovo / nic k vrácení kreditem,
//   'ceka_na_kredit' = zbývá hodnota zboží a jde ji vrátit kreditem (zaplacený kredit) – stačí dokončit,
//   'pravne_blokovano' = zbývá, ale kredit je darovaný / historický / smíšený – čeká na právní rozhodnutí, systém nevrací.
async function stavKreditu(pool, vratkaId) {
  const st = await stavVratky(pool, vratkaId);
  if (!st || !(await maKreditniEvidenci(pool, st.vratka.objednavka_id))) return null;
  const zbyva = Math.floor(st.zbyva + 0.005);
  if (zbyva < 1) return null;
  const poukazy = await poukazyVratky(pool, st.vratka.objednavka_id);
  const lze = poukazy.reduce((a, p) => a + p.lze, 0), podpor = poukazy.reduce((a, p) => a + p.lze_podporovano, 0);
  if (lze < 1) return null;
  return { stav: podpor >= 1 ? 'ceka_na_kredit' : 'pravne_blokovano', zbyva_vratit: Math.min(zbyva, Math.floor(lze)), lze_nyni: Math.min(zbyva, podpor) };
}

module.exports = { maKreditniEvidenci, hodnotaPolozek, stavVratky, poukazyVratky, stavKreditu, kc };
