// Návštěvnost webu bez cookies - viz lib/navstevnost.js. Záznam posílá
// navstevnost.js na stránkách webu, přehled je jen pro admina (Reporty).
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const pool = require('../db/pool');
const { pripravit } = require('../lib/startServeru');
const vyzadovatAdmina = require('../middleware/adminAuth');
const {
  NAZVY_STRANEK, normalizovatStranku, normalizovatProdukt, jeRobot, zarizeni,
  zdrojNavstevy, otiskNavstevnika, overitObdobi
} = require('../lib/navstevnost');
const cesta = require('../lib/cestaZakaznika');

async function initNavstevnost() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS navstevy (
        id BIGSERIAL PRIMARY KEY,
        cas TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        den DATE NOT NULL,
        stranka TEXT NOT NULL,
        produkt TEXT,
        zdroj TEXT,
        zarizeni TEXT NOT NULL,
        navstevnik TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS navstevy_den_idx ON navstevy (den);
      CREATE TABLE IF NOT EXISTS navstevnost_sul (
        den DATE PRIMARY KEY,
        sul TEXT NOT NULL
      );
      -- Cesta zákazníka k objednávce (lib/cestaZakaznika.js): stejný denní otisk jako navstevy
      CREATE TABLE IF NOT EXISTS eshop_udalosti (
        id BIGSERIAL PRIMARY KEY,
        cas TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        den DATE NOT NULL,
        navstevnik TEXT NOT NULL,
        zarizeni TEXT NOT NULL,
        udalost TEXT NOT NULL,
        produkt TEXT,
        produkt_id INTEGER,
        velikost TEXT,
        krok SMALLINT,
        doprava TEXT,
        platba TEXT,
        chyba_druh TEXT,
        chyba_text TEXT,
        hodnota INTEGER
      );
      CREATE INDEX IF NOT EXISTS eshop_udalosti_den_idx ON eshop_udalosti (den, udalost);
    `);
    console.log('Navstevnost OK');
  } catch (e) {
    console.log('Navstevnost chyba:', e.message);
  }
}
pripravit(initNavstevnost());

// Dnešní datum v českém čase (YYYY-MM-DD)
function dnesPraha() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Prague' });
}

// Sůl platí jeden den, starší se smaže - otisky z minulých dnů pak nejde spojit
let sulDne = { den: null, sul: null };
async function dnesniSul(den) {
  if (sulDne.den === den) return sulDne.sul;
  await pool.query('INSERT INTO navstevnost_sul (den, sul) VALUES ($1, $2) ON CONFLICT (den) DO NOTHING', [den, crypto.randomBytes(32).toString('hex')]);
  const r = await pool.query('SELECT sul FROM navstevnost_sul WHERE den = $1', [den]);
  await pool.query('DELETE FROM navstevnost_sul WHERE den < $1', [den]);
  sulDne = { den, sul: r.rows[0].sul };
  return sulDne.sul;
}

// Ochrana proti zahlcení: nejvýš 120 záznamů z jedné IP za 10 minut, další se tiše zahodí
const LIMIT = 120;
const OKNO_MS = 10 * 60 * 1000;
const pocty = new Map(); // ip -> { pocet, od }
function prekrocenLimit(ip) {
  const ted = Date.now();
  if (pocty.size > 5000) for (const [k, v] of pocty) if (ted - v.od > OKNO_MS) pocty.delete(k);
  let z = pocty.get(ip);
  if (!z || ted - z.od > OKNO_MS) z = { pocet: 0, od: ted };
  z.pocet++;
  pocty.set(ip, z);
  return z.pocet > LIMIT;
}

// Otisk návštěvníka pro dnešek, nebo null (robot, zahlcení)
async function otiskPozadavku(req, { limit = true } = {}) {
  const ua = req.headers['user-agent'];
  if (jeRobot(ua) || (limit && prekrocenLimit(req.ip))) return null;
  const den = dnesPraha();
  const sul = await dnesniSul(den);
  return { den, navstevnik: otiskNavstevnika(sul, req.ip, ua), zarizeni: zarizeni(ua) };
}

function cistTelo(req) {
  try {
    const d = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    return d && typeof d === 'object' ? d : null;
  } catch {
    return null;
  }
}

async function ulozitUdalost(o, u) {
  await pool.query(
    `INSERT INTO eshop_udalosti (den, navstevnik, zarizeni, udalost, produkt, produkt_id, velikost, krok, doprava, platba, chyba_druh, chyba_text, hodnota)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
    [o.den, o.navstevnik, o.zarizeni, u.udalost, u.produkt, u.produkt_id, u.velikost, u.krok, u.doprava, u.platba, u.chyba_druh, u.chyba_text, u.hodnota]
  );
}

