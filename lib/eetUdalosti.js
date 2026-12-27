// Události EET (krok 3): co, kdy a v jaké výši se eviduje. Odesílání: lib/eetFronta.js.
//
// Tři vrstvy (nezaměňovat):
//   finanční operace  = prodej, vratka, výměna, úhrada… → řádky `platby` + `kredit_pohyby`
//   událost EET       = jedna evidovaná tržba (`eet_udalosti`) s NEMĚNNÝMI podklady:
//                       EIČ, provozovna, pokladna, pořadové číslo, datum tržby, částky.
//                       Vazba na řádky operace v `eet_udalosti_radky` (každý řádek nejvýš jednou).
//   pokus o odeslání  = `eet_pokusy` (nové UUID zprávy, první/opakované zaslání, výsledek)
//
// Jedna operace = jedna datová zpráva (popis položek kap. 12: platba více způsoby
// současně = jedna zpráva), NE zpráva za každý řádek tabulky platby:
//   celk_trzba        = kontaktní peníze (+ příjem, − vrácení evidované tržby) + cerp_zuct
// Pravidla poukazů (rozhodnutí 2. 12. 2026, nahrazuje bod 3 z 25. 11.; docs/eet-rozhodnuti.md) –
// poukaz / karta na peněžní částku = platba v omezené síti (popis položek kap. 13):
//   - prodej / nabití u pultu: celk_trzba i urceno_cerp_zuct = nabitá částka
//     (platby.urceno_k_cerpani kontaktního příjmu); prodej na dálku (převod, karta online) se neeviduje,
//   - čerpání u pultu: cerp_zuct = vyčerpaný ZAPLACENÝ kredit (kredit_casti s pravidlem cerp_zuct)
//     a tatáž částka i v celk_trzba; kontaktní doplatek jen v celk_trzba. Darovaný a nedoložený
//     kredit se neeviduje (body 1 a 2 z 25. 11. platí dál), čerpání v e-shopu také ne,
//   - vrácení zboží na poukaz (připsání) / storno čerpání: záporné celk_trzba i cerp_zuct, jen
//     u čerpání, které bylo takto evidované,
//   - vrácení peněz za poukaz u pultu: záporné celk_trzba i urceno_cerp_zuct.
//   Události vzniklé před touto změnou (bez cerp_zuct) se nepřepisují ani zpětně neopravují.
// Záporně se eviduje jen vrácení evidované tržby vrácené u pultu (kap. 4 storno/oprava).
// Nekontaktní platby (převod, dobírka, e-shop) se neevidují.
// Stav 'rozhodnuti' (událost čeká na rozhodnutí správce) zůstává v databázi i v adminu,
// tato pravidla ho ale nevytvářejí.
//
// Stavy události: ceka → potvrzeno (konečný) | chyba (trvalá chyba, po opravě znovu ceka);
// rozhodnuti → ceka (evidovat) | neevidovano (konečný, s odůvodněním). Hlídá trigger.
'use strict';
const { castka, casEet } = require('./eetZprava');
const konfigurace = require('./eetKonfigurace');

const kc = n => Math.round(Number(n) * 100) / 100;
const LHUTA_HODIN = 48; // po výpadku nejpozději do 48 h od uskutečnění tržby (popis rozhraní kap. 4)
const NEMENNE = ['prostredi', 'typ', 'eic', 'id_provoz', 'id_pokl', 'porad_cis', 'dat_trzby', 'celk_trzba', 'urceno_cerp_zuct', 'cerp_zuct', 'lhuta_do', 'podklady', 'volna_platba_id'];
// Prostředí, která tato verze smí používat. Produkce je vypnutá i v databázi (CHECK).
const NEPRODUKCNI = ['playground', 'test'];
const PROSTREDI_DB = [...NEPRODUKCNI, 'produkce'];
// Každé prostředí má vlastní kanál NOTIFY – fronta jiného prostředí se o události ani nedozví
const kanal = prostredi => 'eet_fronta_' + prostredi;
const KONECNE_SLOUPCE = ['stav', 'pok', 'pok_test', 'potvrzeno_at', 'rozhodnuti_volba', 'rozhodnuti_poznamka', 'rozhodnuto_at'];

// ─── Konfigurace (načte se jednou z env; testy ji nastaví samy) ───
let konfig = null, chybaKonfigurace = null, nactena = false;
function aktualniKonfigurace() {
  if (!nactena) {
    nactena = true;
    try { konfig = konfigurace.nacist(process.env); } catch (e) { konfig = null; chybaKonfigurace = e.message; }
  }
  return konfig;
}
function nastavitKonfiguraci(k, chyba = null) { konfig = k; chybaKonfigurace = chyba; nactena = true; }
const stavKonfigurace = () => ({ konfig: aktualniKonfigurace(), chyba: chybaKonfigurace });

