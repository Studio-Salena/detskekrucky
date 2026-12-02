// Rezervace k vyzkoušení s podrženým kusem (detail boty v e-shopu -> termín na prodejně).
// Rezervace termínu (index.js, tabulky rezervace + rezervace_sloty) může nést konkrétní botu
// a velikost: jeden kus se při rezervaci odečte ze skladu (pohyb 'rezervace'), takže ho
// mezitím nekoupí nikdo v e-shopu ani v pokladně. Vrátí se do skladu přesně jednou
// (pohyb 'rezervace_vraceni'), když:
//  - zákaznice nebo majitelka rezervaci zruší,
//  - majitelka v adminu klikne „Uvolnit kus“ (zákaznice přišla - kus se pak prodá
//    v pokladně běžně, nebo nepřišla),
//  - skončí den termínu (uvolnitPropadle, kontroluje se pravidelně).
// Držet jde jen zboží skladem (ne „u dodavatele“) a jen to, co je v nabídce e-shopu.

class ChybaRezervace extends Error {
  constructor(status, zprava) {
    super(zprava);
    this.status = status;
  }
}

async function migrovat(db) {
  await db.query(`
    ALTER TABLE rezervace ADD COLUMN IF NOT EXISTS produkt_id INTEGER;
    ALTER TABLE rezervace ADD COLUMN IF NOT EXISTS velikost TEXT;
    ALTER TABLE rezervace ADD COLUMN IF NOT EXISTS bota TEXT;
    ALTER TABLE rezervace ADD COLUMN IF NOT EXISTS kus_drzen BOOLEAN NOT NULL DEFAULT false;
    ALTER TABLE rezervace ADD COLUMN IF NOT EXISTS kus_uvolnen_at TIMESTAMPTZ;
    ALTER TABLE rezervace ADD COLUMN IF NOT EXISTS kus_uvolneni TEXT;
    CREATE INDEX IF NOT EXISTS rezervace_drzeny_kus_idx ON rezervace (produkt_id, velikost) WHERE kus_drzen;
  `);
}

// Bota z požadavku: null = rezervace bez boty, { chyba } = neplatné údaje
function botaZPozadavku(body) {
  const b = body || {};
  if (b.produkt_id === undefined && b.velikost === undefined) return null;
  const id = Number(b.produkt_id);
  const vel = typeof b.velikost === 'number' ? String(b.velikost) : typeof b.velikost === 'string' ? b.velikost.trim() : '';
  if (!Number.isInteger(id) || id <= 0 || !/^\d{1,2}([.,]\d)?$/.test(vel)) return { chyba: 'Neplatná bota nebo velikost.' };
  return { produkt_id: id, velikost: vel.replace(',', '.') };
}

const popisBoty = (r, velikost) => `${[r.znacka, r.nazev].filter(Boolean).join(' ').trim() || 'Bota'}, vel. ${velikost}`;

// Text na začátek poznámky rezervace - ukáže ho e-mail zákaznici i majitelce a admin
function poznamkaSBotou(popis, poznamka) {
  const radek = `👟 K vyzkoušení: ${popis} – kus vám podržíme do konce dne termínu.`;
  const p = typeof poznamka === 'string' ? poznamka.trim() : '';
  return p ? `${radek}\n${p}` : radek;
}

// V transakci rezervace (po zámku termínu): zamkne řádek skladu, ověří a odečte jeden kus.
// Vrací popis boty; když kus není, vyhodí ChybaRezervace (nic se neuloží).
async function podrzetKus(client, bota) {
  const r = (await client.query(
    `SELECT s.pocet_kusu, s.dostupnost, p.nazev, p.znacka, p.na_eshopu
     FROM sklad s JOIN produkty p ON p.id = s.produkt_id
     WHERE s.produkt_id = $1 AND s.velikost = $2 FOR UPDATE OF s`,
    [bota.produkt_id, bota.velikost]
  )).rows[0];
  if (!r || !r.na_eshopu) throw new ChybaRezervace(409, 'Tato bota už není v nabídce. Obnovte prosím stránku.');
  if (r.dostupnost === 'dodavatel') throw new ChybaRezervace(409, 'Tuto velikost máme jen u dodavatele – na prodejně ji teď vyzkoušet nejde.');
  if (!(Number(r.pocet_kusu) >= 1)) throw new ChybaRezervace(409, `Velikost ${bota.velikost} se mezitím vyprodala. Vyberte prosím jinou, nebo si rezervujte termín bez konkrétní boty.`);
  await client.query('UPDATE sklad SET pocet_kusu = pocet_kusu - 1 WHERE produkt_id = $1 AND velikost = $2', [bota.produkt_id, bota.velikost]);
  return popisBoty(r, bota.velikost);
}

