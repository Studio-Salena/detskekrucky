// Jednotná evidence plateb (krok 2 přípravy na EET, návrh docs/navrh-krok2-evidence-plateb.md).
//
// Tři vrstvy:
//   obchodní doklad  – prodejna_prodeje, objednavky, vratky, darkove_poukazy (beze změny)
//   platba           – `platby`: jen SKUTEČNÉ peníze (příjem, vrácení, storno)
//   kredit poukazu   – `kredit_pohyby`: nabití, čerpání, připsání (s původem kreditu)
//   událost EET      – lib/eetUdalosti.js (krok 3), čte pravidlo `eet_pravidlo`
//
// Zásady:
//   - zápis vždy ve STEJNÉ transakci jako související operace (volající má BEGIN)
//   - každý řádek má unikátní `klic` - opakovaný zápis téže operace nic nezdvojí
//   - řádky jsou neměnné (trigger zakáže UPDATE i DELETE); oprava = nový řádek
//     typu storno_* s `opravuje_id`
//   - historie se automaticky nedoplňuje; řádky vznikají jen z nových operací
//   - účetní součty (uzávěrky, Účetnictví, reporty) dál čtou jen obchodní doklady,
//     tyto tabulky se do nich nepřičítají (nemůže dojít k dvojímu započtení)

const crypto = require('node:crypto');

const ZPUSOBY = ['hotovost', 'karta', 'qr', 'prevod', 'dobirka'];
const OKOLNOSTI = ['prodejna', 'osobni_odber', 'eshop', 'dopravce'];
const PUVODY_KREDITU = ['zaplaceny', 'darovany', 'vraceny', 'prevedeny', 'nedolozeny'];

const kc = n => Math.round(Number(n) * 100) / 100;

class ChybaEvidence extends Error {
  constructor(status, chyba, data) { super(chyba); this.status = status; this.chyba = chyba; this.data = data || {}; }
}

