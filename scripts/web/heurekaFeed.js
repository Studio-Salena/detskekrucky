// Produktový feed pro Heureka.cz: https://www.detskekrucky.cz/heureka.xml
// Podle https://sluzby.heureka.cz/napoveda/xml-feed/ a https://sluzby.heureka.cz/napoveda/strom-kategorii/
// (ověřeno 29. 12. 2026).
//
// Vzniká při hodinovém sestavení webu (scripts/web/sestavit-web.js) ze STEJNÉHO exportu
// katalogu jako google-merchant.xml a stránky /produkt/<slug>/ - nemůžou si odporovat.
// Chyba = sestavení skončí chybou a na webu zůstane poslední platný feed.
//
// Rozdíly oproti Google feedu (dané specifikací Heureky, ne volbou):
//   - vyprodané velikosti se do feedu VŮBEC nedávají (Heureka chce jen skutečně
//     dostupné zboží, na rozdíl od Google, kde out_of_stock smí zůstat),
//   - DELIVERY_DATE je vždy "0" (skladem), protože nic jiného do feedu nejde,
//   - ITEMGROUP_ID jen u obuvi (Heureka: vyhrazeno výhradně pro oblečení a obuv),
//   - CATEGORYTEXT je u všech kategorií (strom ověřen na https://www.heureka.cz/direct/xml-export/shops/heureka-sekce.xml),
//   - EAN je stejná ověřená hodnota jako g:gtin u Google feedu (lib/katalogExport,
//     platnyGtin) - nikdy syrové sklad.ean.
//   - DELIVERY (doprava) se bere ze skutečného veřejného GET /api/doprava/ (stejná data,
//     která vidí zákazník v e-shopu) - cena a dostupnost dobírky živé, DELIVERY_ID pro
//     každý způsob dopravy je pevně namapovaný podle ověřeného seznamu Heureky
//     (KOD_NA_DELIVERY níž). Osobní odběr na prodejně Heureka nepovažuje za dopravu
//     (nemá DELIVERY_ID) - vynechává se.

const { platnyGtin } = require('../../lib/katalogExport');
const { KATEGORIE_BEZ_VLASTNOSTI } = require('../../lib/modely');
const { KATEGORIE_V_MESICICH, textVelikosti: textVelikostiKategorie } = require('./katalog');
const { idPolozky, adresaVelikosti } = require('./googleFeed');

const SOUBOR = 'heureka.xml';
const WEB = 'https://www.detskekrucky.cz';
const MAX_POKLES = 0.2; // položek smí ubýt nejvýš 20 % proti minulému nasazení

// Obuv: "Dětská obuv" není skutečný uzel stromu Heureky - skutečný je "Dětské boty".
const HEUREKA_KATEGORIE_BOTY = 'Obuv | Dětské boty';
// Zbylé kategorie e-shopu (KATEGORIE_BEZ_VLASTNOSTI) - ověřeno v exportu stromu kategorií Heureky.
const HEUREKA_KATEGORIE = {
  doplnky: 'Obuv | Doplňky k obuvi',
  'pece-o-obuv': 'Obuv | Doplňky k obuvi | Údržba a čištění obuvi',
  'detske-batuzky': 'Dětské zboží | Cestování s dětmi | Dětské batohy'
};

// Způsob dopravy e-shopu (lib/doprava.js METODY, kód = nastaveni.doprava.metody) -> DELIVERY_ID
// Heureky (ověřený seznam z napoveda/xml-feed). Osobní odběr = null: Heureka ho sama
// označuje jako "není doprava" a pro feed nemá kód. PPL výdejní místo/box pokrývá
// e-shop jedním způsobem se stejnou cenou, proto se namapuje na oba odpovídající kódy Heureky.
const KOD_NA_DELIVERY = {
  zasilkovna: ['ZASILKOVNA'], // vždy výdejní místo, e-shop na adresu Zásilkovnou neposílá
  ceska_posta: ['CESKA_POSTA'], // Balík Do ruky
  gls_adresa: ['GLS'],
  gls_vydejni_misto: ['GLS_PARCELSHOP'],
  ppl_adresa: ['PPL'],
  ppl_vydejni_misto: ['PPL_PARCELSHOP', 'PPL_PARCELBOX'],
  osobni_odber: null
};

