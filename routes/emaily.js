// Odesílání e-mailů přes Resend (HTTP API) – Render blokuje odchozí SMTP,
// proto se neposílá přes nodemailer/SMTP, ale přes https://api.resend.com.
// Na Renderu musí být proměnná RESEND_API_KEY. Odesílatel = info@detskekrucky.cz
// (doména musí být v Resendu ověřená přes DNS záznamy u Forpsi).

const RESEND_API_KEY = process.env.RESEND_API_KEY;
const ODESILATEL = 'Dětské krůčky <info@detskekrucky.cz>';
const MAJITELKA_EMAIL = 'info@detskekrucky.cz';
const { ziskatPravniTexty, ODKAZY } = require('../lib/pravniTexty');
const { obsahDokumentu } = require('../lib/faktura');

if (!RESEND_API_KEY) {
  console.error('CHYBA: RESEND_API_KEY neni nastaven v promennych prostredi! Odesilani emailu nebude fungovat.');
}

// E-mailové šablony skládají HTML z dat, která zadal zákazník (jméno, adresa,
// poznámka...) - bez escapování by šlo do e-mailu (zákaznického i majitelčina)
// propašovat HTML/odkazy. Stejný princip jako escH() v admin.html.
function escH(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function odeslatEmail({ to, subject, html, attachments }) {
  if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY není nastaven na serveru.');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      from: ODESILATEL,
      to: Array.isArray(to) ? to : [to],
      subject,
      html,
      ...(attachments ? { attachments } : {})
    })
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Resend ${res.status}: ${txt}`);
  }
  return res.json();
}

// Stejný formát (SPD) a stejný účet jako QR kód v checkoutu (eshop.html,
// qrPlatbaUrl/UCET_IBAN) - na rozdíl od checkoutu (kde objednávka ještě
// neexistuje) tady navíc jde přidat X-VS (variabilní symbol), protože
// objednavka_id už v tuhle chvíli známe.
const UCET_IBAN = 'CZ4620100000002003533776';
function qrPlatbaUrl(castka, variabilniSymbol, zprava) {
  const spd = `SPD*1.0*ACC:${UCET_IBAN}*AM:${Number(castka).toFixed(2)}*CC:CZK*X-VS:${variabilniSymbol}*MSG:${zprava}`;
  return `https://api.qrserver.com/v1/create-qr-code/?size=180x180&data=${encodeURIComponent(spd)}`;
}

const DOPRAVA_LABELY = { zasilkovna: 'Zásilkovna', ceska_posta: 'Česká pošta', osobni_odber: 'Osobní odběr', gls_adresa: 'GLS – doručení na adresu', gls_vydejni_misto: 'GLS – výdejní místo', ppl_adresa: 'PPL – doručení na adresu', ppl_vydejni_misto: 'PPL – výdejní místo / box' };