// Veřejné: krok na cestě k objednávce (lib/cestaZakaznika.js). Stejně jako
// zobrazení stránky: text/plain bez preflightu, odpověď vždy 204.
router.post('/udalost', express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
  res.status(204).end();
  try {
    const u = cesta.normalizovatUdalost(cistTelo(req));
    if (!u) return;
    const o = await otiskPozadavku(req);
    if (o) await ulozitUdalost(o, u);
  } catch (e) {
    console.error('Cesta zákazníka - záznam selhal:', e.message);
  }
});

// Middleware před POST /api/objednavky (index.js): po odpovědi zapíše dokončený
// nákup nebo důvod odmítnutí. Zapisuje server, takže to nezávisí na prohlížeči.
// Objednávku nijak neovlivní - chyba záznamu se jen zaloguje.
function sledovatOdeslaniObjednavky(req, res, next) {
  const puvodniJson = res.json.bind(res);
  res.json = data => {
    const vysledek = puvodniJson(data);
    const status = res.statusCode;
    setImmediate(() => zapsatOdeslani(req, status, data).catch(e => console.error('Cesta zákazníka - zápis objednávky selhal:', e.message)));
    return vysledek;
  };
  next();
}

async function zapsatOdeslani(req, status, data) {
  const telo = req.body && typeof req.body === 'object' ? req.body : {};
  if (telo.webova_stranka) return; // honeypot - bot
  const u = status < 400
    ? (data && Number(data.objednavka_id) > 0
      ? cesta.normalizovatUdalost({ udalost: 'objednavka', doprava: telo.doprava, platba: telo.platba, hodnota: Number(data.celkem) }, { zServeru: true })
      : null)
    : cesta.normalizovatUdalost({
      udalost: 'chyba', druh: cesta.druhChybyServeru(status, data), text: data && data.chyba, krok: 3,
      doprava: telo.doprava, platba: telo.platba
    }, { zServeru: true });
  if (!u) return;
  // dokončenou objednávku nepočítá limit pro záznamy z prohlížeče
  const o = await otiskPozadavku(req, { limit: false });
  if (o) await ulozitUdalost(o, u);
}

// Veřejné: záznam zobrazení stránky. Tělo jde jako text/plain (bez CORS preflightu),
// odpověď je vždy 204 - stránce na výsledku nezáleží.
router.post('/', express.text({ type: '*/*', limit: '2kb' }), async (req, res) => {
  res.status(204).end();
  try {
    const d = cistTelo(req);
    if (!d) return;
    const o = await otiskPozadavku(req);
    if (!o) return;
    await pool.query(
      'INSERT INTO navstevy (den, stranka, produkt, zdroj, zarizeni, navstevnik) VALUES ($1, $2, $3, $4, $5, $6)',
      [o.den, normalizovatStranku(d.stranka), normalizovatProdukt(d.produkt), zdrojNavstevy(d.odkaz, d.kampan), o.zarizeni, o.navstevnik]
    );
  } catch (e) {
    console.error('Návštěvnost - záznam selhal:', e.message);
  }
});

