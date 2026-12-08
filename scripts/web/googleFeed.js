// Produktový feed pro Google Merchant Center: https://www.detskekrucky.cz/google-merchant.xml
//
// Vzniká při hodinovém sestavení webu (scripts/web/sestavit-web.js) ze STEJNÉHO exportu
// katalogu jako stránky /produkt/<slug>/ - feed, stránka i strukturovaná data jsou tak
// z jednoho okamžiku a nemůžou si odporovat. Nasadí se jen při změně (otisk webu).
// Export nedostupný nebo feed neprojde kontrolou = sestavení skončí chybou a na webu
// zůstane poslední nasazený (platný) feed.
//
// Pravidla:
//   - položka = jedna velikost modelu (jako tlačítko velikosti v e-shopu),
//     g:id = DK-<model_id>-<velikost>, g:item_group_id = DK-<model_id>,
//   - skladem = in_stock, vyprodáno = out_of_stock; velikosti "u dodavatele" se vynechávají,
//     dokud nemáme ověřený termín odeslání (Google u backorder chce availability_date),
//   - odkaz = /produkt/<slug>/?velikost=<v> - stránka velikost předvybere a ukáže její cenu,
//   - cena: g:price = původní cena, g:sale_price = cena po slevě (jen když je sleva),
//   - g:gtin jen platný a jednoznačně přiřazený velikosti (lib/katalogExport.js, platnyGtin),
//   - položka bez fotky se vynechá (Google ji odmítne), doprava se nastavuje v účtu Merchant Center.
// Ve feedu záměrně není čas vygenerování - jinak by se web nasazoval každou hodinu.

const { platnyGtin } = require('../../lib/katalogExport');
const { KATEGORIE_BEZ_VLASTNOSTI } = require('../../lib/modely');
const { KATEGORIE_V_MESICICH, textVelikosti: textVelikostiKategorie } = require('./katalog');

const SOUBOR = 'google-merchant.xml';
const WEB = 'https://www.detskekrucky.cz';
const MAX_POKLES = 0.2; // položek smí ubýt nejvýš 20 % proti minulému nasazení
// Google product taxonomy: 187 = Apparel & Accessories > Shoes, 100 = Luggage & Bags > Backpacks
const KATEGORIE_GOOGLE = { 'detske-batuzky': 100 };
const KATEGORIE_GOOGLE_BOTY = 187;
const POHLAVI = { holcicka: 'female', chlapecek: 'male', vse: 'unisex' };

const idPolozky = (modelId, velikost) => `DK-${modelId}-${velikost}`;
const adresaVelikosti = (slug, velikost) => `${WEB}/produkt/${slug}/?velikost=${encodeURIComponent(velikost)}`;
const plnyNazev = m => [m.znacka, m.nazev].filter(Boolean).join(' ');
const jeBota = m => !KATEGORIE_BEZ_VLASTNOSTI.includes(m.kategorie);
const vMesicich = m => KATEGORIE_V_MESICICH.includes(m.kategorie);

// Znaky, které XML 1.0 nepovoluje, pryč; zbytek escapovat
const xml = s => String(s == null ? '' : s)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
const kc = c => `${Number(c).toFixed(2)} CZK`;
const zkratit = (s, max) => (s.length > max ? s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : s);

const textVelikosti = (m, v) => textVelikostiKategorie(m.kategorie, v);

// Věková skupina podle Googlu: infant 3–12 měsíců, toddler 1–5 let, kids 5–13 let
function vekovaSkupina(m, v) {
  if (vMesicich(m)) return Number(v) <= 12 ? 'infant' : 'toddler';
  return Number(v) <= 27 ? 'toddler' : 'kids';
}

/**
 * Položky feedu z exportu katalogu.
 * @returns {{ polozky: object[], vynechano: {dodavatel:number, bez_fotky:number}, chyby: string[] }}
 */