// Výdejní místo (ověřené na serveru, ne z prohlížeče) jako HTML řádky
function vydejniMistoHtml(misto, styl) {
  if (!misto || !misto.id) return '';
  const adresa = [misto.ulice, [misto.psc, misto.mesto].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  return `<p style="${styl}"><strong>Výdejní místo:</strong> ${escH(misto.nazev)}${adresa ? ', ' + escH(adresa) : ''} (ID ${escH(misto.id)})</p>`;
}
const PLATBA_LABELY = { dobirka: 'Dobírka', prevod: 'Bankovní převod', na_prodejne: 'Na prodejně při vyzvednutí' };

// Barvy podle skutečné palety webu (eshop.html :root) - ne odhadnuté, ať
// e-mail opravdu vizuálně ladí s e-shopem.
const BARVA_ZNACKA = '#AE6965';       // --brown
const BARVA_ZNACKA_TMAVA = '#8a4a46'; // --brown-dark
const BARVA_POZADI_BOX = '#FAF6F1';   // světlý odstín --cream
const BARVA_RAMECEK = '#E6DFD6';
const BARVA_TEXT_TLUMENY = '#6B5E5B';

// Společná "obálka" pro zákaznické e-maily v brandu e-shopu (logo, barevný
// pruh s nadpisem, patička) - používá potvrzení objednávky i e-maily o
// změně stavu, ať vypadají jednotně (viz požadavek zákaznice).
function obalitBrandovanyEmail({ nadpis, obsahHtml }) {
  return `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#2D2422;background:#F4F1EA;padding:30px 16px">
    <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:12px;border:1px solid ${BARVA_RAMECEK};overflow:hidden">
      <div style="text-align:center;padding:20px 0 0 0">
        <img src="https://www.detskekrucky.cz/logo.jpg" alt="Dětské krůčky" width="64" height="64" style="border-radius:50%">
      </div>
      <div style="background:${BARVA_ZNACKA};color:#fff;padding:20px 30px 28px 30px;margin-top:16px">
        <div style="font-size:13px;letter-spacing:0.05em;text-transform:uppercase;opacity:0.85">Dětské krůčky</div>
        <h1 style="font-size:22px;margin:4px 0 0 0;font-weight:600">${nadpis}</h1>
      </div>
      <div style="padding:30px">
        ${obsahHtml}
      </div>
      <div style="text-align:center;font-size:12px;color:${BARVA_TEXT_TLUMENY};padding:18px 30px;background:${BARVA_POZADI_BOX};border-top:1px solid ${BARVA_RAMECEK}">
        Dětské krůčky | 773 517 733 | <a href="https://www.detskekrucky.cz" style="color:${BARVA_ZNACKA};text-decoration:none">www.detskekrucky.cz</a>
      </div>
    </div>
    </div>`;
}

// Společné styly obsahu e-mailů (všechny e-maily v barvách Dětských krůčků)
const STYL_ODSTAVEC = 'margin:0 0 12px 0;font-size:14px;line-height:1.5';
const STYL_PODNADPIS = `margin:20px 0 8px 0;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY}`;
const STYL_TH = `text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:8px`;
const STYL_TD = `padding:8px;border-bottom:1px solid ${BARVA_RAMECEK};font-size:14px`;
const STYL_BOX = `background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px;padding:16px;margin:0 0 16px 0`;
function tlacitkoHtml(href, text) {
  return `<a href="${escH(href)}" style="display:inline-block;background:${BARVA_ZNACKA};color:#fff;text-decoration:none;font-weight:600;font-size:14px;padding:10px 20px;border-radius:999px">${escH(text)}</a>`;
}
// Tlačítko „Odstoupit od smlouvy“ (§ 1830a obč. zák.) v potvrzení objednávky -
// otevře online odstoupení v e-shopu s předvyplněným číslem objednávky
// Kolik zůstalo na dárkovém poukazu po objednávce - ať zákazník ví, že zbytek nepropadá
function zbytekPoukazuHtml(poukaz) {
  if (!poukaz || !(Number(poukaz.zustatek) > 0)) return '';
  const platnost = poukaz.platnost_do ? new Date(poukaz.platnost_do).toLocaleDateString('cs-CZ') : '';
  return `<p style="margin:16px 0 0 0;padding:12px 16px;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px;font-size:14px">🎁 Na dárkovém poukazu vám zůstává <strong>${Number(poukaz.zustatek)} Kč</strong>${platnost ? ` (platí do ${escH(platnost)})` : ''} – můžete je využít při dalším nákupu v e-shopu i na prodejně.</p>`;
}

function tlacitkoOdstoupeniHtml(cislo) {
  return `
    <div style="${STYL_BOX};margin-top:24px">
      <p style="margin:0 0 12px 0;font-size:14px">Do 14 dnů od převzetí zboží můžete od smlouvy odstoupit bez udání důvodu – nejrychleji tímto tlačítkem:</p>
      ${tlacitkoHtml(`${ODKAZY.vratitZbozi}&cislo=${encodeURIComponent(cislo)}`, 'Odstoupit od smlouvy')}
    </div>`;
}
function boxTerminuHtml(datum, cas) {
  return `<div style="${STYL_BOX}">
          <p style="margin:0 0 6px 0;font-size:14px"><strong>Termín:</strong> ${escH(datum)}, ${escH(cas)}</p>
          <p style="margin:0;font-size:14px">Prodejna: Holešovská 752, Hulín 768 24</p>
        </div>`;
}

// Datum a čas objednávky (o.vytvoreno) v českém čase - server na Renderu běží v UTC.
function formatovatDatumCasObjednavky(hodnota) {
  if (!hodnota) return null;
  const d = new Date(hodnota);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString('cs-CZ', { timeZone: 'Europe/Prague', day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Bloky z lib/pravniTexty.js -> HTML e-mailu. Text se vždy znovu escapuje,
// z původního HTML stránek do e-mailu nejde žádný tag.
function vykreslitPravniBloky(bloky) {
  let html = '';
  let vSeznamu = false;
  for (const b of bloky) {
    if (b.typ === 'odrazka' && !vSeznamu) { html += '<ul style="margin:4px 0 8px 0;padding-left:20px">'; vSeznamu = true; }
    if (b.typ !== 'odrazka' && vSeznamu) { html += '</ul>'; vSeznamu = false; }
    if (b.typ === 'nadpis') html += `<p style="margin:14px 0 4px 0;font-size:13px;font-weight:bold">${escH(b.text)}</p>`;
    else if (b.typ === 'odrazka') html += `<li style="margin:2px 0;font-size:13px">${escH(b.text)}</li>`;
    else html += `<p style="margin:0 0 6px 0;font-size:13px">${escH(b.text)}</p>`;
  }
  if (vSeznamu) html += '</ul>';
  return html;
}

function pravniSekce(nadpis, obsahHtml) {
  return `
    <div style="margin-top:28px;padding-top:16px;border-top:1px solid ${BARVA_RAMECEK}">
      <h3 style="margin:0 0 10px 0;font-size:14px;text-transform:uppercase;letter-spacing:0.05em;color:${BARVA_ZNACKA}">${escH(nadpis)}</h3>
      <div style="color:#2D2422">${obsahHtml}</div>
    </div>`;
}

// Informace, které musí zákazník dostat v textové podobě (§ 1824a, § 1827 odst. 2):
// prodávající, poučení o odstoupení, vzorový formulář, reklamace, ADR a VOP.
// Texty jsou převzaté z veřejných stránek webu (jediný zdroj). Okamžik
// uzavření smlouvy (doručení tohoto e-mailu) stanoví VOP čl. 2, které se
// cituje beze změny v sekci níže - tady se záměrně neopakuje.
function pravniCastPotvrzeni() {
  const odkazyHtml = `
    <ul style="margin:4px 0 0 0;padding-left:20px;font-size:13px">
      <li><a href="${ODKAZY.vop}" style="color:${BARVA_ZNACKA}">Obchodní podmínky</a></li>
      <li><a href="${ODKAZY.odstoupeni}" style="color:${BARVA_ZNACKA}">Odstoupení od smlouvy</a></li>
      <li><a href="${ODKAZY.vratitZbozi}" style="color:${BARVA_ZNACKA}">Odstoupit od smlouvy (online)</a></li>
      <li><a href="${ODKAZY.reklamacniRad}" style="color:${BARVA_ZNACKA}">Reklamační řád</a></li>
    </ul>`;
  let t;
  try {
    t = ziskatPravniTexty();
  } catch (e) {
    // Nemělo by nastat (hlídají testy) - e-mail s objednávkou se i tak pošle,
    // aspoň s odkazy, a chyba je v logu k okamžité nápravě.
    console.error('CHYBA: právní texty pro potvrzení objednávky se nepodařilo načíst:', e.message);
    return pravniSekce('Obchodní podmínky a poučení', `<p style="margin:0;font-size:13px">Obchodní podmínky, poučení o odstoupení od smlouvy, vzorový formulář a reklamační řád najdete na webu:</p>${odkazyHtml}`);
  }
  return `
    <p style="margin:28px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Níže v tomto e-mailu najdete údaje o prodávajícím, poučení o odstoupení od smlouvy, vzorový formulář pro odstoupení, informace o reklamaci a obchodní podmínky. E-mail si prosím uschovejte.</p>
    ${pravniSekce('Prodávající', vykreslitPravniBloky(t.prodavajici))}
    ${pravniSekce('Užitečné odkazy', odkazyHtml)}
    ${pravniSekce('Poučení o odstoupení od smlouvy', vykreslitPravniBloky(t.pouceni))}
    ${pravniSekce('Vzorový formulář pro odstoupení od smlouvy', vykreslitPravniBloky(t.formular))}
    ${pravniSekce('Reklamace a práva z vadného plnění', vykreslitPravniBloky(t.reklamace))}
    ${pravniSekce('Mimosoudní řešení sporů', vykreslitPravniBloky(t.adr))}
    <!--VOP-START-->
    ${pravniSekce('Obchodní podmínky', vykreslitPravniBloky(t.vop))}
    <!--VOP-END-->`;
}

async function odeslat_potvrzeni(objednavka) {
  // Zákaznicky viditelné "číslo objednávky" - cislo (RRMMNN, přidělené hned
  // při vzniku). Fallback na interní objednavka_id jen pro jistotu, kdyby ho
  // volající nedodal (nemělo by nastat, cislo se přiděluje vždy).
  const cisloZobrazit = objednavka.cislo || objednavka.objednavka_id;
  // Datum a čas OBJEDNÁVKY (vznik záznamu), ne datum uzavření smlouvy
  const datumCas = formatovatDatumCasObjednavky(objednavka.vytvoreno);
  // Cena dopravy uložená při objednávce; u starších volání se dopočítá z celkem,
  // ať jde zobrazit doprava jako vlastní řádek v tabulce se správným součtem.
  const mezisoucet = objednavka.polozky.reduce((s, p) => s + p.cena * p.pocet, 0);
  const priplatek = Number(objednavka.platba_priplatek) || 0;
  const dopravaCena = objednavka.doprava_cena != null
    ? Number(objednavka.doprava_cena)
    : objednavka.celkem - mezisoucet + Number(objednavka.sleva || 0) + Number(objednavka.promo_sleva || 0) - priplatek;
  const promoSleva = Number(objednavka.promo_sleva) || 0;
  const dopravaLabel = DOPRAVA_LABELY[objednavka.doprava] || objednavka.doprava || '—';
  const platbaLabel = PLATBA_LABELY[objednavka.platba] || objednavka.platba || '—';

  const polozky_html = objednavka.polozky.map(p => `
    <tr>
      <td style="padding:12px 8px;border-bottom:1px solid ${BARVA_RAMECEK};font-size:14px">${escH(p.nazev || ('produkt #' + p.produkt_id))}</td>
      <td style="padding:12px 8px;border-bottom:1px solid ${BARVA_RAMECEK};font-size:14px;text-align:right">${escH(p.velikost)}</td>
      <td style="padding:12px 8px;border-bottom:1px solid ${BARVA_RAMECEK};font-size:14px;text-align:right">${p.pocet}</td>
      <td style="padding:12px 8px;border-bottom:1px solid ${BARVA_RAMECEK};font-size:14px;text-align:right">${p.cena * p.pocet} Kč</td>
    </tr>
  `).join('');

  const adresa = [objednavka.ulice, [objednavka.psc, objednavka.mesto].filter(Boolean).join(' ')].filter(Boolean).map(escH).join(', ');

  const uhrazenoPoukazem = Number(objednavka.sleva) > 0 && Number(objednavka.celkem) <= 0;
  const platebniBox = uhrazenoPoukazem ? `
    <table role="presentation" style="width:100%;background:#FFF9F5;border-left:4px solid ${BARVA_ZNACKA};border-radius:0 8px 8px 0;margin-bottom:24px">
      <tr><td style="padding:16px 20px;font-size:14px"><strong>Objednávka je celá uhrazená dárkovým poukazem</strong> – nic dalšího neplatíte.</td></tr>
    </table>` : objednavka.platba === 'prevod' ? `
    <table role="presentation" style="width:100%;background:#FFF9F5;border-left:4px solid ${BARVA_ZNACKA};border-radius:0 8px 8px 0;margin-bottom:24px">
      <tr>
        <td style="padding:16px 20px;vertical-align:top">
          <h3 style="margin:0 0 8px 0;font-size:13px;color:${BARVA_ZNACKA};text-transform:uppercase;letter-spacing:0.05em">Pokyny k platbě</h3>
          <p style="margin:0 0 4px 0;font-size:14px">Číslo účtu: <strong>2003533776/2010</strong></p>
          <p style="margin:0 0 4px 0;font-size:14px">Variabilní symbol: <strong>${escH(cisloZobrazit)}</strong></p>
          <p style="margin:0;font-size:14px">Částka: <strong>${objednavka.celkem} Kč</strong></p>
        </td>
        <td style="padding:16px 20px 16px 0;text-align:right;vertical-align:top">
          <img src="${qrPlatbaUrl(objednavka.celkem, cisloZobrazit, 'Eshop Detske krucky')}" width="120" height="120" alt="QR platba" style="border-radius:6px">
        </td>
      </tr>
    </table>` : '';

  const obsahHtml = `
    <p style="margin:0 0 4px 0;font-size:15px">Ahoj ${escH(objednavka.jmeno)},</p>
    <p style="margin:0 0 ${datumCas ? '8px' : '24px'} 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">děkujeme za objednávku, brzy ji zpracujeme. Níže posíláme její přehled.</p>
    ${datumCas ? `<p style="margin:0 0 24px 0;font-size:14px">Datum a čas objednávky: <strong>${escH(datumCas)}</strong></p>` : ''}

    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px;margin-bottom:24px">
      <tr>
        <td style="padding:20px;width:50%;vertical-align:top">
          <h3 style="margin:0 0 8px 0;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY}">Zákazník</h3>
          <p style="margin:0 0 4px 0;font-size:14px"><strong>${escH(objednavka.jmeno)}</strong></p>
          ${adresa ? `<p style="margin:0 0 4px 0;font-size:14px">${adresa}</p>` : ''}
          <p style="margin:0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">${escH(objednavka.email)}</p>
          ${objednavka.telefon ? `<p style="margin:0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">${escH(objednavka.telefon)}</p>` : ''}
        </td>
        <td style="padding:20px;width:50%;vertical-align:top">
          <h3 style="margin:0 0 8px 0;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY}">Doprava a platba</h3>
          <p style="margin:0 0 4px 0;font-size:14px"><strong>Doprava:</strong> ${escH(dopravaLabel)}</p>
          ${vydejniMistoHtml(objednavka.vydejni_misto, 'margin:0 0 4px 0;font-size:14px')}
          <p style="margin:0;font-size:14px"><strong>Platba:</strong> ${escH(platbaLabel)}</p>
          <p style="margin:8px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">${objednavka.doprava === 'osobni_odber'
            ? 'Ozveme se, jakmile bude objednávka připravená k vyzvednutí.'
            : objednavka.platba === 'dobirka'
              ? 'Zboží skladem odešleme do 2 pracovních dnů, zboží „u dodavatele“ do 7–14 dnů. Zaplatíte při převzetí zásilky.'
              : uhrazenoPoukazem
                ? 'Zboží skladem odešleme do 2 pracovních dnů, zboží „u dodavatele“ do 7–14 dnů.'
                : 'Zboží skladem odešleme do 2 pracovních dnů od připsání platby, zboží „u dodavatele“ do 7–14 dnů.'}</p>
        </td>
      </tr>
    </table>

    ${platebniBox}

    <table style="width:100%;border-collapse:collapse;margin-bottom:8px">
      <thead>
        <tr>
          <th style="text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Produkt</th>
          <th style="text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Vel.</th>
          <th style="text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Ks</th>
          <th style="text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Celkem</th>
        </tr>
      </thead>
      <tbody>
        ${polozky_html}
        ${promoSleva > 0 ? `<tr><td colspan="3" style="padding:10px 8px;font-size:14px">Sleva – slevový kód ${escH(objednavka.promo_kod)}</td><td style="padding:10px 8px;font-size:14px;text-align:right;color:#5a8a5a">−${promoSleva} Kč</td></tr>` : ''}
        <tr><td colspan="3" style="padding:10px 8px;font-size:14px">${escH(dopravaLabel)} (doprava)</td><td style="padding:10px 8px;font-size:14px;text-align:right">${dopravaCena === 0 ? 'Zdarma' : dopravaCena + ' Kč'}</td></tr>
        ${priplatek > 0 ? `<tr><td colspan="3" style="padding:10px 8px;font-size:14px">Dobírka (příplatek)</td><td style="padding:10px 8px;font-size:14px;text-align:right">${priplatek} Kč</td></tr>` : ''}
        ${objednavka.sleva > 0 ? `<tr><td colspan="3" style="padding:10px 8px;font-size:14px">Dárkový poukaz</td><td style="padding:10px 8px;font-size:14px;text-align:right;color:#5a8a5a">−${objednavka.sleva} Kč</td></tr>` : ''}
        <tr><td colspan="3" style="padding:14px 8px 0 8px;font-size:15px;font-weight:bold;color:${BARVA_ZNACKA};border-top:2px solid ${BARVA_ZNACKA_TMAVA}">CELKEM K ÚHRADĚ</td><td style="padding:14px 8px 0 8px;font-size:15px;font-weight:bold;color:${BARVA_ZNACKA};text-align:right;border-top:2px solid ${BARVA_ZNACKA_TMAVA}">${objednavka.celkem} Kč</td></tr>
      </tbody>
    </table>
    ${zbytekPoukazuHtml(objednavka.poukaz_zbyva)}
    ${tlacitkoOdstoupeniHtml(cisloZobrazit)}
    ${pravniCastPotvrzeni()}`;

  await odeslatEmail({
    to: objednavka.email,
    subject: `Potvrzení objednávky #${cisloZobrazit}`,
    html: obalitBrandovanyEmail({ nadpis: `Objednávka #${escH(cisloZobrazit)}`, obsahHtml })
  });
  console.log('Email odoslan na:', objednavka.email);
}

// Faktura zákazníkovi - posílá se jen na klik v adminu, a to výhradně uložená
// podoba dokladu (html z tabulky faktury, beze změny): v těle e-mailu její obsah,
// v příloze celý dokument (jde otevřít a vytisknout / uložit do PDF).
async function odeslat_fakturu({ email, jmeno, cislo_objednavky, faktura_cislo, html }) {
  const obsahHtml = `
    <p style="margin:0 0 4px 0;font-size:15px">Ahoj ${escH(jmeno)},</p>
    <p style="margin:0 0 20px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">posíláme fakturu k objednávce #${escH(cislo_objednavky)}. Najdete ji níže a v příloze tohoto e-mailu. Děkujeme za nákup!</p>
    ${obsahDokumentu(html)}`;
  await odeslatEmail({
    to: email,
    subject: `Faktura ${faktura_cislo} k objednávce #${cislo_objednavky} – Dětské krůčky`,
    html: obalitBrandovanyEmail({ nadpis: `Faktura ${escH(faktura_cislo)}`, obsahHtml }),
    attachments: [{
      filename: `faktura-${String(faktura_cislo).replace(/[^A-Za-z0-9-]/g, '')}.html`,
      content: Buffer.from(html, 'utf8').toString('base64')
    }]
  });
  console.log('Faktura odeslána k objednávce #', cislo_objednavky);
}

// Opravný doklad (storno faktury) po zrušení objednávky - stejně jako faktura
async function odeslat_storno({ email, jmeno, cislo_objednavky, storno_cislo, faktura_cislo, html }) {
  const obsahHtml = `
    <p style="margin:0 0 4px 0;font-size:15px">Ahoj ${escH(jmeno)},</p>
    <p style="margin:0 0 20px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">objednávka #${escH(cislo_objednavky)} byla zrušena. Posíláme opravný doklad, který ruší fakturu ${escH(faktura_cislo)}. Najdete ho níže a v příloze tohoto e-mailu.</p>
    ${obsahDokumentu(html)}`;
  await odeslatEmail({
    to: email,
    subject: `Opravný doklad ${storno_cislo} (storno faktury ${faktura_cislo}) – Dětské krůčky`,
    html: obalitBrandovanyEmail({ nadpis: `Opravný doklad ${escH(storno_cislo)}`, obsahHtml }),
    attachments: [{
      filename: `opravny-doklad-${String(storno_cislo).replace(/[^A-Za-z0-9-]/g, '')}.html`,
      content: Buffer.from(html, 'utf8').toString('base64')
    }]
  });
  console.log('Opravný doklad odeslán k objednávce #', cislo_objednavky);
}

// Upozornění majitelce o nové objednávce z e-shopu
async function odeslat_upozorneni_objednavky(objednavka) {
  const cisloZobrazit = objednavka.cislo || objednavka.objednavka_id;
  const polozky_html = objednavka.polozky.map(p => `
    <tr>
      <td style="${STYL_TD}">${p.nazev ? escH(p.nazev) : ('produkt #' + p.produkt_id)} - vel. ${escH(p.velikost)}</td>
      <td style="${STYL_TD}">${p.pocet} ks</td>
      <td style="${STYL_TD}">${p.cena * p.pocet} Kč</td>
    </tr>
  `).join('');

  const obsahHtml = `
    <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
      <thead>
        <tr>
          <th style="text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Produkt</th>
          <th style="text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Počet</th>
          <th style="text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Cena</th>
        </tr>
      </thead>
      <tbody>${polozky_html}</tbody>
    </table>
    ${Number(objednavka.promo_sleva) > 0 ? `<p style="margin:0 0 8px 0;font-size:14px;color:#5a8a5a">🏷️ Slevový kód ${escH(objednavka.promo_kod)}: −${Number(objednavka.promo_sleva)} Kč</p>` : ''}
    ${objednavka.sleva > 0 ? `<p style="margin:0 0 8px 0;font-size:14px;color:#5a8a5a">🎁 Uplatněný dárkový poukaz: −${objednavka.sleva} Kč</p>` : ''}
    <p style="margin:0 0 16px 0;font-size:18px;font-weight:bold;color:${BARVA_ZNACKA}">Celkem: ${objednavka.celkem} Kč</p>
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
      <tr><td style="padding:16px 20px">
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Doprava:</strong> ${escH(DOPRAVA_LABELY[objednavka.doprava] || objednavka.doprava)} &nbsp; <strong>Platba:</strong> ${escH(PLATBA_LABELY[objednavka.platba] || objednavka.platba)}${Number(objednavka.platba_priplatek) > 0 ? ` (+${Number(objednavka.platba_priplatek)} Kč)` : ''}</p>
        ${vydejniMistoHtml(objednavka.vydejni_misto, 'margin:0 0 6px 0;font-size:14px')}
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Zákazník:</strong> ${escH(objednavka.jmeno)}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>E-mail:</strong> ${escH(objednavka.email)}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Telefon:</strong> ${escH(objednavka.telefon)}</p>
        <p style="margin:0;font-size:14px">${escH(objednavka.ulice)}, ${escH(objednavka.psc)} ${escH(objednavka.mesto)}</p>
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Detail objednávky je v adminu.</p>`;

  await odeslatEmail({
    to: MAJITELKA_EMAIL,
    subject: `🛒 Nová objednávka #${cisloZobrazit} – ${objednavka.jmeno}`,
    html: obalitBrandovanyEmail({ nadpis: `Nová objednávka #${escH(cisloZobrazit)}`, obsahHtml })
  });
  console.log('Upozorneni na objednavku odeslano majitelce, #', objednavka.objednavka_id);
}

async function odeslat_potvrzeni_rezervace(rezervace, slot) {
  const datum = new Date(slot.datum).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric' });
  const cas = `${slot.cas_od.slice(0,5)} – ${slot.cas_do.slice(0,5)}`;
  const zrusitUrl = `https://detskekrucky1.onrender.com/rezervace/zrusit/${rezervace.zrusovaci_token}`;

  await odeslatEmail({
    to: rezervace.email,
    subject: 'Rezervace přijata – čeká na potvrzení – Dětské krůčky',
    html: obalitBrandovanyEmail({ nadpis: 'Rezervace přijata!', obsahHtml: `
        <p style="${STYL_ODSTAVEC}">Ahoj ${escH(rezervace.jmeno)},</p>
        <p style="${STYL_ODSTAVEC}">Vaši rezervaci na vyzkoušení bot jsme přijali a zapsali. Vyčkejte prosím na e-mail s potvrzením termínu, ozveme se vám co nejdřív.</p>
        ${boxTerminuHtml(datum, cas)}
        <p style="${STYL_ODSTAVEC}">V případě zrušení rezervace, klikněte na odkaz a rezervace se zruší.</p>
        <p style="margin:0">${tlacitkoHtml(zrusitUrl, 'Zrušit rezervaci')}</p>` })
  });
  console.log('Email o rezervaci odeslan na:', rezervace.email);
}

async function odeslat_potvrzeni_terminu(rezervace, slot) {
  const datum = new Date(slot.datum).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric' });
  const cas = `${slot.cas_od.slice(0,5)} – ${slot.cas_do.slice(0,5)}`;
  const zrusitUrl = `https://detskekrucky1.onrender.com/rezervace/zrusit/${rezervace.zrusovaci_token}`;

  await odeslatEmail({
    to: rezervace.email,
    subject: 'Rezervace potvrzena – Dětské krůčky',
    html: obalitBrandovanyEmail({ nadpis: '✅ Rezervace potvrzena!', obsahHtml: `
        <p style="${STYL_ODSTAVEC}">Ahoj ${escH(rezervace.jmeno)},</p>
        <p style="${STYL_ODSTAVEC}">Váš termín je potvrzený. Těšíme se na vás!</p>
        ${boxTerminuHtml(datum, cas)}
        <p style="${STYL_ODSTAVEC}">V případě zrušení rezervace, klikněte na odkaz a rezervace se zruší.</p>
        <p style="margin:0">${tlacitkoHtml(zrusitUrl, 'Zrušit rezervaci')}</p>` })
  });
  console.log('Email o potvrzeni terminu odeslan na:', rezervace.email);
}

// Obsah e-mailu zákazníkovi při změně stavu objednávky - pro každý stav
// kromě "nova" (ta má svůj vlastní potvrzovací e-mail hned při objednání).
const STAV_OBJEDNAVKY_EMAIL = {
  vyrizuje: {
    predmet: cislo => `Objednávka #${cislo} se zpracovává`,
    nadpis: 'Vaše objednávka se zpracovává',
    text: 'Začali jsme zpracovávat vaši objednávku. Jakmile bude na cestě, dáme vám vědět.'
  },
  zaplacena: {
    predmet: cislo => `Platba k objednávce #${cislo} přijata`,
    nadpis: 'Platbu jsme přijali',
    text: 'Vaši platbu jsme úspěšně přijali. Objednávku teď připravíme k odeslání.'
  },
  odeslana: {
    predmet: cislo => `Objednávka #${cislo} byla odeslána`,
    nadpis: 'Objednávka je na cestě!',
    text: 'Vaše objednávka byla právě odeslána a brzy dorazí.'
  },
  dorucena: {
    predmet: cislo => `Objednávka #${cislo} byla doručena`,
    nadpis: 'Objednávka doručena!',
    text: 'Vaše objednávka byla doručena. Děkujeme za nákup a budeme se těšit zase příště!'
  },
  zrusena: {
    predmet: cislo => `Objednávka #${cislo} byla zrušena`,
    nadpis: 'Objednávka zrušena',
    text: 'Vaše objednávka byla zrušena. Pokud jste za ni již zaplatili, částku vám v nejbližší době vrátíme. V případě dotazů nás neváhejte kontaktovat.'
  }
};

// Informace zákazníkovi o změně stavu objednávky - stejný branding jako
// potvrzení objednávky (viz obalitBrandovanyEmail). Pro stavy mimo
// STAV_OBJEDNAVKY_EMAIL se nic neposílá - volající (routes/objednavky.js)
// tuhle funkci pro ně vůbec nevolá.
async function odeslat_email_zmena_stavu(objednavka, stav) {
  const obsah = STAV_OBJEDNAVKY_EMAIL[stav];
  if (!obsah) return;
  const cisloZobrazit = objednavka.cislo || objednavka.objednavka_id;

  await odeslatEmail({
    to: objednavka.email,
    subject: obsah.predmet(cisloZobrazit),
    html: obalitBrandovanyEmail({
      nadpis: obsah.nadpis,
      obsahHtml: `
        <p style="margin:0 0 4px 0;font-size:15px">Ahoj ${escH(objednavka.jmeno)},</p>
        <p style="margin:0 0 20px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">${obsah.text}</p>
        <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
          <tr><td style="padding:16px 20px;font-size:14px">Objednávka <strong>#${escH(cisloZobrazit)}</strong></td></tr>
        </table>
      `
    })
  });
  console.log('Email o zmene stavu objednavky odeslan:', stav, '#', objednavka.objednavka_id);
}

// Upozornění majitelce, že si někdo udělal (nebo sám zrušil) rezervaci
async function odeslat_upozorneni_rezervace(rezervace, slot, typ = 'nova') {
  const datum = new Date(slot.datum).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'long', year: 'numeric' });
  const cas = `${slot.cas_od.slice(0,5)} – ${slot.cas_do.slice(0,5)}`;
  const jeZruseni = typ === 'zrusena';

  const obsahHtml = `
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
      <tr><td style="padding:16px 20px">
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Termín:</strong> ${datum}, ${cas}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Jméno:</strong> ${escH(rezervace.jmeno)}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Telefon:</strong> ${escH(rezervace.telefon)}</p>
        <p style="margin:0;font-size:14px"><strong>E-mail:</strong> ${escH(rezervace.email)}</p>
        ${rezervace.vek_dite ? `<p style="margin:6px 0 0 0;font-size:14px"><strong>Věk dítěte:</strong> ${escH(rezervace.vek_dite)}</p>` : ''}
        ${rezervace.poznamka ? `<p style="margin:6px 0 0 0;font-size:14px"><strong>Poznámka:</strong> ${escH(rezervace.poznamka)}</p>` : ''}
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Přehled rezervací je v adminu.</p>`;

  await odeslatEmail({
    to: MAJITELKA_EMAIL,
    subject: jeZruseni ? `Rezervace zrušena – ${rezervace.jmeno}` : `Nová rezervace – ${rezervace.jmeno}`,
    html: obalitBrandovanyEmail({ nadpis: jeZruseni ? 'Zákazník zrušil rezervaci' : 'Nová rezervace', obsahHtml })
  });
  console.log('Upozorneni na rezervaci odeslano majitelce, typ:', typ);
}

// Potvrzení přijetí žádosti o vrácení/odstoupení od smlouvy zákazníkovi.
// Zákon (§ 1830 odst. 2 obč. zák.) vyžaduje, aby prodávající přijetí odstoupení
// od smlouvy bez zbytečného odkladu potvrdil v textové podobě.
async function odeslat_potvrzeni_vratky(zadost) {
  // Zákaznické číslo objednávky (RRMMNN); fallback pro staré objednávky bez cisla
  const cisloZobrazit = zadost.cislo || zadost.objednavka_id;
  const polozky_html = zadost.polozky.map(p => `
    <tr>
      <td style="${STYL_TD}">${p.nazev ? escH(p.nazev) : ('produkt #' + p.produkt_id)} - vel. ${escH(p.velikost)}</td>
      <td style="${STYL_TD}">${p.pocet} ks</td>
    </tr>
  `).join('');
  // B3.3: čas přijetí a přesně uložený text prohlášení (vratky_zadosti) - jen pokud jsou k dispozici
  const prijato = formatovatDatumCasObjednavky(zadost.vytvoreno);
  const prohlaseni = typeof zadost.prohlaseni_text === 'string' && zadost.prohlaseni_text.trim() ? zadost.prohlaseni_text : null;

  await odeslatEmail({
    to: zadost.email,
    subject: `Potvrzení přijetí odstoupení od smlouvy – objednávka #${cisloZobrazit}`,
    html: obalitBrandovanyEmail({ nadpis: 'Odstoupení od smlouvy přijato', obsahHtml: `
        <p style="${STYL_ODSTAVEC}">Ahoj${zadost.jmeno ? ' ' + escH(zadost.jmeno) : ''},</p>
        <p style="${STYL_ODSTAVEC}">potvrzujeme, že jsme přijali vaše odstoupení od smlouvy k objednávce <strong>#${escH(cisloZobrazit)}</strong>. Ozveme se vám co nejdřív s dalším postupem.</p>
        ${prijato ? `<p style="${STYL_ODSTAVEC}"><strong>Datum a čas odeslání odstoupení:</strong> ${escH(prijato)}</p>` : ''}
        <h3 style="${STYL_PODNADPIS}">Zboží, kterého se odstoupení týká</h3>
        <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
          <thead><tr><th style="${STYL_TH}">Produkt</th><th style="${STYL_TH}">Počet</th></tr></thead>
          <tbody>${polozky_html}</tbody>
        </table>
        ${zadost.duvod ? `<p style="${STYL_ODSTAVEC}"><strong>Uvedený důvod:</strong> ${escH(zadost.duvod)}</p>` : ''}
        ${prohlaseni ? `<h3 style="${STYL_PODNADPIS}">Text vašeho prohlášení</h3>
        <div style="white-space:pre-line;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px;padding:12px;margin-bottom:16px;font-size:14px">${escH(prohlaseni)}</div>` : ''}
        <p style="margin:0;font-size:14px">Zboží prosím zašlete na adresu prodejny (Holešovská 752, 768 24 Hulín). Odpovídáte pouze za snížení hodnoty zboží, které vzniklo v důsledku nakládání s tímto zbožím jinak, než je nutné k obeznámení se s povahou, vlastnostmi a funkčností zboží.</p>` })
  });
  console.log('Potvrzeni zadosti o vratku odeslano na:', zadost.email);
}

// Upozornění majitelce o nové žádosti o vrácení/odstoupení
async function odeslat_upozorneni_vratky(zadost) {
  // Zákaznické číslo objednávky (RRMMNN); fallback pro staré objednávky bez cisla
  const cisloZobrazit = zadost.cislo || zadost.objednavka_id;
  const polozky_html = zadost.polozky.map(p => `
    <tr>
      <td style="${STYL_TD}">${p.nazev ? escH(p.nazev) : ('produkt #' + p.produkt_id)} - vel. ${escH(p.velikost)}</td>
      <td style="${STYL_TD}">${p.pocet} ks</td>
    </tr>
  `).join('');

  const obsahHtml = `
    <p style="margin:0 0 16px 0;font-size:14px"><strong>Objednávka:</strong> #${escH(cisloZobrazit)}</p>
    <table style="width:100%;border-collapse:collapse;margin-bottom:16px">
      <thead><tr>
        <th style="text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Produkt</th>
        <th style="text-align:right;font-size:11px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};border-bottom:2px solid ${BARVA_RAMECEK};padding:10px 8px">Počet</th>
      </tr></thead>
      <tbody>${polozky_html}</tbody>
    </table>
    ${zadost.duvod ? `<p style="margin:0 0 16px 0;font-size:14px"><strong>Důvod:</strong> ${escH(zadost.duvod)}</p>` : ''}
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
      <tr><td style="padding:16px 20px">
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Zákazník:</strong> ${zadost.jmeno ? escH(zadost.jmeno) : '—'}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>E-mail:</strong> ${escH(zadost.email)}</p>
        <p style="margin:0;font-size:14px"><strong>Telefon:</strong> ${zadost.telefon ? escH(zadost.telefon) : '—'}</p>
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Přehled žádostí o vrácení je v adminu.</p>`;

  await odeslatEmail({
    to: MAJITELKA_EMAIL,
    subject: `↩️ Žádost o vrácení – objednávka #${cisloZobrazit}`,
    html: obalitBrandovanyEmail({ nadpis: 'Nová žádost o vrácení / odstoupení', obsahHtml })
  });
  console.log('Upozorneni na zadost o vratku odeslano majitelce, objednavka #', cisloZobrazit);
}

// Potvrzení přijetí krátkého dotazu z "Poradny velikostí" zákaznici
async function odeslat_potvrzeni_poradna(zadost) {
  await odeslatEmail({
    to: zadost.email,
    subject: 'Přijali jsme váš dotaz na velikost – Dětské krůčky',
    html: obalitBrandovanyEmail({ nadpis: 'Děkujeme za dotaz! 👣', obsahHtml: `
        <p style="${STYL_ODSTAVEC}">Ahoj,</p>
        <p style="${STYL_ODSTAVEC}">přijali jsme váš dotaz z poradny velikostí a brzy se vám ozveme s doporučením.</p>
        <div style="${STYL_BOX}">
          ${zadost.vek_dite ? `<p style="margin:0 0 6px 0;font-size:14px"><strong>Věk dítěte:</strong> ${escH(zadost.vek_dite)}</p>` : ''}
          ${zadost.delka_mm ? `<p style="margin:0 0 6px 0;font-size:14px"><strong>Naměřená délka nožičky:</strong> ${escH(zadost.delka_mm)} mm</p>` : ''}
          ${zadost.sirka_mm ? `<p style="margin:0 0 6px 0;font-size:14px"><strong>Naměřená šířka nožičky:</strong> ${escH(zadost.sirka_mm)} mm</p>` : ''}
          ${zadost.poznamka ? `<p style="margin:0;font-size:14px"><strong>Poznámka:</strong> ${escH(zadost.poznamka)}</p>` : ''}
        </div>` })
  });
  console.log('Potvrzeni dotazu na poradnu odeslano na:', zadost.email);
}

// Upozornění majitelce o novém dotazu z "Poradny velikostí"
async function odeslat_upozorneni_poradna(zadost) {
  const obsahHtml = `
    ${zadost.vek_dite ? `<p style="margin:0 0 8px 0;font-size:14px"><strong>Věk dítěte:</strong> ${escH(zadost.vek_dite)}</p>` : ''}
    ${zadost.delka_mm ? `<p style="margin:0 0 8px 0;font-size:14px"><strong>Naměřená délka nožičky:</strong> ${escH(zadost.delka_mm)} mm</p>` : ''}
    ${zadost.sirka_mm ? `<p style="margin:0 0 8px 0;font-size:14px"><strong>Naměřená šířka nožičky:</strong> ${escH(zadost.sirka_mm)} mm</p>` : ''}
    ${zadost.poznamka ? `<p style="margin:0 0 8px 0;font-size:14px"><strong>Poznámka k nožičce:</strong> ${escH(zadost.poznamka)}</p>` : ''}
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px;margin-top:8px">
      <tr><td style="padding:16px 20px">
        <p style="margin:0 0 6px 0;font-size:14px"><strong>E-mail:</strong> ${zadost.email ? escH(zadost.email) : '—'}</p>
        <p style="margin:0;font-size:14px"><strong>Telefon:</strong> ${zadost.telefon ? escH(zadost.telefon) : '—'}</p>
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Přehled dotazů je v adminu.</p>`;

  await odeslatEmail({
    to: MAJITELKA_EMAIL,
    subject: '👣 Nový dotaz z poradny velikostí',
    html: obalitBrandovanyEmail({ nadpis: 'Nový dotaz na velikost', obsahHtml })
  });
  console.log('Upozorneni na dotaz z poradny odeslano majitelce, #', zadost.id);
}

// Upozornění majitelce o nové žádosti o dárkový poukaz z e-shopu
async function odeslat_upozorneni_zadost_poukaz(zadost) {
  const obsahHtml = `
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
      <tr><td style="padding:16px 20px">
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Hodnota:</strong> ${Number(zadost.hodnota).toLocaleString('cs-CZ')} Kč</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Vzhled:</strong> ${zadost.vzhled === 'vanocni' ? '🎄 Vánoční poukaz' : 'Klasický poukaz'}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>Kupující:</strong> ${escH(zadost.kupujici_jmeno)}</p>
        <p style="margin:0 0 6px 0;font-size:14px"><strong>E-mail:</strong> ${escH(zadost.kupujici_email)}</p>
        ${zadost.kupujici_telefon ? `<p style="margin:0 0 6px 0;font-size:14px"><strong>Telefon:</strong> ${escH(zadost.kupujici_telefon)}</p>` : ''}
        ${zadost.pro_koho ? `<p style="margin:0 0 6px 0;font-size:14px"><strong>Pro koho:</strong> ${escH(zadost.pro_koho)}</p>` : ''}
        ${zadost.vzkaz ? `<p style="margin:0;font-size:14px"><strong>Vzkaz:</strong> ${escH(zadost.vzkaz)}</p>` : ''}
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Zpracování žádosti (potvrzení platby a vydání poukazu) najdeš v adminu v záložce Poukazy.</p>`;

  await odeslatEmail({
    to: MAJITELKA_EMAIL,
    subject: `🎁 Nová žádost o dárkový poukaz – ${zadost.kupujici_jmeno}`,
    html: obalitBrandovanyEmail({ nadpis: 'Nová žádost o dárkový poukaz', obsahHtml })
  });
  console.log('Upozorneni na zadost o poukaz odeslano majitelce, #', zadost.id);
}

// Stejná věta jako v obchodních podmínkách (čl. Dárkové poukazy) a ve formuláři žádosti o poukaz
const VETA_POUKAZ_HOTOVOST = 'Poukaz nelze směnit za hotovost. Tím nejsou dotčena zákonná práva spotřebitele, zejména právo na odstoupení od smlouvy, jsou-li splněny zákonné podmínky.';

// Kód a údaje vydaného dárkového poukazu zákazníkovi - posílá se jen když
// máme kupujici_email (u přímého prodeje na prodejně bez e-mailu se neposílá nic).
// U poukazu koupeného přes e-shop (smlouva na dálku) obsahuje i poučení o odstoupení,
// vzorový formulář a VOP – odeslání tohoto e-mailu je doložené poučení a převzetí
// (darkove_poukazy.kod_odeslan_at, lhůta odstoupení v routes/poukazy.js).
async function odeslat_poukaz_zakaznikovi(poukaz, priloha = null) {
  const platnost = new Date(poukaz.platnost_do).toLocaleDateString('cs-CZ');
  const obsahHtml = `
    <p style="margin:0 0 4px 0;font-size:15px">Ahoj${poukaz.kupujici_jmeno ? ' ' + escH(poukaz.kupujici_jmeno) : ''},</p>
    <p style="margin:0 0 20px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">děkujeme za nákup dárkového poukazu! Tady je jeho kód - uplatnit ho lze na e-shopu i na prodejně.</p>
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
      <tr><td style="padding:24px;text-align:center">
        <div style="font-size:12px;text-transform:uppercase;letter-spacing:0.08em;color:${BARVA_TEXT_TLUMENY};margin-bottom:6px">Kód poukazu</div>
        <div style="font-size:28px;font-weight:700;letter-spacing:0.05em;color:${BARVA_ZNACKA}">${escH(poukaz.kod)}</div>
        <div style="margin-top:12px;font-size:14px">Hodnota: <strong>${Number(poukaz.hodnota).toLocaleString('cs-CZ')} Kč</strong></div>
        <div style="font-size:14px">Platnost do: <strong>${platnost}</strong></div>
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Kód zadejte při placení na e-shopu do pole "Mám dárkový poukaz", nebo ho nahlaste na prodejně.${priloha ? ' V příloze najdete poukaz v PDF k vytištění.' : ''}</p>
    <p style="margin:12px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">${escH(VETA_POUKAZ_HOTOVOST)}</p>
    ${poukaz.zakoupeno_kde === 'eshop' ? pravniCastPotvrzeni() : ''}`;

  await odeslatEmail({
    to: poukaz.kupujici_email,
    subject: 'Váš dárkový poukaz – Dětské krůčky',
    ...(priloha ? { attachments: [priloha] } : {}),
    html: obalitBrandovanyEmail({ nadpis: 'Váš dárkový poukaz', obsahHtml })
  });
  console.log('Email s kodem poukazu odeslan na:', poukaz.kupujici_email);
}

// Variabilní symbol poukazu: '9' + id. Běžné objednávky mají VS ve tvaru YYMMNN
// (routes/objednavky.js), takže VS poukazu s nimi nikdy nekoliduje.
function vsPoukazu(poukaz) { return '9' + String(poukaz.id).padStart(8, '0'); }

// Platební údaje k nezaplacenému poukazu (stav ceka_na_platbu): bankovní převod s QR
// a unikátním VS. Posílá se po odeslání žádosti z e-shopu a jde ho poslat znovu z adminu.
// Poukaz je použitelný až po ručním potvrzení úhrady (POST /api/poukazy/:id/platba).
async function odeslat_platebni_pokyny_poukaz(poukaz) {
  const castka = Number(poukaz.hodnota);
  const vs = vsPoukazu(poukaz);
  const platnost = new Date(poukaz.platnost_do).toLocaleDateString('cs-CZ');
  const radek = (popisek, hodnota) => `<tr><td style="padding:4px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">${popisek}</td><td style="padding:4px 0 4px 16px;font-size:14px;font-weight:700;color:${BARVA_ZNACKA}">${escH(hodnota)}</td></tr>`;
  const obsahHtml = `
    <p style="margin:0 0 4px 0;font-size:15px">Ahoj${poukaz.kupujici_jmeno ? ' ' + escH(poukaz.kupujici_jmeno) : ''},</p>
    <p style="margin:0 0 20px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">děkujeme za objednávku dárkového poukazu. K dokončení prosím uhraďte částku bankovním převodem – ideálně přes QR kód níže:</p>
    <table role="presentation" style="width:100%;background:${BARVA_POZADI_BOX};border:1px solid ${BARVA_RAMECEK};border-radius:8px">
      <tr><td style="padding:18px 20px">
        <table role="presentation" style="width:100%">
          ${radek('Částka k úhradě:', castka.toLocaleString('cs-CZ') + ' Kč')}
          ${radek('Číslo účtu (IBAN):', UCET_IBAN)}
          ${radek('Variabilní symbol:', vs)}
          ${radek('Zpráva pro příjemce:', 'Darkovy poukaz')}
        </table>
        <div style="text-align:center;margin-top:14px">
          <img src="${qrPlatbaUrl(castka, vs, 'Darkovy poukaz Detske krucky')}" width="150" height="150" alt="QR platba" style="border-radius:6px">
        </div>
      </td></tr>
    </table>
    <p style="margin:16px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Po přijetí platby vám e-mailem pošleme dárkový poukaz v PDF k vytištění (platnost do ${platnost}). <strong>Do zaplacení není poukaz aktivní a nejde uplatnit.</strong></p>
    <p style="margin:12px 0 0 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">${escH(VETA_POUKAZ_HOTOVOST)}</p>`;
  await odeslatEmail({
    to: poukaz.kupujici_email,
    subject: 'Platební údaje k dárkovému poukazu – Dětské krůčky',
    html: obalitBrandovanyEmail({ nadpis: 'Platba za dárkový poukaz', obsahHtml })
  });
  console.log('Platebni pokyny k poukazu odeslany na:', poukaz.kupujici_email);
}

// Zkušební e-mail – pro ověření, že server umí odesílat (RESEND_API_KEY + ověřená doména)
// Odkaz pro ověření e-mailu (dokončení registrace / převzetí záznamu z objednávky
// bez účtu). Odkaz obsahuje jen náhodný token - žádný e-mail ani jiné údaje.
async function odeslat_overeni_emailu({ email, jmeno, odkaz, platnostHodin }) {
  const obsahHtml = `
    <p style="margin:0 0 4px 0;font-size:15px">Ahoj${jmeno ? ' ' + escH(jmeno) : ''},</p>
    <p style="margin:0 0 20px 0;font-size:14px;color:${BARVA_TEXT_TLUMENY}">pro dokončení účtu v e-shopu Dětské krůčky prosím potvrďte, že tento e-mail patří vám. Po potvrzení uvidíte v účtu své objednávky a uložené údaje.</p>
    <p style="margin:0 0 24px 0;text-align:center">
      <a href="${escH(odkaz)}" style="display:inline-block;background:${BARVA_ZNACKA};color:#fff;text-decoration:none;font-weight:600;padding:12px 28px;border-radius:8px">Potvrdit e-mail</a>
    </p>
    <p style="margin:0 0 8px 0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Po kliknutí zadáte heslo, které jste zvolili při registraci. Odkaz platí ${platnostHodin} hodin a jde použít jen jednou.</p>
    <p style="margin:0;font-size:13px;color:${BARVA_TEXT_TLUMENY}">Pokud jste si účet nezakládali vy, tento e-mail ignorujte – bez kliknutí na odkaz se nic nezmění.</p>`;
  await odeslatEmail({
    to: email,
    subject: 'Potvrďte svůj e-mail – Dětské krůčky',
    html: obalitBrandovanyEmail({ nadpis: 'Potvrzení e-mailu', obsahHtml })
  });
}

async function odeslat_test(komu) {
  await odeslatEmail({
    to: komu,
    subject: 'Zkušební e-mail z webu Dětské krůčky',
    html: obalitBrandovanyEmail({ nadpis: '✅ Odesílání e-mailů funguje!', obsahHtml: `
        <p style="${STYL_ODSTAVEC}">Toto je zkušební e-mail z administrace Dětských krůčků.</p>
        <p style="margin:0;font-size:14px">Pokud jsi ho dostala, server je správně nastavený a umí odesílat e-maily.</p>` })
  });
}

// Dohled nad EET (lib/eetDohled.js) – technické upozornění pro majitelku, prostý text
async function odeslat_dohled_eet({ prijemci, predmet, text }) {
  return odeslatEmail({ to: prijemci, subject: predmet,
    html: obalitBrandovanyEmail({ nadpis: 'Evidence tržeb (EET)', obsahHtml: `<pre style="white-space:pre-wrap;font-family:inherit">${escH(text)}</pre>` }) });
}

module.exports = { odeslat_dohled_eet, odeslat_fakturu, odeslat_storno,odeslat_potvrzeni, odeslat_upozorneni_objednavky, odeslat_email_zmena_stavu, odeslat_potvrzeni_rezervace, odeslat_potvrzeni_terminu, odeslat_upozorneni_rezervace, odeslat_potvrzeni_vratky, odeslat_upozorneni_vratky, odeslat_potvrzeni_poradna, odeslat_upozorneni_poradna, odeslat_upozorneni_zadost_poukaz, odeslat_poukaz_zakaznikovi, odeslat_platebni_pokyny_poukaz, odeslat_overeni_emailu, odeslat_test, escH };