// Admin: přehled za období ?od=YYYY-MM-DD&do=YYYY-MM-DD.
// Návštěvníci = unikátní za den (otisk se denně mění), za delší období jejich součet.
router.get('/prehled', vyzadovatAdmina, async (req, res) => {
  const obdobi = overitObdobi(req.query.od, req.query.do);
  if (obdobi.chyba) return res.status(400).json({ chyba: obdobi.chyba });
  const p = [obdobi.od, obdobi.do];
  const vObdobi = 'den BETWEEN $1 AND $2';
  try {
    const [souhrn, dny, stranky, produkty, zdroje, zar, obj] = await Promise.all([
      // zobrazení = načtení stránky; otevření detailu boty se počítá zvlášť
      pool.query(`
        SELECT COALESCE(SUM(zobrazeni), 0)::int AS zobrazeni,
          COALESCE(SUM(zobrazeni_bot), 0)::int AS zobrazeni_bot,
          COALESCE(SUM(n), 0)::int AS navstevnici,
          COALESCE(SUM(n_eshop), 0)::int AS navstevnici_eshop
        FROM (
          SELECT COUNT(*) FILTER (WHERE produkt IS NULL) AS zobrazeni,
            COUNT(*) FILTER (WHERE produkt IS NOT NULL) AS zobrazeni_bot,
            COUNT(DISTINCT navstevnik) AS n,
            COUNT(DISTINCT navstevnik) FILTER (WHERE stranka = '/eshop.html') AS n_eshop
          FROM navstevy WHERE ${vObdobi} GROUP BY den
        ) u`, p),
      pool.query(`
        SELECT to_char(den, 'YYYY-MM-DD') AS den, COUNT(*) FILTER (WHERE produkt IS NULL)::int AS zobrazeni,
          COUNT(DISTINCT navstevnik)::int AS navstevnici
        FROM navstevy WHERE ${vObdobi} GROUP BY den ORDER BY den`, p),
      pool.query(`
        SELECT stranka, COUNT(*)::int AS zobrazeni, COUNT(DISTINCT (den, navstevnik))::int AS navstevnici
        FROM navstevy WHERE ${vObdobi} AND produkt IS NULL GROUP BY stranka ORDER BY zobrazeni DESC`, p),
      pool.query(`
        SELECT n.produkt, MAX(m.znacka) AS znacka, MAX(m.nazev) AS nazev,
          COUNT(*)::int AS zobrazeni, COUNT(DISTINCT (n.den, n.navstevnik))::int AS navstevnici
        FROM navstevy n LEFT JOIN modely m ON m.slug = n.produkt
        WHERE n.${vObdobi} AND n.produkt IS NOT NULL
        GROUP BY n.produkt ORDER BY zobrazeni DESC LIMIT 30`, p),
      pool.query(`
        SELECT zdroj, COUNT(DISTINCT (den, navstevnik))::int AS navstevnici
        FROM navstevy WHERE ${vObdobi} AND zdroj IS NOT NULL
        GROUP BY zdroj ORDER BY navstevnici DESC LIMIT 20`, p),
      pool.query(`
        SELECT zarizeni, COUNT(DISTINCT (den, navstevnik))::int AS navstevnici
        FROM navstevy WHERE ${vObdobi} GROUP BY zarizeni ORDER BY navstevnici DESC`, p),
      pool.query(`
        SELECT COUNT(*)::int AS pocet FROM objednavky
        WHERE stav <> 'zrusena' AND (vytvoreno::timestamptz AT TIME ZONE 'Europe/Prague')::date BETWEEN $1 AND $2`, p)
        .catch(() => ({ rows: [{ pocet: null }] }))
    ]);
    res.json({
      od: obdobi.od,
      do: obdobi.do,
      souhrn: { ...souhrn.rows[0], objednavky: obj.rows[0].pocet },
      dny: dny.rows,
      stranky: stranky.rows.map(s => ({ ...s, nazev: NAZVY_STRANEK[s.stranka] || s.stranka })),
      produkty: produkty.rows,
      zdroje: zdroje.rows,
      zarizeni: zar.rows
    });
  } catch (e) {
    console.error('Návštěvnost - přehled selhal:', e.message);
    res.status(500).json({ chyba: 'Návštěvnost se nepodařilo načíst.' });
  }
});