async function migrovat(db) {
  await db.query(`
    CREATE SEQUENCE IF NOT EXISTS eet_porad_seq;
    ALTER TABLE eet_udalosti ALTER COLUMN stav SET DEFAULT 'ceka';
    ${['prostredi', 'typ', 'eic', 'id_provoz', 'id_pokl', 'porad_cis', 'dat_trzby', 'rozhodnuti_duvod', 'rozhodnuti_volba', 'rozhodnuti_poznamka',
       'pok', 'zamek_token', 'posledni_vysledek', 'posledni_chyba'].map(c => `ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS ${c} TEXT;`).join('\n    ')}
    ${['celk_trzba', 'urceno_cerp_zuct', 'cerp_zuct'].map(c => `ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS ${c} NUMERIC(12,2);`).join('\n    ')}
    ${['lhuta_do', 'rozhodnuto_at', 'potvrzeno_at', 'dalsi_pokus_at', 'zamek_do', 'posledni_pokus_at'].map(c => `ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS ${c} TIMESTAMPTZ;`).join('\n    ')}
    ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS podklady JSONB;
    ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS varovani JSONB;
    ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS pok_test BOOLEAN;
    ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS pocet_pokusu INTEGER NOT NULL DEFAULT 0;
    CREATE UNIQUE INDEX IF NOT EXISTS eet_udalosti_identita_uq ON eet_udalosti (eic, id_provoz, id_pokl, porad_cis) WHERE porad_cis IS NOT NULL;
    CREATE INDEX IF NOT EXISTS eet_udalosti_fronta_idx ON eet_udalosti (stav, dalsi_pokus_at);
    -- volná platba u pultu (bez dokladu): původní tržba i opravy při změně účelu se na ni vážou
    ALTER TABLE eet_udalosti ADD COLUMN IF NOT EXISTS volna_platba_id INTEGER REFERENCES platby(id);
    CREATE INDEX IF NOT EXISTS eet_udalosti_volna_idx ON eet_udalosti (volna_platba_id) WHERE volna_platba_id IS NOT NULL;
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'eet_udalosti'::regclass AND conname = 'eet_udalosti_zdroj_typ_check'
                     AND pg_get_constraintdef(oid) LIKE '%volna%') THEN
        ALTER TABLE eet_udalosti DROP CONSTRAINT IF EXISTS eet_udalosti_zdroj_typ_check;
        ALTER TABLE eet_udalosti ADD CONSTRAINT eet_udalosti_zdroj_typ_check CHECK (zdroj_typ IN ('prodej', 'vratka', 'poukaz', 'objednavka', 'volna'));
      END IF;
      -- jen známá prostředí; produkční událost navíc hlídá trigger eet_udalost_vznik (počátek evidence)
      ALTER TABLE eet_udalosti DROP CONSTRAINT IF EXISTS eet_udalosti_jen_neprodukce;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'eet_udalosti'::regclass AND conname = 'eet_udalosti_prostredi_check') THEN
        ALTER TABLE eet_udalosti ADD CONSTRAINT eet_udalosti_prostredi_check CHECK (prostredi IS NULL OR prostredi IN (${PROSTREDI_DB.map(p => `'${p}'`).join(', ')}));
      END IF;
    END $$;
    -- od kdy je EET v daném prostředí zapnuté; u produkce = výslovný počátek produkční
    -- evidence (EET_PRODUKCE_OD). Řádek je neměnný: počátek nejde posunout zpět ani smazat.
    CREATE TABLE IF NOT EXISTS eet_provoz (prostredi TEXT PRIMARY KEY, zapnuto_od TIMESTAMPTZ NOT NULL DEFAULT NOW());
    -- dohled mimo administraci (lib/eetDohled.js): co a kdy se naposledy oznámilo
    CREATE TABLE IF NOT EXISTS eet_dohled (
      klic TEXT PRIMARY KEY, zavaznost TEXT NOT NULL, text TEXT NOT NULL, aktivni BOOLEAN NOT NULL DEFAULT true,
      poprve_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), naposledy_videno_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      odeslano_at TIMESTAMPTZ, vyreseno_at TIMESTAMPTZ);
    CREATE OR REPLACE FUNCTION eet_provoz_nemenny() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'Počátek evidence EET (prostředí %) je neměnný.', OLD.prostredi;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS eet_provoz_nemenny ON eet_provoz;
    CREATE TRIGGER eet_provoz_nemenny BEFORE UPDATE OR DELETE ON eet_provoz FOR EACH ROW EXECUTE FUNCTION eet_provoz_nemenny();
    -- produkční událost jen po zapsaném počátku produkční evidence (žádné zpětné doplnění historie)
    CREATE OR REPLACE FUNCTION eet_udalost_vznik() RETURNS trigger AS $$
    BEGIN
      IF NEW.prostredi = 'produkce' AND NOT EXISTS (SELECT 1 FROM eet_provoz WHERE prostredi = 'produkce' AND zapnuto_od <= NEW.vytvoreno) THEN
        RAISE EXCEPTION 'Produkční událost EET před počátkem produkční evidence (nebo bez něj) nejde vytvořit.';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS eet_udalosti_vznik ON eet_udalosti;
    CREATE TRIGGER eet_udalosti_vznik BEFORE INSERT ON eet_udalosti FOR EACH ROW EXECUTE FUNCTION eet_udalost_vznik();

    -- Které řádky operace událost pokrývá (každý řádek nejvýš v jedné události)
    CREATE TABLE IF NOT EXISTS eet_udalosti_radky (
      id SERIAL PRIMARY KEY,
      udalost_id INTEGER NOT NULL REFERENCES eet_udalosti(id),
      platba_id INTEGER UNIQUE REFERENCES platby(id),
      kredit_pohyb_id INTEGER UNIQUE REFERENCES kredit_pohyby(id),
      CHECK ((platba_id IS NULL) <> (kredit_pohyb_id IS NULL))
    );
    CREATE INDEX IF NOT EXISTS eet_udalosti_radky_udalost_idx ON eet_udalosti_radky (udalost_id);

    CREATE TABLE IF NOT EXISTS eet_pokusy (
      id SERIAL PRIMARY KEY,
      udalost_id INTEGER REFERENCES eet_udalosti(id),
      uuid_zpravy TEXT NOT NULL UNIQUE,
      prvni_zaslani BOOLEAN NOT NULL,
      overeni BOOLEAN NOT NULL DEFAULT false,
      dat_odesl TEXT NOT NULL,
      prostredi TEXT NOT NULL,
      otisk_pozadavku TEXT,
      zahajeno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      dokonceno TIMESTAMPTZ,
      vysledek TEXT CHECK (vysledek IN ('potvrzeno', 'chyba', 'overeno', 'timeout', 'sit', 'neplatna_odpoved', 'nedokonceno')),
      http_status INTEGER,
      kod_chyby INTEGER,
      text_chyby TEXT,
      pok TEXT,
      varovani JSONB,
      transakce_fs TEXT,
      odpoved TEXT,
      CHECK (overeni OR udalost_id IS NOT NULL)
    );
    CREATE INDEX IF NOT EXISTS eet_pokusy_udalost_idx ON eet_pokusy (udalost_id);

    CREATE OR REPLACE FUNCTION eet_udalost_nemenna() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' OR NEW.zdroj_typ IS DISTINCT FROM OLD.zdroj_typ OR NEW.zdroj_id IS DISTINCT FROM OLD.zdroj_id OR NEW.klic IS DISTINCT FROM OLD.klic THEN
        RAISE EXCEPTION 'Událost EET nejde smazat ani přesměrovat na jiný doklad.';
      END IF;
      IF OLD.porad_cis IS NOT NULL AND ROW(${NEMENNE.map(c => 'OLD.' + c).join(', ')}) IS DISTINCT FROM ROW(${NEMENNE.map(c => 'NEW.' + c).join(', ')}) THEN
        RAISE EXCEPTION 'Podklady události EET (identita tržby a částky) jsou neměnné – opravte je novou událostí.';
      END IF;
      IF OLD.stav IN ('potvrzeno', 'neevidovano') AND ROW(${KONECNE_SLOUPCE.map(c => 'OLD.' + c).join(', ')}) IS DISTINCT FROM ROW(${KONECNE_SLOUPCE.map(c => 'NEW.' + c).join(', ')}) THEN
        RAISE EXCEPTION 'Událost EET ve stavu % je uzavřená a nejde ji změnit.', OLD.stav;
      END IF;
      IF NEW.stav = 'potvrzeno' AND (NEW.pok IS NULL OR NEW.pok_test IS NULL) THEN
        RAISE EXCEPTION 'Potvrzená událost EET musí mít POK a příznak prostředí.';
      END IF;
      -- testovací potvrzení nesmí vypadat jako produkční evidence
      IF NEW.stav = 'potvrzeno' AND NEW.prostredi IN (${NEPRODUKCNI.map(p => `'${p}'`).join(', ')}) AND (NEW.pok_test IS NOT TRUE OR NEW.pok !~* '-ff$') THEN
        RAISE EXCEPTION 'Potvrzení z neprodukčního prostředí musí být označené jako test (POK končí -ff).';
      END IF;
      IF NEW.stav = 'potvrzeno' AND NEW.prostredi = 'produkce' AND (NEW.pok_test IS NOT FALSE OR NEW.pok ~* '-ff$') THEN
        RAISE EXCEPTION 'Testovací potvrzení (příznak test / POK -ff) nejde uložit jako produkční evidenci.';
      END IF;
      IF NEW.stav IS DISTINCT FROM OLD.stav AND NOT (
           (OLD.stav = 'ceka' AND NEW.stav IN ('potvrzeno', 'chyba'))
        OR (OLD.stav = 'chyba' AND NEW.stav IN ('ceka', 'potvrzeno'))
        OR (OLD.stav = 'rozhodnuti' AND NEW.stav IN ('ceka', 'neevidovano'))
        OR (OLD.stav = 'vytvorena')) THEN
        RAISE EXCEPTION 'Nepovolená změna stavu události EET: % → %.', OLD.stav, NEW.stav;
      END IF;
      IF NEW.stav = 'neevidovano' AND COALESCE(TRIM(NEW.rozhodnuti_poznamka), '') = '' THEN
        RAISE EXCEPTION 'Rozhodnutí „neevidovat“ musí mít odůvodnění.';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS eet_udalosti_radky_nemenna ON eet_udalosti_radky;
    CREATE TRIGGER eet_udalosti_radky_nemenna BEFORE UPDATE OR DELETE ON eet_udalosti_radky FOR EACH ROW EXECUTE FUNCTION evidence_plateb_nemenna();

    -- Doklad je chráněný, i když jeho řádky pokrývá událost jiného dokladu (výměna)
    CREATE OR REPLACE FUNCTION eet_chranit_doklad() RETURNS trigger AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM eet_udalosti WHERE zdroj_typ = TG_ARGV[0] AND zdroj_id = OLD.id)
         OR EXISTS (SELECT 1 FROM eet_udalosti_radky r JOIN platby p ON p.id = r.platba_id WHERE p.zdroj_typ = TG_ARGV[0] AND p.zdroj_id = OLD.id)
         OR EXISTS (SELECT 1 FROM eet_udalosti_radky r JOIN kredit_pohyby k ON k.id = r.kredit_pohyb_id WHERE k.zdroj_typ = TG_ARGV[0] AND k.zdroj_id = OLD.id) THEN
        RAISE EXCEPTION 'Doklad má vytvořenou událost EET – nejde ho smazat ani změnit. Opravte ho navázaným záznamem (vratka, storno).' USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;

    -- pokus je po dokončení neměnný (výsledek jde zapsat jen jednou)
    CREATE OR REPLACE FUNCTION eet_pokus_jednou() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Pokus o odeslání EET nejde smazat.'; END IF;
      IF OLD.vysledek IS NOT NULL OR NEW.uuid_zpravy IS DISTINCT FROM OLD.uuid_zpravy OR NEW.udalost_id IS DISTINCT FROM OLD.udalost_id
         OR NEW.prvni_zaslani IS DISTINCT FROM OLD.prvni_zaslani OR NEW.dat_odesl IS DISTINCT FROM OLD.dat_odesl OR NEW.otisk_pozadavku IS DISTINCT FROM OLD.otisk_pozadavku THEN
        RAISE EXCEPTION 'Dokončený pokus o odeslání EET je neměnný.';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS eet_pokusy_jednou ON eet_pokusy;
    CREATE TRIGGER eet_pokusy_jednou BEFORE UPDATE OR DELETE ON eet_pokusy FOR EACH ROW EXECUTE FUNCTION eet_pokus_jednou();
  `);
}