const plnyNazev = m => [m.znacka, m.nazev].filter(Boolean).join(' ');
const jeBota = m => !KATEGORIE_BEZ_VLASTNOSTI.includes(m.kategorie);
const vMesicich = m => KATEGORIE_V_MESICICH.includes(m.kategorie);
const textVelikosti = (m, v) => textVelikostiKategorie(m.kategorie, v);

// Heureka chce VELKÁ písmena tagů, & < > escapovat; řídicí znaky pryč jako u Google feedu
const xml = s => String(s == null ? '' : s)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const cena = c => Number(c).toFixed(2);
const zkratit = (s, max) => (s.length > max ? s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…' : s);

/**
 * Položky feedu z exportu katalogu - jen skutečně skladem (Heureka ostatní vylučuje).
 * @returns {{ polozky: object[], vynechano: {dodavatel_nebo_vyprodano:number, bez_fotky:number}, chyby: string[] }}
 */
function polozkyFeedu(data) {
  const chyby = [];
  const vynechano = { dodavatel_nebo_vyprodano: 0, bez_fotky: 0 };
  const polozky = [];
  const idcka = new Set();
  const bezId = (data.modely || []).filter(m => !Number.isInteger(m.model_id) || m.model_id <= 0);
  if (bezId.length) {
    chyby.push(`${bezId.length} modelů nemá model_id (např. ${JSON.stringify(bezId[0].slug)}) - export je ze starší verze backendu, feed nejde sestavit se stabilními ID.`);
    return { polozky, vynechano, chyby };
  }
  for (const m of data.modely || []) {
    const doFeedu = m.velikosti.filter(v => v.stav === 'skladem');
    vynechano.dodavatel_nebo_vyprodano += m.velikosti.length - doFeedu.length;
    if (!doFeedu.length) continue;
    const foto = (m.fotky || []).map(f => f.url).filter(u => /^https:\/\//.test(u || ''));
    if (!foto.length) { vynechano.bez_fotky += doFeedu.length; continue; }
    const bota = jeBota(m);
    const sVelikosti = bota || m.velikosti.length > 1;
    const popis = (m.popis || '').replace(/\s+/g, ' ').trim()
      || `${plnyNazev(m)} z e-shopu a prodejny Dětské krůčky v Hulíně.`;
    for (const v of doFeedu) {
      const id = idPolozky(m.model_id, v.velikost);
      if (idcka.has(id)) { chyby.push(`Položka ${id} je ve feedu dvakrát.`); continue; }
      idcka.add(id);
      const velikostText = textVelikosti(m, v.velikost);
      const pripona = !sVelikosti ? '' : vMesicich(m) ? `, věk ${velikostText}` : `, velikost ${velikostText}`;
      polozky.push({
        item_id: id,
        productname: zkratit(plnyNazev(m), 200 - pripona.length) + pripona,
        description: zkratit(popis, 5000),
        url: sVelikosti ? adresaVelikosti(m.slug, v.velikost) : `${WEB}/produkt/${m.slug}/`,
        imgurl: foto[0],
        imgurl_alternative: foto.slice(1, 11),
        manufacturer: m.znacka || null,
        ean: platnyGtin(v.gtin),
        itemgroup_id: bota && sVelikosti ? `DK-${m.model_id}` : null,
        categorytext: bota ? HEUREKA_KATEGORIE_BOTY : (HEUREKA_KATEGORIE[m.kategorie] || null),
        price_vat: cena(v.cena),
        delivery_date: '0',
        velikost: sVelikosti ? velikostText : null,
        bota // jen pro kontrolu povinných údajů níž, do XML se nepíše
      });
    }
  }
  return { polozky, vynechano, chyby };
}

// Způsoby dopravy e-shopu (GET /api/doprava/) -> DELIVERY bloky, stejné pro každou položku feedu.
function blokyDopravy(doprava) {
  if (!doprava || !Array.isArray(doprava.metody)) {
    return { bloky: [], chyby: ['Heureka feed: chybí nebo je neplatná odpověď GET /api/doprava/ - feed by byl bez dopravy.'] };
  }
  const chyby = [];
  const bloky = [];
  for (const m of doprava.metody) {
    if (!Object.hasOwn(KOD_NA_DELIVERY, m.kod)) {
      chyby.push(`Heureka feed: způsob dopravy "${m.kod}" z /api/doprava/ nemá namapovaný DELIVERY_ID - doplňte KOD_NA_DELIVERY.`);
      continue;
    }
    const kody = KOD_NA_DELIVERY[m.kod];
    if (!kody) continue; // osobní odběr - Heureka ho nepovažuje za dopravu
    if (!Number.isInteger(m.cena) || m.cena < 0) {
      chyby.push(`Heureka feed: způsob dopravy "${m.kod}" nemá platnou cenu.`);
      continue;
    }
    const sDobirkou = !m.vzdyZdarma && Number.isInteger(doprava.dobirka) ? m.cena + doprava.dobirka : null;
    for (const kod of kody) {
      bloky.push({ delivery_id: kod, cena: cena(m.cena), cena_dobirka: sDobirkou === null ? null : cena(sDobirkou) });
    }
  }
  return { bloky, chyby };
}

function xmlFeedu(polozky, dopravaBloky = []) {
  const radekDopravy = b => `    <DELIVERY>
      <DELIVERY_ID>${xml(b.delivery_id)}</DELIVERY_ID>
      <DELIVERY_PRICE>${xml(b.cena)}</DELIVERY_PRICE>${b.cena_dobirka !== null ? `
      <DELIVERY_PRICE_COD>${xml(b.cena_dobirka)}</DELIVERY_PRICE_COD>` : ''}
    </DELIVERY>`;
  const radekPolozky = p => {
    const r = [];
    r.push(`    <ITEM_ID>${xml(p.item_id)}</ITEM_ID>`);
    r.push(`    <PRODUCTNAME>${xml(p.productname)}</PRODUCTNAME>`);
    r.push(`    <DESCRIPTION>${xml(p.description)}</DESCRIPTION>`);
    r.push(`    <URL>${xml(p.url)}</URL>`);
    r.push(`    <IMGURL>${xml(p.imgurl)}</IMGURL>`);
    for (const u of p.imgurl_alternative) r.push(`    <IMGURL_ALTERNATIVE>${xml(u)}</IMGURL_ALTERNATIVE>`);
    if (p.manufacturer) r.push(`    <MANUFACTURER>${xml(p.manufacturer)}</MANUFACTURER>`);
    if (p.ean) r.push(`    <EAN>${xml(p.ean)}</EAN>`);
    if (p.itemgroup_id) r.push(`    <ITEMGROUP_ID>${xml(p.itemgroup_id)}</ITEMGROUP_ID>`);
    if (p.categorytext) r.push(`    <CATEGORYTEXT>${xml(p.categorytext)}</CATEGORYTEXT>`);
    r.push(`    <PRICE_VAT>${xml(p.price_vat)}</PRICE_VAT>`);
    r.push(`    <DELIVERY_DATE>${xml(p.delivery_date)}</DELIVERY_DATE>`);
    if (p.velikost) r.push(`    <PARAM>\n      <PARAM_NAME>Velikost</PARAM_NAME>\n      <VAL>${xml(p.velikost)}</VAL>\n    </PARAM>`);
    for (const b of dopravaBloky) r.push(radekDopravy(b));
    return r.join('\n');
  };
  return `<?xml version="1.0" encoding="utf-8"?>
<SHOP>
${polozky.map(p => `  <SHOPITEM>\n${radekPolozky(p)}\n  </SHOPITEM>`).join('\n')}
</SHOP>
`;
}

/**
 * Sestaví a zkontroluje feed. Chyba = feed se nezapíše a sestavení webu skončí chybou
 * (na webu zůstane poslední platný feed).
 * @param predchozi manifest minulého nasazení (katalog-verze.json) - kontrola poklesu
 * @param doprava odpověď GET /api/doprava/ (lib/doprava.js verejneNastaveni) - zdroj DELIVERY bloků
 */
function sestavitFeed(data, predchozi = null, { povolitPokles = false, doprava = null } = {}) {
  const { polozky, vynechano, chyby } = polozkyFeedu(data);
  const varovani = [];
  const { bloky: dopravaBloky, chyby: dopravaChyby } = blokyDopravy(doprava);
  chyby.push(...dopravaChyby);

  const urlSeen = new Set();
  for (const p of polozky) {
    if (!p.item_id || !p.productname || !p.url || !p.imgurl || !/^\d+\.\d{2}$/.test(p.price_vat) || Number.parseFloat(p.price_vat) <= 0) {
      chyby.push(`Položka ${p.item_id}: chybí povinný údaj nebo platná cena.`);
    }
    if (p.item_id.length > 36) chyby.push(`Položka ${p.item_id}: ITEM_ID delší než 36 znaků (limit Heureky).`);
    if (urlSeen.has(p.url)) chyby.push(`Položka ${p.item_id}: URL ${p.url} není mezi variantami unikátní.`);
    urlSeen.add(p.url);
    // Obuv: Heureka vyžaduje rozlišení velikosti v názvu i v PARAM (viz napoveda/xml-feed, příklad ZD563)
    if (p.bota) {
      if (!p.velikost) chyby.push(`Položka ${p.item_id}: obuv bez povinného PARAM Velikost.`);
      else if (!p.productname.toLowerCase().includes(String(p.velikost).toLowerCase())) {
        chyby.push(`Položka ${p.item_id}: název nerozlišuje velikost (povinné u obuvi).`);
      }
    }
  }
  if (!polozky.length) chyby.push('Feed nemá žádnou položku.');
  const minule = predchozi && predchozi.pocty && Number(predchozi.pocty.heureka_polozky);
  if (minule && polozky.length < minule * (1 - MAX_POKLES)) {
    const zprava = `Položek Heureka feedu ubylo z ${minule} na ${polozky.length} (víc než ${MAX_POKLES * 100} %).`;
    if (povolitPokles) varovani.push(zprava + ' Povoleno ručně.'); else chyby.push(zprava + ' Pokud je to záměr, spusťte workflow ručně s povolením velkého poklesu.');
  }
  if (vynechano.bez_fotky) varovani.push(`Heureka feed: ${vynechano.bez_fotky} skladových velikostí bez fotky vynecháno.`);
  if (!dopravaBloky.length && !dopravaChyby.length) varovani.push('Heureka feed: ze /api/doprava/ nevznikl žádný způsob dopravy (DELIVERY) - zkontrolujte nastavení dopravy.');

  return {
    xml: chyby.length ? null : xmlFeedu(polozky, dopravaBloky),
    polozky,
    pocty: {
      polozky: polozky.length,
      s_ean: polozky.filter(p => p.ean).length,
      vynechano_dodavatel_nebo_vyprodano: vynechano.dodavatel_nebo_vyprodano,
      vynechano_bez_fotky: vynechano.bez_fotky,
      delivery_bloky: dopravaBloky.length
    },
    chyby,
    varovani
  };
}

module.exports = { SOUBOR, sestavitFeed, polozkyFeedu, xmlFeedu, blokyDopravy };