// Admin: stránka z QR kódu u vánočního stromečku za celou dobu měření, po dnech.
// lidé = unikátní za den (kdo QR načte dvakrát za den, počítá se jednou), celkem = součet dnů.
router.get('/stromecek', vyzadovatAdmina, async (req, res) => {
  try {
    const dny = (await pool.query(`
      SELECT to_char(den, 'YYYY-MM-DD') AS den, COUNT(DISTINCT navstevnik)::int AS lide, COUNT(*)::int AS otevreno
      FROM navstevy WHERE stranka = '/stromecek/' AND produkt IS NULL
      GROUP BY den ORDER BY den`)).rows;
    const dnes = dnesPraha();
    res.json({
      od: dny.length ? dny[0].den : null,
      lide: dny.reduce((s, d) => s + d.lide, 0),
      otevreno: dny.reduce((s, d) => s + d.otevreno, 0),
      dnes: dny.find(d => d.den === dnes) || { den: dnes, lide: 0, otevreno: 0 },
      dny
    });
  } catch (e) {
    console.error('Stromeček - přehled selhal:', e.message);
    res.status(500).json({ chyba: 'Přehled stromečku se nepodařilo načíst.' });
  }
});

// --- Cesta k objednávce (admin Reporty -> Cesta k objednávce) ---

const DEN_PRAHA = sloupec => `(${sloupec}::timestamptz AT TIME ZONE 'Europe/Prague')::date BETWEEN $1 AND $2`;
// Velikost jako text bez koncových nul (27.0 -> 27, 27.50 -> 27.5), ať sedí
// velikost z e-shopu se sloupcem objednávky bez ohledu na jeho typ
const VELIKOST = sloupec => `regexp_replace(regexp_replace(trim(${sloupec}::text), '(\\.\\d*?)0+$', '\\1'), '\\.$', '')`;

const NAZVY_PLATEB = { prevod: 'Převodem (QR)', dobirka: 'Dobírka', na_prodejne: 'Na prodejně' };

