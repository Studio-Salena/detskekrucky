const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const { pripravit } = require('../lib/startServeru');
const vyzadovatAdmina = require('../middleware/adminAuth');
const { jeZablokovana: jeZadostZablokovana, zaznamenatZadost } = require('../middleware/poukazyZadostLimiter');
const { odeslat_upozorneni_zadost_poukaz, odeslat_poukaz_zakaznikovi, odeslat_platebni_pokyny_poukaz } = require('./emaily');
const { poukazPoPlatnosti, datumPlatnosti, chybaProdlouzeni, platnostNovehoPoukazu, dnesVPraze } = require('../lib/poukazPlatnost');
const { souladPoukazu } = require('../lib/souladPoukazu');
const { potrebujePdf, vytvoritPdfPoukazu } = require('../lib/poukazPdf');
const { najitPoukaz, normalizovatCisloKarty } = require('../lib/poukazKarty');
const evidence = require('../lib/evidencePlateb');
const eetUdalosti = require('../lib/eetUdalosti');
const eetFronta = require('../lib/eetFronta');
const kredit = require('../lib/kreditVklady');
const vratkyStrop = require('../lib/vratkyStrop');
const eetZamek = require('../lib/eetZamek');

const POVOLENE_HODNOTY = [500, 1000, 1500];
// Na plastovou kartu jde nahrát libovolná částka v celých korunách
const KARTA_MIN = 100, KARTA_MAX = 50000;
// Vzhled tištěného poukazu - volí se při vydání, ať jde i později vytisknout stejně
const POVOLENE_VZHLEDY = ['klasicky', 'vanocni'];
// Druh poukazu: prodej (zaplacený), dar (daný zdarma - nepočítá se do tržeb ani
// při vydání, ani při uplatnění). Druh je vidět i z EAN: 21… prodej, 22… dar
// (starší poukazy mají 20…).
const PREFIX_EAN = { prodej: '21', dar: '22' };
const POVOLENE_DRUHY = Object.keys(PREFIX_EAN);

