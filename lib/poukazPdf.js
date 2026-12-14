// PDF univerzálního dárkového poukazu na serveru (příloha e-mailu s kódem).
// Vzhled kreslí sdílená šablona ../poukaz-sablona.js – stejná jako tisk v adminu.
const fs = require('node:fs');
const path = require('node:path');
const sablona = require('../poukaz-sablona');

const MAX_BAJTU = 5 * 1024 * 1024;
const LIMIT_MS = 8000;

// Jen univerzální vzhled; historický vánoční a plastové karty PDF nedostávají
const potrebujePdf = poukaz => poukaz.vzhled !== 'vanocni' && !poukaz.karta_id;

// Obrázek jen z našeho úložiště (https, Cloudinary), bez přesměrování, s časovým a velikostním limitem
async function nacistObrazek(url, stahnout = globalThis.fetch) {
  let u;
  try { u = new URL(sablona.urlObrazku(url)); } catch { throw new Error('Neplatná adresa obrázku poukazu.'); }
  if (u.protocol !== 'https:' || u.hostname !== 'res.cloudinary.com') throw new Error('Obrázek poukazu není z povoleného úložiště.');
  const res = await stahnout(u, { redirect: 'error', signal: AbortSignal.timeout(LIMIT_MS) });
  if (!res.ok) throw new Error(`Obrázek poukazu nejde stáhnout (${res.status}).`);
  const velky = () => new Error('Obrázek poukazu je příliš velký.');
  if (Number(res.headers.get('content-length')) > MAX_BAJTU) throw velky();
  const casti = [];
  let celkem = 0;
  for await (const cast of res.body) {
    celkem += cast.length;
    if (celkem > MAX_BAJTU) throw velky();
    casti.push(cast);
  }
  const data = Buffer.concat(casti);
  const jpeg = data[0] === 0xff && data[1] === 0xd8, png = data.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  if (!jpeg && !png) throw new Error('Stažený soubor není obrázek JPEG ani PNG.');
  return new Uint8Array(data);
}

let fonty = null;
function nacistFonty() {
  const b64 = soubor => /"([A-Za-z0-9+/=]+)"/.exec(fs.readFileSync(path.join(__dirname, '..', 'fonts', soubor), 'utf8'))[1];
  return fonty || (fonty = { normal: b64('DejaVuSans-normal.js'), bold: b64('DejaVuSans-bold.js') });
}

async function vytvoritPdfPoukazu(db, poukaz, { stahnout } = {}) {
  const nastaveni = (await db.query('SELECT hodnota FROM nastaveni WHERE klic = $1', ['poukazVzhled'])).rows[0];
  const url = nastaveni && nastaveni.hodnota && nastaveni.hodnota.klasicky && nastaveni.hodnota.klasicky.url;
  // bez nahraného obrázku stejný výchozí soubor jako v adminu
  const obrazek = url ? await nacistObrazek(url, stahnout) : new Uint8Array(fs.readFileSync(path.join(__dirname, '..', 'poukaz-univerzalni.jpg')));
  const { jsPDF } = require('jspdf');
  const doc = sablona.vytvoritPoukazPdf({ jsPDF, JsBarcode: require('jsbarcode'), fonty: nacistFonty(), obrazek, poukaz });
  return Buffer.from(doc.output('arraybuffer'));
}

module.exports = { potrebujePdf, nacistObrazek, vytvoritPdfPoukazu, MAX_BAJTU };