async function cestaZaObdobi(od, doDne) {
  const p = [od, doDne];
  const [urovne, obj, produkty, velikosti, prodaneVelikosti, chybyDruh, chybyTexty, dopravaPlatba, odchody] = await Promise.all([
    // nejdál dosažený krok každého návštěvníka (za den), čísla = pořadí v cesta.KROKY
    pool.query(`
      WITH n AS (
        SELECT den, navstevnik,
          MAX(CASE WHEN produkt IS NOT NULL OR stranka = '/produkt/' THEN 2
                   WHEN stranka IN ('/eshop.html', '/kategorie/') THEN 1 ELSE 0 END) AS uroven
        FROM navstevy WHERE den BETWEEN $1 AND $2 GROUP BY den, navstevnik
      ), u AS (
        SELECT den, navstevnik,
          MAX(CASE udalost WHEN 'objednavka' THEN 9 WHEN 'odeslano' THEN 8 WHEN 'krok' THEN 4 + krok
                           WHEN 'kosik_otevren' THEN 4 WHEN 'kosik' THEN 3 WHEN 'velikost' THEN 2 ELSE 1 END) AS uroven
        FROM eshop_udalosti WHERE den BETWEEN $1 AND $2 GROUP BY den, navstevnik
      )
      SELECT GREATEST(n.uroven, u.uroven) AS uroven, COUNT(*)::int AS pocet
      FROM n FULL JOIN u USING (den, navstevnik)
      WHERE GREATEST(n.uroven, u.uroven) >= 1
      GROUP BY 1`, p),
    pool.query(`
      SELECT COUNT(*)::int AS pocet, COALESCE(SUM(celkem), 0)::float AS trzba FROM objednavky
      WHERE stav <> 'zrusena' AND ${DEN_PRAHA('vytvoreno')}`, p),
    // výkon bot: lidé, kteří detail otevřeli / přidali do košíku; prodej z objednávek
    pool.query(`
      WITH z AS (
        SELECT produkt, COUNT(DISTINCT (den, navstevnik))::int AS zobrazeni
        FROM navstevy WHERE den BETWEEN $1 AND $2 AND produkt IS NOT NULL GROUP BY produkt
      ), k AS (
        SELECT produkt, COUNT(DISTINCT (den, navstevnik)) FILTER (WHERE udalost = 'kosik')::int AS kosik,
          COUNT(*) FILTER (WHERE udalost = 'kosik')::int AS pridani,
          COUNT(DISTINCT (den, navstevnik)) FILTER (WHERE udalost = 'rezervace')::int AS rezervace
        FROM eshop_udalosti WHERE den BETWEEN $1 AND $2 AND udalost IN ('kosik', 'rezervace') AND produkt IS NOT NULL GROUP BY produkt
      ), pr AS (
        SELECT m.slug AS produkt, SUM(op.pocet)::int AS prodano, COUNT(DISTINCT o.id)::int AS objednavky
        FROM objednavky o
        JOIN objednavky_polozky op ON op.objednavka_id = o.id
        JOIN produkty pd ON pd.id = op.produkt_id
        JOIN modely m ON m.id = pd.model_id
        WHERE o.stav <> 'zrusena' AND ${DEN_PRAHA('o.vytvoreno')}
        GROUP BY m.slug
      )
      SELECT produkt, m.znacka, m.nazev, m.kategorie,
        COALESCE(zobrazeni, 0) AS zobrazeni, COALESCE(kosik, 0) AS kosik, COALESCE(pridani, 0) AS pridani, COALESCE(rezervace, 0) AS rezervace,
        COALESCE(prodano, 0) AS prodano, COALESCE(objednavky, 0) AS objednavky
      FROM z FULL JOIN k USING (produkt) FULL JOIN pr USING (produkt)
      LEFT JOIN modely m ON m.slug = produkt
      ORDER BY zobrazeni DESC NULLS LAST, prodano DESC NULLS LAST
      LIMIT 300`, p),
    // velikosti: výběr v detailu a přidání do košíku, za všechny kategorie i po kategoriích
    pool.query(`
      WITH v AS (
        SELECT m.kategorie, ${VELIKOST('u.velikost')} AS velikost, u.den, u.navstevnik, u.udalost
        FROM eshop_udalosti u LEFT JOIN modely m ON m.slug = u.produkt
        WHERE u.den BETWEEN $1 AND $2 AND u.udalost IN ('velikost', 'kosik') AND u.velikost IS NOT NULL
      )
      SELECT kategorie, velikost, GROUPING(kategorie) AS vse,
        COUNT(DISTINCT (den, navstevnik)) FILTER (WHERE udalost = 'velikost')::int AS vybrali,
        COUNT(DISTINCT (den, navstevnik)) FILTER (WHERE udalost = 'kosik')::int AS kosik
      FROM v GROUP BY GROUPING SETS ((velikost), (kategorie, velikost))`, p),
    pool.query(`
      WITH s AS (
        SELECT m.kategorie, ${VELIKOST('op.velikost')} AS velikost, op.pocet
        FROM objednavky o
        JOIN objednavky_polozky op ON op.objednavka_id = o.id
        LEFT JOIN produkty pd ON pd.id = op.produkt_id
        LEFT JOIN modely m ON m.id = pd.model_id
        WHERE o.stav <> 'zrusena' AND ${DEN_PRAHA('o.vytvoreno')} AND op.velikost IS NOT NULL
      )
      SELECT kategorie, velikost, GROUPING(kategorie) AS vse, SUM(pocet)::int AS prodano
      FROM s GROUP BY GROUPING SETS ((velikost), (kategorie, velikost))`, p),
    pool.query(`
      SELECT chyba_druh, COUNT(*)::int AS pocet, COUNT(DISTINCT (den, navstevnik))::int AS lide
      FROM eshop_udalosti WHERE den BETWEEN $1 AND $2 AND udalost = 'chyba'
      GROUP BY chyba_druh ORDER BY pocet DESC`, p),
    pool.query(`
      SELECT chyba_druh, chyba_text, COUNT(*)::int AS pocet, COUNT(DISTINCT (den, navstevnik))::int AS lide,
        MAX(cas) AS posledni, MIN(krok) AS krok,
        array_remove(array_agg(DISTINCT doprava), NULL) AS dopravy,
        array_remove(array_agg(DISTINCT platba), NULL) AS platby
      FROM eshop_udalosti WHERE den BETWEEN $1 AND $2 AND udalost = 'chyba'
      GROUP BY chyba_druh, chyba_text ORDER BY pocet DESC, posledni DESC LIMIT 40`, p),
    pool.query(`
      SELECT doprava, platba,
        COUNT(DISTINCT (den, navstevnik)) FILTER (WHERE udalost = 'odeslano')::int AS odeslali,
        COUNT(*) FILTER (WHERE udalost = 'objednavka')::int AS dokonceno,
        COUNT(*) FILTER (WHERE udalost = 'chyba')::int AS chyby
      FROM eshop_udalosti
      WHERE den BETWEEN $1 AND $2 AND doprava IS NOT NULL AND udalost IN ('odeslano', 'objednavka', 'chyba')
      GROUP BY doprava, platba ORDER BY odeslali DESC, dokonceno DESC`, p),
    // kdo přidal do košíku a nedokončil: nejdál dosažený krok, naposledy zvolená
    // doprava a platba, poslední známá hodnota košíku a druhy chyb (za den)
    pool.query(`
      WITH u AS (
        SELECT den, navstevnik,
          MAX(CASE udalost WHEN 'objednavka' THEN 9 WHEN 'odeslano' THEN 8 WHEN 'krok' THEN 4 + krok
                           WHEN 'kosik_otevren' THEN 4 WHEN 'kosik' THEN 3 WHEN 'velikost' THEN 2 ELSE 1 END) AS uroven,
          (array_agg(doprava ORDER BY cas DESC) FILTER (WHERE doprava IS NOT NULL))[1] AS doprava,
          (array_agg(platba ORDER BY cas DESC) FILTER (WHERE platba IS NOT NULL))[1] AS platba,
          COALESCE(
            (array_agg(hodnota ORDER BY cas DESC) FILTER (WHERE hodnota IS NOT NULL AND udalost IN ('kosik_otevren', 'krok', 'doprava', 'odeslano')))[1],
            SUM(hodnota) FILTER (WHERE udalost = 'kosik')
          )::int AS hodnota,
          array_remove(array_agg(DISTINCT chyba_druh), NULL) AS chyby
        FROM eshop_udalosti WHERE den BETWEEN $1 AND $2 GROUP BY den, navstevnik
      )
      SELECT uroven, doprava, platba, hodnota, chyby FROM u WHERE uroven BETWEEN 3 AND 8`, p)
  ]);

  const velMapa = new Map();
  const radekVel = r => {
    const kategorie = r.vse ? '*' : (r.kategorie || '');
    const klic = kategorie + '\u0000' + r.velikost;
    if (!velMapa.has(klic)) velMapa.set(klic, { kategorie, velikost: r.velikost, vybrali: 0, kosik: 0, prodano: 0 });
    return velMapa.get(klic);
  };
  for (const r of velikosti.rows) Object.assign(radekVel(r), { vybrali: r.vybrali, kosik: r.kosik });
  for (const r of prodaneVelikosti.rows) radekVel(r).prodano = r.prodano;

  return {
    pocty: cesta.poctyZUrovni(urovne.rows),
    objednavky: obj.rows[0],
    produkty: produkty.rows,
    velikosti: [...velMapa.values()].filter(r => r.velikost),
    chyby_druhy: chybyDruh.rows,
    chyby: chybyTexty.rows,
    doprava_platba: dopravaPlatba.rows,
    odchody: odchody.rows
  };
}