async function initTabulky() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS darkove_poukazy (
        id SERIAL PRIMARY KEY,
        kod TEXT UNIQUE NOT NULL,
        ean TEXT UNIQUE NOT NULL,
        hodnota NUMERIC NOT NULL,
        zustatek NUMERIC NOT NULL,
        platnost_do DATE NOT NULL,
        stav TEXT NOT NULL DEFAULT 'aktivni',
        zakoupeno_kde TEXT NOT NULL,
        kupujici_jmeno TEXT,
        kupujici_email TEXT,
        poznamka TEXT,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS vydano_prodej_id INTEGER REFERENCES prodejna_prodeje(id) ON DELETE SET NULL;
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS vzhled TEXT NOT NULL DEFAULT 'klasicky';
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS druh TEXT NOT NULL DEFAULT 'prodej';
      -- Stav úhrady poukazu (2026-11-17): zaplaceno / ceka (poukaz z e-shopu čeká na
      -- platbu, stav 'ceka_na_platbu' - nejde použít) / dar / historicky (vydaný před
      -- evidencí plateb - použitelný jako dřív, platba se mu nevymýšlí). Nové poukazy
      -- dostávají hodnotu vždy z kódu, NULL mají jen ty historické.
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS platba_stav TEXT;
      UPDATE darkove_poukazy SET platba_stav = 'historicky' WHERE platba_stav IS NULL;
      CREATE TABLE IF NOT EXISTS poukazy_pouziti (
        id SERIAL PRIMARY KEY,
        poukaz_id INTEGER REFERENCES darkove_poukazy(id) ON DELETE CASCADE,
        castka NUMERIC NOT NULL,
        prodej_id INTEGER,
        objednavka_id INTEGER,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS poukazy_zadosti (
        id SERIAL PRIMARY KEY,
        hodnota NUMERIC NOT NULL,
        kupujici_jmeno TEXT NOT NULL,
        kupujici_email TEXT NOT NULL,
        kupujici_telefon TEXT,
        pro_koho TEXT,
        vzkaz TEXT,
        stav TEXT NOT NULL DEFAULT 'nova',
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      -- vzhled, který si zákazník vybral v e-shopu (2026-10-09); nové žádosti vždy 'klasicky'
      ALTER TABLE poukazy_zadosti ADD COLUMN IF NOT EXISTS vzhled TEXT NOT NULL DEFAULT 'klasicky';
      -- Věnováno od (od koho je dar) – zvlášť od vzkazu; na žádosti, poukazu i do tisku
      ALTER TABLE poukazy_zadosti ADD COLUMN IF NOT EXISTS venovano_od TEXT;
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS venovano_od TEXT;
      -- poslední chyba při vytvoření PDF / odeslání poukazu e-mailem (NULL = v pořádku)
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS odeslani_chyba TEXT;
      -- Trvalá a unikátní vazba žádost → poukaz (jedna žádost = nejvýš jeden poukaz).
      -- Poukaz vzniká neaktivní (ceka_na_platbu) hned při odeslání žádosti z e-shopu.
      ALTER TABLE poukazy_zadosti ADD COLUMN IF NOT EXISTS poukaz_id INTEGER UNIQUE REFERENCES darkove_poukazy(id) ON DELETE SET NULL;
      -- Plastové dárkové karty (2026-11-11): znovupoužitelný nosič poukazu, viz lib/poukazKarty.js
      CREATE TABLE IF NOT EXISTS poukazove_karty (
        id SERIAL PRIMARY KEY,
        cislo TEXT UNIQUE NOT NULL,
        ean TEXT UNIQUE NOT NULL,
        aktualni_poukaz_id INTEGER UNIQUE REFERENCES darkove_poukazy(id) ON DELETE SET NULL,
        zablokovana BOOLEAN NOT NULL DEFAULT false,
        duvod_blokace TEXT,
        poznamka TEXT,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS karta_id INTEGER REFERENCES poukazove_karty(id) ON DELETE SET NULL;
      -- kdy odešel e-mail s kódem poukazu (obsahuje poučení o odstoupení a VOP) = doložené
      -- převzetí a poučení pro lhůtu odstoupení; dosavadní poukazy NULL (nedoloženo)
      ALTER TABLE darkove_poukazy ADD COLUMN IF NOT EXISTS kod_odeslan_at TIMESTAMPTZ;
      -- Starší čísla karet K0001 → DK-RR-00001 (rok založení karty); proběhne jen jednou
      UPDATE poukazove_karty SET cislo = 'DK-' || to_char(vytvoreno AT TIME ZONE 'Europe/Prague', 'YY') || '-' || lpad(substring(cislo from 2), 5, '0')
        WHERE cislo ~ '^K[0-9]+$';
      -- Historie karty: nahrání, uvolnění, blokace, převod (kdo nic nemaže, jen přidává)
      CREATE TABLE IF NOT EXISTS poukazove_karty_udalosti (
        id SERIAL PRIMARY KEY,
        karta_id INTEGER NOT NULL REFERENCES poukazove_karty(id) ON DELETE CASCADE,
        akce TEXT NOT NULL,
        poukaz_id INTEGER,
        poznamka TEXT,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      -- Ruční změny poukazu správcem (2026-11-11: prodloužení platnosti) - kvůli
      -- dohledatelnosti, co a kdy se měnilo
      CREATE TABLE IF NOT EXISTS poukazy_zmeny (
        id SERIAL PRIMARY KEY,
        poukaz_id INTEGER NOT NULL REFERENCES darkove_poukazy(id) ON DELETE CASCADE,
        popis TEXT NOT NULL,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    console.log('Poukazy tabulky OK');
  } catch (e) {
    console.log('Poukazy tabulky chyba:', e.message);
  }
}
pripravit(initTabulky());

function vygenerovatKod() {
  const znaky = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // bez matoucích znaků (0/O, 1/I)
  let c1 = '', c2 = '';
  for (let i = 0; i < 4; i++) c1 += znaky[Math.floor(Math.random() * znaky.length)];
  for (let i = 0; i < 4; i++) c2 += znaky[Math.floor(Math.random() * znaky.length)];
  return `DK-${c1}-${c2}`;
}

// Vygeneruje platný EAN-13 kód (prefix 2x = interní/vlastní použití dle GS1, druhá číslice = druh poukazu)
function vygenerovatEan(druh = 'prodej') {
  let zaklad = PREFIX_EAN[druh];
  for (let i = 0; i < 10; i++) zaklad += Math.floor(Math.random() * 10);
  let soucet = 0;
  for (let i = 0; i < 12; i++) {
    soucet += Number(zaklad[i]) * (i % 2 === 0 ? 1 : 3);
  }
  const kontrolni = (10 - (soucet % 10)) % 10;
  return zaklad + kontrolni;
}

// ═══════════════════════════════
// VEŘEJNÉ – ověření poukazu (volá prodejna i e-shop, bez přihlášení)
// ═══════════════════════════════
router.get('/overit/:kod', async (req, res) => {
  try {
    const nalez = await najitPoukaz(pool, req.params.kod);
    if (nalez.chyba) return res.status(nalez.status).json({ chyba: nalez.chyba });
    const poukaz = nalez.poukaz;
    if (poukaz.stav === 'zruseny') return res.status(400).json({ chyba: 'Tento poukaz byl zrušen.' });
    if (poukaz.stav === 'pouzity' || Number(poukaz.zustatek) <= 0) return res.status(400).json({ chyba: 'Tento poukaz je již plně vyčerpaný.' });
    if (poukazPoPlatnosti(poukaz.platnost_do)) return res.status(400).json({ chyba: 'Platnost poukazu vypršela.' });
    res.json({ id: poukaz.id, kod: poukaz.kod, ean: poukaz.ean, hodnota: Number(poukaz.hodnota), zustatek: Number(poukaz.zustatek), platnost_do: poukaz.platnost_do, karta: nalez.karta ? nalez.karta.cislo : null });
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// Jména tištěná na poukaz (Pro, Věnováno od) - delší by se na obrázku nedala přečíst
const MAX_JMENO = 30;
const moocDlouhe = text => String(text || '').trim().length > MAX_JMENO;

// POST /api/poukazy/zadost – zákazník na e-shopu žádá o koupi poukazu (veřejné)
router.post('/zadost', async (req, res) => {
  // Dočasná blokace nových žádostí při nasazení (env POUKAZY_ZADOSTI_VYPNUTE=true na Renderu).
  // Starý i nový e-shop hlášku zobrazí zákazníkovi.
  if (process.env.POUKAZY_ZADOSTI_VYPNUTE === 'true') {
    return res.status(503).json({ chyba: 'Objednávky poukazů jsou na chvíli pozastavené kvůli aktualizaci webu. Zkuste to prosím později.' });
  }
  // Stránka e-shopu z doby před touto verzí (i ta uložená v prohlížeči) žádost neodešle. Při
  // nasazení to žádosti pozastaví, dokud není nový web venku; hlášku starý e-shop zobrazí.
  if (!req.body || req.body.eshop_verze !== 2) {
    return res.status(409).json({ chyba: 'Objednávku poukazů právě aktualizujeme. Obnovte prosím za několik minut stránku (F5) a odešlete ji znovu.' });
  }
  const zbyvaSekund = jeZadostZablokovana(req.ip);
  if (zbyvaSekund > 0) {
    return res.status(429).json({ chyba: `Příliš mnoho žádostí z tohoto místa. Zkuste to znovu za ${Math.ceil(zbyvaSekund / 60)} min.` });
  }
  const { hodnota, kupujici_jmeno, kupujici_email, kupujici_telefon, pro_koho, venovano_od, vzkaz } = req.body;
  const hodnotaCislo = Number(hodnota);
  if (!POVOLENE_HODNOTY.includes(hodnotaCislo)) {
    return res.status(400).json({ chyba: `Hodnota poukazu musí být jedna z: ${POVOLENE_HODNOTY.join(', ')} Kč.` });
  }
  if (!kupujici_jmeno || !kupujici_email) {
    return res.status(400).json({ chyba: 'Vyplňte prosím jméno a e-mail.' });
  }
  if (moocDlouhe(pro_koho) || moocDlouhe(venovano_od)) {
    return res.status(400).json({ chyba: `Pole „Pro koho“ a „Věnováno od“ mohou mít nejvýš ${MAX_JMENO} znaků.` });
  }
  zaznamenatZadost(req.ip);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // V jedné transakci: neaktivní poukaz (čeká na platbu, nejde použít) + žádost s trvalou
    // vazbou poukaz_id. Idempotence přes klíč pokusu (dvojklik / opakování vrátí tentýž poukaz).
    // Vzhled je u e-shopových poukazů vždy 'klasicky' (jediný univerzální).
    const { vysledek, opakovane } = await evidence.jednou(client, 'poukaz-zadost', req.body.klic,
      { hodnota: hodnotaCislo, email: kupujici_email, pro_koho: pro_koho || null, venovano_od: venovano_od || null }, async () => {
      let kod, ean, pokus = 0;
      while (true) {
        kod = vygenerovatKod(); ean = vygenerovatEan('prodej');
        const ex = await client.query('SELECT id FROM darkove_poukazy WHERE kod = $1 OR ean = $2', [kod, ean]);
        if (ex.rows.length === 0) break;
        if (++pokus > 10) throw new evidence.ChybaEvidence(500, 'Nepodařilo se vygenerovat unikátní kód, zkuste to znovu.');
      }
      const poukaz = (await client.query(
        `INSERT INTO darkove_poukazy (kod, ean, hodnota, zustatek, platnost_do, stav, zakoupeno_kde, kupujici_jmeno, kupujici_email, poznamka, venovano_od, vzhled, druh, platba_stav)
         VALUES ($1,$2,$3,$3,$4,'ceka_na_platbu','eshop',$5,$6,$7,$8,'klasicky','prodej','ceka') RETURNING *`,
        [kod, ean, hodnotaCislo, platnostNovehoPoukazu(), kupujici_jmeno, kupujici_email,
         pro_koho ? `Pro: ${pro_koho}` : null, venovano_od || null])).rows[0];
      const zadost = (await client.query(
        `INSERT INTO poukazy_zadosti (hodnota, kupujici_jmeno, kupujici_email, kupujici_telefon, pro_koho, venovano_od, vzkaz, vzhled, poukaz_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'klasicky',$8) RETURNING *`,
        [hodnotaCislo, kupujici_jmeno, kupujici_email, kupujici_telefon || null, pro_koho || null, venovano_od || null, vzkaz || null, poukaz.id])).rows[0];
      return { zadost, poukaz };
    });
    await client.query('COMMIT');
    res.json(vysledek.zadost);

    // Až po odpovědi (prodleva/chyba e-mailu žádost neblokuje): zákazníkovi platební údaje
    // s QR a unikátním VS, majitelce upozornění. Při opakování stejného klíče nic neposíláme.
    if (!opakovane) {
      odeslat_platebni_pokyny_poukaz(vysledek.poukaz).catch(e => console.error('Platebni pokyny k poukazu se nepodarilo odeslat:', e.message));
      odeslat_upozorneni_zadost_poukaz(vysledek.zadost).catch(e => console.error('Upozorneni majitelce o zadosti o poukaz se nepodarilo odeslat:', e.message));
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════
// ADMIN – vydávání a správa poukazů
// ═══════════════════════════════

// POST /api/poukazy/:id/platebni-pokyny – znovu poslat platební údaje (QR, VS) zákazníkovi,
// BEZ vytvoření dalšího poukazu. Jen pro poukaz, který čeká na platbu.
router.post('/:id/platebni-pokyny', vyzadovatAdmina, async (req, res) => {
  try {
    const poukaz = (await pool.query('SELECT * FROM darkove_poukazy WHERE id = $1', [req.params.id])).rows[0];
    if (!poukaz) return res.status(404).json({ chyba: 'Poukaz nenalezen.' });
    if (poukaz.stav !== 'ceka_na_platbu') return res.status(409).json({ chyba: 'Poukaz na platbu nečeká – platební pokyny se posílají jen u nezaplaceného poukazu.' });
    if (!poukaz.kupujici_email) return res.status(400).json({ chyba: 'Poukaz nemá e-mail kupujícího.' });
    await odeslat_platebni_pokyny_poukaz(poukaz);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// POST /api/poukazy – vydat nový poukaz (přímý prodej na prodejně, nebo po potvrzení žádosti z e-shopu)
// Volitelné pole `platba` (hotovost/karta/qr/prevod) říká, že za poukaz teď skutečně přišly peníze –
// v tom případě vznikne i běžný záznam prodeje (prodejna_prodeje), ať jde vytisknout účtenka a peníze
// se započítají do tržeb. Bez `platba` (např. ruční oprava evidence) se prodej nevytváří jako dřív.
router.post('/', vyzadovatAdmina, async (req, res) => {
  const od = new Date();
  const { hodnota, zakoupeno_kde, kupujici_jmeno, kupujici_email, poznamka, platba } = req.body;
  const vzhled = req.body.vzhled || 'klasicky';
  const druh = req.body.druh || 'prodej';
  const hodnotaCislo = Number(hodnota);
  const kartaEan = req.body.karta_ean ? String(req.body.karta_ean).trim() : null;
  if (kartaEan) {
    if (!Number.isInteger(hodnotaCislo) || hodnotaCislo < KARTA_MIN || hodnotaCislo > KARTA_MAX) {
      return res.status(400).json({ chyba: `Na kartu jde nahrát ${KARTA_MIN}–${KARTA_MAX.toLocaleString('cs-CZ')} Kč v celých korunách.` });
    }
  } else if (!POVOLENE_HODNOTY.includes(hodnotaCislo)) {
    return res.status(400).json({ chyba: `Hodnota poukazu musí být jedna z: ${POVOLENE_HODNOTY.join(', ')} Kč.` });
  }
  if (platba && !['hotovost', 'karta', 'qr', 'prevod'].includes(platba)) {
    return res.status(400).json({ chyba: 'Neplatný způsob platby.' });
  }
  if (!POVOLENE_VZHLEDY.includes(vzhled)) {
    return res.status(400).json({ chyba: 'Neplatný vzhled poukazu.' });
  }
  if (!POVOLENE_DRUHY.includes(druh)) {
    return res.status(400).json({ chyba: 'Neplatný druh poukazu.' });
  }
  if (druh === 'dar' && platba) {
    return res.status(400).json({ chyba: 'Darovaný poukaz se neplatí – nevybírejte platbu.' });
  }
  if (kartaEan && druh !== 'dar' && !platba) {
    return res.status(400).json({ chyba: 'Kartu nabijte až s platbou (bez platby by kredit nebyl doložený).' });
  }
  // E-shopové vydání jen z aktuální administrace: okno z doby před vazbou žádost–poukaz by
  // k žádosti vydalo druhý poukaz a číslo žádosti neposílá. Plastové karty se netýká.
  if (zakoupeno_kde === 'eshop' && !kartaEan && req.body.admin_verze !== 2) {
    return res.status(409).json({ chyba: 'Administrace je zastaralá. Obnovte stránku (Ctrl+F5) a poukaz vydejte znovu.' });
  }
  // Vydání k žádosti z e-shopu: jedna žádost = nejvýš jeden poukaz
  const zadostId = req.body.zadost_id === undefined ? null : Number(req.body.zadost_id);
  if (zadostId !== null && (!Number.isInteger(zadostId) || zadostId <= 0 || kartaEan || zakoupeno_kde !== 'eshop' || druh !== 'prodej')) {
    return res.status(400).json({ chyba: 'Neplatná vazba na žádost o poukaz.' });
  }
  // Vydání ke starší žádosti přebírá její údaje beze změny, i delší
  if (zadostId === null && String(poznamka || '').startsWith('Pro:') && moocDlouhe(String(poznamka).slice(4))) {
    return res.status(400).json({ chyba: `Jméno za „Pro:“ může mít nejvýš ${MAX_JMENO} znaků.` });
  }
  // Prodaný poukaz bez platby (typicky žádost z e-shopu) čeká na platbu a nejde použít
  const cekaNaPlatbu = druh !== 'dar' && !platba;

  const client = await pool.connect();
  try {
    let kod, ean, pokus = 0;
    while (true) {
      kod = vygenerovatKod();
      ean = vygenerovatEan(druh);
      const existuje = await client.query('SELECT id FROM darkove_poukazy WHERE kod = $1 OR ean = $2', [kod, ean]);
      if (existuje.rows.length === 0) break;
      if (++pokus > 10) { client.release(); return res.status(500).json({ chyba: 'Nepodařilo se vygenerovat unikátní kód, zkuste to znovu.' }); }
    }
    const platnostDo = platnostNovehoPoukazu();

    await client.query('BEGIN');
    // Stejný klíč (dvojklik, opakování po výpadku) = jeden poukaz
    const { vysledek, opakovane } = await evidence.jednou(client, 'poukaz-vydani', req.body.klic,
      { hodnota: hodnotaCislo, druh, platba: platba || null, karta: kartaEan, zakoupeno_kde: zakoupeno_kde || null, kupujici_email: kupujici_email || null, ...(zadostId ? { zadost_id: zadostId } : {}), ...(req.body.kontakt ? { kontakt: req.body.kontakt } : {}) }, async () => {

    // Zámek řádku žádosti: souběžné vydání k téže žádosti počká a pak uvidí vazbu
    if (zadostId) {
      const zadost = (await client.query('SELECT hodnota, stav, poukaz_id FROM poukazy_zadosti WHERE id = $1 FOR UPDATE', [zadostId])).rows[0];
      if (!zadost) throw new evidence.ChybaEvidence(404, 'Žádost o poukaz nebyla nalezena.');
      if (zadost.poukaz_id || zadost.stav !== 'nova') throw new evidence.ChybaEvidence(409, 'Tato žádost už je vyřízená nebo má svůj poukaz. Obnovte stránku.');
      if (Number(zadost.hodnota) !== hodnotaCislo) throw new evidence.ChybaEvidence(409, 'Částka se liší od žádosti o poukaz.');
    }

    // Plastová karta: musí existovat, být prázdná a nezablokovaná. Zámek řádku
    // karty brání tomu, aby se na ni souběžně nahrály dva poukazy.
    let karta = null;
    if (kartaEan) {
      karta = (await client.query('SELECT * FROM poukazove_karty WHERE ean = $1 OR UPPER(cislo) = $2 FOR UPDATE', [kartaEan, normalizovatCisloKarty(kartaEan)])).rows[0];
      const chybaKarty = !karta ? 'Karta nebyla nalezena – nejdřív ji přidejte mezi karty.'
        : karta.zablokovana ? `Karta ${karta.cislo} je zablokovaná.`
        : karta.aktualni_poukaz_id ? `Na kartě ${karta.cislo} už poukaz je. Vyčerpanou kartu nejdřív uvolněte.`
        : null;
      if (chybaKarty) throw new evidence.ChybaEvidence(400, chybaKarty);
    }

    let poukaz = (await client.query(
      `INSERT INTO darkove_poukazy (kod, ean, hodnota, zustatek, platnost_do, stav, zakoupeno_kde, kupujici_jmeno, kupujici_email, poznamka, vzhled, druh, platba_stav)
       VALUES ($1,$2,$3,$3,$4,$11,$5,$6,$7,$8,$9,$10,$12) RETURNING *`,
      [kod, ean, hodnotaCislo, platnostDo, zakoupeno_kde || 'prodejna', kupujici_jmeno || null, kupujici_email || null, poznamka || null, vzhled, druh,
       cekaNaPlatbu ? 'ceka_na_platbu' : 'aktivni', druh === 'dar' ? 'dar' : (platba ? 'zaplaceno' : 'ceka')]
    )).rows[0];

    if (karta) {
      poukaz = (await client.query('UPDATE darkove_poukazy SET karta_id=$1 WHERE id=$2 RETURNING *', [karta.id, poukaz.id])).rows[0];
      await client.query('UPDATE poukazove_karty SET aktualni_poukaz_id=$1 WHERE id=$2', [poukaz.id, karta.id]);
      await client.query("INSERT INTO poukazove_karty_udalosti (karta_id, akce, poukaz_id, poznamka) VALUES ($1,'nahrani',$2,$3)",
        [karta.id, poukaz.id, `${hodnotaCislo} Kč${druh === 'dar' ? ' (dar)' : ''}`]);
    }

    if (zadostId) await client.query("UPDATE poukazy_zadosti SET poukaz_id = $1, stav = 'vyrizena' WHERE id = $2", [poukaz.id, zadostId]);

    let prodej = null;
    if (platba) {
      const nazev = karta ? `Dárková karta ${karta.cislo} – ${hodnotaCislo} Kč` : `Dárkový poukaz ${hodnotaCislo} Kč`;
      // platnost a karta i v položce účtenky - vytiskne se a zůstane při dotisku
      const polozky = [{ nazev, typ: 'poukaz', pocet: 1, cena: hodnotaCislo, poukaz_kod: kod,
        platnost_do: datumPlatnosti(poukaz.platnost_do), ...(karta ? { karta: karta.cislo } : {}) }];
      prodej = (await client.query(
        `INSERT INTO prodejna_prodeje (zakaznik, platba, poznamka, polozky, celkem, mezisoucet, sleva)
         VALUES ($1,$2,$3,$4,$5,$5,0) RETURNING *`,
        [kupujici_jmeno || null, platba, karta ? `Nahrání dárkové karty ${karta.cislo} (poukaz ${kod})` : `Prodej dárkového poukazu ${kod}`, JSON.stringify(polozky), hodnotaCislo]
      )).rows[0];
      poukaz = (await client.query(
        'UPDATE darkove_poukazy SET vydano_prodej_id=$1 WHERE id=$2 RETURNING *',
        [prodej.id, poukaz.id]
      )).rows[0];
    }

    // Evidence: peníze za poukaz (s částí určenou k čerpání) a kredit s původem
    let platbaZaPoukaz = null;
    if (prodej) {
      const { kontaktni, kontakt_zdroj } = evidence.urcitKontakt({ zpusob: platba, kontakt: req.body.kontakt, odvozeno: platba !== 'prevod' });
      platbaZaPoukaz = await evidence.zapsatPlatbu(client, { klic: `poukaz:${poukaz.id}:prijem`, typ: 'prijem', castka: hodnotaCislo, zpusob: platba,
        okolnosti: kontaktni ? 'prodejna' : 'eshop', kontaktni, kontakt_zdroj, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id,
        urceno_k_cerpani: hodnotaCislo });
    }
    // Kredit (vklad) vzniká jen u zaplaceného nebo darovaného poukazu; čekající ho dostane až s platbou
    if (!cekaNaPlatbu) {
      await kredit.nabit(client, { poukaz, castka: hodnotaCislo, puvod: evidence.puvodPoukazu(poukaz), platba: platbaZaPoukaz, klic: `poukaz:${poukaz.id}:nabiti` });
    }
    // EET: prodej poukazu / nabití karty u pultu = tržba s částkou určenou k čerpání
    if (prodej) await eetUdalosti.zaznamenat(client, { zdroj_typ: 'prodej', zdroj_id: prodej.id, klic: 'poukaz' });

    return { ...poukaz, prodej, karta: karta ? { id: karta.id, cislo: karta.cislo, ean: karta.ean } : null };
    });

    await client.query('COMMIT');
    // prodej poukazu je uložený; hned první odeslání do EET (výsledek odděleně)
    const eet = vysledek.prodej ? await eetFronta.stavPoUlozeni(pool, [['prodej', vysledek.prodej.id]], { od }) : null;
    res.json({ ...vysledek, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
    const poukaz = vysledek;

    // Kód pošleme zákazníkovi jen když máme e-mail (přímý prodej na prodejně
    // bez e-mailu ho prostě nedostane e-mailem - to je v pořádku, dostane ho
    // fyzicky/ústně). Až po odpovědi, ať prodleva/chyba neblokuje vydání.
    if (!opakovane && poukaz.kupujici_email && poukaz.stav !== 'ceka_na_platbu') {
      poslatKodZakaznikovi(poukaz);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// GET /api/poukazy – seznam všech vydaných poukazů
router.get('/', vyzadovatAdmina, async (req, res) => {
  try {
    const result = await pool.query(`SELECT dp.*, k.cislo AS karta_cislo FROM darkove_poukazy dp
      LEFT JOIN poukazove_karty k ON k.id = dp.karta_id ORDER BY dp.vytvoreno DESC`);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// POST /api/poukazy/pouzit – uplatnit poukaz na prodejně (odečíst zůstatek)
router.post('/pouzit', vyzadovatAdmina, async (req, res) => {
  const { kod, castka, prodej_id } = req.body;
  if (!kod || !castka || castka <= 0) return res.status(400).json({ chyba: 'Chybí kód nebo částka.' });

  // Samostatné čerpání (starší okno pokladny) nemá vazbu na účtenku – se zapnutým EET by
  // vznikla tržba bez dokladu. Současná pokladna čerpá poukaz v rámci prodeje (/api/prodejna).
  if (eetUdalosti.aktualniKonfigurace()) return res.status(409).json({ chyba: 'Poukaz se uplatňuje přímo v pokladně. Obnovte stránku administrace (Ctrl+F5).' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const nalez = await najitPoukaz(client, kod, { zamknout: true });
    if (nalez.chyba) { await client.query('ROLLBACK'); return res.status(nalez.status).json({ chyba: nalez.chyba }); }
    const poukaz = { ...nalez.poukaz }; // kopie před odečtem zůstatku
    if (poukaz.stav !== 'aktivni') { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Poukaz už není aktivní.' }); }
    // Server platnost ověřuje sám - nespoléhá na to, že admin předtím volal /overit
    if (poukazPoPlatnosti(poukaz.platnost_do)) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Platnost poukazu vypršela.' }); }
    if (Number(poukaz.zustatek) < castka) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: `Na poukazu zbývá jen ${poukaz.zustatek} Kč.` }); }

    const novyZustatek = Number(poukaz.zustatek) - Number(castka);
    const novyStav = novyZustatek <= 0 ? 'pouzity' : 'aktivni';
    await client.query('UPDATE darkove_poukazy SET zustatek=$1, stav=$2 WHERE id=$3', [novyZustatek, novyStav, poukaz.id]);
    const pouziti = (await client.query('INSERT INTO poukazy_pouziti (poukaz_id, castka, prodej_id) VALUES ($1,$2,$3) RETURNING id', [poukaz.id, castka, prodej_id || null])).rows[0];
    await kredit.cerpat(client, { poukaz, castka, klic: `pouziti:${pouziti.id}:cerpani`, zdroj_typ: 'prodej', zdroj_id: prodej_id || null, kontaktni: true });

    await client.query('COMMIT');
    res.json({ ok: true, zustatek: novyZustatek, karta: nalez.karta ? nalez.karta.cislo : null });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// POST /api/poukazy/:id/platba { klic, zpusob, castka? } nebo { klic, platba_id } – úhrada
// poukazu, který čeká na platbu (žádost z e-shopu, „zaplatí později“). Zapíše se
// platba (nebo přiřadí už zapsaná volná platba - bez dvojího příjmu), poukaz se
// aktivuje a vznikne zaplacený vklad kreditu. Částečná úhrada poukazu není podporovaná.
router.post('/:id/platba', vyzadovatAdmina, async (req, res) => {
  const b = req.body || {};
  const od = new Date();
  if (!b.klic) return res.status(400).json({ chyba: 'Chybí identifikátor operace – obnovte stránku administrace.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const data = { id: req.params.id, zpusob: b.zpusob || null, castka: b.castka != null ? Number(b.castka) : null, platba_id: b.platba_id ? Number(b.platba_id) : null,
      ...(b.kontakt ? { kontakt: b.kontakt } : {}) };
    const { vysledek, opakovane } = await evidence.jednou(client, 'poukaz-platba', b.klic, data, async () => {
      const poukaz = (await client.query('SELECT * FROM darkove_poukazy WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!poukaz) throw new evidence.ChybaEvidence(404, 'Poukaz nenalezen.');
      if (poukaz.stav !== 'ceka_na_platbu') throw new evidence.ChybaEvidence(409, 'Poukaz na platbu nečeká (už je zaplacený, darovaný nebo zrušený).');
      const hodnota = Number(poukaz.hodnota);
      if (data.castka != null && data.castka !== hodnota) {
        throw new evidence.ChybaEvidence(400, `Částečná úhrada poukazu není podporovaná – zapište celou hodnotu ${hodnota} Kč.`);
      }
      // Poukaz z žádosti z e-shopu = prodej s účtenkou (přímá platba i přiřazená volná platba):
      // peníze se počítají do tržeb jednou tady a při čerpání už ne (vydano_prodej_id).
      const zZadosti = (await client.query('SELECT id FROM poukazy_zadosti WHERE poukaz_id = $1', [poukaz.id])).rows.length > 0;
      let platba, prodej = null;
      // účtenka nese datum přijetí peněz (u volné platby den, kdy přišla)
      const vystavitUctenku = async (zpusob, datum) => {
        const polozky = [{ nazev: `Dárkový poukaz ${hodnota} Kč`, typ: 'poukaz', pocet: 1, cena: hodnota, poukaz_kod: poukaz.kod, platnost_do: datumPlatnosti(platnostNovehoPoukazu()) }];
        return (await client.query(
          `INSERT INTO prodejna_prodeje (zakaznik, platba, poznamka, polozky, celkem, mezisoucet, sleva, datum)
           VALUES ($1,$2,$3,$4,$5,$5,0,COALESCE($6::timestamptz, NOW())) RETURNING *`,
          [poukaz.kupujici_jmeno || null, zpusob, `Prodej dárkového poukazu ${poukaz.kod}`, JSON.stringify(polozky), hodnota, datum])).rows[0];
      };
      if (data.platba_id) {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['volna-platba:' + data.platba_id]);
        const { platba: volna, volno } = await evidence.volnaCastPlatby(client, data.platba_id);
        if (!volna || volna.zdroj_typ !== 'volna' || volna.typ !== 'prijem') throw new evidence.ChybaEvidence(400, 'Přiřadit jde jen volnou platbu (bez dokladu).');
        if (volno < hodnota) throw new evidence.ChybaEvidence(400, `Z platby zbývá k přiřazení jen ${volno} Kč – poukaz za ${hodnota} Kč jí uhradit nejde (částečná úhrada není podporovaná).`);
        await evidence.overitUcelVolnePlatby(client, volna, 'poukaz');
        // Dočasně: účtenka by nesla datum přijetí a zpětně změnila uzávěrku (docs/poukazy-eshop-uzaverky.md)
        if (zZadosti && dnesVPraze(new Date(volna.prijato_at)) < dnesVPraze()) {
          throw new evidence.ChybaEvidence(409, 'Platbu přijatou v dřívější den zatím nejde k poukazu z e-shopu přiřadit – změnila by už uzavřený den. Poukaz zůstává nezaplacený, platbu nezapisujte znovu.');
        }
        await client.query('INSERT INTO platby_prirazeni (klic, platba_id, poukaz_id, castka) VALUES ($1,$2,$3,$4)', ['prirazeni-poukaz:' + b.klic, volna.id, poukaz.id, hodnota]);
        platba = volna;
        // jen účtenka – platba už v evidenci je (a u pultu i v EET), nová nevzniká
        if (zZadosti) prodej = await vystavitUctenku(volna.zpusob, volna.prijato_at);
      } else {
        // karta_online = kartou na dálku (e-shop, platební odkaz) – platba bez osobního kontaktu, EET ji neeviduje
        if (!['hotovost', 'karta', 'qr', 'prevod', 'karta_online'].includes(data.zpusob)) throw new evidence.ChybaEvidence(400, 'Vyberte způsob platby.');
        const zpusob = data.zpusob === 'karta_online' ? 'karta' : data.zpusob;
        const { kontaktni, kontakt_zdroj } = evidence.urcitKontakt({ zpusob, kontakt: data.kontakt, odvozeno: !(data.zpusob === 'prevod' || data.zpusob === 'karta_online') });
        const naDalku = !kontaktni;
        if (zZadosti) prodej = await vystavitUctenku(zpusob, null);
        platba = await evidence.zapsatPlatbu(client, { klic: `poukaz:${poukaz.id}:platba`, typ: 'prijem', castka: hodnota, zpusob,
          okolnosti: naDalku ? 'eshop' : 'prodejna', kontaktni: !naDalku, kontakt_zdroj, urceno_k_cerpani: hodnota,
          ...(prodej ? { prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id } : { zdroj_typ: 'poukaz', zdroj_id: poukaz.id }) });
      }
      // platnost běží od úhrady (stejně jako u poukazu prodaného na prodejně)
      const aktivni = (await client.query(
        "UPDATE darkove_poukazy SET stav = 'aktivni', platba_stav = 'zaplaceno', platnost_do = $2, vydano_prodej_id = COALESCE($3, vydano_prodej_id) WHERE id = $1 RETURNING *",
        [poukaz.id, platnostNovehoPoukazu(), prodej ? prodej.id : null])).rows[0];
      await kredit.nabit(client, { poukaz: aktivni, castka: hodnota, puvod: 'zaplaceny', platba, klic: `poukaz:${poukaz.id}:nabiti` });
      // žádost z e-shopu je úhradou vyřízená (stejná transakce, ať nezůstane viset jako nová)
      await client.query("UPDATE poukazy_zadosti SET stav = 'vyrizena' WHERE poukaz_id = $1", [poukaz.id]);
      // EET: úhrada u pultu = tržba (určeno k čerpání); přiřazená volná platba novou tržbu netvoří
      await eetUdalosti.zaznamenat(client, prodej && !data.platba_id ? { zdroj_typ: 'prodej', zdroj_id: prodej.id, klic: 'poukaz' } : { zdroj_typ: 'poukaz', zdroj_id: poukaz.id, klic: 'platba' });
      return aktivni;
    });
    await client.query('COMMIT');
    const eet = await eetFronta.stavPoUlozeni(pool, [['poukaz', vysledek.id], ...(vysledek.vydano_prodej_id ? [['prodej', vysledek.vydano_prodej_id]] : []), ...(b.platba_id ? [['volna', Number(b.platba_id)]] : [])], { od });
    res.json({ ...vysledek, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
    if (!opakovane && vysledek.kupujici_email) {
      poslatKodZakaznikovi(vysledek);
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// E-mail s kódem a PDF poukazu; po úspěšném odeslání se zapíše čas (doložené doručení a
// poučení pro lhůtu odstoupení). Nic neplatí ani neaktivuje, jde ho opakovat.
// jenKompletni = bez PDF se neposílá nic (ruční opakované odeslání z adminu).
async function odeslatPoukaz(poukaz, { jenKompletni = false } = {}) {
  const zapsatChybu = text => pool.query('UPDATE darkove_poukazy SET odeslani_chyba = $2 WHERE id = $1', [poukaz.id, text && String(text).slice(0, 300)])
    .catch(e => console.error('Chybu odeslani poukazu se nepodarilo zapsat:', e.message));
  let priloha = null, chybaPdf = null;
  if (potrebujePdf(poukaz)) {
    try {
      priloha = { filename: `darkovy-poukaz-${poukaz.kod}.pdf`, content: (await vytvoritPdfPoukazu(pool, poukaz)).toString('base64') };
    } catch (e) {
      chybaPdf = 'PDF se nepodařilo vytvořit: ' + e.message;
      console.error(chybaPdf);
      if (jenKompletni) { await zapsatChybu(chybaPdf); throw new Error(chybaPdf); }
    }
  }
  try {
    await odeslat_poukaz_zakaznikovi(poukaz, priloha);
  } catch (e) {
    await zapsatChybu('E-mail se nepodařilo odeslat: ' + e.message);
    throw e;
  }
  await pool.query('UPDATE darkove_poukazy SET kod_odeslan_at = NOW() WHERE id = $1 AND kod_odeslan_at IS NULL', [poukaz.id]);
  await zapsatChybu(chybaPdf);
}
// Po vydání / úhradě: chyba odeslání operaci neblokuje
function poslatKodZakaznikovi(poukaz) {
  return odeslatPoukaz(poukaz).catch(e => console.error('Email s kodem poukazu se nepodarilo odeslat:', e.message));
}

// POST /api/poukazy/:id/poslat – znovu poslat kompletní poukaz (kód + PDF). Žádná platba ani aktivace.
router.post('/:id/poslat', vyzadovatAdmina, async (req, res) => {
  try {
    const poukaz = (await pool.query('SELECT * FROM darkove_poukazy WHERE id = $1', [req.params.id])).rows[0];
    if (!poukaz) return res.status(404).json({ chyba: 'Poukaz nenalezen.' });
    if (poukaz.stav !== 'aktivni') return res.status(409).json({ chyba: 'Poslat jde jen aktivní poukaz.' });
    if (!poukaz.kupujici_email) return res.status(400).json({ chyba: 'Poukaz nemá e-mail kupujícího.' });
    await odeslatPoukaz(poukaz, { jenKompletni: true });
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ chyba: err.message });
  }
});

// ═══ Vrácení peněz za poukaz – JEN odstoupení od smlouvy uzavřené na dálku (e-shop) ═══
// Poukaz nelze směnit za hotovost (VOP). Tím nejsou dotčena zákonná práva spotřebitele:
// od smlouvy uzavřené distančním způsobem může odstoupit (§ 1829 obč. zák.). Podklady
// a nedoložené závěry: docs/vraceni-poukazu-pravni.md.
//
// LHŮTA (§ 1829): 14 dnů. U koupě zboží od převzetí (odst. 2), jinak od uzavření smlouvy
// (odst. 1). Zda je hodnotový poukaz „zboží“, zákon výslovně neřeší – proto se lhůta
// počítá od POZDĚJŠÍHO z obou okamžiků (nikdy ji nezkrátí): uzavření smlouvy = vydání
// poukazu na žádost z e-shopu (darkove_poukazy.vytvoreno), převzetí = doručení kódu
// e-mailem (kod_odeslan_at) nebo den převzetí zadaný správcem (prevzato_dne, např.
// vytištěný poukaz nebo karta). Datum zaplacení se za převzetí NEPOVAŽUJE.
// POUČENÍ (§ 1829 odst. 4): za doložené se bere jen e-mail s kódem, který od této
// verze obsahuje poučení o odstoupení a VOP (kod_odeslan_at). Bez něj se lhůta
// prodlužuje o jeden rok.
// VRACÍ SE skutečně přijatá částka (§ 1832 odst. 1 – „všechny peněžní prostředky, které
// od něho na základě smlouvy přijal“), ne nominální hodnota poukazu. Poukaz se zruší.
//
// Před výplatou se v jedné transakci zamkne poukaz, jeho vklady kreditu a původní
// platba a ověří se soulad (lib/souladPoukazu.js). Při nesouladu se výplata odmítne
// (nic se neopravuje, nepoužije se „nižší z obou zůstatků“) a problém ukáže Kontrola plateb.

const LHUTA_ODSTOUPENI_DNI = 14;

// Platba, kterou byl poukaz zaplacen: účtenka prodeje poukazu, přímá platba, nebo přiřazená volná platba
async function platbaZaPoukaz(client, poukaz) {
  const nestorno = "AND NOT EXISTS (SELECT 1 FROM platby s WHERE s.opravuje_id = p.id)";
  if (poukaz.vydano_prodej_id) {
    const pl = (await client.query(`SELECT p.* FROM platby p WHERE p.zdroj_typ = 'prodej' AND p.zdroj_id = $1 AND p.typ = 'prijem' ${nestorno} ORDER BY p.id LIMIT 1`, [poukaz.vydano_prodej_id])).rows[0];
    if (pl) return { platba: pl, zaplaceno: Number(pl.castka), prodejId: poukaz.vydano_prodej_id };
  }
  const prima = (await client.query(`SELECT p.* FROM platby p WHERE p.zdroj_typ = 'poukaz' AND p.zdroj_id = $1 AND p.typ = 'prijem' ${nestorno} ORDER BY p.id LIMIT 1`, [poukaz.id])).rows[0];
  if (prima) return { platba: prima, zaplaceno: Number(prima.castka), prodejId: null };
  const pr = (await client.query(`SELECT pr.castka AS prirazeno, p.* FROM platby_prirazeni pr JOIN platby p ON p.id = pr.platba_id
    WHERE pr.poukaz_id = $1 AND NOT EXISTS (SELECT 1 FROM platby_prirazeni_storna st WHERE st.prirazeni_id = pr.id) LIMIT 1`, [poukaz.id])).rows[0];
  if (pr) return { platba: pr, zaplaceno: Number(pr.prirazeno), prodejId: poukaz.vydano_prodej_id || null };
  return null;
}
async function vracenoZaPoukaz(client, poukaz, info) {
  const prime = (await client.query(`SELECT COALESCE(SUM(CASE typ WHEN 'vraceni' THEN castka ELSE -castka END), 0) AS s FROM platby
    WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1 AND typ IN ('vraceni', 'storno_vraceni')`, [poukaz.id])).rows[0].s;
  let vratkami = 0;
  if (info && info.prodejId) {
    vratkami = (await client.query(`SELECT COALESCE(SUM(CASE p.typ WHEN 'vraceni' THEN p.castka ELSE -p.castka END), 0) AS s FROM platby p JOIN vratky v ON v.id = p.zdroj_id
      WHERE p.zdroj_typ = 'vratka' AND p.typ IN ('vraceni', 'storno_vraceni') AND v.prodej_id = $1`, [info.prodejId])).rows[0].s;
  }
  return evidence.kc(Number(prime) + Number(vratkami));
}
const pridatDny = (den, n) => { const d = new Date(den + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const pridatRok = den => { const [r, m, d] = den.split('-').map(Number); const x = new Date(Date.UTC(r + 1, m - 1, d, 12)); if (x.getUTCMonth() !== m - 1) x.setUTCDate(0); return x.toISOString().slice(0, 10); };
const JE_DEN = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(new Date(s + 'T12:00:00Z').getTime());

// Lhůta pro odstoupení (viz hlavička). prevzatoDne = den převzetí zadaný správcem (nepovinný).
function lhutaOdstoupeni(poukaz, prevzatoDne) {
  const uzavreni = dnesVPraze(new Date(poukaz.vytvoreno));
  const doruceni = poukaz.kod_odeslan_at ? dnesVPraze(new Date(poukaz.kod_odeslan_at)) : null;
  const kandidati = [doruceni, JE_DEN(prevzatoDne) ? prevzatoDne : null].filter(Boolean);
  if (!kandidati.length) return { uzavreni, doruceni: null, pocatek: null, lhuta_do: null, pouceni_dolozeno: false, chybi_prevzeti: true };
  const prevzeti = kandidati.sort().at(-1);
  const pocatek = prevzeti > uzavreni ? prevzeti : uzavreni;
  const zakladni = pridatDny(pocatek, LHUTA_ODSTOUPENI_DNI);
  const pouceni = !!poukaz.kod_odeslan_at;
  // § 1829 odst. 4: bez poučení o jeden rok déle (od uplynutí základní lhůty)
  return { uzavreni, doruceni, pocatek, lhuta_do: pouceni ? zakladni : pridatRok(zakladni), pouceni_dolozeno: pouceni, chybi_prevzeti: false };
}

// Náhled: jde poukaz vrátit (odstoupení z e-shopu) a za kolik. zamknout = v transakci POST
// (řádek poukazu už zamčený) uzamkne i vklady kreditu a původní platbu.
async function nahledVraceni(client, poukaz, { zamknout = false, prevzatoDne = null } = {}) {
  const ne = duvod => ({ lze: 0, duvod });
  if (poukaz.stav === 'ceka_na_platbu') return ne('Poukaz ještě není zaplacený.');
  if (poukaz.stav === 'zruseny') return ne('Poukaz je zrušený.');
  if (poukaz.druh === 'dar') return ne('Darovaný poukaz – v evidenci k němu není přijatá platba. Automatické zpracování v systému není dostupné. Pokud zákazník uplatňuje zákonné právo (například odstoupení od smlouvy), posuďte případ individuálně – systém o jeho nároku nerozhoduje.');
  if (poukaz.zakoupeno_kde !== 'eshop') {
    return ne('Poukaz je zapsaný jako koupený na prodejně. Automaticky jde vrátit peníze jen u poukazu zapsaného jako koupený přes e-shop. Pokud byl poukaz ve skutečnosti sjednaný na dálku (e-mailem, telefonem), může mít zákazník právo na odstoupení od smlouvy – posuďte případ individuálně; systém o jeho nároku nerozhoduje.');
  }
  const info = await platbaZaPoukaz(client, poukaz);
  if (!info) return ne('Za poukaz není v evidenci zapsaná platba (historický poukaz). Automatické zpracování v systému není dostupné. Pokud zákazník uplatňuje zákonné právo (například odstoupení od smlouvy), posuďte případ individuálně – systém o jeho nároku nerozhoduje.');
  const vraceno = await vracenoZaPoukaz(client, poukaz, info);
  const soulad = await souladPoukazu(client, poukaz, { platba: info.platba, zaplaceno: info.zaplaceno, vraceno, zamknout });
  const zaklad = { zaplaceno: info.zaplaceno, vraceno, hodnota: evidence.kc(poukaz.hodnota), info };
  if (!soulad.ok) {
    const texty = soulad.problemy.map(p => p.text);
    return { ...zaklad, lze: 0, nesoulad: texty,
      duvod: 'Záznamy poukazu spolu nesedí – vrácení peněz je zablokované, dokud se nesoulad nevyřeší (Účetnictví → 🔎 Kontrola plateb): ' + texty.join('; ') + '.' };
  }
  const cerpano = evidence.kc((await client.query(`SELECT COALESCE(SUM(CASE typ WHEN 'cerpani' THEN castka ELSE -castka END), 0) AS s
    FROM kredit_pohyby WHERE poukaz_id = $1 AND typ IN ('cerpani', 'storno_cerpani')`, [poukaz.id])).rows[0].s);
  const pouzito = evidence.kc((await client.query('SELECT COALESCE(SUM(castka), 0) AS s FROM poukazy_pouziti WHERE poukaz_id = $1', [poukaz.id])).rows[0].s);
  if (cerpano !== 0 || pouzito !== 0 || evidence.kc(poukaz.zustatek) !== zaklad.hodnota) {
    return { ...zaklad, lze: 0, duvod: 'Poukaz už byl (i částečně) použitý. Automatické zpracování v systému není dostupné. Pokud zákazník uplatňuje zákonné právo (například odstoupení od smlouvy), posuďte případ individuálně – systém o jeho nároku nerozhoduje.' };
  }
  if (vraceno !== 0) return { ...zaklad, lze: 0, duvod: 'Za poukaz už byly peníze vráceny.' };
  // vrací se skutečně přijatá částka (při slevě méně než nominální hodnota)
  const lze = evidence.kc(info.zaplaceno);
  if (!(lze > 0)) return { ...zaklad, lze: 0, duvod: 'Za poukaz nebyly v evidenci přijaty žádné peníze. Automatické zpracování v systému není dostupné. Pokud zákazník uplatňuje zákonné právo (například odstoupení od smlouvy), posuďte případ individuálně – systém o jeho nároku nerozhoduje.' };
  return { ...zaklad, lze, ...lhutaOdstoupeni(poukaz, prevzatoDne), duvod: null };
}

// GET /api/poukazy/:id/vraceni – jde vrátit (odstoupení z e-shopu), kolik a do kdy
router.get('/:id/vraceni', vyzadovatAdmina, async (req, res) => {
  try {
    const poukaz = (await pool.query('SELECT * FROM darkove_poukazy WHERE id = $1', [req.params.id])).rows[0];
    if (!poukaz) return res.status(404).json({ chyba: 'Poukaz nenalezen.' });
    const { info, ...n } = await nahledVraceni(pool, poukaz, { prevzatoDne: req.query.prevzato_dne || null });
    res.json({ ...n, zpusob_puvodni: info ? info.platba.zpusob : null, zustatek: Number(poukaz.zustatek) });
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// POST /api/poukazy/:id/vraceni { klic, zpusob, odstoupeno_dne: 'RRRR-MM-DD', prevzato_dne?, castka? } –
// odstoupení od nákupu poukazu v e-shopu: vrácení skutečně zaplacené částky a zrušení poukazu
router.post('/:id/vraceni', vyzadovatAdmina, async (req, res) => {
  const b = req.body || {};
  if (!b.klic) return res.status(400).json({ chyba: 'Chybí identifikátor operace – obnovte stránku administrace.' });
  const od = new Date();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const data = { id: req.params.id, zpusob: b.zpusob || null, castka: b.castka != null ? Number(b.castka) : null,
      odstoupeno_dne: b.odstoupeno_dne || null, prevzato_dne: b.prevzato_dne || null };
    const { vysledek, opakovane } = await evidence.jednou(client, 'poukaz-vraceni', b.klic, data, async () => {
      const poukaz = (await client.query('SELECT * FROM darkove_poukazy WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
      if (!poukaz) throw new evidence.ChybaEvidence(404, 'Poukaz nenalezen.');
      if (!['hotovost', 'karta', 'qr', 'prevod'].includes(data.zpusob)) throw new evidence.ChybaEvidence(400, 'Vyberte, jak se peníze vracejí.');
      if (data.prevzato_dne != null && !JE_DEN(data.prevzato_dne)) throw new evidence.ChybaEvidence(400, 'Den převzetí poukazu zadejte jako RRRR-MM-DD.');
      if (data.prevzato_dne && data.prevzato_dne > dnesVPraze()) throw new evidence.ChybaEvidence(400, 'Den převzetí poukazu nemůže být v budoucnu.');
      const nahled = await nahledVraceni(client, poukaz, { zamknout: true, prevzatoDne: data.prevzato_dne });
      if (!(nahled.lze > 0)) throw new evidence.ChybaEvidence(409, nahled.duvod || 'Není co vrátit.');
      if (nahled.chybi_prevzeti) throw new evidence.ChybaEvidence(400, 'Doručení kódu poukazu e-mailem není zapsané – zadejte den, kdy zákazník poukaz převzal (podle korespondence).');
      if (!JE_DEN(data.odstoupeno_dne)) throw new evidence.ChybaEvidence(400, 'Zadejte den, kdy zákazník od nákupu poukazu odstoupil.');
      if (data.odstoupeno_dne > dnesVPraze()) throw new evidence.ChybaEvidence(400, 'Den odstoupení nemůže být v budoucnu.');
      if (data.odstoupeno_dne > nahled.lhuta_do) {
        throw new evidence.ChybaEvidence(409, `Podle zapsaných údajů lhůta pro odstoupení uplynula ${nahled.lhuta_do} (počátek ${nahled.pocatek}${nahled.pouceni_dolozeno ? '' : ', prodloužená o rok – poučení nedoloženo'}). Automatické vrácení není dostupné. Pokud zákazník doloží jiný den převzetí, zadejte ho; jiné okolnosti posuďte individuálně – systém o jeho nároku nerozhoduje.`);
      }
      const castka = nahled.lze;
      if (data.castka != null && evidence.kc(data.castka) !== castka) {
        throw new evidence.ChybaEvidence(400, `Automaticky jde vrátit jen celou přijatou částku ${castka} Kč. Jiné řešení posuďte individuálně.`);
      }
      const naDalku = data.zpusob === 'prevod';
      const platebniUdaje = { typ: 'vraceni', castka, zpusob: data.zpusob, okolnosti: naDalku ? 'eshop' : 'prodejna', kontaktni: !naDalku,
        vraci_id: nahled.info.platba.id, poznamka: `Odstoupení od nákupu poukazu (oznámeno ${data.odstoupeno_dne})` };
      let vratka = null, platba;
      if (nahled.info.prodejId) {
        vratka = (await client.query(`INSERT INTO vratky (prodej_id, polozky, castka, duvod, vraceno_na_sklad, zpusob_vraceni)
          VALUES ($1, '[]', $2, $3, false, $4) RETURNING *`, [nahled.info.prodejId, castka, `Odstoupení od nákupu poukazu ${poukaz.kod}`, data.zpusob])).rows[0];
        platba = await evidence.zapsatPlatbu(client, { ...platebniUdaje, klic: `vratka:${vratka.id}:vraceni`, prijato_at: vratka.vytvoreno, zdroj_typ: 'vratka', zdroj_id: vratka.id });
      } else {
        platba = await evidence.zapsatPlatbu(client, { ...platebniUdaje, klic: `poukaz-vraceni:${b.klic}`, zdroj_typ: 'poukaz', zdroj_id: poukaz.id });
      }
      await kredit.vyplatit(client, { poukaz, castka, klic: `poukaz-vraceni:${b.klic}:kredit`, kontaktni: nahled.info.platba.kontaktni,
        zdroj_typ: vratka ? 'vratka' : 'poukaz', zdroj_id: vratka ? vratka.id : poukaz.id });
      // při slevě zbývá na poukazu kredit nad zaplacenou částku – zruší se bez peněz
      await kredit.zrusitZbytek(client, { poukaz, klic: `poukaz-vraceni:${b.klic}:zruseni` });
      const zbytek = (await kredit.vkladyPoukazu(client, poukaz.id)).reduce((s, v) => s + v.zbyva, 0);
      if (evidence.kc(zbytek) !== 0) throw new Error('Po zrušení poukazu na něm zůstal kredit – operace se neuložila.');
      const upraveny = (await client.query(`UPDATE darkove_poukazy SET zustatek = 0, stav = 'zruseny' WHERE id = $1 RETURNING *`, [poukaz.id])).rows[0];
      await client.query('INSERT INTO poukazy_zmeny (poukaz_id, popis) VALUES ($1, $2)',
        [poukaz.id, `Odstoupení od nákupu v e-shopu (oznámeno ${data.odstoupeno_dne}, lhůta do ${nahled.lhuta_do}): vráceno ${castka} Kč (${data.zpusob}), poukaz zrušen`]).catch(() => {});
      // EET: vrácení peněz za evidovaný poukaz u pultu = záporná tržba (storno nabití)
      await eetUdalosti.zaznamenat(client, { zdroj_typ: vratka ? 'vratka' : 'poukaz', zdroj_id: vratka ? vratka.id : poukaz.id, klic: 'vraceni-' + b.klic });
      return { poukaz: upraveny, vraceno: castka, platba, vratka };
    });
    await client.query('COMMIT');
    const eet = await eetFronta.stavPoUlozeni(pool, vysledek.vratka ? [['vratka', vysledek.vratka.id]] : [['poukaz', vysledek.poukaz.id]], { od });
    res.json({ ...vysledek, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// GET /api/poukazy/vratka/:vratkaId/kredit – co jde z objednávky vratky vrátit na poukaz (admin, detail vratky):
// čerpáno u pultu / na webu, už vráceno, nejvýš vratné (jen zaplacený kredit – darovaný, historický a smíšený čeká na právní rozhodnutí)
router.get('/vratka/:vratkaId/kredit', vyzadovatAdmina, async (req, res) => {
  try {
    const vr = (await pool.query('SELECT id, prodej_id, objednavka_id, castka, polozky FROM vratky WHERE id = $1', [Number(req.params.vratkaId)])).rows[0];
    if (!vr) return res.status(404).json({ chyba: 'Vratka nenalezena.' });
    const st = vr.objednavka_id && !vr.prodej_id ? await vratkyStrop.stavVratky(pool, vr.id) : null;
    // hodnota po slevách z cen objednávky (ne z údajů klienta); zbyva_vratit = hodnota − peníze − už vrácený kredit
    const vratka = { id: vr.id, objednavka_id: vr.objednavka_id, castka: Number(vr.castka), hodnota_zbozi: st ? st.hodnota : null,
      vraceno_penize: st ? st.penize : null, vraceno_kredit: st ? st.kredit : null, zbyva_vratit: st ? Math.floor(st.zbyva) : 0 };
    if (!st) return res.json({ vratka, poukazy: [] });
    const radky = (await pool.query(`SELECT DISTINCT k.poukaz_id FROM kredit_pohyby k WHERE k.zdroj_typ = 'objednavka' AND k.zdroj_id = $1 AND k.typ = 'cerpani' ORDER BY k.poukaz_id`, [vr.objednavka_id])).rows;
    const poukazy = [];
    for (const { poukaz_id } of radky) {
      const p = (await pool.query('SELECT id, kod, ean, hodnota, zustatek, stav FROM darkove_poukazy WHERE id = $1', [poukaz_id])).rows[0];
      if (!p) continue;
      const x = (await pool.query(`SELECT
          (SELECT COALESCE(SUM(CASE k.typ WHEN 'cerpani' THEN k.castka ELSE -k.castka END), 0) FROM kredit_pohyby k
            WHERE k.poukaz_id = $1 AND k.zdroj_typ = 'objednavka' AND k.zdroj_id = $2 AND k.typ IN ('cerpani', 'storno_cerpani')) AS cerpano,
          (SELECT COALESCE(SUM(k.castka), 0) FROM kredit_pohyby k JOIN vratky r2 ON r2.id = k.zdroj_id
            WHERE k.typ = 'pripsani' AND k.zdroj_typ = 'vratka' AND k.poukaz_id = $1 AND r2.objednavka_id = $2) AS vraceno`, [p.id, vr.objednavka_id])).rows[0];
      const cerpano = evidence.kc(x.cerpano), vraceno = evidence.kc(x.vraceno);
      const lze = Math.max(0, evidence.kc(cerpano - vraceno));
      // podporované je jen vracení zaplaceného kreditu (části v pořadí, v jakém je server vrací)
      let podporovano = 0, zbyva = lze;
      for (const z of await kredit.vratitelneCasti(pool, p.id, vr.objednavka_id, 'objednavka')) {
        if (zbyva <= 0 || kredit.zakladVkladu(z) !== 'zaplaceny') break;
        const c2 = evidence.kc(Math.min(z.volno, zbyva)); podporovano = evidence.kc(podporovano + c2); zbyva = evidence.kc(zbyva - c2);
      }
      poukazy.push({ id: p.id, kod: p.kod, ean: p.ean, stav: p.stav, hodnota: Number(p.hodnota), zustatek: Number(p.zustatek), cerpano, vraceno, lze, lze_podporovano: Math.floor(podporovano) });
    }
    res.json({ vratka, poukazy });
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// POST /api/poukazy/:id/pripsat – vrátit částku zpět na poukaz (odstoupení od smlouvy,
// vrácení zboží zaplaceného poukazem). Zapíše se jako záporné uplatnění, ať v reportu
// sedí "uplatněno". Víc, než je hodnota poukazu, připsat nejde (vrací se jen utracené).
router.post('/:id/pripsat', vyzadovatAdmina, async (req, res) => {
  const castka = Number(req.body && req.body.castka);
  if (!Number.isInteger(castka) || castka <= 0) return res.status(400).json({ chyba: 'Zadejte kladnou částku v celých korunách.' });
  const vratkaId = req.body && req.body.vratka_id && Number.isInteger(Number(req.body.vratka_id)) ? Number(req.body.vratka_id) : null;
  const od = new Date();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // opakované připsání se stejným klíčem nic nezdvojí
    const { vysledek, opakovane } = await evidence.jednou(client, 'poukaz-pripsani', req.body && req.body.klic, { id: req.params.id, castka, vratkaId },
      async () => pripsat(client, req.params.id, castka, vratkaId));
    await client.query('COMMIT');
    const eet = await eetFronta.stavPoUlozeni(pool, [vratkaId ? ['vratka', vratkaId] : ['poukaz', Number(req.params.id)]], { od });
    res.json({ ...vysledek, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

async function pripsat(client, id, castka, vratkaId) {
    // Pořadí zámků jako při vzniku vratky a zrušení objednávky: nejdřív objednávka, potom poukaz (bez zablokování)
    if (vratkaId) {
      const zv = (await client.query('SELECT objednavka_id, prodej_id FROM vratky WHERE id = $1', [vratkaId])).rows[0];
      if (zv && zv.objednavka_id && !zv.prodej_id) await client.query('SELECT 1 FROM objednavky WHERE id = $1 FOR UPDATE', [zv.objednavka_id]);
    }
    const nalezeny = await client.query('SELECT * FROM darkove_poukazy WHERE id=$1 FOR UPDATE', [id]);
    if (!nalezeny.rows.length) throw new evidence.ChybaEvidence(404, 'Poukaz nenalezen.');
    const poukaz = nalezeny.rows[0];
    if (poukaz.stav === 'zruseny') throw new evidence.ChybaEvidence(400, 'Poukaz je zrušený.');
    if (poukaz.stav === 'ceka_na_platbu') throw new evidence.ChybaEvidence(409, 'Poukaz čeká na platbu – připsat na něj nejde.');
    if (vratkaId) {
      // Na vratku nejde připsat víc, než bylo z poukazu na její účtenku čerpáno
      // (minus dřívější připsání k vratkám téže účtenky). Účtenky bez evidence se nehlídají.
      const vr = (await client.query('SELECT prodej_id, objednavka_id FROM vratky WHERE id = $1', [vratkaId])).rows[0];
      if (!vr) throw new evidence.ChybaEvidence(404, 'Vratka nenalezena.');
      const zt = vr.prodej_id ? 'prodej' : vr.objednavka_id ? 'objednavka' : null, zid = vr.prodej_id || vr.objednavka_id;
      // Společný strop: peníze + kredit k vratce nejvýš hodnota vrácených položek po slevách
      if (zt === 'objednavka') {
        const st = await vratkyStrop.stavVratky(client, vratkaId);
        if (!st) throw new evidence.ChybaEvidence(400, 'Hodnotu vrácených položek vratky nejde určit.');
        if (castka > st.zbyva + 0.005) {
          throw new evidence.ChybaEvidence(400, `K této vratce jde vrátit nejvýš ${Math.floor(st.zbyva)} Kč (hodnota vrácených položek po slevách ${st.hodnota} Kč, z toho už penězi ${st.penize} Kč a kreditem ${st.kredit} Kč).`);
        }
      }
      if (zt) {
        const r = (await client.query(`
          SELECT
            (SELECT COALESCE(SUM(CASE k.typ WHEN 'cerpani' THEN k.castka ELSE -k.castka END), 0) FROM kredit_pohyby k
              WHERE k.poukaz_id = $1 AND k.zdroj_typ = $2 AND k.zdroj_id = $3 AND k.typ IN ('cerpani', 'storno_cerpani')) AS cerpano,
            (SELECT COUNT(*) FROM kredit_pohyby k WHERE k.poukaz_id = $1 AND k.zdroj_typ = $2 AND k.zdroj_id = $3 AND k.typ = 'cerpani') AS s_evidenci,
            (SELECT COUNT(*) FROM kredit_pohyby k WHERE k.zdroj_typ = $2 AND k.zdroj_id = $3 AND k.typ = 'cerpani') AS vsechna_evidence,
            (SELECT COALESCE(SUM(k.castka), 0) FROM kredit_pohyby k JOIN vratky r2 ON r2.id = k.zdroj_id
              WHERE k.typ = 'pripsani' AND k.zdroj_typ = 'vratka' AND k.poukaz_id = $1
                AND CASE WHEN $2 = 'prodej' THEN r2.prodej_id ELSE r2.objednavka_id END = $3) AS pripsano`, [poukaz.id, zt, zid])).rows[0];
        // objednávka s evidovaným čerpáním z JINÉHO poukazu: na tento poukaz nic připsat nejde
        if (zt === 'objednavka' && Number(r.vsechna_evidence) > 0 && Number(r.s_evidenci) === 0) {
          throw new evidence.ChybaEvidence(400, 'Na tuto objednávku se z tohoto poukazu nečerpalo – kredit jde vrátit jen na poukaz, který se použil.');
        }
        if (Number(r.s_evidenci) > 0) {
          const lze = evidence.kc(Number(r.cerpano) - Number(r.pripsano));
          if (castka > lze) throw new evidence.ChybaEvidence(400, `K této vratce jde na poukaz připsat nejvýš ${lze} Kč (tolik se z něj čerpalo a ještě nevrátilo).`);
        }
      }
    }
    const novyZustatek = Number(poukaz.zustatek) + castka;
    if (novyZustatek > Number(poukaz.hodnota)) {
      throw new evidence.ChybaEvidence(400, `Připsat jde nejvýš ${Number(poukaz.hodnota) - Number(poukaz.zustatek)} Kč (zůstatek nesmí přesáhnout hodnotu poukazu).`);
    }
    const upraveny = (await client.query(
      "UPDATE darkove_poukazy SET zustatek=$1, stav='aktivni' WHERE id=$2 RETURNING *", [novyZustatek, poukaz.id]
    )).rows[0];
    const pouziti = (await client.query('INSERT INTO poukazy_pouziti (poukaz_id, castka) VALUES ($1,$2) RETURNING id', [poukaz.id, -castka])).rows[0];
    // Kredit vrácený na poukaz = nový vklad 'vraceny' (základ pro EET z vraceného čerpání)
    await kredit.pripsat(client, { poukaz, castka, klic: `pouziti:${pouziti.id}:pripsani`, vratkaId });
    // EET: vrácení zboží na poukaz = storno čerpání (záporné cerp_zuct), nevyřešený základ k rozhodnutí
    await eetUdalosti.zaznamenat(client, { zdroj_typ: vratkaId ? 'vratka' : 'poukaz', zdroj_id: vratkaId || poukaz.id, klic: 'pripsani-' + pouziti.id });
    return upraveny;
}

// PATCH /api/poukazy/:id/dar – dodatečně označit už vydaný poukaz jako dar. EAN zůstává
// (poukaz už může být vytištěný). Pokud k němu vznikl záznam prodeje, smaže se, ať
// se do tržeb nepočítá ani vydání; útrata se pak vyřadí přes druh 'dar' (pouziti/vse).
// POST /api/poukazy/:id/prodlouzit { platnost_do: 'RRRR-MM-DD' } – správce
// prodlouží platnost (i propadlého poukazu se zůstatkem). Zapíše se do
// poukazy_zmeny a u plastové karty i do její historie.
router.post('/:id/prodlouzit', vyzadovatAdmina, async (req, res) => {
  const novyDen = String((req.body && req.body.platnost_do) || '').trim();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const poukaz = (await client.query('SELECT * FROM darkove_poukazy WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    const chyba = chybaProdlouzeni(poukaz, novyDen);
    if (chyba) { await client.query('ROLLBACK'); return res.status(poukaz ? 400 : 404).json({ chyba }); }
    const dosud = datumPlatnosti(poukaz.platnost_do);
    const cesky = d => { const [r, m, dd] = d.split('-'); return `${Number(dd)}. ${Number(m)}. ${r}`; };
    const popis = `Platnost prodloužena z ${cesky(dosud)} na ${cesky(novyDen)}`;
    const upraveny = (await client.query('UPDATE darkove_poukazy SET platnost_do = $1 WHERE id = $2 RETURNING *', [novyDen, poukaz.id])).rows[0];
    await client.query('INSERT INTO poukazy_zmeny (poukaz_id, popis) VALUES ($1, $2)', [poukaz.id, popis]);
    if (poukaz.karta_id) {
      await client.query("INSERT INTO poukazove_karty_udalosti (karta_id, akce, poukaz_id, poznamka) VALUES ($1, 'prodlouzeni', $2, $3)",
        [poukaz.karta_id, poukaz.id, `z ${cesky(dosud)} na ${cesky(novyDen)}`]);
    }
    await client.query('COMMIT');
    res.json({ ...upraveny, zmena: popis });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

router.patch('/:id/dar', vyzadovatAdmina, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const nalezeny = await client.query('SELECT * FROM darkove_poukazy WHERE id=$1 FOR UPDATE', [req.params.id]);
    if (!nalezeny.rows.length) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Poukaz nenalezen.' }); }
    const prodejId = nalezeny.rows[0].vydano_prodej_id;
    const byl = nalezeny.rows[0];
    if (prodejId && byl.druh !== 'dar') {
      const prodej = (await client.query('SELECT vytvoreno FROM prodejna_prodeje WHERE id = $1', [prodejId])).rows[0];
      if ((prodej && eetZamek.jeZamceny(prodej.vytvoreno)) || await evidence.maUdalostEet(client, 'prodej', prodejId)) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU }); }
    }
    // Platba za poukaz zapsaná přes e-shop (platba nebo přiřazení) - dar by ji nechal bez dokladu
    if (await evidence.maUdalostEet(client, 'poukaz', byl.id)) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU }); }
    const eshopPlatba = (await client.query(`SELECT 1 FROM platby WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1 AND typ = 'prijem'
      UNION ALL SELECT 1 FROM platby_prirazeni WHERE poukaz_id = $1 LIMIT 1`, [byl.id])).rows.length;
    if (eshopPlatba && byl.druh !== 'dar') { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Za poukaz je zapsaná platba – na dar ho nejde přeznačit.' }); }
    const poukaz = (await client.query(
      "UPDATE darkove_poukazy SET druh='dar', vydano_prodej_id=NULL, platba_stav='dar', stav = CASE WHEN stav = 'ceka_na_platbu' THEN 'aktivni' ELSE stav END WHERE id=$1 RETURNING *", [req.params.id]
    )).rows[0];
    if (byl.druh !== 'dar') await opravitEvidenciNaDar(client, byl, prodejId, poukaz);
    if (prodejId) await client.query('DELETE FROM prodejna_prodeje WHERE id=$1', [prodejId]);
    await client.query('COMMIT');
    res.json({ ...poukaz, smazany_prodej_id: prodejId || null });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// Poukaz dodatečně označený jako dar: původní příjem i zaplacený kredit dostanou
// storno (zůstanou v evidenci), kredit se znovu zapíše jako darovaný.
async function opravitEvidenciNaDar(client, byl, prodejId, novy) {
  const klic = `dar:${byl.id}`;
  const poznamka = 'Poukaz dodatečně označený jako dar';
  if (prodejId) await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: prodejId, klicPrefix: klic, poznamka });
  // zaplacený vklad jde stornovat jen nečerpaný (jinak 409) - pak vznikne darovaný
  const storna = await kredit.stornovatDoklad(client, { zdroj_typ: 'poukaz', zdroj_id: byl.id, typy: ['nabiti'], klicPrefix: klic, poznamka });
  for (const st of storna) {
    await kredit.nabit(client, { poukaz: novy, castka: st.castka, puvod: 'darovany', platba: null, klic: `${klic}:nabiti:${st.opravuje_id}`, poznamka });
  }
  // čekající poukaz (bez vkladu) se stane aktivním darem
  if (byl.stav === 'ceka_na_platbu') {
    await kredit.nabit(client, { poukaz: novy, castka: byl.hodnota, puvod: 'darovany', platba: null, klic: `${klic}:nabiti-ceka`, poznamka });
  }
}

// DELETE /api/poukazy/:id – zrušit poukaz (zůstává v evidenci pro účetnictví, jen se znepřístupní)
router.delete('/:id', vyzadovatAdmina, async (req, res) => {
  const client = await pool.connect();
  try {
    const poukaz = await client.query('SELECT * FROM darkove_poukazy WHERE id=$1', [req.params.id]);
    if (poukaz.rows.length === 0) return res.status(404).json({ chyba: 'Poukaz nenalezen.' }); // spojení uvolní finally

    const nikdyNepouzity = Number(poukaz.rows[0].zustatek) === Number(poukaz.rows[0].hodnota);
    if (poukaz.rows[0].vydano_prodej_id) {
      const prodej = (await client.query('SELECT vytvoreno FROM prodejna_prodeje WHERE id = $1', [poukaz.rows[0].vydano_prodej_id])).rows[0];
      if ((prodej && eetZamek.jeZamceny(prodej.vytvoreno)) || await evidence.maUdalostEet(client, 'prodej', poukaz.rows[0].vydano_prodej_id)) return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    }
    if (await evidence.maUdalostEet(client, 'poukaz', poukaz.rows[0].id)) return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    // Zaplacený poukaz z e-shopu (platba / přiřazení) se nemaže - jen zruší, ať platba nezůstane bez dokladu
    const eshopPlatba = (await client.query(`SELECT 1 FROM platby WHERE zdroj_typ = 'poukaz' AND zdroj_id = $1 AND typ = 'prijem'
      UNION ALL SELECT 1 FROM platby_prirazeni WHERE poukaz_id = $1 LIMIT 1`, [poukaz.rows[0].id])).rows.length;
    if (nikdyNepouzity && !eshopPlatba) {
      // Nikdy nepoužitý poukaz jde bezpečně smazat celý. Pokud za něj byly zaevidované
      // peníze (vydano_prodej_id), smažeme i ten záznam prodeje – jinak by v Prodejně/
      // tržbách zůstala "duchová" platba bez poukazu, na který se váže.
      await client.query('BEGIN');
      // Doklady se mažou jako dřív (součty beze změny), evidence si nechá původní
      // příjem a nabití a dostane k nim storno
      const zrus = { klicPrefix: `zruseni-poukazu:${req.params.id}`, poznamka: 'Zrušení nepoužitého poukazu' };
      if (poukaz.rows[0].vydano_prodej_id) await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: poukaz.rows[0].vydano_prodej_id, ...zrus });
      await kredit.stornovatDoklad(client, { zdroj_typ: 'poukaz', zdroj_id: Number(req.params.id), typy: ['nabiti'], ...zrus });
      await client.query('DELETE FROM darkove_poukazy WHERE id=$1', [req.params.id]);
      if (poukaz.rows[0].vydano_prodej_id) {
        await client.query('DELETE FROM prodejna_prodeje WHERE id=$1', [poukaz.rows[0].vydano_prodej_id]);
      }
      await client.query('COMMIT');
      return res.json({ ok: true, smazano: true });
    }
    // Už částečně/plně použitý poukaz jen zrušíme, ať zůstane účetní stopa
    // (i s případným vydano_prodej_id – peníze při prodeji poukazu skutečně přišly,
    // takže záznam prodeje musí zůstat).
    await client.query("UPDATE darkove_poukazy SET stav='zruseny' WHERE id=$1", [req.params.id]);
    res.json({ ok: true, smazano: false });
  } catch (err) {
    await client.query('ROLLBACK').catch(()=>{});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════
// ADMIN – žádosti o koupi poukazu z e-shopu
// ═══════════════════════════════

router.get('/zadosti/vse', vyzadovatAdmina, async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM poukazy_zadosti ORDER BY vytvoreno DESC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

router.patch('/zadosti/:id/stav', vyzadovatAdmina, async (req, res) => {
  const { stav } = req.body;
  if (!['nova','vyrizena','zamitnuta'].includes(stav)) return res.status(400).json({ chyba: 'Neplatný stav.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const zadost = (await client.query('UPDATE poukazy_zadosti SET stav=$1 WHERE id=$2 RETURNING *', [stav, req.params.id])).rows[0];
    // zamítnutá žádost: předpřipravený nezaplacený poukaz se zruší (zaplaceného se to netýká)
    if (stav === 'zamitnuta' && zadost && zadost.poukaz_id) {
      await client.query("UPDATE darkove_poukazy SET stav = 'zruseny' WHERE id = $1 AND stav = 'ceka_na_platbu'", [zadost.poukaz_id]);
    }
    await client.query('COMMIT');
    res.json(zadost);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// GET /api/poukazy/pouziti/vse – historie uplatnění poukazů (pro účetnictví)
// zapocitano_pri_vydani = true znamená, že peníze za tento poukaz už byly připsané do tržeb
// v okamžiku jeho prodeje (má vydano_prodej_id) – takže tahle jeho útrata se do tržeb podruhé
// nepočítá. U starších poukazů (vydaných před touto funkcí) je false a útrata se do tržeb počítá
// tady, jako dřív. Darovaný poukaz (druh 'dar') se do tržeb nepočítá vůbec - jeho útrata
// se proto vyřadí stejně jako u poukazu započteného při prodeji (darem = true).
// Prodej s doplatkem (prodejna_prodeje.poukaz_castka) se nevyřazuje nikdy - jeho celkem
// je jen doplatek, který zákazník skutečně zaplatil.
router.get('/pouziti/vse', vyzadovatAdmina, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT pp.*, ((dp.vydano_prodej_id IS NOT NULL OR dp.druh = 'dar') AND COALESCE(pr.poukaz_castka, 0) = 0) AS zapocitano_pri_vydani, (dp.druh = 'dar') AS darem
      FROM poukazy_pouziti pp
      JOIN darkove_poukazy dp ON dp.id = pp.poukaz_id
      LEFT JOIN prodejna_prodeje pr ON pr.id = pp.prodej_id
      ORDER BY pp.vytvoreno DESC
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

module.exports = router;