async function cisloTrzby(client, rok) {
  const n = (await client.query("SELECT nextval('eet_porad_seq') AS n")).rows[0].n;
  return `${rok}-${String(n).padStart(6, '0')}`;
}

// Peníze a kredit operace → částky EET (nic nezapisuje)
//   příjem u pultu              +celk, +urceno o část určenou k čerpání (prodej / nabití poukazu)
//   vrácení evidované tržby     −celk (i peníze vrácené za poukaz)
//   storno příjmu / vrácení     opačné znaménko než opravovaný řádek, jen byl-li evidovaný
//   výplata peněz za poukaz     −urceno, nejvýš o peníze, které se v této operaci evidovaně vrátily
//   čerpání u pultu             +cerp a +celk o zaplacený kredit (části s pravidlem cerp_zuct)
//   připsání / storno čerpání   −cerp a −celk, jen z čerpání evidovaného s cerp_zuct
async function spocitat(client, platby, pohyby) {
  const s = { celk: 0, urceno: 0, cerp: 0, podklady: { platby: [], kredit: [] } };
  // původní platba: byla evidovaná (je v události, o níž nebylo rozhodnuto „neevidovat“)?
  const evidovana = async id => (await client.query(`SELECT o.kontaktni AND EXISTS (SELECT 1 FROM eet_udalosti_radky r JOIN eet_udalosti u ON u.id = r.udalost_id
      WHERE r.platba_id = o.id AND u.stav <> 'neevidovano') AS ano FROM platby o WHERE o.id = $1`, [id])).rows[0]?.ano === true;
  // čerpání bylo evidované s cerp_zuct (událost podle pravidla z 2. 12. 2026, ne „neevidovat“)?
  const cerpaniEvidovane = async id => (await client.query(`SELECT 1 FROM eet_udalosti_radky r JOIN eet_udalosti u ON u.id = r.udalost_id
      WHERE r.kredit_pohyb_id = $1 AND u.stav <> 'neevidovano' AND u.cerp_zuct IS NOT NULL`, [id])).rows.length > 0;
  const zaplacenaCast = async id => Number((await client.query(`SELECT COALESCE(SUM(castka), 0) AS s FROM kredit_casti
      WHERE kredit_pohyb_id = $1 AND eet_pravidlo = 'cerp_zuct'`, [id])).rows[0].s);
  let vracenoEvidovane = 0;
  for (const p of platby) {
    const c = Number(p.castka);
    let eviduje = false, urceno = 0;
    if (p.typ === 'prijem' && p.kontaktni) {
      s.celk += c; eviduje = true;
      urceno = Math.min(c, Number(p.urceno_k_cerpani || 0));
    } else if (p.typ === 'vraceni' && p.kontaktni && p.vraci_id) {
      if (await evidovana(p.vraci_id)) { s.celk -= c; eviduje = true; vracenoEvidovane += c; }
    } else if (p.typ === 'storno_prijmu' && p.opravuje_id) {
      // oprava omylem zapsaného příjmu: záporně jen to, co bylo evidováno (i část určená k čerpání)
      if (await evidovana(p.opravuje_id)) {
        s.celk -= c; eviduje = true;
        const puvodni = (await client.query('SELECT urceno_k_cerpani FROM platby WHERE id = $1', [p.opravuje_id])).rows[0];
        urceno = -Math.min(c, Number(puvodni?.urceno_k_cerpani || 0));
      }
    } else if (p.typ === 'storno_vraceni' && p.opravuje_id) {
      // oprava omylem zapsaného vrácení: kladně, jen bylo-li vrácení evidováno
      if (await evidovana(p.opravuje_id)) { s.celk += c; eviduje = true; }
    }
    s.urceno += urceno;
    s.podklady.platby.push({ id: p.id, typ: p.typ, castka: c, zpusob: p.zpusob, kontaktni: p.kontaktni, eviduje, ...(urceno ? { urceno } : {}) });
  }
  for (const k of pohyby) {
    const c = Number(k.castka);
    let cerp = 0, urceno = 0;
    if (k.typ === 'cerpani' && k.kontaktni === true) {
      cerp = await zaplacenaCast(k.id);
    } else if (k.typ === 'storno_cerpani' && k.opravuje_id && await cerpaniEvidovane(k.opravuje_id)) {
      cerp = -(await zaplacenaCast(k.id));
    } else if (k.typ === 'pripsani' && k.kontaktni === true) {
      // vrácený kredit z částí čerpání se zaplaceným základem, které se evidovaly s cerp_zuct
      const casti = (await client.query(`SELECT c.kredit_pohyb_id, z.castka FROM kredit_vklady v
          JOIN kredit_vklady_zdroje z ON z.vklad_id = v.id JOIN kredit_casti c ON c.id = z.zdroj_cast_id
        WHERE v.kredit_pohyb_id = $1 AND c.eet_pravidlo = 'cerp_zuct'`, [k.id])).rows;
      for (const x of casti) if (await cerpaniEvidovane(x.kredit_pohyb_id)) cerp -= Number(x.castka);
    } else if (k.typ === 'vyplaceni' && k.kontaktni === true && k.eet_pravidlo === 'urceno_cerp_zuct') {
      // nabitý kredit vrácený penězi: jen do výše peněz evidovaně vrácených v téže operaci
      urceno = -Math.min(c, vracenoEvidovane);
      vracenoEvidovane += urceno;
    }
    cerp = kc(cerp);
    s.cerp += cerp; s.celk += cerp; s.urceno += urceno;
    s.podklady.kredit.push({ id: k.id, typ: k.typ, castka: c, kontaktni: k.kontaktni, eviduje: cerp !== 0 || urceno !== 0,
      ...(cerp ? { cerp } : {}), ...(urceno ? { urceno } : {}) });
  }
  s.celk = kc(s.celk); s.urceno = kc(s.urceno); s.cerp = kc(s.cerp);
  return s;
}