async function migrovat(db) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS platby (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      typ TEXT NOT NULL CHECK (typ IN ('prijem', 'vraceni', 'storno_prijmu', 'storno_vraceni')),
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      mena CHAR(3) NOT NULL DEFAULT 'CZK',
      zpusob TEXT NOT NULL CHECK (zpusob IN ('hotovost', 'karta', 'qr', 'prevod', 'dobirka')),
      okolnosti TEXT NOT NULL CHECK (okolnosti IN ('prodejna', 'osobni_odber', 'eshop', 'dopravce')),
      kontaktni BOOLEAN NOT NULL,
      prijato_at TIMESTAMPTZ NOT NULL,
      zdroj_typ TEXT NOT NULL CHECK (zdroj_typ IN ('prodej', 'objednavka', 'vratka', 'poukaz', 'volna')),
      zdroj_id INTEGER,
      urceno_k_cerpani NUMERIC(12,2) CHECK (urceno_k_cerpani IS NULL OR (urceno_k_cerpani > 0 AND urceno_k_cerpani <= castka)),
      vraci_id INTEGER REFERENCES platby(id),
      opravuje_id INTEGER REFERENCES platby(id),
      puvod TEXT NOT NULL DEFAULT 'provoz' CHECK (puvod = 'provoz'),
      poznamka TEXT,
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((typ IN ('storno_prijmu', 'storno_vraceni')) = (opravuje_id IS NOT NULL)),
      CHECK (vraci_id IS NULL OR typ = 'vraceni')
    );
    CREATE INDEX IF NOT EXISTS platby_zdroj_idx ON platby (zdroj_typ, zdroj_id);
    CREATE UNIQUE INDEX IF NOT EXISTS platby_opravuje_uq ON platby (opravuje_id) WHERE opravuje_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS platby_prijato_idx ON platby (prijato_at);

    -- Přiřazení existující (volné) platby k objednávce, např. převod, který přišel dřív
    CREATE TABLE IF NOT EXISTS platby_prirazeni (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      platba_id INTEGER NOT NULL REFERENCES platby(id),
      objednavka_id INTEGER,
      poukaz_id INTEGER,
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((objednavka_id IS NULL) <> (poukaz_id IS NULL))
    );
    CREATE INDEX IF NOT EXISTS platby_prirazeni_obj_idx ON platby_prirazeni (objednavka_id);
    CREATE UNIQUE INDEX IF NOT EXISTS platby_prirazeni_poukaz_uq ON platby_prirazeni (poukaz_id) WHERE poukaz_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS kredit_pohyby (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      poukaz_id INTEGER NOT NULL,
      typ TEXT NOT NULL CHECK (typ IN ('nabiti', 'pocatecni_stav', 'cerpani', 'pripsani', 'vyplaceni', 'zruseni', 'storno_nabiti', 'storno_cerpani', 'storno_pripsani')),
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      puvod TEXT NOT NULL CHECK (puvod IN ('zaplaceny', 'darovany', 'vraceny', 'prevedeny', 'nedolozeny', 'smiseny')),
      kontaktni BOOLEAN,
      platba_id INTEGER REFERENCES platby(id),
      zdroj_typ TEXT NOT NULL CHECK (zdroj_typ IN ('prodej', 'objednavka', 'vratka', 'poukaz')),
      zdroj_id INTEGER,
      opravuje_id INTEGER REFERENCES kredit_pohyby(id),
      eet_pravidlo TEXT NOT NULL CHECK (eet_pravidlo IN ('urceno_cerp_zuct', 'cerp_zuct', 'neeviduje', 'nevyreseno')),
      poznamka TEXT,
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK ((typ LIKE 'storno_%') = (opravuje_id IS NOT NULL))
    );
    CREATE INDEX IF NOT EXISTS kredit_pohyby_poukaz_idx ON kredit_pohyby (poukaz_id);
    CREATE UNIQUE INDEX IF NOT EXISTS kredit_pohyby_opravuje_uq ON kredit_pohyby (opravuje_id) WHERE opravuje_id IS NOT NULL;

    -- Vklady kreditu: každé nabití / připsání / počáteční stav je samostatný vklad
    -- se svým původem. Zůstatek vkladu = částka − odběry + vrácení (kredit_casti).
    CREATE TABLE IF NOT EXISTS kredit_vklady (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      poukaz_id INTEGER NOT NULL,
      -- nedolozeny = počáteční stav historického poukazu bez doloženého původu (ne „zaplacený“)
      puvod TEXT NOT NULL CHECK (puvod IN ('zaplaceny', 'darovany', 'vraceny', 'prevedeny', 'nedolozeny')),
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      -- z čeho vklad pochází, když je vrácený / převedený (pro pravidlo EET)
      eet_zaklad TEXT NOT NULL CHECK (eet_zaklad IN ('zaplaceny', 'darovany', 'neurceny')),
      -- doklad = platba v evidenci; pocatecni_stav = zůstatek poukazu z doby před evidencí
      overeni TEXT NOT NULL CHECK (overeni IN ('doklad', 'pocatecni_stav', 'bez_dokladu')),
      kredit_pohyb_id INTEGER NOT NULL REFERENCES kredit_pohyby(id),
      prevedeno_z_id INTEGER REFERENCES kredit_vklady(id),
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS kredit_vklady_poukaz_idx ON kredit_vklady (poukaz_id);
    -- Rozdělení pohybu na vklady: čerpání = odběr z vkladů (v pevném pořadí),
    -- storno čerpání = vrácení PŘESNĚ stejných částí, storno nabití = odběr celého vkladu
    CREATE TABLE IF NOT EXISTS kredit_casti (
      id SERIAL PRIMARY KEY,
      kredit_pohyb_id INTEGER NOT NULL REFERENCES kredit_pohyby(id),
      vklad_id INTEGER NOT NULL REFERENCES kredit_vklady(id),
      smer TEXT NOT NULL CHECK (smer IN ('odber', 'vraceni')),
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      eet_pravidlo TEXT NOT NULL CHECK (eet_pravidlo IN ('cerp_zuct', 'neeviduje', 'nevyreseno')),
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (kredit_pohyb_id, vklad_id)
    );
    CREATE INDEX IF NOT EXISTS kredit_casti_vklad_idx ON kredit_casti (vklad_id);
    -- Vrácený (připsaný) kredit si drží vazbu na části čerpání, ze kterých vznikl:
    -- původ i nevyřešené pravidlo EET zdrojového vkladu se tím nepřepíše
    CREATE TABLE IF NOT EXISTS kredit_vklady_zdroje (
      id SERIAL PRIMARY KEY,
      vklad_id INTEGER NOT NULL REFERENCES kredit_vklady(id),
      zdroj_cast_id INTEGER NOT NULL REFERENCES kredit_casti(id),
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS kredit_vklady_zdroje_cast_idx ON kredit_vklady_zdroje (zdroj_cast_id);
    -- Storno přiřazení volné platby (přiřazení samo je neměnné; storno nejvýš jednou)
    CREATE TABLE IF NOT EXISTS platby_prirazeni_storna (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      prirazeni_id INTEGER NOT NULL UNIQUE REFERENCES platby_prirazeni(id),
      duvod TEXT,
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    -- Události EET (krok 3 je bude vytvářet a odesílat). Doklad s událostí je chráněný
    -- databázovým triggerem - nezávisle na EET_ZAMEK_OD i na datu dokladu.
    CREATE TABLE IF NOT EXISTS eet_udalosti (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      zdroj_typ TEXT NOT NULL CHECK (zdroj_typ IN ('prodej', 'vratka', 'poukaz', 'objednavka')),
      zdroj_id INTEGER NOT NULL,
      stav TEXT NOT NULL DEFAULT 'vytvorena',
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS eet_udalosti_zdroj_idx ON eet_udalosti (zdroj_typ, zdroj_id);
    CREATE INDEX IF NOT EXISTS kredit_pohyby_zdroj_idx ON kredit_pohyby (zdroj_typ, zdroj_id);

    -- Dobírka: úhrada zákazníka dopravci = pohledávka za dopravcem (ne peníze
    -- v pokladně); vyúčtování od dopravce = brutto − poplatek = čistá výplata.
    CREATE TABLE IF NOT EXISTS dobirky_vyuctovani (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      dopravce TEXT NOT NULL,
      vyplaceno_at TIMESTAMPTZ NOT NULL,
      brutto NUMERIC(12,2) NOT NULL CHECK (brutto > 0),
      poplatek NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (poplatek >= 0),
      netto NUMERIC(12,2) NOT NULL CHECK (netto >= 0),
      poznamka TEXT,
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CHECK (netto = brutto - poplatek)
    );
    CREATE TABLE IF NOT EXISTS dobirky (
      id SERIAL PRIMARY KEY,
      klic TEXT NOT NULL UNIQUE,
      objednavka_id INTEGER NOT NULL UNIQUE,
      platba_id INTEGER NOT NULL REFERENCES platby(id),
      castka NUMERIC(12,2) NOT NULL CHECK (castka > 0),
      dopravce TEXT,
      vyuctovani_id INTEGER REFERENCES dobirky_vyuctovani(id),
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    -- Ochrana proti opakování u operací bez vlastního klíče v dokladu
    CREATE TABLE IF NOT EXISTS operace_klice (
      oblast TEXT NOT NULL,
      klic TEXT NOT NULL,
      otisk TEXT NOT NULL,
      vysledek JSONB NOT NULL,
      vytvoreno TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (oblast, klic)
    );

    CREATE OR REPLACE FUNCTION evidence_plateb_nemenna() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'Záznam v % je neměnný – opravte ho navázaným záznamem (storno).', TG_TABLE_NAME;
    END $$ LANGUAGE plpgsql;
  `);
  for (const tabulka of ['platby', 'platby_prirazeni', 'kredit_pohyby', 'dobirky_vyuctovani', 'kredit_vklady', 'kredit_casti', 'kredit_vklady_zdroje', 'platby_prirazeni_storna']) {
    await db.query(`DROP TRIGGER IF EXISTS ${tabulka}_nemenna ON ${tabulka};
      CREATE TRIGGER ${tabulka}_nemenna BEFORE UPDATE OR DELETE ON ${tabulka} FOR EACH ROW EXECUTE FUNCTION evidence_plateb_nemenna();`);
  }
  await chranitDokladySUdalostiEet(db);
  // dobírka: jediná povolená změna je doplnění vazby na vyúčtování (jednou)
  await db.query(`
    CREATE OR REPLACE FUNCTION dobirky_jen_vyuctovani() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Záznam dobírky je neměnný.'; END IF;
      IF OLD.vyuctovani_id IS NOT NULL OR NEW.vyuctovani_id IS NULL
         OR (to_jsonb(NEW) - 'vyuctovani_id') <> (to_jsonb(OLD) - 'vyuctovani_id') THEN
        RAISE EXCEPTION 'U dobírky jde jen jednou doplnit vyúčtování.';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS dobirky_nemenna ON dobirky;
    CREATE TRIGGER dobirky_nemenna BEFORE UPDATE OR DELETE ON dobirky FOR EACH ROW EXECUTE FUNCTION dobirky_jen_vyuctovani();
  `);  // EET (krok 3): rozšíření událostí, vazby na řádky, pokusy o odeslání, pravidla triggerů
  await require('./eetUdalosti').migrovat(db);
}

// Doklad, ke kterému vznikla událost EET, nejde smazat ani změnit jeho finanční údaje
// (trigger - platí i při jiném nastavení EET_ZAMEK_OD nebo zpětném datu). Událost
// samu nejde smazat ani přesměrovat na jiný doklad. Tabulky dokladů zakládají jiné
// routy - trigger se přidá, jakmile tabulka existuje (migrace běží při každém startu).
const CHRANENE_SLOUPCE = {
  prodejna_prodeje: ['prodej', ['celkem', 'platba', 'polozky', 'mezisoucet', 'sleva', 'poukaz_castka', 'poukaz_kod', 'vymena_castka', 'datum']],
  vratky: ['vratka', ['castka', 'zpusob_vraceni', 'polozky', 'hodnota_zbozi', 'vymena_prodej_id', 'prodej_id', 'objednavka_id']],
  darkove_poukazy: ['poukaz', ['hodnota', 'druh', 'vydano_prodej_id']],
  objednavky: ['objednavka', ['celkem', 'platba']]
};
async function chranitDokladySUdalostiEet(db) {
  await db.query(`
    CREATE OR REPLACE FUNCTION eet_chranit_doklad() RETURNS trigger AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM eet_udalosti WHERE zdroj_typ = TG_ARGV[0] AND zdroj_id = OLD.id) THEN
        RAISE EXCEPTION 'Doklad má vytvořenou událost EET – nejde ho smazat ani změnit. Opravte ho navázaným záznamem (vratka, storno).' USING ERRCODE = 'P0001';
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    CREATE OR REPLACE FUNCTION eet_udalost_nemenna() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' OR NEW.zdroj_typ IS DISTINCT FROM OLD.zdroj_typ OR NEW.zdroj_id IS DISTINCT FROM OLD.zdroj_id OR NEW.klic IS DISTINCT FROM OLD.klic THEN
        RAISE EXCEPTION 'Událost EET nejde smazat ani přesměrovat na jiný doklad.';
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS eet_udalosti_nemenna ON eet_udalosti;
    CREATE TRIGGER eet_udalosti_nemenna BEFORE UPDATE OR DELETE ON eet_udalosti FOR EACH ROW EXECUTE FUNCTION eet_udalost_nemenna();`);
  for (const [tabulka, [typ, sloupce]] of Object.entries(CHRANENE_SLOUPCE)) {
    const existuje = (await db.query('SELECT to_regclass($1) IS NOT NULL AS e', [tabulka])).rows[0].e;
    if (!existuje) continue;
    const ma = new Set((await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1`, [tabulka])).rows.map(r => r.column_name));
    const sl = sloupce.filter(c => ma.has(c));
    await db.query(`DROP TRIGGER IF EXISTS ${tabulka}_eet_smazani ON ${tabulka};
      CREATE TRIGGER ${tabulka}_eet_smazani BEFORE DELETE ON ${tabulka} FOR EACH ROW EXECUTE FUNCTION eet_chranit_doklad('${typ}');
      DROP TRIGGER IF EXISTS ${tabulka}_eet_zmena ON ${tabulka};`);
    // ROW(...) i pro jediný sloupec; bez chráněných sloupců (neúplné schéma) jen ochrana proti smazání
    if (sl.length) {
      await db.query(`CREATE TRIGGER ${tabulka}_eet_zmena BEFORE UPDATE ON ${tabulka} FOR EACH ROW
        WHEN (ROW(${sl.map(c => 'OLD.' + c).join(', ')}) IS DISTINCT FROM ROW(${sl.map(c => 'NEW.' + c).join(', ')}))
        EXECUTE FUNCTION eet_chranit_doklad('${typ}');`);
    }
  }
  await migrovatKontakt(db);
}

