const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const pool = require('../db/pool');
const { pripravit } = require('../lib/startServeru');
const vyzadovatAdmina = require('../middleware/adminAuth');
const promo = require('../lib/promo');
const vymena = require('../lib/vymena');
const prodejPokladna = require('../lib/prodejPokladna');
const evidence = require('../lib/evidencePlateb');
const eetZamek = require('../lib/eetZamek');
const eetUdalosti = require('../lib/eetUdalosti');
const vratkyStrop = require('../lib/vratkyStrop');
const eetFronta = require('../lib/eetFronta');

// Jak byly peníze z vratky vráceny (hotově se odečítá z hotovosti v uzávěrce)
const ZPUSOBY_VRACENI = vymena.PLATBY;
const kc = n => Math.round(Number(n) * 100) / 100;

// Vše v tomto souboru je admin-only (prodejna i vratky jsou interní data)
router.use(vyzadovatAdmina);

async function initTabulky() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS prodejna_prodeje (
        id SERIAL PRIMARY KEY,
        datum TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        zakaznik TEXT,
        platba TEXT,
        poznamka TEXT,
        polozky JSONB NOT NULL,
        celkem NUMERIC NOT NULL,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS mezisoucet NUMERIC;
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS sleva NUMERIC DEFAULT 0;
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS sleva_popis TEXT;
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS hotovost_prijato NUMERIC;
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS hotovost_vraceno NUMERIC;
      -- Část nákupu zaplacená dárkovým poukazem, když zákazník zbytek doplácí (celkem = doplatek)
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS poukaz_castka NUMERIC;
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS poukaz_kod TEXT;
      CREATE TABLE IF NOT EXISTS vratky (
        id SERIAL PRIMARY KEY,
        prodej_id INTEGER REFERENCES prodejna_prodeje(id) ON DELETE SET NULL,
        objednavka_id INTEGER REFERENCES objednavky(id) ON DELETE SET NULL,
        polozky JSONB NOT NULL,
        castka NUMERIC NOT NULL,
        duvod TEXT,
        vraceno_na_sklad BOOLEAN DEFAULT true,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      -- Výměna zboží (2026-11-11): vrácené boty se započtou do nového nákupu.
      -- Prodej: vymena_castka = zápočet vráceného zboží, celkem = jen doplatek
      -- (do tržeb jde jen to, co zákazník opravdu zaplatil - jako u poukazu).
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS vymena_castka NUMERIC;
      -- Vratka: castka = peníze opravdu vrácené zákazníkovi (u výměny jen rozdíl,
      -- často 0), zpusob_vraceni = jak (hotovost/karta/qr/prevod, u výměny bez
      -- vrácení peněz 'vymena'; NULL = starší vratka bez údaje), hodnota_zbozi =
      -- hodnota vráceného zboží u výměny, vymena_prodej_id = nový nákup výměny.
      ALTER TABLE vratky ADD COLUMN IF NOT EXISTS zpusob_vraceni TEXT;
      ALTER TABLE vratky ADD COLUMN IF NOT EXISTS hodnota_zbozi NUMERIC;
      ALTER TABLE vratky ADD COLUMN IF NOT EXISTS dopravne NUMERIC NOT NULL DEFAULT 0;
      ALTER TABLE vratky ADD COLUMN IF NOT EXISTS vymena_prodej_id INTEGER REFERENCES prodejna_prodeje(id) ON DELETE RESTRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS vratky_vymena_prodej_uq ON vratky (vymena_prodej_id) WHERE vymena_prodej_id IS NOT NULL;
      -- Opravy dokladů (např. dodatečný převod vratky + prodeje na výměnu):
      -- co se změnilo a původní hodnoty, kvůli účetnictví nic beze stopy
      -- Ochrana proti dvojímu uložení prodeje (lib/prodejPokladna.js, 2026-11-17):
      -- klic = identifikátor pokusu o prodej z pokladny, klic_otisk = otisk obsahu.
      -- Starší prodeje klíč nemají (NULL), unikátní je jen vyplněný.
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS klic TEXT;
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS klic_otisk TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS prodejna_prodeje_klic_uq ON prodejna_prodeje (klic) WHERE klic IS NOT NULL;
      -- Klíče prodejů z pokladny (2026-11-17): JEDINÁ databázová pojistka pro
      -- uložení i „Zahodit“. Primární klíč = jeden výsledek pro klíč (uložený /
      -- zahozený) bez ohledu na čas, restart serveru nebo obnovení prohlížeče.
      CREATE TABLE IF NOT EXISTS prodejna_klice (
        klic TEXT PRIMARY KEY,
        stav TEXT NOT NULL CHECK (stav IN ('ulozeny', 'zahozeny')),
        prodej_id INTEGER,
        vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO prodejna_klice (klic, stav, prodej_id)
        SELECT klic, 'ulozeny', id FROM prodejna_prodeje WHERE klic IS NOT NULL ON CONFLICT (klic) DO NOTHING;
      -- Otisk obsahu nákupu (bez klíče a hotovosti) - stejný nákup zadaný znovu
      -- do 30 minut se bez potvrzení neuloží (lib/prodejPokladna.js)
      ALTER TABLE prodejna_prodeje ADD COLUMN IF NOT EXISTS obsah_otisk TEXT;
      CREATE INDEX IF NOT EXISTS prodejna_prodeje_obsah_idx ON prodejna_prodeje (obsah_otisk, datum) WHERE obsah_otisk IS NOT NULL;
      CREATE TABLE IF NOT EXISTS prodejna_opravy (
        id SERIAL PRIMARY KEY,
        prodej_id INTEGER,
        vratka_id INTEGER,
        popis TEXT NOT NULL,
        puvodni JSONB,
        vytvoreno TIMESTAMPTZ DEFAULT NOW()
      );
      -- Ochrana proti duplicitní opravě ceny položky (2026-12-23): klic = identifikátor
      -- JEDNOHO pokusu o opravu z adminu (UUID z prohlížeče, generuje se při otevření
      -- formuláře, ne při každém odeslání). otisk = otisk opravovaných údajů (účtenka,
      -- index položky, nová cena) - stejný klic s JINÝM obsahem je 409, stejný klic se
      -- stejným obsahem vrátí uložený výsledek (vysledek) beze změny (opakovane:true).
      -- Primární klíč = jediná pojistka, funguje i bez evidence plateb/EET.
      CREATE TABLE IF NOT EXISTS prodejna_oprav_klice (
        klic TEXT PRIMARY KEY,
        otisk TEXT NOT NULL,
        prodej_id INTEGER,
        vysledek JSONB,
        vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    console.log('Prodejna a vratky tabulky OK');
  } catch (e) {
    console.log('Prodejna/vratky tabulky chyba:', e.message);
  }
}
pripravit(initTabulky());

// ═══════════════════════════════
// PRODEJE
// ═══════════════════════════════

// GET /api/prodejna – všechny prodeje v prodejně
router.get('/', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM prodejna_prodeje ORDER BY datum DESC');
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// ═══════════════════════════════
// SLEVOVÝ KÓD AKCE (lib/promo.js) – stejný kód a strop jako v e-shopu
// ═══════════════════════════════

// Mezisoučet a základ slevy z položek prodeje. Ceny jsou z pokladny (prodavačka
// je může upravit), základ = všechno zboží včetně zboží ve slevě - stejně jako v e-shopu.
async function zakladProdeje(db, polozky) {
  let mezisoucet = 0;
  for (const p of polozky) {
    const pocet = Number(p && p.pocet), cena = Number(p && p.cena);
    if (!Number.isFinite(pocet) || !Number.isFinite(cena) || pocet <= 0 || cena < 0) return null;
    mezisoucet += pocet * cena;
  }
  return { mezisoucet, zaklad: mezisoucet };
}

const popisProdejna = v => `kód ${v.kod} – ${v.procenta} %`;

// POST /api/prodejna/promo/overit { kod, polozky } – náhled slevy v pokladně
router.post('/promo/overit', async (req, res) => {
  const { kod, polozky } = req.body || {};
  if (!Array.isArray(polozky) || !polozky.length) return res.status(400).json({ chyba: 'Nejdřív přidejte zboží.' });
  try {
    const z = await zakladProdeje(pool, polozky);
    if (!z) return res.status(400).json({ chyba: 'Neplatná položka prodeje.' });
    const v = await promo.overit(pool, kod, { zaklad: z.zaklad, kanal: 'prodejna' });
    if (!v.ok) return res.status(400).json({ chyba: v.chyba });
    res.json({ kod: v.kod, procenta: v.procenta, sleva: v.sleva, popis: popisProdejna(v), zaklad: z.zaklad });
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// POST /api/prodejna – nový prodej z pokladny. Sklad, slevový kód, dárkový
// poukaz (celý nákup i s doplatkem) a účtenka se uloží v JEDNÉ transakci
// (lib/prodejPokladna.js). Opakované odeslání se stejným `klic` (výpadek
// spojení, druhé kliknutí) prodej nezdvojí - vrátí už uložený.
router.post('/', async (req, res) => {
  const vstup = prodejPokladna.pripravitProdej(req.body);
  if (vstup.chyba) return res.status(vstup.status).json({ chyba: vstup.chyba });
  const od = new Date();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { prodej, opakovane } = await prodejPokladna.ulozitProdej(client, vstup);
    await client.query('COMMIT');
    // Prodej je uložený. Teď hned první odeslání do EET (nejvýš mezní doba odezvy);
    // jeho výsledek je oddělený – chyba EET se pokladně jen oznámí a nikdy nevede
    // k novému zadání prodeje (událost čeká ve frontě a odešle se sama).
    const eet = await eetFronta.stavPoUlozeni(pool, [['prodej', prodej.id]], { od });
    res.json({ ...prodej, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof prodejPokladna.ChybaProdeje) return res.status(err.status).json({ chyba: err.chyba, ...err.data });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// POST /api/prodejna/nedokonceny/:klic/zahodit – „Zahodit“ nepotvrzený prodej.
// Když ho server pod klíčem uložil, nezahodí se a vrátí se uložený (pokladna
// vytiskne účtenku); jinak se klíč zneplatní a pozdní pokus už nic neuloží.
router.post('/nedokonceny/:klic/zahodit', async (req, res) => {
  const klic = String(req.params.klic || '');
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(klic)) return res.status(400).json({ chyba: 'Neplatný identifikátor prodeje.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vysledek = await prodejPokladna.zahoditKlic(client, klic);
    await client.query('COMMIT');
    res.json(vysledek);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// PUT /api/prodejna/:id – upravit záznam prodeje (např. špatně zvolená platba, překlep ve jméně)
// Změna způsobu platby u prodeje s evidencí plateb = storno původního příjmu
// a nový příjem se správným způsobem (ve stejné transakci); původní záznam zůstane.
router.put('/:id', async (req, res) => {
  const { zakaznik, platba, poznamka } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const puvodni = (await client.query('SELECT * FROM prodejna_prodeje WHERE id = $1 FOR UPDATE', [req.params.id])).rows[0];
    if (!puvodni) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Prodej nenalezen.' }); }
    const novaPlatba = platba || null;
    if (novaPlatba !== puvodni.platba && (eetZamek.jeZamceny(puvodni.vytvoreno) || await evidence.maUdalostEet(client, 'prodej', puvodni.id))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    }
    if (novaPlatba !== puvodni.platba) {
      const prijmy = (await client.query(
        `SELECT p.* FROM platby p WHERE p.zdroj_typ = 'prodej' AND p.zdroj_id = $1 AND p.typ = 'prijem'
           AND NOT EXISTS (SELECT 1 FROM platby s WHERE s.opravuje_id = p.id)`, [puvodni.id])).rows;
      const maEvidenci = prijmy.length || (await client.query("SELECT 1 FROM kredit_pohyby WHERE zdroj_typ = 'prodej' AND zdroj_id = $1 LIMIT 1", [puvodni.id])).rows.length;
      if (maEvidenci) {
        if (!['hotovost', 'karta', 'qr'].includes(novaPlatba) || !['hotovost', 'karta', 'qr'].includes(puvodni.platba)) {
          await client.query('ROLLBACK');
          return res.status(409).json({ chyba: 'U této účtenky jde způsob platby změnit jen mezi hotovostí, kartou a QR. Jinak použijte vratku.' });
        }
        const poznamkaOpravy = `Změna způsobu platby ${puvodni.platba} → ${novaPlatba}`;
        const n = (await client.query("SELECT COUNT(*)::int n FROM platby WHERE zdroj_typ = 'prodej' AND zdroj_id = $1", [puvodni.id])).rows[0].n;
        const storna = await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: puvodni.id, klicPrefix: `zmena-platby:${puvodni.id}:${n}`, poznamka: poznamkaOpravy });
        for (const s of storna) {
          await evidence.zapsatPlatbu(client, { klic: `zmena-platby:${puvodni.id}:${n}:prijem:${s.opravuje_id}`, typ: 'prijem', castka: s.castka, zpusob: novaPlatba,
            okolnosti: s.okolnosti, kontaktni: s.kontaktni, prijato_at: puvodni.datum, zdroj_typ: 'prodej', zdroj_id: puvodni.id, poznamka: poznamkaOpravy });
        }
      }
    }
    const result = await client.query(
      'UPDATE prodejna_prodeje SET zakaznik=$1, platba=$2, poznamka=$3 WHERE id=$4 RETURNING *',
      [zakaznik || null, novaPlatba, poznamka || null, req.params.id]
    );
    await client.query('COMMIT');
    res.json(result.rows[0]);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// PUT /api/prodejna/:id/polozka-cena { index, cena, oprava_klic } – dodatečná oprava ceny
// jedné už uložené položky (zapomenutá/špatná cena na pokladně). Mění jen cenu a z ní
// dopočítané mezisoucet/celkem, počet kusů ani produkt se nemění, sklad se nehýbe
// (už proběhl při prodeji). Evidence plateb (lib/evidencePlateb.js) se opraví
// stejným způsobem jako při změně platby nebo převodu na výměnu: původní příjem
// (pokud existoval) se stornuje a zapíše se nový ve správné výši. Nejde použít
// u účtenky placené nebo zápočtené poukazem/výměnou - tam by se cena rozešla
// s hodnotou poukazu/zápočtu, který už byl spočítaný a případně vyčerpaný.
//
// oprava_klic (UUID z prohlížeče, vygenerovaný při otevření formuláře) chrání proti
// duplicitní opravě (dvojklik/retry): prodejna_oprav_klice je primární ochrana, funguje
// nezávisle na EET. Stejný klic+stejné údaje (otisk) = vrátí už uložený výsledek beze
// změny, stejný klic s JINÝMI údaji = 409. Celý zápis je v jedné transakci, takže
// neúspěšný pokus (404/409/400) klic nezabere - ROLLBACK vrátí i jeho vložení.
router.put('/:id/polozka-cena', async (req, res) => {
  const id = Number(req.params.id);
  const index = Number(req.body && req.body.index);
  const cena = Number(req.body && req.body.cena);
  const opravaKlic = String((req.body && req.body.oprava_klic) || '');
  if (!Number.isInteger(id)) return res.status(400).json({ chyba: 'Neplatné číslo účtenky.' });
  if (!Number.isInteger(index) || index < 0) return res.status(400).json({ chyba: 'Neplatný index položky.' });
  if (!Number.isFinite(cena) || cena < 0 || cena > 1e6) return res.status(400).json({ chyba: 'Neplatná cena.' });
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(opravaKlic)) return res.status(400).json({ chyba: 'Chybí platný identifikátor opravy – obnovte stránku.' });
  const otisk = crypto.createHash('sha256').update(JSON.stringify({ id, index, cena: kc(cena) })).digest('hex');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vlozeno = (await client.query(
      'INSERT INTO prodejna_oprav_klice (klic, otisk, prodej_id) VALUES ($1,$2,$3) ON CONFLICT (klic) DO NOTHING RETURNING klic',
      [opravaKlic, otisk, id]
    )).rows[0];
    if (!vlozeno) {
      const drivejsi = (await client.query('SELECT otisk, vysledek FROM prodejna_oprav_klice WHERE klic = $1', [opravaKlic])).rows[0];
      await client.query('ROLLBACK');
      if (!drivejsi || drivejsi.otisk !== otisk) return res.status(409).json({ chyba: 'Tento identifikátor opravy už byl použit s jinými údaji – obnovte stránku.' });
      if (drivejsi.vysledek) return res.json({ ...drivejsi.vysledek, opakovane: true });
      return res.status(409).json({ chyba: 'Tahle oprava se právě zpracovává – zkuste to prosím za chvíli.' });
    }
    const prodej = (await client.query('SELECT * FROM prodejna_prodeje WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!prodej) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Prodej nenalezen.' }); }
    if (eetZamek.jeZamceny(prodej.vytvoreno) || await evidence.maUdalostEet(client, 'prodej', id)) {
      await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    }
    if (Number(prodej.vymena_castka) > 0 || Number(prodej.poukaz_castka) > 0 || prodej.platba === 'poukaz') {
      await client.query('ROLLBACK');
      return res.status(409).json({ chyba: 'U účtenky placené nebo zápočtené poukazem/výměnou nejde cenu položky takto opravit.' });
    }
    const polozky = Array.isArray(prodej.polozky) ? prodej.polozky.slice() : [];
    if (!polozky[index]) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Položka s tímto indexem neexistuje.' }); }
    const puvodniCena = Number(polozky[index].cena);
    polozky[index] = { ...polozky[index], cena: kc(cena) };
    const mezisoucet = kc(polozky.reduce((s, p) => s + Number(p.pocet) * Number(p.cena), 0));
    const sleva = Number(prodej.sleva) || 0;
    if (sleva > mezisoucet) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Nová cena je nižší než zadaná sleva na účtence – opravte nejdřív slevu.' }); }
    const celkem = kc(mezisoucet - sleva);

    const klic = `oprava-ceny:${opravaKlic}`;
    const poznamka = `Oprava ceny položky #${index + 1} u účtenky #${id} (${puvodniCena} → ${kc(cena)} Kč)`;
    const storna = await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: id, klicPrefix: klic, poznamka });
    if (celkem > 0) {
      if (storna.length) {
        const vzor = storna[0];
        await evidence.zapsatPlatbu(client, { klic: klic + ':prijem', typ: 'prijem', castka: celkem, zpusob: vzor.zpusob,
          okolnosti: vzor.okolnosti, kontaktni: vzor.kontaktni, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: id, poznamka });
      } else if (['hotovost', 'karta', 'qr'].includes(prodej.platba)) {
        await evidence.zapsatPlatbu(client, { klic: klic + ':prijem', typ: 'prijem', castka: celkem, zpusob: prodej.platba,
          okolnosti: 'prodejna', kontaktni: true, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: id, poznamka });
      }
    }
    const novy = (await client.query(
      'UPDATE prodejna_prodeje SET polozky = $2, mezisoucet = $3, celkem = $4 WHERE id = $1 RETURNING *',
      [id, JSON.stringify(polozky), mezisoucet, celkem]
    )).rows[0];
    await client.query('INSERT INTO prodejna_opravy (prodej_id, popis, puvodni) VALUES ($1,$2,$3)',
      [id, poznamka, JSON.stringify({ polozky: prodej.polozky, mezisoucet: prodej.mezisoucet, celkem: prodej.celkem })]);
    await client.query('UPDATE prodejna_oprav_klice SET vysledek = $2 WHERE klic = $1', [opravaKlic, JSON.stringify(novy)]);
    await client.query('COMMIT');
    res.json(novy);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// DELETE /api/prodejna/:id – smazat záznam prodeje (oprava chyby)
// Smazání + uvolnění slevového kódu v jedné transakci. Nejde smazat účtenku
// výměny, účtenku s vratkou (vratka by ztratila vazbu a kontrolu vráceného
// množství) ani účtenku placenou poukazem (poukaz by zůstal vyčerpaný bez
// dokladu) - tam se použije vratka.
router.delete('/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ chyba: 'Neplatné číslo účtenky.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const prodej = (await client.query('SELECT id, platba, poukaz_kod, vytvoreno FROM prodejna_prodeje WHERE id = $1 FOR UPDATE', [id])).rows[0];
    if (!prodej) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: 'Prodej nenalezen.' }); }
    if (eetZamek.jeZamceny(prodej.vytvoreno) || await evidence.maUdalostEet(client, 'prodej', id)) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU }); }
    const vymenaVratka = (await client.query('SELECT id FROM vratky WHERE vymena_prodej_id = $1', [id])).rows[0];
    if (vymenaVratka) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: `Účtenka patří k výměně (vratka #${vymenaVratka.id}) a nejde smazat.` }); }
    const vratka = (await client.query('SELECT id FROM vratky WHERE prodej_id = $1 LIMIT 1', [id])).rows[0];
    if (vratka) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: `K účtence existuje vratka #${vratka.id} – účtenku nejde smazat.` }); }
    const poukaz = prodej.platba === 'poukaz' || prodej.poukaz_kod ||
      (await client.query('SELECT 1 FROM poukazy_pouziti WHERE prodej_id = $1 LIMIT 1', [id])).rows.length;
    if (poukaz) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Účtenka byla placená dárkovým poukazem – nejde smazat (poukaz by zůstal vyčerpaný). Použijte vratku a částku připište zpět na poukaz.' }); }
    // Doklad se smaže jako dřív (součty se nemění), v evidenci plateb ale
    // původní příjem zůstane a dostane navázané storno
    await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: id, klicPrefix: `smazani-prodeje:${id}`, poznamka: `Smazání účtenky #${id}` });
    await client.query('DELETE FROM prodejna_prodeje WHERE id = $1', [id]);
    // Smazaný prodej uvolní slevový kód akce (místo ve stropu se vrátí)
    await promo.uvolnit(client, { prodejId: id }, 'Smazání prodeje v pokladně');
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// ═══════════════════════════════
// VRATKY
// ═══════════════════════════════

