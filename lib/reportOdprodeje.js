// Reporty -> Odprodej: co se prodalo za období podle kategorií a velikostí
// a jak velký je průměrný nákup (kusy i hodnota). Čistý výpočet nad řádky
// z databáze (načítá routes/reporty.js), aby šel testovat bez PostgreSQL.
//
// Pravidla:
//  - nákup = objednávka z e-shopu (bez zrušených) nebo účtenka z pokladny,
//    která obsahuje aspoň jednu položku zboží (prodej dárkového poukazu není
//    nákup zboží a do odprodeje se nepočítá),
//  - hodnota = cena zboží po slevě (slevový kód / sleva na účtence), bez dopravy
//    a příplatků; sleva se rozpočítá na položky poměrem k jejich ceně,
//    poukaz ani zápočet výměny nejsou sleva, ale způsob placení,
//  - vratky se počítají zvlášť (podle data vratky), prodeje se jimi neupravují.

const BEZ_KATEGORIE = '';
const OSTATNI = '__ostatni__'; // ruční položka v pokladně bez produktu

const cislo = v => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

function klicKategorie(produktId, kategorie) {
  if (!produktId) return OSTATNI;
  return kategorie ? String(kategorie) : BEZ_KATEGORIE;
}

function normalizovatVelikost(v) {
  return v == null ? '' : String(v).trim();
}

// Zpracuje jeden nákup: [{ produkt_id, kategorie, velikost, pocet, cena }], sleva
function zpracovatNakup(polozky, sleva) {
  const zbozi = polozky.filter(p => cislo(p.pocet) > 0);
  if (!zbozi.length) return null;
  const hodnotaPred = zbozi.reduce((s, p) => s + cislo(p.pocet) * cislo(p.cena), 0);
  const odecet = Math.min(Math.max(cislo(sleva), 0), hodnotaPred);
  const pomer = hodnotaPred > 0 ? (hodnotaPred - odecet) / hodnotaPred : 0;
  return {
    kusy: zbozi.reduce((s, p) => s + cislo(p.pocet), 0),
    hodnota: hodnotaPred - odecet,
    polozky: zbozi.map(p => ({
      kategorie: klicKategorie(p.produkt_id, p.kategorie),
      velikost: p.produkt_id ? normalizovatVelikost(p.velikost) : '',
      kusy: cislo(p.pocet),
      trzba: cislo(p.pocet) * cislo(p.cena) * pomer
    }))
  };
}

// Položky účtenky (JSONB) -> položky zboží; poukazy vynechá
function polozkyUctenky(polozky, kategorieProduktu) {
  if (!Array.isArray(polozky)) return [];
  return polozky
    .filter(p => p && typeof p === 'object' && p.typ !== 'poukaz' && !p.poukaz_kod)
    .map(p => {
      const produktId = Number.isInteger(Number(p.produkt_id)) && Number(p.produkt_id) > 0 ? Number(p.produkt_id) : null;
      return {
        produkt_id: produktId,
        kategorie: produktId ? kategorieProduktu.get(produktId) : null,
        velikost: p.velikost,
        pocet: p.pocet,
        cena: p.cena
      };
    });
}

const zaokrouhlit = (n, mista = 0) => {
  const k = 10 ** mista;
  return Math.round(n * k) / k;
};

/**
 * @param {object} d
 *  eshop:    řádky objednávek × položek { objednavka_id, promo_sleva, produkt_id, kategorie, velikost, pocet, cena }
 *  prodejna: účtenky { id, polozky (JSONB), sleva }
 *  vratky:   vratky { id, polozky (JSONB) }
 *  produkty: [{ id, kategorie }] (kategorie produktů z účtenek a vratek)
 *  kategorie: [{ slug, nazev, poradi }]
 */
