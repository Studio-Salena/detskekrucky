// Cesta zákazníka k objednávce (admin Reporty -> Cesta k objednávce).
// E-shop hlásí kroky (výběr velikosti, přidání do košíku, kroky objednávky,
// chyby) stejným způsobem jako návštěvnost: bez cookies, bez IP, návštěvník =
// otisk se solí platnou jeden den (lib/navstevnost.js). Díky stejnému otisku jde
// v rámci jednoho dne spojit zobrazení boty s přidáním do košíku a objednávkou.
// Dokončení i odmítnutí objednávky zapisuje server sám (routes/navstevnost.js,
// sledovatOdeslaniObjednavky), takže nezávisí na tom, jestli prohlížeč záznam pošle.
//
// Žádné osobní údaje: ukládá se jen druh události, bota (slug modelu), velikost,
// krok, způsob dopravy a platby a krátký text chyby (bez e-mailů a dlouhých čísel).

const { normalizovatProdukt } = require('./navstevnost');

// Události, které posílá prohlížeč (co jiného přijde, se zahodí)
const UDALOSTI_PROHLIZECE = new Set(['velikost', 'kosik', 'kosik_otevren', 'krok', 'odeslano', 'chyba', 'rezervace']);
// Události, které zapisuje jen server
const UDALOSTI_SERVERU = new Set(['objednavka', 'chyba']);

// Druhy chyb (podle nich se chyby v přehledu seskupují)
const DRUHY_CHYB = {
  validace: 'Nevyplněné nebo chybné údaje',
  vydejni_misto: 'Výdejní místo',
  souhlas: 'Nezaškrtnutý souhlas s podmínkami',
  heslo: 'Heslo k účtu',
  sit: 'Výpadek spojení při odeslání',
  server: 'Server objednávku odmítl',
  zmena_ceny: 'Změna ceny nebo dostupnosti',
  sklad: 'Zboží mezitím vyprodané',
  poukaz: 'Dárkový poukaz nešel uplatnit',
  promo: 'Slevový kód nešel uplatnit',
  doprava: 'Nenačetly se způsoby dopravy',
  katalog: 'Nenačetla se nabídka zboží',
  max_kusu: 'Do košíku nešlo přidat další kus',
  js: 'Chyba skriptu na stránce'
};

// Kroky cesty v pořadí. zdroj: navstevy = z tabulky návštěvnosti, jinak eshop_udalosti.
const KROKY = [
  { klic: 'eshop', nazev: 'Navštívili e-shop' },
  { klic: 'produkt', nazev: 'Prohlédli si botu' },
  { klic: 'kosik', nazev: 'Přidali do košíku' },
  { klic: 'kosik_otevren', nazev: 'Otevřeli košík' },
  { klic: 'krok1', nazev: 'Začali objednávku (doprava a platba)' },
  { klic: 'krok2', nazev: 'Vyplňovali údaje' },
  { klic: 'krok3', nazev: 'Došli ke shrnutí' },
  { klic: 'odeslano', nazev: 'Odeslali objednávku' },
  { klic: 'objednavka', nazev: 'Dokončili nákup' }
];

const KOD = /^[a-z][a-z0-9_]{0,29}$/;
const kod = v => (typeof v === 'string' && KOD.test(v) ? v : null);

function velikost(v) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0 && v < 1000) return String(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return /^[0-9A-Za-z][0-9A-Za-z.,/ -]{0,19}$/.test(s) ? s : null;
}

const celeCislo = (v, min, max) => (Number.isInteger(v) && v >= min && v <= max ? v : null);

// Text chyby bez osobních údajů: bez e-mailů, dlouhých čísel (telefon, účet)
// a řídicích znaků, nejvýš 200 znaků.
function ocistitText(text) {
  if (typeof text !== 'string') return null;
  const t = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^\s@]+@[^\s@]+/g, '[e-mail]')
    .replace(/\+?\d[\d ]{5,}\d/g, '[číslo]')
    .replace(/\s+/g, ' ')
    .trim();
  return t ? t.slice(0, 200) : null;
}

// Záznam z prohlížeče -> řádek do eshop_udalosti, nebo null (neznámá událost)
function normalizovatUdalost(d, { zServeru = false } = {}) {
  if (!d || typeof d !== 'object') return null;
  const povolene = zServeru ? UDALOSTI_SERVERU : UDALOSTI_PROHLIZECE;
  if (typeof d.udalost !== 'string' || !povolene.has(d.udalost)) return null;
  const r = {
    udalost: d.udalost,
    produkt: normalizovatProdukt(d.produkt),
    produkt_id: celeCislo(d.produkt_id, 1, 2147483647),
    velikost: velikost(d.velikost),
    krok: celeCislo(d.krok, 1, 3),
    doprava: kod(d.doprava),
    platba: kod(d.platba),
    chyba_druh: null,
    chyba_text: null,
    hodnota: celeCislo(typeof d.hodnota === 'number' ? Math.round(d.hodnota) : d.hodnota, 0, 10000000)
  };
  if (r.udalost === 'krok' && !r.krok) return null;
  if (r.udalost === 'chyba') {
    r.chyba_druh = Object.hasOwn(DRUHY_CHYB, d.druh) ? d.druh : null;
    if (!r.chyba_druh) return null;
    r.chyba_text = ocistitText(d.text);
  }
  return r;
}