// Má doklad vytvořenou událost EET? (aplikace odmítne destruktivní změnu srozumitelně,
// trigger výše je pojistka i pro přímé zásahy do databáze)
async function maUdalostEet(db, zdrojTyp, zdrojId) {
  if (zdrojId == null) return false;
  return require('./eetUdalosti').dokladVUdalosti(db, zdrojTyp, zdrojId);
}

// ─── Pravidla ───

// Původ kreditu poukazu: prodaný = zaplacený, darovaný = darovaný
const puvodPoukazu = poukaz => (poukaz && poukaz.druh === 'dar' ? 'darovany' : 'zaplaceny');

// Pravidlo pro budoucí datovou zprávu EET (popis položek datové zprávy, kap. 13–14).
// Darovaný kredit je VÝSLOVNĚ nevyřešený, dokud se nedoloží metodika - nesmí
// se automaticky počítat jako zaplacený.
function pravidloEet({ typ, puvod, kontaktni, zaplaceno }) {
  const zaklad = typ.replace(/^storno_/, '');
  if (zaklad === 'nabiti') {
    if (puvod === 'darovany') return 'neeviduje';           // nic se neplatilo
    if (!zaplaceno || kontaktni == null) return 'nevyreseno'; // platba nezapsaná
    return kontaktni ? 'urceno_cerp_zuct' : 'neeviduje';
  }
  // čerpání / připsání (= storno čerpání při vrácení zboží na poukaz)
  if (kontaktni === false) return 'neeviduje';
  if (kontaktni == null) return 'nevyreseno';
  return puvod === 'zaplaceny' ? 'cerp_zuct' : 'nevyreseno';
}