function polozkyFeedu(data) {
  const chyby = [];
  const vynechano = { dodavatel: 0, bez_fotky: 0 };
  const kategorie = new Map((data.kategorie || []).map(k => [k.slug, k.nazev]));
  const polozky = [];
  const idcka = new Set();
  const bezId = (data.modely || []).filter(m => !Number.isInteger(m.model_id) || m.model_id <= 0);
  if (bezId.length) {
    chyby.push(`${bezId.length} modelů nemá model_id (např. ${JSON.stringify(bezId[0].slug)}) - export je ze starší verze backendu, feed nejde sestavit se stabilními ID.`);
    return { polozky, vynechano, chyby };
  }
  for (const m of data.modely || []) {
    const doFeedu = m.velikosti.filter(v => v.stav === 'skladem' || v.stav === 'vyprodano');
    vynechano.dodavatel += m.velikosti.length - doFeedu.length;
    if (!doFeedu.length) continue;
    const foto = (m.fotky || []).map(f => f.url).filter(u => /^https:\/\//.test(u || ''));
    if (!foto.length) { vynechano.bez_fotky += doFeedu.length; continue; }
    const bota = jeBota(m);
    // Batůžek či doplněk v jediném provedení nemá velikost, kterou by šlo vybírat
    const sVelikosti = bota || m.velikosti.length > 1;
    const nazevKategorie = kategorie.get(m.kategorie) || '';
    const popis = (m.popis || '').replace(/\s+/g, ' ').trim()
      || `${plnyNazev(m)}${nazevKategorie ? ` – ${nazevKategorie.toLowerCase()}` : ''} z e-shopu a prodejny Dětské krůčky v Hulíně.`;
    for (const v of doFeedu) {
      const id = idPolozky(m.model_id, v.velikost);
      if (idcka.has(id)) { chyby.push(`Položka ${id} je ve feedu dvakrát.`); continue; }
      idcka.add(id);
      const velikostText = textVelikosti(m, v.velikost);
      const pripona = !sVelikosti ? '' : vMesicich(m) ? `, věk ${velikostText}` : `, velikost ${velikostText}`;
      const sleva = v.cena_puvodni && v.cena_puvodni > v.cena;
      const gtin = platnyGtin(v.gtin);
      polozky.push({
        id,
        item_group_id: sVelikosti ? `DK-${m.model_id}` : null,
        title: zkratit(plnyNazev(m), 150 - pripona.length) + pripona,
        description: zkratit(popis, 5000),
        link: sVelikosti ? adresaVelikosti(m.slug, v.velikost) : `${WEB}/produkt/${m.slug}/`,
        image_link: foto[0],
        additional_image_link: foto.slice(1, 11),
        availability: v.stav === 'skladem' ? 'in_stock' : 'out_of_stock',
        price: kc(sleva ? v.cena_puvodni : v.cena),
        sale_price: sleva ? kc(v.cena) : null,
        condition: 'new',
        brand: m.znacka || null,
        gtin,
        google_product_category: KATEGORIE_GOOGLE[m.kategorie] || (bota ? KATEGORIE_GOOGLE_BOTY : null),
        product_type: nazevKategorie || null,
        size: sVelikosti ? velikostText : null,
        size_system: bota && !vMesicich(m) ? 'EU' : null,
        gender: bota ? POHLAVI[(m.vlastnosti || {}).pohlavi] || 'unisex' : null,
        age_group: bota ? vekovaSkupina(m, v.velikost) : null
      });
    }
  }
  return { polozky, vynechano, chyby };
}

const POLE = ['id', 'item_group_id', 'title', 'description', 'link', 'image_link', 'additional_image_link', 'availability', 'price', 'sale_price',
  'condition', 'brand', 'gtin', 'google_product_category', 'product_type', 'size', 'size_system', 'gender', 'age_group'];

function xmlFeedu(polozky) {
  const radky = p => POLE.flatMap(pole => {
    const h = p[pole];
    if (h == null || h === '') return [];
    return (Array.isArray(h) ? h : [h]).map(x => `    <g:${pole}>${xml(x)}</g:${pole}>`);
  }).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">
<channel>
  <title>Dětské krůčky – barefoot obuv pro děti</title>
  <link>${WEB}/</link>
  <description>Produktový feed e-shopu Dětské krůčky pro Google Merchant Center</description>
${polozky.map(p => `  <item>\n${radky(p)}\n  </item>`).join('\n')}
</channel>
</rss>
`;
}

/**
 * Sestaví a zkontroluje feed. Chyba = feed se nezapíše a sestavení webu skončí chybou
 * (na webu zůstane poslední platný feed).
 * @param predchozi manifest minulého nasazení (katalog-verze.json) - kontrola poklesu
 */
function sestavitFeed(data, predchozi = null, { povolitPokles = false } = {}) {
  const { polozky, vynechano, chyby } = polozkyFeedu(data);
  const varovani = [];
  for (const p of polozky) {
    if (!p.id || !p.title || !p.link || !p.image_link || !/^\d+\.\d{2} CZK$/.test(p.price) || Number.parseFloat(p.price) <= 0) {
      chyby.push(`Položka ${p.id}: chybí povinný údaj nebo platná cena.`);
    }
  }
  if (!polozky.length) chyby.push('Feed nemá žádnou položku.');
  const minule = predchozi && predchozi.pocty && Number(predchozi.pocty.feed_polozky);
  if (minule && polozky.length < minule * (1 - MAX_POKLES)) {
    const zprava = `Položek feedu ubylo z ${minule} na ${polozky.length} (víc než ${MAX_POKLES * 100} %).`;
    if (povolitPokles) varovani.push(zprava + ' Povoleno ručně.'); else chyby.push(zprava + ' Pokud je to záměr, spusťte workflow ručně s povolením velkého poklesu.');
  }
  if (vynechano.bez_fotky) varovani.push(`Feed: ${vynechano.bez_fotky} velikostí bez fotky vynecháno.`);
  return {
    xml: chyby.length ? null : xmlFeedu(polozky),
    polozky,
    pocty: {
      polozky: polozky.length,
      skladem: polozky.filter(p => p.availability === 'in_stock').length,
      vyprodano: polozky.filter(p => p.availability === 'out_of_stock').length,
      s_gtin: polozky.filter(p => p.gtin).length,
      vynechano_dodavatel: vynechano.dodavatel,
      vynechano_bez_fotky: vynechano.bez_fotky
    },
    chyby,
    varovani
  };
}

module.exports = { SOUBOR, sestavitFeed, polozkyFeedu, xmlFeedu, idPolozky, adresaVelikosti };
