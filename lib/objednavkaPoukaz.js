// Čerpání dárkového poukazu / plastové karty při úhradě osobního odběru u pultu.
//
// Objednávka zůstává jediným dokladem prodeje: žádný nový záznam prodeje v pokladně (druhá tržba,
// druhý doklad). Čerpání se zapíše k objednávce stejně jako v pokladně – zůstatek poukazu,
// `poukazy_pouziti` (objednavka_id), kredit po vkladech (`kredit.cerpat`, kontaktní) – a započte
// se do uhrazeného (`evidence.prijatoNaObjednavku`). `objednavky.celkem` ani sklad se nemění.
// Poukaz už uplatněný při objednání na webu je v `celkem` odečtený, tady se nepočítá znovu.
// Volat v transakci, objednávka je zamčená (FOR UPDATE) před poukazem – pořadí zámků jako při zrušení.
'use strict';
const { poukazPoPlatnosti } = require('./poukazPlatnost');
const { najitPoukaz } = require('./poukazKarty');
const evidence = require('./evidencePlateb');
const kredit = require('./kreditVklady');

const kc = n => Math.round(Number(n) * 100) / 100;

// → { castka, poukaz (stav před čerpáním), pohyb }
// zbyva = kolik na objednávce zbývá uhradit; castka (nepovinná) = kolik z poukazu, jinak co nejvíc
async function cerpatUPultu(client, { objednavka, kod, castka, klic, zbyva }) {
  const osobne = objednavka.doprava === 'osobni_odber' && objednavka.platba === 'na_prodejne';
  if (!osobne) throw new evidence.ChybaEvidence(400, 'Poukaz jde u pultu uplatnit jen na objednávku s osobním odběrem na prodejně.');
  if (!(zbyva > 0)) throw new evidence.ChybaEvidence(409, 'Objednávka už je zaplacená.');
  if (!String(kod || '').trim()) throw new evidence.ChybaEvidence(400, 'Zadejte kód nebo EAN poukazu či karty.');
  const nalez = await najitPoukaz(client, kod, { zamknout: true });
  if (nalez.chyba) throw new evidence.ChybaEvidence(nalez.status || 400, nalez.chyba);
  const poukaz = { ...nalez.poukaz }; // kopie před odečtem zůstatku
  const zustatek = kc(poukaz.zustatek);
  if (poukaz.stav !== 'aktivni' || !(zustatek > 0)) throw new evidence.ChybaEvidence(400, 'Poukaz už není aktivní.');
  if (poukazPoPlatnosti(poukaz.platnost_do)) throw new evidence.ChybaEvidence(400, 'Platnost poukazu vypršela.');
  const nejvic = kc(Math.min(zustatek, zbyva));
  let cerpat = nejvic;
  if (castka != null) {
    cerpat = kc(castka);
    if (!(cerpat > 0)) throw new evidence.ChybaEvidence(400, 'Neplatná částka z poukazu.');
    if (cerpat > zustatek) throw new evidence.ChybaEvidence(400, `Na poukazu je jen ${zustatek} Kč.`);
    if (cerpat > zbyva) throw new evidence.ChybaEvidence(400, `Částka je vyšší, než zbývá uhradit (${zbyva} Kč).`);
  }
  const novy = kc(zustatek - cerpat);
  await client.query('UPDATE darkove_poukazy SET zustatek = $1, stav = $2 WHERE id = $3', [novy, novy <= 0 ? 'pouzity' : 'aktivni', poukaz.id]);
  await client.query('INSERT INTO poukazy_pouziti (poukaz_id, castka, objednavka_id) VALUES ($1,$2,$3)', [poukaz.id, cerpat, objednavka.id]);
  const pohyb = await kredit.cerpat(client, { poukaz, castka: cerpat, klic: `objednavka:${objednavka.id}:cerpani-pult:${klic}`,
    zdroj_typ: 'objednavka', zdroj_id: objednavka.id, kontaktni: true });
  return { castka: cerpat, poukaz, pohyb };
}

// Zrušení objednávky: čerpání u pultu se vrátí na poukaz přesně jednou (storno pohybu = stejné části
// vkladů, záporný řádek použití). Už stornované čerpání se přeskočí.
async function vratitCerpaniUPultu(client, objednavkaId, klicPrefix) {
  const pohyby = (await client.query(`SELECT k.* FROM kredit_pohyby k WHERE k.zdroj_typ = 'objednavka' AND k.zdroj_id = $1
      AND k.typ = 'cerpani' AND k.kontaktni IS TRUE AND NOT EXISTS (SELECT 1 FROM kredit_pohyby s WHERE s.opravuje_id = k.id) ORDER BY k.id`, [objednavkaId])).rows;
  let vraceno = 0;
  for (const p of pohyby) {
    await client.query('SELECT 1 FROM darkove_poukazy WHERE id = $1 FOR UPDATE', [p.poukaz_id]);
    await client.query("UPDATE darkove_poukazy SET zustatek = zustatek + $1, stav = CASE WHEN stav = 'pouzity' THEN 'aktivni' ELSE stav END WHERE id = $2", [p.castka, p.poukaz_id]);
    await client.query('INSERT INTO poukazy_pouziti (poukaz_id, castka, objednavka_id) VALUES ($1,$2,$3)', [p.poukaz_id, -Number(p.castka), objednavkaId]);
    await kredit.stornovat(client, p, { klic: `${klicPrefix}:pult-storno:${p.id}`, zdroj_typ: 'objednavka', zdroj_id: objednavkaId, poznamka: 'Zrušení objednávky' });
    vraceno = kc(vraceno + Number(p.castka));
  }
  return vraceno;
}

module.exports = { cerpatUPultu, vratitCerpaniUPultu };