// Admin: cesta k objednávce za období + stejné ukazatele za předchozí stejně dlouhé období
router.get('/cesta', vyzadovatAdmina, async (req, res) => {
  const obdobi = overitObdobi(req.query.od, req.query.do);
  if (obdobi.chyba) return res.status(400).json({ chyba: obdobi.chyba });
  const pred = cesta.predchoziObdobi(obdobi.od, obdobi.do);
  try {
    const { METODY, nacistNastaveniDopravy } = require('../lib/doprava');
    const [a, b, kategorie, nastaveniDopravy] = await Promise.all([
      cestaZaObdobi(obdobi.od, obdobi.do),
      cestaZaObdobi(pred.od, pred.do),
      pool.query('SELECT slug, nazev, poradi FROM kategorie ORDER BY poradi, nazev').catch(() => ({ rows: [] })),
      nacistNastaveniDopravy(pool)
    ]);
    // Odchody s košíkem: doprava podle dnešního nastavení (ceny a doprava zdarma)
    const kody = Object.keys(METODY);
    const udajeDopravy = {
      zdarmaOd: nastaveniDopravy.zdarmaOd,
      ceny: Object.fromEntries(kody.map(k => [k, METODY[k].vzdyZdarma ? 0 : ((nastaveniDopravy.metody[k] || {}).cena ?? null)])),
      nazvy: Object.fromEntries(kody.map(k => [k, METODY[k].nazev])),
      vzdyZdarma: kody.filter(k => METODY[k].vzdyZdarma)
    };
    const predProdukty = new Map(b.produkty.map(r => [r.produkt, r]));
    const predVelikosti = new Map(b.velikosti.map(r => [r.kategorie + '\u0000' + r.velikost, r]));
    const predChyby = new Map(b.chyby_druhy.map(r => [r.chyba_druh, r]));
    res.json({
      od: obdobi.od,
      do: obdobi.do,
      predchozi: pred,
      trychtyr: cesta.sestavitTrychtyr(a.pocty, b.pocty),
      trychtyr_predchozi: cesta.sestavitTrychtyr(b.pocty),
      odchody: cesta.sestavitOdchody(a.odchody, udajeDopravy, a.pocty),
      odchody_predchozi: b.odchody.length,
      objednavky: a.objednavky,
      objednavky_predchozi: b.objednavky,
      produkty: cesta.sestavitProdukty(a.produkty).map(r => {
        const x = predProdukty.get(r.produkt) || {};
        return { ...r, zobrazeni_pred: x.zobrazeni || 0, kosik_pred: x.kosik || 0, prodano_pred: x.prodano || 0 };
      }),
      velikosti: a.velikosti.map(r => {
        const x = predVelikosti.get(r.kategorie + '\u0000' + r.velikost) || {};
        return { ...r, vybrali_pred: x.vybrali || 0, kosik_pred: x.kosik || 0, prodano_pred: x.prodano || 0 };
      }),
      kategorie: kategorie.rows,
      chyby_druhy: a.chyby_druhy.map(r => ({
        ...r, nazev: cesta.DRUHY_CHYB[r.chyba_druh] || r.chyba_druh,
        pocet_pred: (predChyby.get(r.chyba_druh) || {}).pocet || 0
      })),
      chyby_celkem_pred: b.chyby_druhy.reduce((s, r) => s + r.pocet, 0),
      chyby: a.chyby.map(r => ({ ...r, nazev: cesta.DRUHY_CHYB[r.chyba_druh] || r.chyba_druh })),
      doprava_platba: a.doprava_platba.map(r => ({
        ...r,
        doprava_nazev: (METODY[r.doprava] && METODY[r.doprava].nazev) || r.doprava,
        platba_nazev: NAZVY_PLATEB[r.platba] || r.platba || '—'
      }))
    });
  } catch (e) {
    console.error('Cesta k objednávce - přehled selhal:', e.message);
    res.status(500).json({ chyba: 'Přehled se nepodařilo načíst.' });
  }
});