// ─── Zápisy (volat v transakci) ───

// Druhé storno téhož záznamu zastaví unikátní index (platby_opravuje_uq,
// kredit_pohyby_opravuje_uq) - souběžná i opakovaná oprava nevrátí nic dvakrát
async function dvojiStorno(fn) {
  try { return await fn(); } catch (e) {
    if (e && e.code === '23505' && /opravuje_uq/.test(e.constraint || e.message)) throw new ChybaEvidence(409, 'Tento záznam už byl opraven (stornován) jinou operací.');
    throw e;
  }
}

// Kontext platby (osobní kontakt / na dálku). `kontakt` zadal klient výslovně; bez něj
// (starý klient) platí odvozená hodnota z místa volání. Hotovost se eviduje vždy.
// Zdroj: 'zadano' | 'odvozeno' | NULL (platba z doby před rozlišením, nedopočítává se).
function urcitKontakt({ zpusob, kontakt, odvozeno }) {
  if (kontakt == null || kontakt === '') return { kontaktni: odvozeno, kontakt_zdroj: 'odvozeno' };
  if (kontakt !== 'osobni' && kontakt !== 'dalka') throw new ChybaEvidence(400, 'Kontakt platby: osobní, nebo na dálku.');
  if (zpusob === 'hotovost' && kontakt === 'dalka') throw new ChybaEvidence(400, 'Hotovostní platba se eviduje vždy – nejde ji označit jako platbu na dálku.');
  return { kontaktni: kontakt === 'osobni', kontakt_zdroj: 'zadano' };
}