// Po založení rezervace (stejná transakce): zápis do skladu a vazba na rezervaci
async function zapsatPodrzeni(client, rezervace, bota, popis) {
  await client.query(
    'UPDATE rezervace SET produkt_id = $2, velikost = $3, bota = $4, kus_drzen = true WHERE id = $1',
    [rezervace.id, bota.produkt_id, bota.velikost, popis]
  );
  await client.query(
    `INSERT INTO pohyby_skladu (produkt_id, velikost, typ, pocet, poznamka) VALUES ($1, $2, 'rezervace', 1, $3)`,
    [bota.produkt_id, bota.velikost, `Rezervace k vyzkoušení #${rezervace.id}`]
  );
}

const DUVODY = {
  zrusena: 'rezervace zrušena',
  rucne: 'uvolněno v adminu',
  propadla: 'skončil den termínu'
};

// Vrátí podržený kus do skladu - nejvýš jednou (podmíněný UPDATE). true = vráceno teď.
async function uvolnitKus(client, rezervaceId, duvod) {
  const r = (await client.query(
    `UPDATE rezervace SET kus_drzen = false, kus_uvolnen_at = NOW(), kus_uvolneni = $2
     WHERE id = $1 AND kus_drzen RETURNING produkt_id, velikost`,
    [rezervaceId, DUVODY[duvod] || duvod]
  )).rows[0];
  if (!r) return false;
  await client.query('UPDATE sklad SET pocet_kusu = pocet_kusu + 1 WHERE produkt_id = $1 AND velikost = $2', [r.produkt_id, r.velikost]);
  await client.query(
    `INSERT INTO pohyby_skladu (produkt_id, velikost, typ, pocet, poznamka) VALUES ($1, $2, 'rezervace_vraceni', 1, $3)`,
    [r.produkt_id, r.velikost, `Rezervace #${rezervaceId}: ${DUVODY[duvod] || duvod}`]
  );
  return true;
}

// Kusy rezervací, jejichž den termínu už skončil (český čas). Každá ve vlastní transakci.
async function uvolnitPropadle(pool) {
  const ids = (await pool.query(
    `SELECT r.id FROM rezervace r JOIN rezervace_sloty s ON s.id = r.slot_id
     WHERE r.kus_drzen AND s.datum < (NOW() AT TIME ZONE 'Europe/Prague')::date`
  )).rows.map(r => r.id);
  let pocet = 0;
  for (const id of ids) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (await uvolnitKus(client, id, 'propadla')) pocet++;
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`Rezervace #${id}: kus se nepodařilo uvolnit:`, e.message);
    } finally {
      client.release();
    }
  }
  return pocet;
}

// Pro hlášku pokladny: kdo má kus této velikosti podržený (nebo [])
async function drzeneKusy(db, produktId, velikost) {
  return (await db.query(
    `SELECT r.id, r.jmeno, to_char(s.datum, 'FMDD. FMMM.') AS den
     FROM rezervace r JOIN rezervace_sloty s ON s.id = r.slot_id
     WHERE r.kus_drzen AND r.produkt_id = $1 AND r.velikost = $2::text ORDER BY s.datum`,
    [produktId, String(velikost)]
  )).rows;
}

module.exports = {
  ChybaRezervace, migrovat, botaZPozadavku, popisBoty, poznamkaSBotou, podrzetKus, zapsatPodrzeni,
  uvolnitKus, uvolnitPropadle, drzeneKusy
};