// GET /api/prodejna/vratky/vse – všechny vratky
router.get('/vratky/vse', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM vratky ORDER BY vytvoreno DESC');
    // trvalý příznak nedokončené vratky objednávky hrazené poukazem (ceka_na_kredit / pravne_blokovano)
    for (const v of result.rows) {
      if (v.objednavka_id && !v.prodej_id) v.kredit_stav = await vratkyStrop.stavKreditu(pool, v.id).catch(() => null);
    }
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// Kontrola vracených položek proti navázanému prodeji/objednávce (vratka i výměna).
// Volat uvnitř transakce: zamkne zdrojový řádek. Vrací null, nebo { status, chyba }.
async function overitVracenePolozky(client, { prodej_id, objednavka_id, polozky }) {
  if (prodej_id || objednavka_id) {
    // FOR UPDATE na zdrojový řádek HNED po BEGIN a před čtením
    // existujících vratek - jinak by dvě souběžné vratky ke stejnému
    // prodeji/objednávce mohly obě vidět stejné "už vrácené množství" a
    // obě projít kontrolou (typický lost update). Objednávka se zamyká
    // stejným dotazem/pořadím jako při jejím zrušení (routes/objednavky.js),
    // takže vratka a zrušení téže objednávky se navzájem serializují místo
    // souběžné změny skladu.
    let zdrojovePolozky;
    if (prodej_id) {
      const prodej = await client.query('SELECT id, polozky FROM prodejna_prodeje WHERE id=$1 FOR UPDATE', [prodej_id]);
      if (!prodej.rows.length) {
        return { status: 404, chyba: 'Navázaný prodej nenalezen.' };
      }
      zdrojovePolozky = prodej.rows[0].polozky;
    } else {
      const objednavka = await client.query('SELECT id, stav FROM objednavky WHERE id = $1 FOR UPDATE', [objednavka_id]);
      if (!objednavka.rows.length) {
        return { status: 404, chyba: 'Navázaná objednávka nenalezena.' };
      }
      // Symetrie se zrušením objednávky (routes/objednavky.js): kdo z obou
      // (vratka/zrušení) získá zámek na objednávce první, ten "vyhrává" -
      // druhý pak vidí už změněný stav a je odmítnut. Bez tohoto by šlo na
      // už zrušenou objednávku (sklad už vrácen zrušením) vytvořit vratku,
      // která by sklad vrátila podruhé.
      if (objednavka.rows[0].stav === 'zrusena') {
        return { status: 409, chyba: 'Na zrušenou objednávku nelze vytvořit vratku.' };
      }
      const obj = await client.query('SELECT produkt_id, velikost, pocet FROM objednavky_polozky WHERE objednavka_id=$1', [objednavka_id]);
      zdrojovePolozky = obj.rows;
    }

    const mapaZdroj = new Map();
    for (const p of zdrojovePolozky) {
      const klic = `${p.produkt_id}_${p.velikost}`;
      mapaZdroj.set(klic, (mapaZdroj.get(klic) || 0) + Number(p.pocet));
    }

    const jizVracene = await client.query(
      `SELECT polozky FROM vratky WHERE ${prodej_id ? 'prodej_id = $1' : 'objednavka_id = $1'}`,
      [prodej_id || objednavka_id]
    );
    const mapaJizVraceno = new Map();
    for (const radek of jizVracene.rows) {
      for (const p of radek.polozky) {
        const klic = `${p.produkt_id}_${p.velikost}`;
        mapaJizVraceno.set(klic, (mapaJizVraceno.get(klic) || 0) + Number(p.pocet));
      }
    }

    const nyniPozadovano = new Map();
    for (const p of polozky) {
      const klic = `${p.produkt_id}_${p.velikost}`;
      const puvodniPocet = mapaZdroj.get(klic);
      if (!puvodniPocet) {
        return { status: 400, chyba: `Položka (produkt ${p.produkt_id}, vel. ${p.velikost}) nebyla součástí navázaného prodeje/objednávky.` };
      }
      const jizVracenoPocet = mapaJizVraceno.get(klic) || 0;
      const celkemNyni = (nyniPozadovano.get(klic) || 0) + p.pocet;
      if (jizVracenoPocet + celkemNyni > puvodniPocet) {
        return { status: 400, chyba: `Nelze vrátit víc kusů (produkt ${p.produkt_id}, vel. ${p.velikost}), než bylo prodáno/objednáno a ještě nevráceno.` };
      }
      nyniPozadovano.set(klic, celkemNyni);
    }
  }

  return null;
}

// POST /api/prodejna/vratky – vytvořit vratku
router.post('/vratky', async (req, res) => {
  const { prodej_id, objednavka_id, polozky, castka, duvod, vratit_na_sklad } = req.body;
  const zpusobVraceni = req.body.zpusob_vraceni || null;
  // Část `castka`, která je vrácené dopravné (oprávněné vrácení dopravy, ne hodnota zboží)
  const dopravne = req.body.dopravne == null || req.body.dopravne === '' ? 0 : Number(req.body.dopravne);
  if (!Number.isFinite(dopravne) || dopravne < 0) return res.status(400).json({ chyba: 'Neplatná částka dopravného.' });
  if (dopravne > 0 && (!objednavka_id || prodej_id || !['hotovost', 'karta', 'qr', 'prevod'].includes(zpusobVraceni) || dopravne > Number(castka) + 0.005)) {
    return res.status(400).json({ chyba: 'Dopravné jde vrátit jen u objednávky, penězi a nejvýš do částky vratky.' });
  }
  const od = new Date();
  if (!Array.isArray(polozky) || !polozky.length) {
    return res.status(400).json({ chyba: 'Chybí vracené položky.' });
  }
  if (zpusobVraceni && !ZPUSOBY_VRACENI.includes(zpusobVraceni)) {
    return res.status(400).json({ chyba: 'Neplatný způsob vrácení peněz.' });
  }
  if (castka == null || castka < 0) {
    return res.status(400).json({ chyba: 'Chybí částka k vrácení.' });
  }
  for (const p of polozky) {
    if (!p || !Number.isInteger(p.produkt_id) || p.velikost === undefined || p.velikost === null) {
      return res.status(400).json({ chyba: 'Neplatná položka k vrácení.' });
    }
    if (!Number.isInteger(p.pocet) || p.pocet <= 0) {
      return res.status(400).json({ chyba: 'Neplatný počet kusů k vrácení.' });
    }
  }

  if (Number(castka) > 0 && !zpusobVraceni) {
    return res.status(400).json({ chyba: 'Vyberte, jak byly peníze vráceny.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Opakované odeslání se stejným klíčem (výpadek, dvojklik) vrátí uloženou vratku
    const { vysledek, opakovane } = await evidence.jednou(client, 'vratka', req.body.klic, { prodej_id, objednavka_id, polozky, castka, zpusobVraceni, vratit_na_sklad, dopravne }, async () => {

    // Admin frontend není autorita - když je vratka navázaná na konkrétní
    // prodej/objednávku, ověřit položky proti tomu, co v ní skutečně bylo,
    // a proti tomu, co už se přes ni vrátilo dřív (opakované částečné vratky).
    // Bez vazby (ruční/historická oprava skladu bez zdroje) se ověřit nedá -
    // tam zůstává jen základní validace tvaru výše.
    const chybaPolozek = await overitVracenePolozky(client, { prodej_id, objednavka_id, polozky });
    if (chybaPolozek) throw new evidence.ChybaEvidence(chybaPolozek.status, chybaPolozek.chyba);
    // Stejné peníze nejde vrátit dvakrát: penězi jde vrátit nejvýš to, co na dokladu
    // opravdu přišlo (minus dřívější vrácení). Hlídá se u dokladů s evidencí plateb;
    // zdrojový řádek je zamčený (overitVracenePolozky), souběžné vratky se řadí.
    if (Number(castka) > 0 && ['hotovost', 'karta', 'qr', 'prevod'].includes(zpusobVraceni)) {
      const lze = await lzeVratitPenez(client, { prodejId: prodej_id, objednavkaId: objednavka_id });
      if (lze != null && Number(castka) > lze) {
        throw new evidence.ChybaEvidence(400, `Penězi jde vrátit nejvýš ${lze} Kč (tolik na dokladu přišlo a ještě se nevrátilo). Část placenou poukazem připište zpět na poukaz.`);
      }
    }

    // Dopravné: nejvýš zaplacená doprava objednávky minus dopravné vrácené dřívějšími vratkami (nejde vrátit dvakrát)
    if (dopravne > 0) {
      const o = (await client.query('SELECT doprava_cena FROM objednavky WHERE id = $1', [objednavka_id])).rows[0];
      const uz = Number((await client.query('SELECT COALESCE(SUM(dopravne), 0) AS s FROM vratky WHERE objednavka_id = $1', [objednavka_id])).rows[0].s);
      const zbyva = o && o.doprava_cena != null ? vratkyStrop.kc(Number(o.doprava_cena) - uz) : 0;
      if (dopravne > zbyva + 0.005) throw new evidence.ChybaEvidence(400, `Dopravné jde vrátit nejvýš ${Math.max(0, zbyva)} Kč (zaplacená doprava minus už vrácené dopravné).`);
    }

    // Společný strop (lib/vratkyStrop.js): u objednávky s kreditem poukazu nejvýš hodnota vrácených položek po slevách
    if (objednavka_id && !prodej_id && Number(castka) > 0 && ['hotovost', 'karta', 'qr', 'prevod'].includes(zpusobVraceni) && await vratkyStrop.maKreditniEvidenci(client, objednavka_id)) {
      const hodnota = await vratkyStrop.hodnotaPolozek(client, objednavka_id, polozky);
      if (hodnota == null || Number(castka) - dopravne > hodnota + 0.005) {
        throw new evidence.ChybaEvidence(400, `Hodnota vracených položek po slevách je ${hodnota == null ? 'neznámá' : hodnota + ' Kč'} – peníze a kredit k vratce dohromady nesmí být vyšší.`);
      }
    }

    const vratka = await client.query(
      'INSERT INTO vratky (prodej_id, objednavka_id, polozky, castka, duvod, vraceno_na_sklad, zpusob_vraceni, dopravne) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *',
      [prodej_id || null, objednavka_id || null, JSON.stringify(polozky), castka, duvod || null, vratit_na_sklad !== false, zpusobVraceni, dopravne]
    );
    await zapsatVraceniPenez(client, vratka.rows[0], { prodejId: prodej_id, objednavkaId: objednavka_id });
    await eetUdalosti.zaznamenat(client, { zdroj_typ: 'vratka', zdroj_id: vratka.rows[0].id, klic: 'vratka' });

    // Pokud se má zboží vrátit zpět na sklad, naskladníme ho
    if (vratit_na_sklad !== false) {
      for (const p of polozky) {
        await client.query(`
          INSERT INTO sklad (produkt_id, velikost, pocet_kusu)
          VALUES ($1, $2, $3)
          ON CONFLICT (produkt_id, velikost)
          DO UPDATE SET pocet_kusu = sklad.pocet_kusu + $3
        `, [p.produkt_id, p.velikost, p.pocet]);
        await client.query(`
          INSERT INTO pohyby_skladu (produkt_id, velikost, typ, pocet, poznamka)
          VALUES ($1, $2, 'vratka', $3, $4)
        `, [p.produkt_id, p.velikost, p.pocet, `Vratka #${vratka.rows[0].id}`]);
      }
    }
    return vratka.rows[0];
    });

    await client.query('COMMIT');
    const eet = await eetFronta.stavPoUlozeni(pool, [['vratka', vysledek.id]], { od });
    res.json({ ...vysledek, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// Kolik peněz jde ještě vrátit k účtence / objednávce. null = doklad bez evidence
// plateb (vzniklý před ní) - tam se strop nehlídá, nic se nedopočítává.
// vyjmoutVratkuId: při opravě UŽ EXISTUJÍCÍ vratky (ne při vzniku nové) vyloučí jejím vlastní
// dřívější vrácení ze součtu "už vráceno" - jinak by se vlastní částka této vratky počítala
// jako překážka tomu, aby prošla oprava TÉTO SAMÉ vratky na jinou částku. U evidovaných dokladů
// (platby) i starších bez evidence (vratky.castka) - obojí čte tahle jedna výjimka v SQL.
async function lzeVratitPenez(client, { prodejId, objednavkaId, vyjmoutVratkuId }) {
  if (prodejId) {
    const vyjmout = Number.isInteger(vyjmoutVratkuId) ? vyjmoutVratkuId : null;
    const r = (await client.query(`SELECT
        (SELECT COUNT(*) FROM platby WHERE zdroj_typ = 'prodej' AND zdroj_id = $1 AND typ = 'prijem') AS s_evidenci,
        (SELECT COALESCE(SUM(CASE typ WHEN 'prijem' THEN castka ELSE -castka END), 0) FROM platby
          WHERE zdroj_typ = 'prodej' AND zdroj_id = $1 AND typ IN ('prijem', 'storno_prijmu')) AS prijato,
        (SELECT COALESCE(SUM(CASE p.typ WHEN 'vraceni' THEN p.castka ELSE -p.castka END), 0) FROM platby p JOIN vratky v ON v.id = p.zdroj_id
          WHERE p.zdroj_typ = 'vratka' AND p.typ IN ('vraceni', 'storno_vraceni') AND v.prodej_id = $1
          AND ($2::int IS NULL OR v.id <> $2)) AS vraceno`, [prodejId, vyjmout])).rows[0];
    if (Number(r.s_evidenci) === 0) {
      // účtenka placená jen poukazem (s evidencí kreditu) = penězi se nevrací nic
      const kreditem = (await client.query("SELECT 1 FROM kredit_pohyby WHERE zdroj_typ = 'prodej' AND zdroj_id = $1 AND typ = 'cerpani' LIMIT 1", [prodejId])).rows.length;
      if (kreditem) return 0;
      // Účtenka z doby před evidencí: strop podle dokladu - penězi přišlo „celkem“, jen když
      // se platilo penězi (u poukazu nic, u doplatku jen doplatek), minus dřívější vratky
      const d = (await client.query(`SELECT pr.platba, pr.celkem,
          (SELECT COALESCE(SUM(v.castka), 0) FROM vratky v WHERE v.prodej_id = pr.id AND COALESCE(v.zpusob_vraceni, '') <> 'vymena'
            AND ($2::int IS NULL OR v.id <> $2)) AS vraceno
        FROM prodejna_prodeje pr WHERE pr.id = $1`, [prodejId, vyjmout])).rows[0];
      if (!d) return null;
      const penezi = ['hotovost', 'karta', 'qr', 'prevod'].includes(d.platba) ? Number(d.celkem) : 0;
      return Math.max(0, evidence.kc(penezi - Number(d.vraceno)));
    }
    return Math.max(0, evidence.kc(Number(r.prijato) - Number(r.vraceno)));
  }
  if (objednavkaId) {
    const s = (await client.query(`SELECT (SELECT COUNT(*) FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1 AND typ = 'prijem')
      + (SELECT COUNT(*) FROM platby_prirazeni pr WHERE objednavka_id = $1 AND NOT EXISTS (SELECT 1 FROM platby_prirazeni_storna st WHERE st.prirazeni_id = pr.id)) AS n`, [objednavkaId])).rows[0];
    if (Number(s.n) === 0) {
      // objednávka uhrazená jen kreditem poukazu u pultu: penězi se nevrací nic (kredit jde zpět na poukaz)
      if (await evidence.kreditUPultu(client, objednavkaId) > 0) return 0;
      return null;
    }
    // strop = skutečně přijaté peníze po odečtení dřívějších vratek, bez kreditu poukazu
    return evidence.prijatoPenezi(client, objednavkaId);
  }
  return null;
}

// Vrácené peníze z vratky do evidence plateb (hotově/kartou/QR u pultu, převodem
// na dálku). U výměny bez vrácení peněz ('vymena') a nulové částky nic.
async function zapsatVraceniPenez(client, vratka, { prodejId, objednavkaId }) {
  const castka = Number(vratka.castka);
  if (!(castka > 0) || !['hotovost', 'karta', 'qr', 'prevod'].includes(vratka.zpusob_vraceni)) return null;
  const puvodni = prodejId
    ? (await client.query("SELECT id FROM platby WHERE zdroj_typ = 'prodej' AND zdroj_id = $1 AND typ = 'prijem' ORDER BY id LIMIT 1", [prodejId])).rows[0]
    : objednavkaId ? (await client.query("SELECT id FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1 AND typ = 'prijem' ORDER BY id LIMIT 1", [objednavkaId])).rows[0] : null;
  const naDalku = vratka.zpusob_vraceni === 'prevod';
  const dedi = await evidence.kontextVraceni(client, puvodni && puvodni.id);
  return evidence.zapsatPlatbu(client, { klic: `vratka:${vratka.id}:vraceni`, typ: 'vraceni', castka, zpusob: vratka.zpusob_vraceni,
    okolnosti: dedi ? dedi.okolnosti : naDalku ? 'eshop' : 'prodejna', kontaktni: dedi ? dedi.kontaktni : !naDalku, prijato_at: vratka.vytvoreno, zdroj_typ: 'vratka', zdroj_id: vratka.id,
    vraci_id: puvodni ? puvodni.id : null });
}

// ═══════════════════════════════
// VÝMĚNA ZBOŽÍ (lib/vymena.js)
// ═══════════════════════════════

// POST /api/prodejna/vymeny – výměna v jedné transakci: vrácené zboží na sklad
// (vratka navázaná na původní účtenku), nové zboží ze skladu (nový prodej se
// zápočtem), do tržeb jen doplatek / vrácený rozdíl.
// { prodej_id, vracene: [...], nove: [...], zapocet, platba, hotovost_prijato?, duvod?, zakaznik? }
router.post('/vymeny', async (req, res) => {
  const b = req.body || {};
  const prodejId = Number(b.prodej_id);
  const v = vymena.pripravitVymenu({ prodej_id: prodejId, vracene: b.vracene, nove: b.nove, zapocet: b.zapocet, platba: b.platba });
  if (v.chyba) return res.status(400).json({ chyba: v.chyba });
  const od = new Date();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { vysledek, opakovane } = await evidence.jednou(client, 'vymena', b.klic,
      { prodejId, vracene: b.vracene, nove: b.nove, zapocet: b.zapocet, platba: b.platba, hotovost_prijato: b.hotovost_prijato || null, ...(b.kontakt ? { kontakt: b.kontakt } : {}) }, async () => {
    // původní účtenka: zamknout a ověřit, že vrácené kusy na ní byly a ještě nebyly vrácené
    const chybaVracenych = await overitVracenePolozky(client, { prodej_id: prodejId, polozky: b.vracene });
    if (chybaVracenych) throw new evidence.ChybaEvidence(chybaVracenych.status, chybaVracenych.chyba);
    // Pravidlo: rozdíl ve prospěch zákazníka jde vyplatit penězi jen do výše peněz, které na
    // původní účtence opravdu přišly (minus dřívější vratky a výměny). Hodnotu zaplacenou
    // poukazem nebo darovaným kreditem penězi vyplatit nejde - vrací se připsáním na poukaz.
    // Původní účtenka je zamčená (overitVracenePolozky), souběžné operace se řadí.
    if (v.vraceno > 0) {
      const lze = await lzeVratitPenez(client, { prodejId });
      if (lze != null && v.vraceno > lze) {
        throw new evidence.ChybaEvidence(400, `Penězi jde při výměně vrátit nejvýš ${lze} Kč (tolik na původní účtence přišlo penězi a ještě se nevrátilo). Zbytek zaplacený poukazem připište zpět na poukaz.`);
      }
    }

    // nové zboží ze skladu (zámek řádku, ať ho souběžně neprodá pokladna)
    for (const p of b.nove) {
      const r = await client.query('SELECT pocet_kusu FROM sklad WHERE produkt_id = $1 AND velikost = $2 FOR UPDATE', [p.produkt_id, String(p.velikost)]);
      if (!r.rows.length || Number(r.rows[0].pocet_kusu) < p.pocet) {
        throw new evidence.ChybaEvidence(400, `${p.nazev || 'Nové zboží'} vel. ${p.velikost} není skladem v potřebném počtu.`);
      }
    }

    const platbaProdeje = v.doplatek > 0 ? b.platba : 'vymena';
    const prijato = platbaProdeje === 'hotovost' && Number(b.hotovost_prijato) > 0 ? Number(b.hotovost_prijato) : null;
    const prodej = (await client.query(
      `INSERT INTO prodejna_prodeje (zakaznik, platba, poznamka, polozky, celkem, mezisoucet, sleva, hotovost_prijato, hotovost_vraceno, vymena_castka)
       VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9) RETURNING *`,
      [b.zakaznik || null, platbaProdeje, `Výměna za zboží z účtenky #${prodejId}`, JSON.stringify(b.nove), v.doplatek, v.noveCelkem,
       prijato, prijato != null ? Math.max(0, prijato - v.doplatek) : null, v.kredit]
    )).rows[0];

    const vratka = (await client.query(
      `INSERT INTO vratky (prodej_id, polozky, castka, duvod, vraceno_na_sklad, zpusob_vraceni, hodnota_zbozi, vymena_prodej_id)
       VALUES ($1,$2,$3,$4,true,$5,$6,$7) RETURNING *`,
      [prodejId, JSON.stringify(b.vracene), v.vraceno, b.duvod ? String(b.duvod).slice(0, 300) : 'Výměna',
       v.vraceno > 0 ? b.platba : 'vymena', v.zapocet, prodej.id]
    )).rows[0];

    for (const p of b.vracene) {
      await client.query(`INSERT INTO sklad (produkt_id, velikost, pocet_kusu) VALUES ($1, $2, $3)
        ON CONFLICT (produkt_id, velikost) DO UPDATE SET pocet_kusu = sklad.pocet_kusu + $3`, [p.produkt_id, String(p.velikost), p.pocet]);
      await client.query(`INSERT INTO pohyby_skladu (produkt_id, velikost, typ, pocet, poznamka) VALUES ($1, $2, 'vratka', $3, $4)`,
        [p.produkt_id, String(p.velikost), p.pocet, `Výměna – vratka #${vratka.id}`]);
    }
    for (const p of b.nove) {
      await client.query('UPDATE sklad SET pocet_kusu = pocet_kusu - $3 WHERE produkt_id = $1 AND velikost = $2', [p.produkt_id, String(p.velikost), p.pocet]);
      await client.query(`INSERT INTO pohyby_skladu (produkt_id, velikost, typ, pocet, poznamka) VALUES ($1, $2, 'prodej', $3, $4)`,
        [p.produkt_id, String(p.velikost), p.pocet, `Výměna – účtenka #${prodej.id}`]);
    }

    // Evidence plateb: jen skutečné peníze - doplatek, nebo vrácený rozdíl (zápočet není platba)
    if (v.doplatek > 0) {
      const { kontaktni, kontakt_zdroj } = evidence.urcitKontakt({ zpusob: b.platba, kontakt: b.kontakt, odvozeno: b.platba !== 'prevod' });
      await evidence.zapsatPlatbu(client, { klic: `prodej:vymena-${prodej.id}:prijem`, typ: 'prijem', castka: v.doplatek, zpusob: b.platba,
        okolnosti: kontaktni ? 'prodejna' : 'eshop', kontaktni, kontakt_zdroj, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id });
    }
    await zapsatVraceniPenez(client, vratka, { prodejId });
    // jedna operace = jedna zpráva: doplatek (+) nebo vrácený rozdíl (−), zápočet se neeviduje
    await eetUdalosti.zaznamenat(client, { zdroj_typ: v.doplatek > 0 ? 'prodej' : 'vratka', zdroj_id: v.doplatek > 0 ? prodej.id : vratka.id,
      klic: 'vymena', zdroje: [['prodej', prodej.id], ['vratka', vratka.id]] });
    return { prodej, vratka };
    });

    await client.query('COMMIT');
    const eet = await eetFronta.stavPoUlozeni(pool, [['prodej', vysledek.prodej.id], ['vratka', vysledek.vratka.id]], { od });
    res.json({ ...vysledek, ...(opakovane ? { opakovane: true } : {}), ...(eet ? { eet } : {}) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err instanceof evidence.ChybaEvidence) return res.status(err.status).json({ chyba: err.chyba });
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// Převod na výměnu v evidenci plateb: původní záznamy zůstanou, stornují se
// a zapíše se skutečnost (doplatek / vrácený rozdíl). Doklady bez evidence
// (vzniklé před jejím zavedením) se nedoplňují.
async function opravitEvidenciPrevodu(client, { prodej, vratka, novyProdej, novaVratka }) {
  const klic = `prevod:${vratka.id}-${prodej.id}`;
  const poznamka = `Převod na výměnu (vratka #${vratka.id}, účtenka #${prodej.id})`;
  const storPrijmy = await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: prodej.id, klicPrefix: klic, poznamka });
  if (storPrijmy.length && Number(novyProdej.celkem) > 0) {
    const vzor = storPrijmy[0];
    await evidence.zapsatPlatbu(client, { klic: klic + ':prijem', typ: 'prijem', castka: novyProdej.celkem, zpusob: vzor.zpusob,
      okolnosti: vzor.okolnosti, kontaktni: vzor.kontaktni, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id, poznamka });
  }
  const vraceni = (await client.query(
    `SELECT p.* FROM platby p WHERE p.zdroj_typ = 'vratka' AND p.zdroj_id = $1 AND p.typ = 'vraceni'
       AND NOT EXISTS (SELECT 1 FROM platby s WHERE s.opravuje_id = p.id) ORDER BY p.id`, [vratka.id])).rows;
  for (const r of vraceni) {
    await evidence.zapsatPlatbu(client, { klic: `${klic}:storno-vraceni:${r.id}`, typ: 'storno_vraceni', castka: r.castka, zpusob: r.zpusob,
      okolnosti: r.okolnosti, kontaktni: r.kontaktni, kontakt_zdroj: r.kontakt_zdroj, zdroj_typ: 'vratka', zdroj_id: vratka.id, opravuje_id: r.id, poznamka });
  }
  if (vraceni.length && Number(novaVratka.castka) > 0 && ['hotovost', 'karta', 'qr', 'prevod'].includes(novaVratka.zpusob_vraceni)) {
    const naDalku = novaVratka.zpusob_vraceni === 'prevod';
    const dedi = await evidence.kontextVraceni(client, vraceni[0].vraci_id);
    await evidence.zapsatPlatbu(client, { klic: klic + ':vraceni', typ: 'vraceni', castka: novaVratka.castka, zpusob: novaVratka.zpusob_vraceni,
      okolnosti: dedi ? dedi.okolnosti : naDalku ? 'eshop' : 'prodejna', kontaktni: dedi ? dedi.kontaktni : !naDalku, prijato_at: vratka.vytvoreno, zdroj_typ: 'vratka', zdroj_id: vratka.id, poznamka });
  }
}

// POST /api/prodejna/vymeny/prevest { vratka_id, prodej_id } – dodatečně zapsat,
// že vratka a pozdější prodej byly jedna výměna (dřív se výměna jinak zadat
// nedala). Sklad se nemění (už proběhl), přepočítají se jen částky: prodej =
// doplatek, vratka = vrácený rozdíl. Původní hodnoty jdou do prodejna_opravy.
router.post('/vymeny/prevest', async (req, res) => {
  const vratkaId = Number(req.body && req.body.vratka_id);
  const prodejId = Number(req.body && req.body.prodej_id);
  if (!Number.isInteger(vratkaId) || !Number.isInteger(prodejId)) return res.status(400).json({ chyba: 'Zadejte číslo vratky a účtenky nového nákupu.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vratka = (await client.query('SELECT * FROM vratky WHERE id = $1 FOR UPDATE', [vratkaId])).rows[0];
    const prodej = (await client.query('SELECT * FROM prodejna_prodeje WHERE id = $1 FOR UPDATE', [prodejId])).rows[0];
    if (!vratka || !prodej) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: !vratka ? `Vratka #${vratkaId} neexistuje.` : `Účtenka #${prodejId} neexistuje.` }); }
    if (eetZamek.jeZamceny(prodej.vytvoreno) || eetZamek.jeZamceny(vratka.vytvoreno)
      || await evidence.maUdalostEet(client, 'prodej', prodej.id) || await evidence.maUdalostEet(client, 'vratka', vratka.id)) {
      await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    }
    const jinaVymena = (await client.query('SELECT id FROM vratky WHERE vymena_prodej_id = $1', [prodejId])).rows[0];
    if (jinaVymena) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: `Účtenka #${prodejId} už patří k výměně (vratka #${jinaVymena.id}).` }); }
    const p = vymena.prevodNaVymenu(vratka, prodej);
    if (p.chyba) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: p.chyba }); }

    const novyProdej = (await client.query(
      `UPDATE prodejna_prodeje SET celkem = $2, vymena_castka = $3, hotovost_prijato = NULL, hotovost_vraceno = NULL,
         platba = CASE WHEN $2::numeric = 0 THEN 'vymena' ELSE platba END,
         poznamka = TRIM(BOTH ' ' FROM COALESCE(poznamka, '') || ' ' || $4)
       WHERE id = $1 RETURNING *`,
      [prodejId, p.prodejCelkem, p.kredit, `Výměna za zboží z vratky #${vratkaId}${vratka.prodej_id ? ' (účtenka #' + vratka.prodej_id + ')' : ''}.`]
    )).rows[0];
    const novaVratka = (await client.query(
      'UPDATE vratky SET castka = $2, hodnota_zbozi = $3, zpusob_vraceni = $4, vymena_prodej_id = $5 WHERE id = $1 RETURNING *',
      [vratkaId, p.vratkaCastka, Number(vratka.castka), p.zpusobVraceni, prodejId]
    )).rows[0];
    await opravitEvidenciPrevodu(client, { prodej, vratka, novyProdej, novaVratka });
    await client.query('INSERT INTO prodejna_opravy (prodej_id, vratka_id, popis, puvodni) VALUES ($1,$2,$3,$4)', [
      prodejId, vratkaId,
      `Převod na výměnu: účtenka #${prodejId} ${Number(prodej.celkem)} → ${p.prodejCelkem} Kč (zápočet ${p.kredit} Kč), vratka #${vratkaId} ${Number(vratka.castka)} → ${p.vratkaCastka} Kč`,
      JSON.stringify({
        prodej: { celkem: prodej.celkem, platba: prodej.platba, hotovost_prijato: prodej.hotovost_prijato, hotovost_vraceno: prodej.hotovost_vraceno, poznamka: prodej.poznamka },
        vratka: { castka: vratka.castka, zpusob_vraceni: vratka.zpusob_vraceni }
      })
    ]);
    await client.query('COMMIT');
    res.json({ prodej: novyProdej, vratka: novaVratka, ...p });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// DELETE /api/prodejna/vratky/:id – HARD DELETE zakázán. Vratka je od vytvoření
// immutable auditní stopa - smazáním jen záznamu (bez odpovídající úpravy
// skladu) by šlo obejít kontrolu už vráceného množství při další vratce a
// zároveň "oslepit" kontrolu při zrušení objednávky (ta se dívá právě do
// téhle tabulky), takže by cancellation mohla sklad vrátit podruhé. Skutečné
// storno vratky (s korekcí skladu) je samostatný workflow pro pozdější etapu.
router.delete('/vratky/:id', async (req, res) => {
  try {
    const vratka = await pool.query('SELECT id FROM vratky WHERE id=$1', [req.params.id]);
    if (!vratka.rows.length) {
      return res.status(404).json({ chyba: 'Vratka nenalezena.' });
    }
    return res.status(409).json({ chyba: 'Provedenou vratku nelze smazat. Pro opravu je nutné použít storno vratky.' });
  } catch (err) {
    res.status(500).json({ chyba: err.message });
  }
});

// POST /api/prodejna/vymeny/:vratka_id/zrusit-zapocet { index, cena, platba, zpusob_vraceni }
// Zruší finanční zápočet u dřív zadané výměny (vratka + účtenka s vymena_castka > 0),
// když ve skutečnosti nešlo o zápočet zboží, ale o DVĚ NEZÁVISLÉ platby (např. vrácení
// peněz na kartu + samostatný nový nákup v hotovosti). Opraví v jedné transakci:
//   - cenu položky na nové účtence (index/cena) a z ní přepočítané mezisoučet/celkem,
//   - vymena_castka na 0 (účtenka přestává být "placená zápočtem"),
//   - skutečný způsob platby nové účtenky a skutečný způsob vrácení u vratky,
//   - evidenci plateb (storno chybného zápisu + nový se skutečností).
// Vazba vratka.vymena_prodej_id ZŮSTÁVÁ - slouží už jen jako informativní odkaz v
// adminu ("🔄 výměna za účtenku #..."), nic nepočítá: uzávěrka (hotovostVPokladne
// v admin.html) i tisk účtenky čtou výhradně vymena_castka/celkem/platba/
// zpusob_vraceni, takže po vynulování zápočtu žádný report už žádný zápočet
// nevykáže - ponechaný odkaz nemůže způsobit další (skryté) finanční spárování.
// Pojistka proti duplicitní opravě: vyžaduje vymena_castka > 0 (po první opravě je
// 0, druhé volání se tedy samo odmítne). Sklad se nemění - zboží se fyzicky
// přesunulo už při původním zápisu výměny, tahle oprava je čistě finanční/evidenční.
// Limit PŮVODNÍ účtenky (vratka.prodej_id, odkud se vracelo zboží): vratka.castka se
// touhle opravou neposouvá, jen dostane skutečný zpusob_vraceni, takže se ověřuje
// proti stropu BEZ téhle vratky (lzeVratitPenez + její vlastní částka zpět) - selže,
// jen když mezitím vznikla jiná vratka/platba, která skutečný prostor na #prodej_id
// snížila pod tuhle částku.
// Historie původního dokladu zůstává (prodejna_prodeje/vratky se jen aktualizují,
// smazání zakázáno jinde; původní hodnoty jdou navíc do prodejna_opravy).
router.post('/vymeny/:vratka_id/zrusit-zapocet', async (req, res) => {
  const vratkaId = Number(req.params.vratka_id);
  const index = Number(req.body && req.body.index);
  const cena = Number(req.body && req.body.cena);
  const platba = String((req.body && req.body.platba) || '');
  const zpusobVraceni = String((req.body && req.body.zpusob_vraceni) || '');
  if (!Number.isInteger(vratkaId)) return res.status(400).json({ chyba: 'Neplatné číslo vratky.' });
  if (!Number.isInteger(index) || index < 0) return res.status(400).json({ chyba: 'Neplatný index položky.' });
  if (!Number.isFinite(cena) || cena < 0 || cena > 1e6) return res.status(400).json({ chyba: 'Neplatná cena.' });
  if (!['hotovost', 'karta', 'qr'].includes(platba)) return res.status(400).json({ chyba: 'Vyberte skutečný způsob platby nové účtenky.' });
  if (!vymena.PLATBY.includes(zpusobVraceni)) return res.status(400).json({ chyba: 'Vyberte skutečný způsob vrácení peněz.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vratka = (await client.query('SELECT * FROM vratky WHERE id = $1 FOR UPDATE', [vratkaId])).rows[0];
    if (!vratka) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: `Vratka #${vratkaId} neexistuje.` }); }
    if (!vratka.vymena_prodej_id) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: `Vratka #${vratkaId} není výměna se zápočtem.` }); }
    const prodej = (await client.query('SELECT * FROM prodejna_prodeje WHERE id = $1 FOR UPDATE', [vratka.vymena_prodej_id])).rows[0];
    if (!prodej) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: `Účtenka #${vratka.vymena_prodej_id} neexistuje.` }); }
    // Ověření skutečného stavu DB těsně před zápisem (uvnitř zamčené transakce) +
    // pojistka proti duplicitní opravě: bez zápočtu není co rušit (ať už od začátku,
    // nebo proto, že tahle oprava už jednou proběhla).
    if (!(Number(prodej.vymena_castka) > 0)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ chyba: `Účtenka #${prodej.id} nemá žádný zápočet ke zrušení (možná je to oprava podruhé).` });
    }
    if (eetZamek.jeZamceny(prodej.vytvoreno) || eetZamek.jeZamceny(vratka.vytvoreno)
      || await evidence.maUdalostEet(client, 'prodej', prodej.id) || await evidence.maUdalostEet(client, 'vratka', vratka.id)) {
      await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    }
    // Skutečný strop PŮVODNÍ účtenky (vratka.prodej_id, odkud se vracelo zboží - ne ta
    // nová se zápočtem): tahle oprava sama částku vratky neposouvá, jen jí dá skutečný
    // způsob vrácení. lzeVratitPenez počítá "už vrácené" i z evidence plateb (platby,
    // ne vratky.castka) - vlastní dřívější záznam téhle vratky je proto potřeba vyjmout
    // přes vyjmoutVratkuId (ne dočasným vynulováním vratky.castka, to by u evidovaného
    // dokladu vraceno vůbec neovlivnilo). Selže, jen když mezitím vznikla JINÁ vratka
    // nebo platba, která skutečný prostor na #403 snížila pod tuhle částku.
    if (Number(vratka.castka) > 0 && ['hotovost', 'karta', 'qr', 'prevod'].includes(zpusobVraceni) && vratka.prodej_id) {
      const lze = await lzeVratitPenez(client, { prodejId: vratka.prodej_id, vyjmoutVratkuId: vratkaId });
      if (lze != null && Number(vratka.castka) > lze) {
        await client.query('ROLLBACK');
        return res.status(409).json({ chyba: `Penězi jde na účtenku #${vratka.prodej_id} vrátit nejvýš ${lze} Kč (mezitím se z ní vrátilo víc, než když vratka #${vratkaId} vznikla).` });
      }
    }
    const polozky = Array.isArray(prodej.polozky) ? prodej.polozky.slice() : [];
    if (!polozky[index]) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Položka s tímto indexem neexistuje.' }); }
    polozky[index] = { ...polozky[index], cena: kc(cena) };
    const mezisoucet = kc(polozky.reduce((s, p) => s + Number(p.pocet) * Number(p.cena), 0));
    const sleva = Number(prodej.sleva) || 0;
    if (sleva > mezisoucet) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Nová cena je nižší než zadaná sleva na účtence – opravte nejdřív slevu.' }); }
    const celkem = kc(mezisoucet - sleva);

    const klic = `zruseni-zapoctu:${vratkaId}:${prodej.id}:${Date.now()}`;
    const poznamka = `Zrušení zápočtu výměny (vratka #${vratkaId} ↔ účtenka #${prodej.id}): dvě nezávislé platby, ne zápočet zboží.`;

    const storna = await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: prodej.id, klicPrefix: klic + ':prodej', poznamka });
    if (celkem > 0) {
      if (storna.length) {
        const vzor = storna[0];
        await evidence.zapsatPlatbu(client, { klic: klic + ':prodej:prijem', typ: 'prijem', castka: celkem, zpusob: platba,
          okolnosti: vzor.okolnosti, kontaktni: vzor.kontaktni, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id, poznamka });
      } else {
        await evidence.zapsatPlatbu(client, { klic: klic + ':prodej:prijem', typ: 'prijem', castka: celkem, zpusob: platba,
          okolnosti: 'prodejna', kontaktni: true, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id, poznamka });
      }
    }

    const vraceniStara = (await client.query(
      `SELECT p.* FROM platby p WHERE p.zdroj_typ = 'vratka' AND p.zdroj_id = $1 AND p.typ = 'vraceni'
         AND NOT EXISTS (SELECT 1 FROM platby s WHERE s.opravuje_id = p.id) ORDER BY p.id`, [vratkaId])).rows;
    for (const r of vraceniStara) {
      await evidence.zapsatPlatbu(client, { klic: `${klic}:vratka:storno:${r.id}`, typ: 'storno_vraceni', castka: r.castka, zpusob: r.zpusob,
        okolnosti: r.okolnosti, kontaktni: r.kontaktni, zdroj_typ: 'vratka', zdroj_id: vratkaId, opravuje_id: r.id, poznamka });
    }
    if (Number(vratka.castka) > 0) {
      const naDalku = zpusobVraceni === 'prevod';
      await evidence.zapsatPlatbu(client, { klic: `${klic}:vratka:vraceni`, typ: 'vraceni', castka: Number(vratka.castka), zpusob: zpusobVraceni,
        okolnosti: naDalku ? 'eshop' : 'prodejna', kontaktni: !naDalku, prijato_at: vratka.vytvoreno, zdroj_typ: 'vratka', zdroj_id: vratkaId, poznamka });
    }

    const novyProdej = (await client.query(
      `UPDATE prodejna_prodeje SET polozky = $2, mezisoucet = $3, celkem = $4, vymena_castka = 0, platba = $5 WHERE id = $1 RETURNING *`,
      [prodej.id, JSON.stringify(polozky), mezisoucet, celkem, platba]
    )).rows[0];
    const novaVratka = (await client.query(
      'UPDATE vratky SET zpusob_vraceni = $2, castka = $3 WHERE id = $1 RETURNING *', [vratkaId, zpusobVraceni, Number(vratka.castka)]
    )).rows[0];

    await client.query('INSERT INTO prodejna_opravy (prodej_id, vratka_id, popis, puvodni) VALUES ($1,$2,$3,$4)', [
      prodej.id, vratkaId, poznamka,
      JSON.stringify({
        prodej: { polozky: prodej.polozky, mezisoucet: prodej.mezisoucet, celkem: prodej.celkem, vymena_castka: prodej.vymena_castka, platba: prodej.platba },
        vratka: { zpusob_vraceni: vratka.zpusob_vraceni }
      })
    ]);
    await client.query('COMMIT');
    res.json({ prodej: novyProdej, vratka: novaVratka });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