// Vratka peněz dědí okolnosti i kontaktnost z PŮVODNÍ platby (vazba vraci_id, etapa 3A):
// vrácení evidované tržby je záporná tržba bez ohledu na to, jak se peníze vracejí - dobrovolná
// evidence platí i pro vratku převodem (docs/eet-rozhodnuti.md oddíl 7, str. 25 "nezpochybňováno",
// test test/kontakt-platby-postgres.test.js). Tahle kontaktnost slouží JEN k rozhodnutí, zda se
// vrácení eviduje (lib/eetUdalosti.js spocitat()) - pro evidenční JEDNOTKU u skutečné vratky
// (urcitJednotku()) se od 2026-12-27 nepoužívá, tam rozhoduje místo AKTUÁLNÍHO vrácení podle
// zpusob_vraceni (Metodický pokyn EET 2.0 str. 50), ne tahle zděděná hodnota. Bez původní
// platby (starší doklady) vrací null a volající ponechá dosavadní odvození ze způsobu vrácení.
async function kontextVraceni(client, puvodniId) {
  if (!puvodniId) return null;
  const p = (await client.query('SELECT kontaktni, okolnosti FROM platby WHERE id = $1', [puvodniId])).rows[0];
  return p ? { kontaktni: p.kontaktni, okolnosti: p.okolnosti } : null;
}