// Jednotka PŮVODNÍ události, která pokrývá daný řádek (platba/kredit_pohyb) – přes
// eet_udalosti_radky. Používá se u oprav, aby storno neslo PŘESNĚ stejnou jednotku a
// pokladnu jako to, co opravuje, i kdyby se mezitím změnila aktuální konfigurace
// (jiná pokladna, nově přidaná e-shop jednotka apod.) – DIS+ vyžaduje shodnou identitu.
async function jednotkaPuvodniPlatby(client, platbaId) {
  const r = (await client.query(`SELECT u.id_provoz, u.id_pokl FROM eet_udalosti_radky r
    JOIN eet_udalosti u ON u.id = r.udalost_id WHERE r.platba_id = $1 LIMIT 1`, [platbaId])).rows[0];
  return r ? { idProvoz: r.id_provoz, idPokl: r.id_pokl } : null;
}
async function jednotkaPuvodnihoPohybu(client, pohybId) {
  const r = (await client.query(`SELECT u.id_provoz, u.id_pokl FROM eet_udalosti_radky r
    JOIN eet_udalosti u ON u.id = r.udalost_id WHERE r.kredit_pohyb_id = $1 LIMIT 1`, [pohybId])).rows[0];
  return r ? { idProvoz: r.id_provoz, idPokl: r.id_pokl } : null;
}