// POST /api/prodejna/vymeny/:vratka_id/odpojit { index, cena, castka, zpusob_vraceni }
// Druhá oprava TÉHOŽ omylu - PO zrušení zápočtu (zrusit-zapocet už proběhlo,
// vymena_castka je 0 - podmínka níž), ale do formuláře se tenkrát zapsala špatná
// cena položky na účtence A vratka si navíc ponechala svou PŮVODNÍ castka (z
// doby chybného zápočtu, ne skutečnou vrácenou částku). Opraví v jedné transakci:
//   - cenu položky na #vymena_prodej_id (index/cena) a z ní mezisoučet/celkem,
//   - skutečnou úhradu účtenky (platba),
//   - castka a zpusob_vraceni u vratky na skutečnou částku/způsob,
//   - vymena_prodej_id na NULL - doklady přestávají být propojené i informativně.
// Limit PŮVODNÍ účtenky (vratka.prodej_id, odkud se vracelo zboží) se ověřuje vůči
// NOVÉ castka (ne vůči staré, už jednou schválené), stejným vyjmoutVratkuId jako
// zrusit-zapocet, viz komentář tam. Sklad se nemění, historie (prodejna_opravy)
// zůstává, EET zámek/událost na obou dokladech se hlídá stejně.
router.post('/vymeny/:vratka_id/odpojit', async (req, res) => {
  const vratkaId = Number(req.params.vratka_id);
  const index = Number(req.body && req.body.index);
  const cena = Number(req.body && req.body.cena);
  const platba = String((req.body && req.body.platba) || '');
  const castka = Number(req.body && req.body.castka);
  const zpusobVraceni = String((req.body && req.body.zpusob_vraceni) || '');
  if (!Number.isInteger(vratkaId)) return res.status(400).json({ chyba: 'Neplatné číslo vratky.' });
  if (!Number.isInteger(index) || index < 0) return res.status(400).json({ chyba: 'Neplatný index položky.' });
  if (!Number.isFinite(cena) || cena < 0 || cena > 1e6) return res.status(400).json({ chyba: 'Neplatná cena.' });
  if (!['hotovost', 'karta', 'qr'].includes(platba)) return res.status(400).json({ chyba: 'Vyberte skutečný způsob platby účtenky.' });
  if (!Number.isFinite(castka) || castka < 0 || castka > 1e6) return res.status(400).json({ chyba: 'Neplatná částka vratky.' });
  if (!vymena.PLATBY.includes(zpusobVraceni)) return res.status(400).json({ chyba: 'Vyberte skutečný způsob vrácení peněz.' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const vratka = (await client.query('SELECT * FROM vratky WHERE id = $1 FOR UPDATE', [vratkaId])).rows[0];
    if (!vratka) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: `Vratka #${vratkaId} neexistuje.` }); }
    if (!vratka.vymena_prodej_id) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: `Vratka #${vratkaId} není navázaná na výměnu (možná je to oprava podruhé).` }); }
    const prodej = (await client.query('SELECT * FROM prodejna_prodeje WHERE id = $1 FOR UPDATE', [vratka.vymena_prodej_id])).rows[0];
    if (!prodej) { await client.query('ROLLBACK'); return res.status(404).json({ chyba: `Účtenka #${vratka.vymena_prodej_id} neexistuje.` }); }
    if (Number(prodej.vymena_castka) > 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ chyba: `Účtenka #${prodej.id} má ještě nevyřešený zápočet – nejdřív použijte opravu zápočtu (zrusit-zapocet).` });
    }
    if (eetZamek.jeZamceny(prodej.vytvoreno) || eetZamek.jeZamceny(vratka.vytvoreno)
      || await evidence.maUdalostEet(client, 'prodej', prodej.id) || await evidence.maUdalostEet(client, 'vratka', vratka.id)) {
      await client.query('ROLLBACK'); return res.status(409).json({ chyba: eetZamek.CHYBA_ZAMKU });
    }
    // Limit PŮVODNÍ účtenky (vratka.prodej_id) vůči NOVÉ castka - vyjmoutVratkuId vyloučí
    // vlastní dřívější záznam téhle vratky z "už vráceno" (viz zrusit-zapocet).
    if (Number(castka) > 0 && ['hotovost', 'karta', 'qr', 'prevod'].includes(zpusobVraceni) && vratka.prodej_id) {
      const lze = await lzeVratitPenez(client, { prodejId: vratka.prodej_id, vyjmoutVratkuId: vratkaId });
      if (lze != null && Number(castka) > lze) {
        await client.query('ROLLBACK');
        return res.status(409).json({ chyba: `Penězi jde na účtenku #${vratka.prodej_id} vrátit nejvýš ${lze} Kč (zadaná částka vratky #${vratkaId} by to přesáhla).` });
      }
    }

    const polozky = Array.isArray(prodej.polozky) ? prodej.polozky.slice() : [];
    if (!polozky[index]) { await client.query('ROLLBACK'); return res.status(400).json({ chyba: 'Položka s tímto indexem neexistuje.' }); }
    polozky[index] = { ...polozky[index], cena: kc(cena) };
    const mezisoucet = kc(polozky.reduce((s, p) => s + Number(p.pocet) * Number(p.cena), 0));
    const sleva = Number(prodej.sleva) || 0;
    if (sleva > mezisoucet) { await client.query('ROLLBACK'); return res.status(409).json({ chyba: 'Nová cena je nižší než zadaná sleva na účtence – opravte nejdřív slevu.' }); }
    const celkem = kc(mezisoucet - sleva);

    const klic = `odpojeni:${vratkaId}:${prodej.id}:${Date.now()}`;
    const poznamka = `Odpojení vazby výměny (vratka #${vratkaId} ↔ účtenka #${prodej.id}): doplnění skutečných částek po dřívější opravě zápočtu.`;

    const storna = await evidence.stornovatPrijmy(client, { zdroj_typ: 'prodej', zdroj_id: prodej.id, klicPrefix: klic + ':prodej', poznamka });
    if (celkem > 0) {
      if (storna.length) {
        const vzor = storna[0];
        await evidence.zapsatPlatbu(client, { klic: klic + ':prodej:prijem', typ: 'prijem', castka: celkem, zpusob: platba,
          okolnosti: vzor.okolnosti, kontaktni: vzor.kontaktni, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id, poznamka });
      } else {
        await evidence.zapsatPlatbu(client, { klic: klic + ':prodej:prijem', typ: 'prijem', castka: celkem, zpusob: platba,
          okolnosti: 'prodejna', kontaktni: true, prijato_at: prodej.datum, zdroj_typ: 'prodej', zdroj_id: prodej.id, poznamka });
      }
    }

    const vraceniStara = (await client.query(
      `SELECT p.* FROM platby p WHERE p.zdroj_typ = 'vratka' AND p.zdroj_id = $1 AND p.typ = 'vraceni'
         AND NOT EXISTS (SELECT 1 FROM platby s WHERE s.opravuje_id = p.id) ORDER BY p.id`, [vratkaId])).rows;
    for (const r of vraceniStara) {
      await evidence.zapsatPlatbu(client, { klic: `${klic}:vratka:storno:${r.id}`, typ: 'storno_vraceni', castka: r.castka, zpusob: r.zpusob,
        okolnosti: r.okolnosti, kontaktni: r.kontaktni, zdroj_typ: 'vratka', zdroj_id: vratkaId, opravuje_id: r.id, poznamka });
    }
    if (Number(castka) > 0) {
      const naDalku = zpusobVraceni === 'prevod';
      await evidence.zapsatPlatbu(client, { klic: `${klic}:vratka:vraceni`, typ: 'vraceni', castka: Number(castka), zpusob: zpusobVraceni,
        okolnosti: naDalku ? 'eshop' : 'prodejna', kontaktni: !naDalku, prijato_at: vratka.vytvoreno, zdroj_typ: 'vratka', zdroj_id: vratkaId, poznamka });
    }

    const novyProdej = (await client.query(
      `UPDATE prodejna_prodeje SET polozky = $2, mezisoucet = $3, celkem = $4, platba = $5 WHERE id = $1 RETURNING *`,
      [prodej.id, JSON.stringify(polozky), mezisoucet, celkem, platba]
    )).rows[0];
    const novaVratka = (await client.query(
      'UPDATE vratky SET castka = $2, zpusob_vraceni = $3, vymena_prodej_id = NULL WHERE id = $1 RETURNING *',
      [vratkaId, kc(castka), zpusobVraceni]
    )).rows[0];

    await client.query('INSERT INTO prodejna_opravy (prodej_id, vratka_id, popis, puvodni) VALUES ($1,$2,$3,$4)', [
      prodej.id, vratkaId, poznamka,
      JSON.stringify({
        prodej: { polozky: prodej.polozky, mezisoucet: prodej.mezisoucet, celkem: prodej.celkem, platba: prodej.platba },
        vratka: { castka: vratka.castka, zpusob_vraceni: vratka.zpusob_vraceni, vymena_prodej_id: vratka.vymena_prodej_id }
      })
    ]);
    await client.query('COMMIT');
    res.json({ prodej: novyProdej, vratka: novaVratka });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    res.status(500).json({ chyba: err.message });
  } finally {
    client.release();
  }
});

module.exports = router;