// Admin: kontrola, že objednávkový proces může fungovat (nastavení dopravy,
// nabídka zboží s cenou, e-maily) a jestli se v posledních 24 h neobjevily chyby.
router.get('/kontrola', vyzadovatAdmina, async (req, res) => {
  const doprava = require('../lib/doprava');
  const zasilkovna = require('../lib/zasilkovna');
  const kontroly = [];
  const pridat = (stav, nazev, text) => kontroly.push({ stav, nazev, text });
  try {
    const nastaveni = await doprava.nacistNastaveniDopravy(pool);
    const nabizene = doprava.verejneNastaveni(nastaveni).metody;
    if (!nabizene.length) pridat('chyba', 'Doprava', 'Zákazníkům se nenabízí žádný způsob dopravy – objednávku nejde dokončit.');
    else pridat('ok', 'Doprava', 'Nabízí se: ' + nabizene.map(m => `${m.nazev} (${m.cena} Kč)`).join(', ') + '.');
    for (const kod of doprava.PORADI) {
      const m = nastaveni.metody[kod];
      if (m.aktivni && !doprava.jeDostupna(nastaveni, kod)) {
        pridat('varovani', 'Doprava', `${doprava.METODY[kod].nazev} je v nastavení zapnutá, ale zákazníkům se nenabízí (chybí cena nebo přístup k API dopravce).`);
      }
    }
    if (nastaveni.metody.zasilkovna.aktivni && !zasilkovna.apiKlic()) {
      pridat('varovani', 'Doprava', 'Zásilkovna je zapnutá bez klíče pro mapu výdejních míst – zákazník si místo nevybere.');
    }
    pridat(nastaveni.priplatky.dobirka === null ? 'info' : 'ok', 'Platba',
      nastaveni.priplatky.dobirka === null ? 'Dobírka se nenabízí (není vyplněný příplatek). Převodem a na prodejně jde platit.'
        : `Převodem (QR), dobírka (+${nastaveni.priplatky.dobirka} Kč), u osobního odběru na prodejně.`);

    const [nabidka, bezCeny] = await Promise.all([
      pool.query(`
        SELECT COUNT(DISTINCT p.id)::int AS produkty, COUNT(DISTINCT p.model_id)::int AS modely
        FROM sklad s JOIN produkty p ON p.id = s.produkt_id
        WHERE p.na_eshopu AND (s.pocet_kusu > 0 OR s.dostupnost = 'dodavatel')`),
      pool.query(`
        SELECT DISTINCT p.znacka, p.nazev
        FROM sklad s JOIN produkty p ON p.id = s.produkt_id
        WHERE p.na_eshopu AND (s.pocet_kusu > 0 OR s.dostupnost = 'dodavatel') AND (p.cena IS NULL OR p.cena <= 0)
        LIMIT 10`)
    ]);
    const n = nabidka.rows[0];
    if (!n.produkty) pridat('chyba', 'Nabídka zboží', 'V e-shopu není nic skladem – zákazník nemá co objednat.');
    else pridat('ok', 'Nabídka zboží', `Skladem ${n.modely} modelů (${n.produkty} položek ve skladu).`);
    if (bezCeny.rows.length) {
      pridat('chyba', 'Nabídka zboží', 'Zboží skladem bez ceny (objednávka by byla za 0 Kč): '
        + bezCeny.rows.map(r => `${r.znacka || ''} ${r.nazev}`.trim()).join(', ') + '.');
    }

    if (process.env.RESEND_API_KEY) pridat('ok', 'E-maily', 'Potvrzení objednávek se odesílají (Resend nastavený).');
    else pridat('chyba', 'E-maily', 'Na serveru chybí RESEND_API_KEY – zákazníci nedostanou potvrzení objednávky.');

    const [posledni, chyby24] = await Promise.all([
      pool.query('SELECT MAX(vytvoreno) AS cas FROM objednavky'),
      pool.query(`
        SELECT chyba_druh, COUNT(*)::int AS pocet FROM eshop_udalosti
        WHERE udalost = 'chyba' AND cas > NOW() - INTERVAL '24 hours'
          AND chyba_druh IN ('server', 'sit', 'js', 'doprava', 'katalog')
        GROUP BY chyba_druh ORDER BY pocet DESC`)
    ]);
    if (chyby24.rows.length) {
      pridat('varovani', 'Chyby za 24 hodin', chyby24.rows.map(r => `${cesta.DRUHY_CHYB[r.chyba_druh]}: ${r.pocet}×`).join(' · ')
        + ' – podrobnosti níže v tabulce chyb.');
    } else {
      pridat('ok', 'Chyby za 24 hodin', 'Žádné technické chyby (server, spojení, skript, načtení dopravy či nabídky).');
    }
    if (posledni.rows[0].cas) {
      pridat('info', 'Poslední objednávka', new Date(posledni.rows[0].cas).toLocaleString('cs-CZ', { timeZone: 'Europe/Prague' }));
    }
    res.json({ kontroly });
  } catch (e) {
    console.error('Kontrola objednávek selhala:', e.message);
    pridat('chyba', 'Kontrola', 'Kontrolu se nepodařilo dokončit: ' + e.message);
    res.json({ kontroly });
  }
});

module.exports = router;
module.exports.sledovatOdeslaniObjednavky = sledovatOdeslaniObjednavky;