async function migrovatKontakt(db) {
  await db.query("ALTER TABLE platby ADD COLUMN IF NOT EXISTS kontakt_zdroj TEXT");
  await db.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'platby_kontakt_zdroj_check' AND conrelid = 'platby'::regclass) THEN
      ALTER TABLE platby ADD CONSTRAINT platby_kontakt_zdroj_check CHECK (kontakt_zdroj IS NULL OR kontakt_zdroj IN ('zadano', 'odvozeno'));
    END IF; END $$;`);
}

function overitPlatbu(p) {
  if (!['prijem', 'vraceni', 'storno_prijmu', 'storno_vraceni'].includes(p.typ)) throw new Error('Neplatný typ platby: ' + p.typ);
  if (!ZPUSOBY.includes(p.zpusob)) throw new Error('Neplatný způsob platby: ' + p.zpusob);
  if (!OKOLNOSTI.includes(p.okolnosti)) throw new Error('Neplatné okolnosti platby: ' + p.okolnosti);
  if (!(kc(p.castka) > 0)) throw new Error('Částka platby musí být kladná.');
  if (typeof p.kontaktni !== 'boolean') throw new Error('U platby chybí, zda šlo o osobní kontakt.');
}

// Zapíše platbu; stejný `klic` = vrátí už zapsanou (nic nezdvojí)
async function zapsatPlatbu(client, p) {
  overitPlatbu(p);
  const r = await dvojiStorno(() => client.query(
    `INSERT INTO platby (klic, typ, castka, zpusob, okolnosti, kontaktni, prijato_at, zdroj_typ, zdroj_id, urceno_k_cerpani, vraci_id, opravuje_id, poznamka, kontakt_zdroj)
     VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7, NOW()),$8,$9,$10,$11,$12,$13,$14)
     ON CONFLICT (klic) DO NOTHING RETURNING *`,
    [p.klic, p.typ, kc(p.castka), p.zpusob, p.okolnosti, p.kontaktni, p.prijato_at || null, p.zdroj_typ, p.zdroj_id ?? null,
     p.urceno_k_cerpani ? kc(p.urceno_k_cerpani) : null, p.vraci_id || null, p.opravuje_id || null, p.poznamka || null,
     p.kontakt_zdroj === undefined ? 'odvozeno' : p.kontakt_zdroj]
  ));
  return r.rows[0] || (await client.query('SELECT * FROM platby WHERE klic = $1', [p.klic])).rows[0];
}

async function zapsatKredit(client, k) {
  const smisenyPovolen = k.puvod === 'smiseny' && ['cerpani', 'storno_cerpani', 'vyplaceni', 'zruseni'].includes(k.typ); // odběr z více vkladů
  if (!PUVODY_KREDITU.includes(k.puvod) && !smisenyPovolen) throw new Error('Neplatný původ kreditu: ' + k.puvod);
  if (!(kc(k.castka) > 0)) throw new Error('Částka kreditu musí být kladná.');
  const eet = k.eet_pravidlo || pravidloEet({ typ: k.typ, puvod: k.puvod_zakladni || k.puvod, kontaktni: k.kontaktni, zaplaceno: !!k.platba_id });
  const r = await dvojiStorno(() => client.query(
    `INSERT INTO kredit_pohyby (klic, poukaz_id, typ, castka, puvod, kontaktni, platba_id, zdroj_typ, zdroj_id, opravuje_id, eet_pravidlo, poznamka)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT (klic) DO NOTHING RETURNING *`,
    [k.klic, k.poukaz_id, k.typ, kc(k.castka), k.puvod, k.kontaktni ?? null, k.platba_id || null, k.zdroj_typ, k.zdroj_id ?? null,
     k.opravuje_id || null, eet, k.poznamka || null]
  ));
  return r.rows[0] || (await client.query('SELECT * FROM kredit_pohyby WHERE klic = $1', [k.klic])).rows[0];
}

// Storno všech dosud nestornovaných příjmů dokladu (např. smazaný prodej,
// poukaz označený jako dar). Peníze se tím nevracejí - na to je `vraceni`.
async function stornovatPrijmy(client, { zdroj_typ, zdroj_id, klicPrefix, poznamka }) {
  const prijmy = (await client.query(
    `SELECT p.* FROM platby p WHERE p.zdroj_typ = $1 AND p.zdroj_id = $2 AND p.typ = 'prijem'
       AND NOT EXISTS (SELECT 1 FROM platby s WHERE s.opravuje_id = p.id) ORDER BY p.id`, [zdroj_typ, zdroj_id])).rows;
  const storna = [];
  for (const p of prijmy) {
    storna.push(await zapsatPlatbu(client, { klic: `${klicPrefix}:storno:${p.id}`, typ: 'storno_prijmu', castka: p.castka, zpusob: p.zpusob,
      okolnosti: p.okolnosti, kontaktni: p.kontaktni, kontakt_zdroj: p.kontakt_zdroj, zdroj_typ, zdroj_id, opravuje_id: p.id, poznamka }));
  }
  return storna;
}

async function stornovatKredit(client, { zdroj_typ, zdroj_id, typy, klicPrefix, poznamka }) {
  const pohyby = (await client.query(
    `SELECT k.* FROM kredit_pohyby k WHERE k.zdroj_typ = $1 AND k.zdroj_id = $2 AND k.typ = ANY($3::text[])
       AND NOT EXISTS (SELECT 1 FROM kredit_pohyby s WHERE s.opravuje_id = k.id) ORDER BY k.id`, [zdroj_typ, zdroj_id, typy])).rows;
  const storna = [];
  for (const k of pohyby) {
    storna.push(await zapsatKredit(client, { klic: `${klicPrefix}:storno:${k.id}`, poukaz_id: k.poukaz_id, typ: 'storno_' + k.typ,
      castka: k.castka, puvod: k.puvod, kontaktni: k.kontaktni, zdroj_typ, zdroj_id, opravuje_id: k.id, eet_pravidlo: k.eet_pravidlo, poznamka }));
  }
  return storna;
}

// Kolik je na objednávce uhrazeno: peníze + kredit poukazu čerpaný u pultu při osobním odběru
// (kontaktní čerpání, po stornu odečtené). Uplatnění poukazu při objednání na webu je už
// v objednavky.celkem, sem nepatří.
async function prijatoNaObjednavku(db, objednavkaId) {
  return kc(await prijatoPenezi(db, objednavkaId) + await kreditUPultu(db, objednavkaId));
}

async function kreditUPultu(db, objednavkaId) {
  const r = (await db.query(`SELECT COALESCE(SUM(CASE typ WHEN 'cerpani' THEN castka ELSE -castka END), 0) AS s FROM kredit_pohyby
    WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1 AND kontaktni IS TRUE AND typ IN ('cerpani', 'storno_cerpani')`, [objednavkaId])).rows[0];
  // kredit vrácený na poukaz vratkou uhrazeno snižuje stejně jako vrácené peníze
  return Math.max(0, kc(Number(r.s) - await vracenoKreditemObjednavky(db, objednavkaId)));
}

// Kredit z čerpání u pultu, který se vratkou vrátil na poukaz (připsání z částí tohoto čerpání)
async function vracenoKreditemObjednavky(db, objednavkaId) {
  const r = (await db.query(`SELECT COALESCE(SUM(z.castka), 0) AS s FROM kredit_vklady_zdroje z
    JOIN kredit_casti c ON c.id = z.zdroj_cast_id JOIN kredit_pohyby k ON k.id = c.kredit_pohyb_id
    WHERE k.zdroj_typ = 'objednavka' AND k.zdroj_id = $1 AND k.kontaktni IS TRUE`, [objednavkaId])).rows[0];
  return kc(r.s);
}

// Hrubě uhrazeno (před vratkami): peníze + kredit u pultu, vrácené částky se vrací zpět – pro Kontrolu plateb
async function hrubeUhrazenoObjednavky(db, objednavkaId) {
  return kc(await prijatoPenezi(db, objednavkaId) + await vracenoVratkamiObjednavky(db, objednavkaId)
    + await kreditUPultu(db, objednavkaId) + await vracenoKreditemObjednavky(db, objednavkaId));
}

// Jen skutečné peníze na objednávce (vlastní platby + přiřazené, bez kreditu poukazu)
async function prijatoPenezi(db, objednavkaId) {
  const r = (await db.query(`
    SELECT COALESCE(SUM(CASE typ WHEN 'prijem' THEN castka WHEN 'storno_vraceni' THEN castka ELSE -castka END), 0) AS vlastni
      FROM platby WHERE zdroj_typ = 'objednavka' AND zdroj_id = $1`, [objednavkaId])).rows[0];
  const prirazeno = (await db.query(`SELECT COALESCE(SUM(castka), 0) AS s FROM platby_prirazeni pr WHERE objednavka_id = $1
    AND NOT EXISTS (SELECT 1 FROM platby_prirazeni_storna st WHERE st.prirazeni_id = pr.id)`, [objednavkaId])).rows[0];
  const prijato = kc(Number(r.vlastni) + Number(prirazeno.s));
  // Peníze vrácené vratkou k objednávce se odečtou (jinak by šly vrátit podruhé);
  // objednávka bez přijaté platby v evidenci zůstává na nule (mimo rozsah evidence)
  if (prijato <= 0) return Math.max(0, prijato);
  return Math.max(0, kc(prijato - await vracenoVratkamiObjednavky(db, objednavkaId)));
}

// Peníze vrácené vratkami navázanými na objednávku (vrácení − storna)
async function vracenoVratkamiObjednavky(db, objednavkaId) {
  const r = (await db.query(`SELECT COALESCE(SUM(CASE p.typ WHEN 'vraceni' THEN p.castka ELSE -p.castka END), 0) AS s
    FROM platby p JOIN vratky v ON v.id = p.zdroj_id
    WHERE p.zdroj_typ = 'vratka' AND p.typ IN ('vraceni', 'storno_vraceni') AND v.objednavka_id = $1`, [objednavkaId])).rows[0];
  return kc(r.s);
}

// Stav objednávky musí odpovídat součtu platných úhrad: zaplacená objednávka, které
// po stornu přiřazení / vrácení peněz chybí peníze, se vrátí do „vyřizuje se“.
// Odeslanou / doručenou objednávku nemění (volající rozhodne, zda operaci pustí).
async function srovnatStavObjednavky(client, objednavkaId) {
  const o = (await client.query('SELECT id, stav, celkem FROM objednavky WHERE id = $1', [objednavkaId])).rows[0];
  if (!o) return null;
  const prijato = await prijatoNaObjednavku(client, objednavkaId);
  if (o.stav === 'zaplacena' && prijato < kc(o.celkem)) {
    await client.query("UPDATE objednavky SET stav = 'vyrizuje', zaplaceno_at = NULL WHERE id = $1", [objednavkaId]);
    return 'vyrizuje';
  }
  return o.stav;
}

// Volná část platby (zdroj 'volna'), kterou jde ještě přiřadit
async function volnaCastPlatby(db, platbaId) {
  const p = (await db.query('SELECT * FROM platby WHERE id = $1', [platbaId])).rows[0];
  if (!p) return { platba: null, volno: 0 };
  const stornovano = (await db.query("SELECT COALESCE(SUM(castka),0) s FROM platby WHERE opravuje_id = $1 AND typ = 'storno_prijmu'", [platbaId])).rows[0].s;
  const prirazeno = (await db.query(`SELECT COALESCE(SUM(castka),0) s FROM platby_prirazeni pr WHERE platba_id = $1
    AND NOT EXISTS (SELECT 1 FROM platby_prirazeni_storna st WHERE st.prirazeni_id = pr.id)`, [platbaId])).rows[0].s;
  return { platba: p, volno: kc(Number(p.castka) - Number(stornovano) - Number(prirazeno)) };
}

// Volná platba u pultu, ke které už vznikla událost EET, se smí přiřadit jen v souladu
// s účelem zadaným při přijetí (urceno_k_cerpani = poukaz, jinak zboží / objednávka).
// Jiné přiřazení by v EET nechalo rozdělení celk_trzba / urceno_cerp_zuct, které neodpovídá
// skutečnosti, a opravné zprávy nevznikají (docs/eet-rozhodnuti.md, bod 4).
// cil: 'poukaz' | 'zbozi'
async function overitUcelVolnePlatby(db, platba, cil) {
  if (!platba.kontaktni) return;
  const maUdalost = (await db.query('SELECT 1 FROM eet_udalosti WHERE volna_platba_id = $1 LIMIT 1', [platba.id])).rows.length > 0;
  if (!maUdalost) return;
  const ucel = Number(platba.urceno_k_cerpani || 0) > 0 ? 'poukaz' : 'zbozi';
  if (ucel === cil) return;
  throw new ChybaEvidence(409, ucel === 'poukaz'
    ? 'Tato platba u pultu byla při přijetí zapsaná na dárkový poukaz a tak se odeslala do EET – k objednávce ji přiřadit nejde. Přiřaďte ji poukazu, nebo platbu za objednávku zapište zvlášť.'
    : 'Tato platba u pultu byla při přijetí zapsaná za zboží / objednávku a tak se odeslala do EET – dárkovému poukazu ji přiřadit nejde. Přiřaďte ji objednávce, nebo platbu za poukaz zapište zvlášť.');
}

// ─── Ochrana proti opakování operací ───

const otisk = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');

// Spustí operaci jen jednou pro (oblast, klic). Opakování se stejným obsahem
// vrátí původní výsledek, jiný obsah se stejným klíčem = 409. Volat v transakci.
async function jednou(client, oblast, klic, data, fn) {
  if (!klic) return { vysledek: await fn(), opakovane: false };
  if (!/^[A-Za-z0-9_:-]{8,120}$/.test(String(klic))) throw new ChybaEvidence(400, 'Neplatný identifikátor operace.');
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [oblast + ':' + klic]);
  const o = otisk(data);
  const drivejsi = (await client.query('SELECT otisk, vysledek FROM operace_klice WHERE oblast = $1 AND klic = $2', [oblast, klic])).rows[0];
  if (drivejsi) {
    if (drivejsi.otisk !== o) throw new ChybaEvidence(409, 'Pod tímto identifikátorem už proběhla jiná operace. Obnovte stránku a zadejte ji znovu.');
    return { vysledek: drivejsi.vysledek, opakovane: true };
  }
  const vysledek = await fn();
  await client.query('INSERT INTO operace_klice (oblast, klic, otisk, vysledek) VALUES ($1,$2,$3,$4)', [oblast, klic, o, JSON.stringify(vysledek ?? null)]);
  return { vysledek, opakovane: false };
}

module.exports = {
  ZPUSOBY, OKOLNOSTI, PUVODY_KREDITU, ChybaEvidence, kc,
  migrovat, puvodPoukazu, pravidloEet, zapsatPlatbu, zapsatKredit, stornovatPrijmy, stornovatKredit,
  prijatoNaObjednavku, prijatoPenezi, kreditUPultu, vracenoKreditemObjednavky, hrubeUhrazenoObjednavky, vracenoVratkamiObjednavky, maUdalostEet, srovnatStavObjednavky, volnaCastPlatby, overitUcelVolnePlatby, jednou, otisk, urcitKontakt, kontextVraceni
};