// Evidenční jednotka tržby (docs/eet-dve-jednotky-navrh.md, upřesněno docs/eet-rozhodnuti.md
// bod 8–9, 2026-12-27 – Metodický pokyn EET 2.0 str. 50: jednotka podle místa, kde K VRÁCENÍ
// DOŠLO TEĎ, storno/oprava nejsou technicky vázány na původní zprávu):
//   1) storno_prijmu/storno_vraceni/storno_cerpani (opravuje_id – OPRAVA omylem zapsané
//      operace, ne skutečný pohyb peněz se zákazníkem) VŽDY zdědí jednotku PŮVODNÍ opravované
//      události (jednotkaPuvodni* výše) – nikdy se nepočítá znovu z aktuální konfigurace.
//      Metodicky zatím NEOVĚŘENO (docs/eet-rozhodnuti.md bod 8) – ponecháno beze změny, dokud
//      se nerozhodne otázka data/počtu zpráv u čisté opravy bez pohybu peněz.
//   2) SKUTEČNÁ VRATKA (vraceni, vraci_id – zákazníkovi se teď opravdu vrací zboží/peníze) i
//      řádky bez vazby (nová tržba: prijem, cerpani) se zařadí podle SKUTEČNÉHO MÍSTA AKTUÁLNÍ
//      operace, NE podle původu dokladu. U vratky je ale `r.kontaktni` zděděné z PŮVODNÍ platby
//      (lib/evidencePlateb.js kontextVraceni, etapa 3A, test/kontakt-platby-postgres.test.js) –
//      slouží jen k rozhodnutí, zda se vrácení eviduje (dobrovolná evidence i vratky převodem,
//      docs/eet-rozhodnuti.md oddíl 7, str. 25), NE k určení jednotky. Pro jednotku se proto u
//      vratky kontaktnost přepočítá ze SKUTEČNÉHO způsobu AKTUÁLNÍHO vrácení (zpusob_vraceni) –
//      ale JEN tam, kde to `zpusob_vraceni` sám o sobě bezpečně určuje, ověřeno 2026-12-27
//      (docs/eet-rozhodnuti.md bod 10): hotovost je vždy kontaktní (stejné vynucené pravidlo
//      jako u nové platby, urcitKontakt() níže v lib/evidencePlateb.js), převod je vždy na dálku
//      (stejná konvence jako všude jinde v kódu, naDalku = zpusob==='prevod'). Pro kartu a QR
//      žádné takové pravidlo ani explicitní příznak kontaktu NEEXISTUJE (na rozdíl od nové platby,
//      kde urcitKontakt() kontaktnost nikdy needvozuje ze zpusob, ale vyžaduje explicitní pole
//      kontakt) – admin nabízí u vratky jen pevný výběr způsobu, bez kontaktu. Odhadovat by tu
//      znamenalo hádat, proto karta/QR zůstávají na zděděné hodnotě (status quo, ne nový odhad).
//      Nekontaktní (na dálku) řádky nejsou dnes nikdy evidované (spocitat() jim nic nepřičte u
//      nové tržby), takže v praxi dnes vždy vyjde prodejna – e-shop jednotka je připravená pro
//      budoucí rozšíření pravidel evidovatelnosti, nic z dnešních neobchází.
//   pripsani/vyplaceni (vrácení zboží na poukaz, výplata peněz) nemají jednoznačnou
//   jedinou původní událost (vazba je nepřímá, přes kredit_vklady_zdroje, může sahat na
//   víc původních čerpání) – zůstávají podle bodu 2, beze změny.
async function urcitJednotku(client, k, { platby, pohyby, podklady }) {
  const platbaById = new Map(platby.map(p => [p.id, p]));
  const pohybById = new Map(pohyby.map(p => [p.id, p]));
  const kontaktni = new Set();
  const jednotky = new Map(); // "idProvoz|idPokl" -> { idProvoz, idPokl }
  for (const r of podklady.platby) {
    if (!r.eviduje) continue;
    // u vratky NE r.kontaktni (zděděné z původní platby, jen pro rozhodnutí "eviduje"
    // ve spocitat()) - jednotka se řídí AKTUÁLNÍM způsobem vrácení, ale jen tam, kde to
    // zpusob_vraceni bezpečně určuje (hotovost/prevod); karta/qr nemají spolehlivý signál
    // (viz komentář výše) - tam se nehádá, zůstává zděděná hodnota
    kontaktni.add(r.typ === 'vraceni'
      ? (r.zpusob === 'hotovost' ? true : r.zpusob === 'prevod' ? false : !!r.kontaktni)
      : !!r.kontaktni);
    const raw = platbaById.get(r.id);
    // jen OPRAVA (storno_prijmu/storno_vraceni) dědí původní jednotku – skutečná vratka
    // (vraci_id) se řídí místem aktuální operace stejně jako nová tržba (bod 2 výše)
    const puvodniId = raw && raw.opravuje_id;
    if (puvodniId) {
      const j = await jednotkaPuvodniPlatby(client, puvodniId);
      if (j) jednotky.set(j.idProvoz + '|' + j.idPokl, j);
    }
  }
  for (const r of podklady.kredit) {
    if (!r.eviduje) continue;
    kontaktni.add(!!r.kontaktni);
    const raw = pohybById.get(r.id);
    if (raw && raw.opravuje_id) {
      const j = await jednotkaPuvodnihoPohybu(client, raw.opravuje_id);
      if (j) jednotky.set(j.idProvoz + '|' + j.idPokl, j);
    }
  }
  if (jednotky.size > 1) {
    const e = new Error('Tato oprava kombinuje doklady s různou evidenční jednotkou – nejde jednoznačně určit, kterou zdědit. Zaevidujte zvlášť.');
    e.status = 409; throw e;
  }
  if (jednotky.size === 1) return jednotky.values().next().value;
  if (kontaktni.size > 1) {
    const e = new Error('Tato tržba kombinuje platby přijaté u pultu a na dálku – nejde jednoznačně určit evidenční jednotku. Zaevidujte zvlášť.');
    e.status = 409; throw e;
  }
  const uPultu = kontaktni.size ? kontaktni.values().next().value : true; // bez řádků (teoreticky) = výchozí prodejna
  return uPultu ? k.jednotkaProdejna : k.jednotkaEshop;
}

