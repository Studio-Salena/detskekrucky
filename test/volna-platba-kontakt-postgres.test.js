// Ochrana proti nesprávnému zadání kontaktní platby mimo prodejnu (docs/eet-rozhodnuti.md
// bod 5: "Je potřeba ověřit, že admin mimo prodejnu kontaktní platby nezapisuje"). U volné
// platby (POST /api/evidence-plateb/volna) admin u karty/QR/převodu MUSÍ explicitně zvolit
// okolnosti (admin.html: <select id="vpKontakt"> bez výchozí volby, CHYBA_KONTAKT blokuje
// odeslání bez výběru) - tenhle test ověřuje, že server tu volbu skutečně respektuje: výslovné
// "na dálku" u karty/QR zabrání vzniku události EET (peníze se nevydávaly u pultu), výslovné
// "osobní kontakt" naopak evidenci založí i u platby, která by jinak (bez výslovné volby)
// defaultně vyšla stejně - a u hotovosti nejde "na dálku" zvolit vůbec (vynucené pravidlo).
//
// Spouští se jen s TEST_PG_URL (dočasná testová databáze, NIKDY produkce). EET prostředí
// "test" (testovací certifikát, žádná síť) - produkce zůstává vypnutá.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { nacistRouterSMocky, najitHandler, vytvoritRes } = require('../test-helpers/_pomocnik');
const { vsePripraveno } = require('../lib/startServeru');
const { konfigTest } = require('../test-helpers/eetFs');

const URL_DB = process.env.TEST_PG_URL;
const preskocit = URL_DB ? false : 'TEST_PG_URL není nastavená - test proti PostgreSQL se přeskakuje';

test('PostgreSQL: výslovná volba okolností volné platby rozhoduje o vzniku události EET (ochrana mimo prodejnu)', { skip: preskocit }, async () => {
  const { Client, Pool } = require('pg');
  const admin = new Client({ connectionString: URL_DB });
  await admin.connect();
  const schema = 'volnakontakt_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new Pool({ connectionString: URL_DB, options: `-c search_path=${schema}`, max: 10 });
  const puvodniLog = console.log; console.log = () => {};
  const udalosti = require('../lib/eetUdalosti');
  udalosti.nastavitKonfiguraci(konfigTest());
  try {
    const mocky = { '../db/pool': pool };
    const evRouter = nacistRouterSMocky('../routes/evidencePlateb.js', mocky);
    assert.equal(await vsePripraveno(20000), true);

    const zavolat = async (metoda, cesta, body) => {
      const res = vytvoritRes();
      await najitHandler(evRouter, metoda, cesta)({ params: {}, query: {}, ip: '10.3.3.3', body }, res);
      return res;
    };
    const udalostiPlatby = async platbaId => (await pool.query(
      `SELECT stav, celk_trzba FROM eet_udalosti u JOIN eet_udalosti_radky r ON r.udalost_id = u.id WHERE r.platba_id = $1`,
      [platbaId])).rows;

    // 1) hotovost "na dálku" je vynucené pravidlo - u pultu se eviduje vždy, přepsat nejde
    let res = await zavolat('post', '/volna', { klic: 'kont-hot-dalka', zpusob: 'hotovost', castka: 200, kontakt: 'dalka' });
    assert.equal(res.statusCode, 400, JSON.stringify(res.body));
    assert.match(res.body.chyba, /hotovost|eviduje vždy/i);

    // 2) karta BEZ výslovné volby = odvozeno (kontaktní); event vznikne - toto je výchozí chování,
    //    admin.html ho ale nikdy nepošle samo (vpKontakt vyžaduje explicitní výběr, jinak CHYBA_KONTAKT)
    res = await zavolat('post', '/volna', { klic: 'kont-karta-odvozeno', zpusob: 'karta', castka: 500, ucel: 'zbozi' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await udalostiPlatby(res.body.id), [{ stav: 'ceka', celk_trzba: '500.00' }],
      'bez výslovné volby se karta odvodí jako kontaktní (bezpečný výchozí stav)');

    // 3) karta s výslovným "na dálku" - platba NEPROBĚHLA u pultu, žádná událost EET nesmí vzniknout
    res = await zavolat('post', '/volna', { klic: 'kont-karta-dalka', zpusob: 'karta', castka: 777, kontakt: 'dalka' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await udalostiPlatby(res.body.id), [], 'výslovná volba "na dálku" u karty zabrání falešné evidenci tržby u pultu');
    assert.deepEqual(res.body.eet, [], 'odpověď nenese žádnou událost EET - nic se neevidovalo');

    // 4) QR s výslovným "osobní kontakt" - volba se respektuje i když by bez ní vyšlo stejně
    res = await zavolat('post', '/volna', { klic: 'kont-qr-osobni', zpusob: 'qr', castka: 300, kontakt: 'osobni', ucel: 'zbozi' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await udalostiPlatby(res.body.id), [{ stav: 'ceka', celk_trzba: '300.00' }]);

    // 5) převod s výslovným "osobní kontakt" - i převod jde takto označit jako skutečně přijatý u pultu
    res = await zavolat('post', '/volna', { klic: 'kont-prevod-osobni', zpusob: 'prevod', castka: 150, kontakt: 'osobni', ucel: 'zbozi' });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await udalostiPlatby(res.body.id), [{ stav: 'ceka', celk_trzba: '150.00' }]);

    // 6) převod BEZ volby = odvozeno jako NA DÁLKU (bezpečný výchozí stav pro převod) - žádná událost
    res = await zavolat('post', '/volna', { klic: 'kont-prevod-odvozeno', zpusob: 'prevod', castka: 999 });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(await udalostiPlatby(res.body.id), []);
  } finally {
    console.log = puvodniLog;
    udalosti.nastavitKonfiguraci(null);
    await admin.query(`DROP SCHEMA ${schema} CASCADE`).catch(() => {});
    await admin.end();
    await pool.end();
  }
});
