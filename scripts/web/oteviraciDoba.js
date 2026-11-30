// Otevírací doba na úvodní stránce pro vyhledávače: sestavení webu (scripts/web/sestavit-web.js)
// ji každou hodinu převezme z adminu (GET /api/nastaveni/oteviraci-doba) a přepíše v _site/index.html
// na všech třech místech – JSON-LD prodejny (openingHoursSpecification), patička (#oteviraci-tabulka)
// a plovoucí box (#oh-table). Prohlížeč je po načtení přepisuje z API i tak; tohle je pro Google
// a pro stav před načtením skriptu.
//
// Admin ukládá volný text po dnech, např. "9:00 - 11:30; 13:00 - 16:30" nebo "dle rezervací".
//   - samé časové úseky (oddělené ; , / nebo "a")  -> otevřeno v těchto úsecích
//   - text bez číslic ("dle rezervací", "zavřeno")  -> ten den se v JSON-LD neuvádí (= zavřeno)
//   - cokoli jiného ("zavřeno do 5. 1.", "9-12")    -> nejde spolehlivě převést: použije se poslední
//     dobrá otevírací doba z minulého nasazení, ne nesmysl

const DNY = [
  { klic: 'pondeli', nazev: 'Pondělí', en: 'Monday' },
  { klic: 'utery', nazev: 'Úterý', en: 'Tuesday' },
  { klic: 'streda', nazev: 'Středa', en: 'Wednesday' },
  { klic: 'ctvrtek', nazev: 'Čtvrtek', en: 'Thursday' },
  { klic: 'patek', nazev: 'Pátek', en: 'Friday' },
  { klic: 'sobota', nazev: 'Sobota', en: 'Saturday' },
  { klic: 'nedele', nazev: 'Neděle', en: 'Sunday' }
];
const MAX_DELKA = 100;
const USEK = /(\d{1,2})[:.](\d{2})\s*[-–—]\s*(\d{1,2})[:.](\d{2})/g;

const cas = (h, m) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;

// Jeden den -> { intervaly: [['09:00','11:30'], ...] } (prázdné = zavřeno) nebo { chyba }
function rozebratDen(text) {
  if (text === undefined || text === null) return { intervaly: [] };
  if (typeof text !== 'string') return { chyba: 'není text' };
  const t = text.trim();
  if (t.length > MAX_DELKA) return { chyba: 'příliš dlouhý text' };
  if (!/\d/.test(t)) return { intervaly: [] };
  const intervaly = [];
  for (const m of t.matchAll(USEK)) {
    const [h1, m1, h2, m2] = m.slice(1).map(Number);
    if (h1 > 23 || m1 > 59 || h2 > 24 || m2 > 59 || (h2 === 24 && m2 > 0)) return { chyba: `neplatný čas „${m[0]}“` };
    const od = cas(h1, m1), doo = cas(h2, m2);
    if (od >= doo) return { chyba: `„${m[0]}“ končí dřív, než začíná` };
    intervaly.push([od, doo]);
  }
  const zbytek = t.replace(USEK, ' ').replace(/[;,/]|\ba\b/g, ' ').trim();
  if (!intervaly.length || zbytek) return { chyba: `nejde převést „${t}“` };
  intervaly.sort((a, b) => a[0].localeCompare(b[0]));
  for (let i = 1; i < intervaly.length; i++) {
    if (intervaly[i][0] < intervaly[i - 1][1]) return { chyba: `úseky v „${t}“ se překrývají` };
  }
  return { intervaly };
}

// Data z adminu -> { dny: [{ ...DEN, text, intervaly }], chyby: [] }
function prevest(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { dny: [], chyby: ['odpověď není objekt se dny'] };
  const chyby = [];
  const dny = DNY.map(d => {
    const r = rozebratDen(data[d.klic]);
    if (r.chyba) chyby.push(`${d.nazev}: ${r.chyba}`);
    const text = typeof data[d.klic] === 'string' && data[d.klic].trim() ? data[d.klic].trim() : '—';
    return { ...d, text, intervaly: r.intervaly || [] };
  });
  if (!chyby.length && dny.every(d => !d.intervaly.length)) chyby.push('ani jeden den nemá otevírací čas');
  return { dny, chyby };
}

// Stejný tvar jako ruční zápis: dny se shodnou otevírací dobou v jedné skupině (v pořadí prvního
// dne), za každý úsek skupiny jeden záznam
function jsonLdSpecifikace(dny) {
  const skupiny = new Map();
  for (const d of dny) {
    if (!d.intervaly.length) continue;
    const k = d.intervaly.map(i => i.join('-')).join(';');
    if (!skupiny.has(k)) skupiny.set(k, { intervaly: d.intervaly, dny: [] });
    skupiny.get(k).dny.push(d.en);
  }
  return [...skupiny.values()].flatMap(s => s.intervaly.map(([od, doo]) => ({
    '@type': 'OpeningHoursSpecification',
    dayOfWeek: s.dny.length === 1 ? s.dny[0] : s.dny,
    opens: od,
    closes: doo
  })));
}

const escapovat = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Přepíše otevírací dobu v HTML úvodní stránky. Chybějící místo = výjimka (sestavení skončí chybou).
function vlozit(html, dny) {
  let vysledek = html;
  const nahradit = (vzor, fn, popis) => {
    const pred = vysledek;
    vysledek = vysledek.replace(vzor, fn);
    if (vysledek === pred && !vzor.test(pred)) throw new Error(`v index.html chybí ${popis}`);
  };

  // JSON-LD: jen pole openingHoursSpecification v bloku ShoeStore, zbytek bloku beze změny
  nahradit(/("openingHoursSpecification":\s*)\[[\s\S]*?\n\s*\]/, (_, zacatek) => {
    const radky = jsonLdSpecifikace(dny).map(s => `    ${JSON.stringify(s).replace(/":/g, '": ').replace(/,"/g, ', "').replace(/^\{/, '{ ').replace(/\}$/, ' }')}`);
    return `${zacatek}[\n${radky.join(',\n')}\n  ]`;
  }, 'openingHoursSpecification v JSON-LD');

  // Tabulky: druhá buňka každého řádku podle dne v první buňce, atributy a styly zůstávají
  for (const id of ['oteviraci-tabulka', 'oh-table']) {
    nahradit(new RegExp(`(<table id="${id}"[^>]*>)([\\s\\S]*?)(</table>)`), (_, a, obsah, z) => {
      let nalezeno = 0;
      const novy = obsah.replace(/(<tr[^>]*>\s*<td[^>]*>)([^<]*)(<\/td>\s*<td[^>]*>)[^<]*(<\/td>\s*<\/tr>)/g, (cely, r1, den, r2, r3) => {
        const d = dny.find(x => x.nazev === den.trim());
        if (!d) return cely;
        nalezeno++;
        return `${r1}${den}${r2}${escapovat(d.text)}${r3}`;
      });
      if (nalezeno !== DNY.length) throw new Error(`tabulka ${id} v index.html nemá všech 7 dnů`);
      return a + novy + z;
    }, `tabulka ${id}`);
  }
  return vysledek;
}

module.exports = { DNY, rozebratDen, prevest, jsonLdSpecifikace, vlozit };
