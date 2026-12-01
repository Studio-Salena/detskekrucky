// Reporty pro administraci. Odprodej = co se prodalo podle kategorií
// a velikostí a průměrný nákup (výpočet v lib/reportOdprodeje.js).
const express = require('express');
const router = express.Router();
const pool = require('../db/pool');
const vyzadovatAdmina = require('../middleware/adminAuth');
const { overitObdobi } = require('../lib/navstevnost');
const { sestavitReport } = require('../lib/reportOdprodeje');

router.use(vyzadovatAdmina);

const DEN_PRAHA = sloupec => `(${sloupec}::timestamptz AT TIME ZONE 'Europe/Prague')::date BETWEEN $1 AND $2`;

// GET /api/reporty/odprodej?od=YYYY-MM-DD&do=YYYY-MM-DD (dny v českém čase, včetně)
router.get('/odprodej', async (req, res) => {
  const obdobi = overitObdobi(req.query.od, req.query.do);
  if (obdobi.chyba) return res.status(400).json({ chyba: obdobi.chyba });
  const p = [obdobi.od, obdobi.do];
  try {
    const [eshop, prodejna, vratky, kategorie] = await Promise.all([
      pool.query(`
        SELECT o.id AS objednavka_id, o.promo_sleva, op.produkt_id, pr.kategorie, op.velikost, op.pocet, op.cena
        FROM objednavky o
        JOIN objednavky_polozky op ON op.objednavka_id = o.id
        LEFT JOIN produkty pr ON pr.id = op.produkt_id
        WHERE o.stav <> 'zrusena' AND ${DEN_PRAHA('o.vytvoreno')}`, p),
      pool.query(`SELECT id, polozky, sleva FROM prodejna_prodeje WHERE ${DEN_PRAHA('datum')}`, p),
      pool.query(`SELECT id, polozky FROM vratky WHERE ${DEN_PRAHA('vytvoreno')}`, p),
      pool.query('SELECT slug, nazev, poradi FROM kategorie')
    ]);
    // kategorie produktů z účtenek a vratek (položky jsou v JSONB)
    const ids = new Set();
    for (const r of [...prodejna.rows, ...vratky.rows]) {
      for (const pol of Array.isArray(r.polozky) ? r.polozky : []) {
        const id = Number(pol && pol.produkt_id);
        if (Number.isInteger(id) && id > 0) ids.add(id);
      }
    }
    const produkty = ids.size
      ? (await pool.query('SELECT id, kategorie FROM produkty WHERE id = ANY($1::int[])', [[...ids]])).rows
      : [];
    res.json({
      od: obdobi.od,
      do: obdobi.do,
      ...sestavitReport({ eshop: eshop.rows, prodejna: prodejna.rows, vratky: vratky.rows, produkty, kategorie: kategorie.rows })
    });
  } catch (e) {
    console.error('Report odprodeje selhal:', e.message);
    res.status(500).json({ chyba: 'Report se nepodařilo načíst.' });
  }
});

module.exports = router;