function sestavitReport(d) {
  const kategorieProduktu = new Map((d.produkty || []).map(p => [Number(p.id), p.kategorie || null]));
  const nakupy = [];

  const objednavky = new Map();
  for (const r of d.eshop || []) {
    if (!objednavky.has(r.objednavka_id)) objednavky.set(r.objednavka_id, { sleva: r.promo_sleva, polozky: [] });
    objednavky.get(r.objednavka_id).polozky.push(r);
  }
  for (const o of objednavky.values()) {
    const n = zpracovatNakup(o.polozky, o.sleva);
    if (n) nakupy.push({ kanal: 'eshop', ...n });
  }
  for (const u of d.prodejna || []) {
    const n = zpracovatNakup(polozkyUctenky(u.polozky, kategorieProduktu), u.sleva);
    if (n) nakupy.push({ kanal: 'prodejna', ...n });
  }

  // kategorie × velikost
  const radky = new Map();
  const radek = (kategorie, velikost) => {
    const k = kategorie + '\u0000' + velikost;
    if (!radky.has(k)) radky.set(k, { kategorie, velikost, kusy_eshop: 0, kusy_prodejna: 0, trzba: 0, vraceno: 0 });
    return radky.get(k);
  };
  for (const n of nakupy) {
    for (const p of n.polozky) {
      const r = radek(p.kategorie, p.velikost);
      r[n.kanal === 'eshop' ? 'kusy_eshop' : 'kusy_prodejna'] += p.kusy;
      r.trzba += p.trzba;
    }
  }

  let vracenoKusy = 0, vracenoHodnota = 0, vratkyPocet = 0;
  for (const v of d.vratky || []) {
    const pp = polozkyUctenky(v.polozky, kategorieProduktu).filter(p => p.produkt_id && cislo(p.pocet) > 0);
    if (!pp.length) continue;
    vratkyPocet++;
    for (const p of pp) {
      vracenoKusy += cislo(p.pocet);
      vracenoHodnota += cislo(p.pocet) * cislo(p.cena);
      radek(klicKategorie(p.produkt_id, p.kategorie), normalizovatVelikost(p.velikost)).vraceno += cislo(p.pocet);
    }
  }

  const souhrnKanalu = kanal => {
    const nn = kanal ? nakupy.filter(n => n.kanal === kanal) : nakupy;
    const kusy = nn.reduce((s, n) => s + n.kusy, 0);
    const hodnota = nn.reduce((s, n) => s + n.hodnota, 0);
    return {
      nakupy: nn.length,
      kusy,
      hodnota: zaokrouhlit(hodnota),
      prumer_kusu: nn.length ? zaokrouhlit(kusy / nn.length, 2) : null,
      prumer_hodnota: nn.length ? zaokrouhlit(hodnota / nn.length) : null
    };
  };

  const rozlozeni = { jeden: 0, dva: 0, tri_a_vic: 0 };
  for (const n of nakupy) {
    if (n.kusy <= 1) rozlozeni.jeden++;
    else if (n.kusy === 2) rozlozeni.dva++;
    else rozlozeni.tri_a_vic++;
  }

  const nazvy = new Map((d.kategorie || []).map(k => [k.slug, k]));
  const nazevKategorie = k => k === OSTATNI ? 'Ostatní (položky bez produktu)'
    : k === BEZ_KATEGORIE ? 'Bez kategorie'
    : (nazvy.get(k) && nazvy.get(k).nazev) || k;
  const poradiKategorie = k => k === OSTATNI ? 1e9 : k === BEZ_KATEGORIE ? 1e9 - 1
    : nazvy.has(k) ? cislo(nazvy.get(k).poradi) : 1e9 - 2;

  return {
    souhrn: {
      ...souhrnKanalu(null),
      eshop: souhrnKanalu('eshop'),
      prodejna: souhrnKanalu('prodejna'),
      rozlozeni,
      vraceno: { vratky: vratkyPocet, kusy: vracenoKusy, hodnota: zaokrouhlit(vracenoHodnota) }
    },
    kategorie: [...new Set([...radky.values()].map(r => r.kategorie))]
      .sort((a, b) => poradiKategorie(a) - poradiKategorie(b) || nazevKategorie(a).localeCompare(nazevKategorie(b), 'cs'))
      .map(k => ({ klic: k, nazev: nazevKategorie(k) })),
    velikosti: [...new Set([...radky.values()].map(r => r.velikost).filter(Boolean))].sort(porovnatVelikosti),
    radky: [...radky.values()].map(r => ({ ...r, trzba: zaokrouhlit(r.trzba) }))
  };
}

// Pořadí velikostí: čísla vzestupně (25, 25.5, 26/27), text na konec
function porovnatVelikosti(a, b) {
  const na = parseFloat(String(a).replace(',', '.'));
  const nb = parseFloat(String(b).replace(',', '.'));
  const ca = Number.isFinite(na), cb = Number.isFinite(nb);
  if (ca && cb && na !== nb) return na - nb;
  if (ca !== cb) return ca ? -1 : 1;
  return String(a).localeCompare(String(b), 'cs');
}

module.exports = { sestavitReport, porovnatVelikosti, OSTATNI, BEZ_KATEGORIE };