// Založí jednu událost s neměnnými podklady (identita tržby se určí teď a už nikdy znovu)
async function zalozitUdalost(client, k, { klic, zdroj_typ, zdroj_id, stav, castky, datTrzby, podklady, duvod = null, volnaPlatbaId = null, jednotka = null }) {
  const j = jednotka || k.jednotkaProdejna;
  const lhuta = new Date(new Date(datTrzby).getTime() + LHUTA_HODIN * 3600e3);
  const dat = casEet(datTrzby);
  return (await client.query(
    `INSERT INTO eet_udalosti (klic, zdroj_typ, zdroj_id, stav, prostredi, typ, eic, id_provoz, id_pokl, porad_cis, dat_trzby,
       celk_trzba, urceno_cerp_zuct, cerp_zuct, lhuta_do, podklady, rozhodnuti_duvod, dalsi_pokus_at, volna_platba_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17, now(), $18) RETURNING *`,
    [klic, zdroj_typ, zdroj_id, stav, k.prostredi, castky.celk < 0 ? 'oprava' : 'trzba',
     k.eic, j.idProvoz, j.idPokl, await cisloTrzby(client, dat.slice(0, 4)), dat, castky.celk, castky.urceno || null, castky.cerp || null,
     lhuta, JSON.stringify(podklady), duvod, volnaPlatbaId])).rows[0];
}

// Zapíše začátek provozu prostředí (u produkce výslovný EET_PRODUKCE_OD, jinak teď).
// Už zapsaný počátek se nemění; jiný EET_PRODUKCE_OD než v databázi = chyba (vrací ji).
async function poznamenatProvoz(db, k) {
  // počátek zapisuje jen tlačítko v adminu (zapnoutProdukci) – nikdy sám od sebe
  if (k.zapnutiVAdminu) return null;
  await db.query('INSERT INTO eet_provoz (prostredi, zapnuto_od) VALUES ($1, COALESCE($2::timestamptz, now())) ON CONFLICT (prostredi) DO NOTHING',
    [k.prostredi, k.produkceOd ? k.produkceOd.toISOString() : null]);
  if (!k.produkceOd) return null;
  const ulozeno = (await db.query('SELECT zapnuto_od FROM eet_provoz WHERE prostredi = $1', [k.prostredi])).rows[0].zapnuto_od;
  return new Date(ulozeno).getTime() === k.produkceOd.getTime() ? null
    : `Počátek produkční evidence je v databázi ${new Date(ulozeno).toISOString()}, EET_PRODUKCE_OD je ${k.produkceOd.toISOString()} – počátek nejde měnit.`;
}