// Druh chyby podle odpovědi serveru na odeslání objednávky
function druhChybyServeru(status, data) {
  if (status === 409 && data && Array.isArray(data.zmeny)) return 'zmena_ceny';
  const text = data && typeof data.chyba === 'string' ? data.chyba : '';
  if (/vyprod|nedostatek|skladem už jen|není v nabídce/i.test(text)) return 'sklad';
  if (/výdejní místo/i.test(text)) return 'vydejni_misto';
  if (/poukaz/i.test(text)) return 'poukaz';
  if (/slevov/i.test(text)) return 'promo';
  if (status === 400 && /zadejte|neplatn/i.test(text)) return 'validace';
  return 'server';
}

// Předchozí období stejné délky těsně před zvoleným (YYYY-MM-DD)
function predchoziObdobi(od, doDne) {
  const den = 86400000;
  const a = Date.parse(od + 'T00:00:00Z');
  const b = Date.parse(doDne + 'T00:00:00Z');
  const delka = Math.round((b - a) / den) + 1;
  const iso = t => new Date(t).toISOString().slice(0, 10);
  return { od: iso(a - delka * den), do: iso(a - den) };
}

const procento = (cast, celek) => (celek > 0 ? Math.round((1000 * cast) / celek) / 10 : null);

// Řádky { uroven, pocet } (uroven = pořadí nejdál dosaženého kroku, 1 = e-shop)
// -> počty lidí, kteří došli aspoň do daného kroku. Kdo došel dál, prošel
// i předchozími kroky (košík může mít z minula, nebo prohlížeč krok nenahlásil).
function poctyZUrovni(radky) {
  const pocty = {};
  KROKY.forEach((k, i) => {
    pocty[k.klic] = radky.reduce((s, r) => s + (Number(r.uroven) >= i + 1 ? Number(r.pocet) || 0 : 0), 0);
  });
  return pocty;
}

// Trychtýř: počty lidí v jednotlivých krocích -> řádky s podíly a úbytkem.
// Lidé se počítají za každý den zvlášť (otisk platí den), za období se sčítají.
// Kdo dojde do pozdějšího kroku bez předchozího (např. otevře košík z minula),
// se ve výpočtu úbytku nezáporní - úbytek je nejméně 0.
function sestavitTrychtyr(pocty, predchozi) {
  const prvni = Number(pocty[KROKY[0].klic]) || 0;
  let nejvetsi = null;
  const radky = KROKY.map((k, i) => {
    const pocet = Number(pocty[k.klic]) || 0;
    const pred = i ? Number(pocty[KROKY[i - 1].klic]) || 0 : null;
    const odesli = pred === null ? null : Math.max(pred - pocet, 0);
    const radek = {
      klic: k.klic,
      nazev: k.nazev,
      pocet,
      z_prvniho: procento(pocet, prvni),
      z_predchoziho: pred === null ? null : procento(Math.min(pocet, pred), pred),
      odesli,
      pocet_predchozi: predchozi ? Number(predchozi[k.klic]) || 0 : null
    };
    // Kde odchází nejvíc lidí (od přidání do košíku dál - prohlížení bez nákupu je běžné)
    if (i >= 3 && odesli > 0 && (!nejvetsi || odesli > nejvetsi.odesli)) nejvetsi = { klic: k.klic, z: KROKY[i - 1].nazev, odesli, procent: procento(odesli, pred) };
    return radek;
  });
  const kosik = Number(pocty.kosik) || 0;
  const hotovo = Number(pocty.objednavka) || 0;
  return {
    kroky: radky,
    nejvetsi_odchod: nejvetsi,
    nedokonceno: kosik ? Math.max(kosik - hotovo, 0) : 0,
    nedokonceno_procent: kosik ? procento(Math.max(kosik - hotovo, 0), kosik) : null
  };
}

// Výkon bot: zobrazení, košík a prodej podle modelu. Upozornění "hodně se
// prohlíží, málo prodává" = aspoň 20 lidí a konverze pod polovinou průměru.
function sestavitProdukty(radky) {
  const r = radky.map(x => ({
    ...x,
    zobrazeni: Number(x.zobrazeni) || 0,
    kosik: Number(x.kosik) || 0,
    prodano: Number(x.prodano) || 0,
    objednavky: Number(x.objednavky) || 0
  }));
  const zobrazeniCelkem = r.reduce((s, x) => s + x.zobrazeni, 0);
  const objednavkyCelkem = r.reduce((s, x) => s + Math.min(x.objednavky, x.zobrazeni), 0);
  const prumer = zobrazeniCelkem ? objednavkyCelkem / zobrazeniCelkem : 0;
  return r.map(x => {
    const konverze = x.zobrazeni ? x.objednavky / x.zobrazeni : null;
    return {
      ...x,
      do_kosiku_procent: procento(x.kosik, x.zobrazeni),
      konverze_procent: konverze === null ? null : procento(x.objednavky, x.zobrazeni),
      malo_prodeju: x.zobrazeni >= 20 && konverze !== null && konverze < prumer / 2
    };
  });
}

module.exports = {
  DRUHY_CHYB, KROKY, normalizovatUdalost, ocistitText, druhChybyServeru,
  predchoziObdobi, poctyZUrovni, sestavitTrychtyr, sestavitProdukty, procento
};
