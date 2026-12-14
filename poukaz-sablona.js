// Jediná šablona univerzálního dárkového poukazu (PDF) – společná pro tisk v adminu
// i pro přílohu e-mailu ze serveru (lib/poukazPdf.js). Popisky (V hodnotě, Pro,
// Věnováno od, Platnost do) jsou součástí obrázku, doplňují se jen hodnoty.
// Obrázek má poměr 3:2 (1536×1024), stránka PDF je 210 × 140 mm.
(function (koren) {
  const STRANKA = { sirka: 210, vyska: 140 };
  // vše v % rozměrů obrázku; y řádků = účaří textu těsně nad vytištěnou linkou
  const POZICE = {
    castka: { stred: 76.3, y: 36.4, sirka: 35, pismo: 3.4 },
    pro: { x: 58.5, y: 44.0, sirka: 35, pismo: 2.4 },
    od: { x: 58.5, y: 51.3, sirka: 35, pismo: 2.4 },
    platnost: { x: 58.5, y: 58.9, sirka: 35, pismo: 2.4 },
    ean: { stred: 66.3, y: 66.7, sirka: 22, vyska: 11, pismo: 2.0 }
  };
  const mm = (procento, rozmer) => procento / 100 * rozmer;

  // Obrázek z Cloudinary zmenšený na tiskovou velikost a v JPEG (menší příloha, rychlé PDF)
  function urlObrazku(url) {
    return String(url).replace('/image/upload/', '/image/upload/f_jpg,q_85,c_limit,w_1536/');
  }

  // Text na řádek: písmo se zmenší, aby se dlouhé jméno vešlo (nejvýš na polovinu), pak se zkrátí
  function radek(doc, text, p) {
    let t = String(text || '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    const max = mm(p.sirka, STRANKA.sirka);
    const zaklad = mm(p.pismo, STRANKA.sirka) * 72 / 25.4;
    let pt = zaklad;
    doc.setFontSize(pt);
    while (doc.getTextWidth(t) > max && pt > zaklad / 2) { pt -= 0.5; doc.setFontSize(pt); }
    while (doc.getTextWidth(t) > max && t.length > 1) t = t.slice(0, -2) + '…';
    if (p.stred != null) doc.text(t, mm(p.stred, STRANKA.sirka), mm(p.y, STRANKA.vyska), { align: 'center' });
    else doc.text(t, mm(p.x, STRANKA.sirka), mm(p.y, STRANKA.vyska));
  }

  function ean13(doc, JsBarcode, ean) {
    const vysledek = {};
    JsBarcode(vysledek, String(ean), { format: 'EAN13', flat: true });
    const cary = vysledek.encodings[0].data;
    const p = POZICE.ean;
    const sirka = mm(p.sirka, STRANKA.sirka), vyska = mm(p.vyska, STRANKA.vyska);
    const x = mm(p.stred, STRANKA.sirka) - sirka / 2, y = mm(p.y, STRANKA.vyska);
    const pt = mm(p.pismo, STRANKA.sirka) * 72 / 25.4;
    const modul = sirka / cary.length;
    // bílé pole s tichou zónou, ať čtečka kód přečte i na barevném podkladu
    doc.setFillColor(255, 255, 255);
    doc.rect(x - 10 * modul, y - 1, sirka + 20 * modul, vyska + 7, 'F');
    doc.setFillColor(0, 0, 0);
    for (let i = 0; i < cary.length;) {
      if (cary[i] !== '1') { i++; continue; }
      let j = i;
      while (cary[j] === '1') j++;
      doc.rect(x + i * modul, y, (j - i) * modul, vyska, 'F');
      i = j;
    }
    doc.setTextColor(0, 0, 0);
    doc.setFontSize(pt);
    doc.text(String(ean), x + sirka / 2, y + vyska + 4.8, { align: 'center' });
  }

  function pripravitDoc(jsPDF, fonty) {
    const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: [STRANKA.sirka, STRANKA.vyska], compress: true });
    doc.addFileToVFS('DejaVuSans-normal.ttf', fonty.normal);
    doc.addFont('DejaVuSans-normal.ttf', 'DejaVuSans', 'normal');
    doc.addFileToVFS('DejaVuSans-Bold.ttf', fonty.bold);
    doc.addFont('DejaVuSans-Bold.ttf', 'DejaVuSans', 'bold');
    return doc;
  }

  // Jedna strana poukazu - kreslí ji PDF i náhled na obrazovce
  function kreslit(doc, { JsBarcode, obrazek, typ, poukaz, sEanem }) {
    const proKoho = poukaz.poznamka && poukaz.poznamka.startsWith('Pro:') ? poukaz.poznamka.slice(4).trim() : '';
    doc.addImage(obrazek, typ, 0, 0, STRANKA.sirka, STRANKA.vyska, 'podklad', 'FAST');
    doc.setFont('DejaVuSans', 'bold');
    doc.setTextColor(79, 93, 63);
    radek(doc, poukaz.hodnota ? Number(poukaz.hodnota).toLocaleString('cs-CZ') + ' Kč' : '', POZICE.castka);
    doc.setTextColor(61, 43, 31);
    radek(doc, proKoho, POZICE.pro);
    radek(doc, poukaz.venovano_od, POZICE.od);
    radek(doc, poukaz.platnost_do ? new Date(poukaz.platnost_do).toLocaleDateString('cs-CZ') : '', POZICE.platnost);
    doc.setFont('DejaVuSans', 'normal');
    if (sEanem && poukaz.ean) ean13(doc, JsBarcode, poukaz.ean);
  }

  // obrazek: data URL nebo Uint8Array (JPEG/PNG); fonty: base64 DejaVu { normal, bold }
  function vytvoritPoukazPdf({ jsPDF, JsBarcode, fonty, obrazek, poukaz, kopie = 1, sEanem = true }) {
    const doc = pripravitDoc(jsPDF, fonty);
    const typ = typeof obrazek === 'string' ? (obrazek.startsWith('data:image/png') ? 'PNG' : 'JPEG') : (obrazek[0] === 0x89 ? 'PNG' : 'JPEG');
    for (let i = 0; i < Math.max(1, kopie); i++) {
      if (i) doc.addPage([STRANKA.sirka, STRANKA.vyska], 'landscape');
      kreslit(doc, { JsBarcode, obrazek, typ, poukaz, sEanem });
    }
    return doc;
  }

  // Náhled jako SVG v milimetrech stránky PDF. Šířky textů měří tentýž jsPDF, takže se
  // písmo zmenšuje stejně jako v PDF. Písmo 'DejaVuPoukaz' musí stránka nadefinovat.
  function svgPoukazu({ jsPDF, JsBarcode, fonty, obrazekUrl, poukaz, sEanem = true }) {
    const mereni = pripravitDoc(jsPDF, fonty);
    const esc = s => String(s).replace(/[&<>"]/g, z => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[z]);
    let styl = 'normal', pt = 16, barva = 'rgb(0,0,0)', vypln = barva;
    const prvky = [];
    kreslit({
      addImage: () => prvky.push('<image href="' + esc(obrazekUrl) + '" width="' + STRANKA.sirka + '" height="' + STRANKA.vyska + '" preserveAspectRatio="none"/>'),
      setFont: (_, s) => { styl = s; mereni.setFont('DejaVuSans', s); },
      setFontSize: v => { pt = v; mereni.setFontSize(v); },
      getTextWidth: t => mereni.getTextWidth(t),
      setTextColor: (r, g, b) => { barva = 'rgb(' + [r, g, b] + ')'; },
      setFillColor: (r, g, b) => { vypln = 'rgb(' + [r, g, b] + ')'; },
      rect: (x, y, w, h) => prvky.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="' + vypln + '"/>'),
      text: (t, x, y, o) => prvky.push('<text x="' + x + '" y="' + y + '" font-family="DejaVuPoukaz" font-weight="' + styl + '" font-size="' + (pt * 25.4 / 72) + '" fill="' + barva + '" text-anchor="' + (o && o.align === 'center' ? 'middle' : 'start') + '">' + esc(t) + '</text>')
    }, { JsBarcode, obrazek: null, typ: null, poukaz, sEanem });
    return '<svg viewBox="0 0 ' + STRANKA.sirka + ' ' + STRANKA.vyska + '" style="display:block;width:100%;height:auto" role="img" aria-label="Dárkový poukaz">' + prvky.join('') + '</svg>';
  }

  const api = { STRANKA, POZICE, urlObrazku, vytvoritPoukazPdf, svgPoukazu };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else koren.PoukazSablona = api;
})(this);