// Počátek produkční evidence z adminu (konfigurace bez EET_PRODUKCE_OD). Zapíše se jednou
// a navždy (eet_provoz je neměnná); druhé kliknutí nic nezmění. Vrací { zapnuto_od, nove }.
async function zapnoutProdukci(db, k) {
  if (!k || k.prostredi !== 'produkce' || !k.zapnutiVAdminu) {
    const e = new Error('Zapnout z adminu jde jen připravenou produkční evidenci bez pevného počátku (EET_PRODUKCE_OD).');
    e.status = 409; throw e;
  }
  const t = (await db.query('SELECT now() AS t')).rows[0].t;
  if (new Date(t) < k.minDatTrzby) { const e = new Error('Produkční evidence ještě nejde zapnout (před minimálním datem tržby).'); e.status = 409; throw e; }
  const nove = (await db.query(`INSERT INTO eet_provoz (prostredi, zapnuto_od) VALUES ('produkce', now())
    ON CONFLICT (prostredi) DO NOTHING RETURNING zapnuto_od`)).rows[0];
  if (nove) return { zapnuto_od: nove.zapnuto_od, nove: true };
  return { zapnuto_od: (await db.query(`SELECT zapnuto_od FROM eet_provoz WHERE prostredi = 'produkce'`)).rows[0].zapnuto_od, nove: false };
}

// Zapíše události EET operace ve STEJNÉ transakci jako operace (volající má BEGIN).
// Pokryje řádky platby a kredit_pohyby uvedených dokladů, které vznikly v této
// transakci (vytvoreno = now(), tj. čas začátku transakce) a ještě nejsou v žádné
// události. Opakování operace (stejný klíč → žádné nové řádky) tak nic nezdvojí.
// `platbaIds` = konkrétní řádky (volná platba nemá doklad). Bez konfigurace EET nic.
async function zaznamenat(client, { zdroj_typ, zdroj_id, klic, zdroje, platbaIds, volnaPlatbaId = null }) {
  const k = aktualniKonfigurace();
  const vysledek = { hlavni: null, rozhodnuti: null };
  if (!k || zdroj_id == null) return vysledek;
  // produkce: tržby před počátkem produkční evidence se neevidují
  if (k.produkceOd && new Date((await client.query('SELECT now() AS t')).rows[0].t) < k.produkceOd) return vysledek;
  // zapnutí v adminu: eviduje se až od zapsaného počátku (v DB, platí i po restartu a pro
  // další instance); transakce začatá před kliknutím se neeviduje (stejně jako trigger)
  if (k.zapnutiVAdminu && !(await client.query(`SELECT 1 FROM eet_provoz WHERE prostredi = $1 AND zapnuto_od <= now()`, [k.prostredi])).rows.length) return vysledek;
  await poznamenatProvoz(client, k);
  let platby, pohyby = [];
  if (platbaIds) {
    platby = (await client.query(`SELECT p.* FROM platby p WHERE p.id = ANY($1::int[])
      AND NOT EXISTS (SELECT 1 FROM eet_udalosti_radky r WHERE r.platba_id = p.id) ORDER BY p.id`, [platbaIds.map(Number)])).rows;
  } else {
    zdroje = (zdroje || [[zdroj_typ, zdroj_id]]).filter(([, id]) => id != null);
    const typy = zdroje.map(z => z[0]), idcka = zdroje.map(z => Number(z[1]));
    platby = (await client.query(`SELECT p.* FROM platby p JOIN unnest($1::text[], $2::int[]) z(t, i) ON p.zdroj_typ = z.t AND p.zdroj_id = z.i
      WHERE p.vytvoreno = now() AND NOT EXISTS (SELECT 1 FROM eet_udalosti_radky r WHERE r.platba_id = p.id) ORDER BY p.id`, [typy, idcka])).rows;
    pohyby = (await client.query(`SELECT k.* FROM kredit_pohyby k JOIN unnest($1::text[], $2::int[]) z(t, i) ON k.zdroj_typ = z.t AND k.zdroj_id = z.i
      WHERE k.vytvoreno = now() AND NOT EXISTS (SELECT 1 FROM eet_udalosti_radky r WHERE r.kredit_pohyb_id = k.id) ORDER BY k.id`, [typy, idcka])).rows;
  }
  if (!platby.length && !pohyby.length) return vysledek;
  const s = await spocitat(client, platby, pohyby);
  // datum tržby = okamžik operace (u volné platby okamžik přijetí); pevně při vzniku –
  // opakované odeslání nikdy nepočítá nové datum
  const datTrzby = volnaPlatbaId && platby[0] ? platby[0].prijato_at : (await client.query('SELECT now() AS t')).rows[0].t;
  const spolecne = { zdroj_typ, zdroj_id, datTrzby, podklady: s.podklady, volnaPlatbaId };
  const zaklad = `${zdroj_typ}:${zdroj_id}:${klic}`;
  if (s.celk !== 0 || s.urceno !== 0 || s.cerp !== 0) {
    const jednotka = await urcitJednotku(client, k, { platby, pohyby, podklady: s.podklady });
    vysledek.hlavni = await zalozitUdalost(client, k, { ...spolecne, klic: zaklad, stav: 'ceka', castky: { celk: s.celk, urceno: s.urceno, cerp: s.cerp }, jednotka });
  }
  // řádky operace pokryje její událost; operace bez evidované částky (převod, dobírka,
  // nákup celý darovaným poukazem nebo v e-shopu) žádnou událost nemá
  const vlastnik = vysledek.hlavni;
  if (vlastnik) {
    for (const p of platby) await client.query('INSERT INTO eet_udalosti_radky (udalost_id, platba_id) VALUES ($1,$2)', [vlastnik.id, p.id]);
    for (const p of pohyby) await client.query('INSERT INTO eet_udalosti_radky (udalost_id, kredit_pohyb_id) VALUES ($1,$2)', [vlastnik.id, p.id]);
  }
  // NOTIFY se doručí až po COMMIT (při ROLLBACK vůbec) → první odeslání hned po uložení
  if (vysledek.hlavni) await client.query('SELECT pg_notify($1, $2)', [kanal(k.prostredi), String(vysledek.hlavni.id)]);
  return vysledek;
}

// Volná platba u pultu je tržba v okamžiku přijetí (celá částka). Pozdější přiřazení k objednávce
// nebo poukazu (i jeho storno) na tržbě nic nemění – prodej poukazu i zboží je stejná celk_trzba –
// takže opravné události nevznikají.

// Kontaktní řádky peněz od zapnutí EET, které nepokrývá žádná událost a podle
// pravidel by měly (pojistka proti cestě, která zapomene událost založit) – nic se
// nedopočítává potichu, admin je vidí jako „vyžaduje rozhodnutí“.
async function nepokryteRadky(db, prostredi, limit = 50) {
  if (!prostredi) return [];
  return (await db.query(`WITH od AS (SELECT zapnuto_od AS t FROM eet_provoz WHERE prostredi = $2),
    pokryte AS (SELECT r.platba_id, r.kredit_pohyb_id FROM eet_udalosti_radky r JOIN eet_udalosti u ON u.id = r.udalost_id)
    SELECT 'platba' AS druh, p.id, p.typ, p.castka, p.zpusob, p.zdroj_typ, p.zdroj_id, p.vytvoreno FROM platby p, od
    WHERE od.t IS NOT NULL AND p.vytvoreno >= od.t AND p.kontaktni
      AND NOT EXISTS (SELECT 1 FROM eet_udalosti_radky r WHERE r.platba_id = p.id)
      AND (p.typ = 'prijem'
        OR (p.typ = 'vraceni' AND p.vraci_id IN (SELECT platba_id FROM pokryte WHERE platba_id IS NOT NULL))
        OR (p.typ IN ('storno_prijmu', 'storno_vraceni') AND p.opravuje_id IN (SELECT platba_id FROM pokryte WHERE platba_id IS NOT NULL)))
    ORDER BY vytvoreno DESC LIMIT $1`, [limit, prostredi])).rows;
}

// Data pro datovou zprávu z neměnných podkladů události (nepovinné položky jen nenulové)
function datovaZprava(u) {
  const volitelna = v => (v != null && Number(v) !== 0 ? castka(v) : null);
  return { eic: u.eic, idJednotky: u.id_provoz, idPokl: u.id_pokl, poradCis: u.porad_cis, datTrzby: u.dat_trzby,
    celk: castka(u.celk_trzba), urceno: volitelna(u.urceno_cerp_zuct), cerp: volitelna(u.cerp_zuct) };
}

// Jednoznačný kód tržby (popis rozhraní kap. 4) – shodný pro všechny pokusy
const kodTrzby = u => [u.eic, u.id_provoz, u.id_pokl, u.porad_cis, u.dat_trzby, castka(u.celk_trzba)].join('|');

// Má doklad událost EET nebo jsou jeho řádky v události? (aplikace odmítne změnu srozumitelně)
async function dokladVUdalosti(db, zdrojTyp, zdrojId) {
  if (zdrojId == null) return false;
  return (await db.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM eet_udalosti WHERE zdroj_typ = $1 AND zdroj_id = $2)
    OR EXISTS (SELECT 1 FROM eet_udalosti_radky r JOIN platby p ON p.id = r.platba_id WHERE p.zdroj_typ = $1 AND p.zdroj_id = $2)
    OR EXISTS (SELECT 1 FROM eet_udalosti_radky r JOIN kredit_pohyby k ON k.id = r.kredit_pohyb_id WHERE k.zdroj_typ = $1 AND k.zdroj_id = $2)`,
  [zdrojTyp, zdrojId])).rows.length > 0;
}

// Stav EET k dokladu (pro pokladnu a detail) – odděleně od uložení prodeje
async function stavDokladu(db, zdrojTyp, zdrojId) {
  return (await db.query(`SELECT DISTINCT u.id, u.stav, u.pok, u.pok_test, u.prostredi, u.celk_trzba, u.urceno_cerp_zuct, u.cerp_zuct, u.porad_cis, u.posledni_chyba, u.typ, u.vytvoreno
    FROM eet_udalosti u LEFT JOIN eet_udalosti_radky r ON r.udalost_id = u.id
    LEFT JOIN platby p ON p.id = r.platba_id LEFT JOIN kredit_pohyby k ON k.id = r.kredit_pohyb_id
    WHERE (u.zdroj_typ = $1 AND u.zdroj_id = $2) OR (p.zdroj_typ = $1 AND p.zdroj_id = $2) OR (k.zdroj_typ = $1 AND k.zdroj_id = $2)
    ORDER BY u.id`, [zdrojTyp, zdrojId])).rows;
}

module.exports = { migrovat, spocitat, zaznamenat, datovaZprava, kodTrzby, dokladVUdalosti, stavDokladu, LHUTA_HODIN, NEMENNE,
  aktualniKonfigurace, nastavitKonfiguraci, stavKonfigurace, nepokryteRadky, poznamenatProvoz, zapnoutProdukci, NEPRODUKCNI, PROSTREDI_DB, kanal,
  urcitJednotku };
