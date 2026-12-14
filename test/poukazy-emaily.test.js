// Žádost o poukaz musí upozornit majitelku a vydaný poukaz musí (pokud máme
// e-mail) dojít zákazníkovi s kódem - dřív se v obou případech neposílalo nic.
const test = require('node:test');
const assert = require('node:assert/strict');

const { obsluhaEvidence } = require('../test-helpers/evidenceMock');
const evidenceDb = {};
async function mockQuery(sql, params = []) {
  const s = sql.replace(/\s+/g, ' ').trim();
  const ev = obsluhaEvidence(evidenceDb, s, params);
  if (ev) return ev;
  if (s.startsWith('CREATE TABLE') || s.startsWith('ALTER TABLE') || s === 'BEGIN' || s === 'COMMIT' || s === 'ROLLBACK') return {};
  if (s.startsWith('INSERT INTO poukazy_zadosti')) {
    // Nový tvar: (hodnota, jmeno, email, telefon, pro_koho, venovano_od, vzkaz, vzhled='klasicky', poukaz_id)
    return { rows: [{ id: 1, hodnota: params[0], kupujici_jmeno: params[1], kupujici_email: params[2], kupujici_telefon: params[3], pro_koho: params[4], venovano_od: params[5], vzkaz: params[6], vzhled: 'klasicky', poukaz_id: params[7] }] };
  }
  if (s.startsWith('SELECT id FROM darkove_poukazy WHERE kod')) {
    return { rows: [] }; // kód/EAN vždy "volný" - test netestuje kolize
  }
  if (s.startsWith('INSERT INTO darkove_poukazy')) {
    // /zadost: neaktivní poukaz z e-shopu (čeká na platbu)
    if (s.includes("'ceka_na_platbu','eshop'")) {
      const [kod, ean, hodnota, platnostDo, kupujiciJmeno, kupujiciEmail, poznamka, venovanoOd] = params;
      return { rows: [{ id: 1, kod, ean, hodnota, zustatek: hodnota, platnost_do: platnostDo, stav: 'ceka_na_platbu', zakoupeno_kde: 'eshop', admin_verze: 2, kupujici_jmeno: kupujiciJmeno, kupujici_email: kupujiciEmail, poznamka, venovano_od: venovanoOd, vzhled: 'klasicky', druh: 'prodej', platba_stav: 'ceka' }] };
    }
    // POST / (prodej na prodejně apod.)
    const [kod, ean, hodnota, platnostDo, zakoupenoKde, kupujiciJmeno, kupujiciEmail, , vzhled] = params;
    return { rows: [{ id: 1, kod, ean, hodnota, zustatek: hodnota, platnost_do: platnostDo, stav: 'aktivni', zakoupeno_kde: zakoupenoKde, kupujici_jmeno: kupujiciJmeno, kupujici_email: kupujiciEmail, vzhled }] };
  }
  throw new Error('Mock nezná dotaz: ' + s);
}

function vytvoritMockPool() {
  return {
    query: mockQuery,
    async connect() {
      return { query: mockQuery, release() {} };
    }
  };
}

function nacistPoukazySMocky(zachyceneEmaily) {
  const routePath = require.resolve('../routes/poukazy.js');
  const poolPath = require.resolve('../db/pool');
  const emailyPath = require.resolve('../routes/emaily');
  delete require.cache[routePath];
  delete require.cache[poolPath];
  delete require.cache[emailyPath];
  require.cache[poolPath] = { id: poolPath, filename: poolPath, loaded: true, exports: vytvoritMockPool() };
  require.cache[emailyPath] = {
    id: emailyPath, filename: emailyPath, loaded: true,
    exports: {
      odeslat_upozorneni_zadost_poukaz: async (zadost) => { zachyceneEmaily.push({ typ: 'upozorneni_zadost', zadost }); },
      odeslat_poukaz_zakaznikovi: async (poukaz) => { zachyceneEmaily.push({ typ: 'poukaz_zakaznikovi', poukaz }); },
      odeslat_platebni_pokyny_poukaz: async (poukaz) => { zachyceneEmaily.push({ typ: 'platebni_pokyny', poukaz }); }
    }
  };
  const router = require(routePath);
  delete require.cache[poolPath];
  delete require.cache[routePath];
  delete require.cache[emailyPath];
  return router;
}

function najitHandler(router, method, urlPath) {
  const layer = router.stack.find(l => l.route && l.route.path === urlPath && l.route.methods[method]);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function vytvoritRes() {
  const res = { statusCode: 200, body: null };
  res.status = function (kod) { res.statusCode = kod; return res; };
  res.json = function (telo) { res.body = telo; return res; };
  return res;
}

let dalsiIp = 400;
function novaIp() { return `10.0.3.${dalsiIp++}`; }

async function pockatNaFireAndForget() {
  await new Promise(r => setTimeout(r, 0));
}

test('nová žádost o poukaz pošle upozornění majitelce', async () => {
  const zachycene = [];
  const router = nacistPoukazySMocky(zachycene);
  const handler = najitHandler(router, 'post', '/zadost');
  const res = vytvoritRes();

  await handler({ ip: novaIp(), body: { eshop_verze: 2, hodnota: 500, kupujici_jmeno: 'Jana', kupujici_email: 'jana@example.com' } }, res);
  await pockatNaFireAndForget();

  assert.equal(res.statusCode, 200);
  // zákazníkovi platební pokyny + majitelce upozornění
  assert.deepEqual(zachycene.map(e => e.typ).sort(), ['platebni_pokyny', 'upozorneni_zadost']);
  const pokyny = zachycene.find(e => e.typ === 'platebni_pokyny').poukaz;
  assert.equal(pokyny.stav, 'ceka_na_platbu');
});

test('vydání poukazu s e-mailem kupujícího pošle kód zákazníkovi', async () => {
  const zachycene = [];
  const router = nacistPoukazySMocky(zachycene);
  const handler = najitHandler(router, 'post', '/');
  const res = vytvoritRes();

  await handler({ body: { hodnota: 500, zakoupeno_kde: 'eshop', admin_verze: 2, kupujici_jmeno: 'Jana', kupujici_email: 'jana@example.com' } }, res);
  await pockatNaFireAndForget();

  assert.equal(res.statusCode, 200);
  assert.equal(zachycene.length, 1);
  assert.equal(zachycene[0].typ, 'poukaz_zakaznikovi');
});

test('vydání poukazu bez e-mailu (prodejna) nepošle nic', async () => {
  const zachycene = [];
  const router = nacistPoukazySMocky(zachycene);
  const handler = najitHandler(router, 'post', '/');
  const res = vytvoritRes();

  await handler({ body: { hodnota: 500, zakoupeno_kde: 'prodejna' } }, res);
  await pockatNaFireAndForget();

  assert.equal(res.statusCode, 200);
  assert.equal(zachycene.length, 0);
});

test('vydání poukazu uloží zvolený vzhled, neznámý vzhled odmítne', async () => {
  const router = nacistPoukazySMocky([]);
  const handler = najitHandler(router, 'post', '/');

  const ok = vytvoritRes();
  await handler({ body: { hodnota: 1000, zakoupeno_kde: 'prodejna', vzhled: 'vanocni' } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.vzhled, 'vanocni');

  const spatne = vytvoritRes();
  await handler({ body: { hodnota: 1000, zakoupeno_kde: 'prodejna', vzhled: 'velikonocni' } }, spatne);
  assert.equal(spatne.statusCode, 400);
  assert.match(spatne.body.chyba, /vzhled/);
});

test('žádost z e-shopu: vzhled vždy klasicky, neaktivní poukaz s věnováním a vazbou', async () => {
  const zachycene = [];
  const handler = najitHandler(nacistPoukazySMocky(zachycene), 'post', '/zadost');
  const res = vytvoritRes();
  await handler({ ip: novaIp(), body: { eshop_verze: 2, hodnota: 1000, vzhled: 'vanocni', venovano_od: 'od babičky', kupujici_jmeno: 'Jana', kupujici_email: 'jana@example.com' } }, res);
  await pockatNaFireAndForget();
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.vzhled, 'klasicky'); // ručně poslaný vánoční se ignoruje
  assert.equal(res.body.venovano_od, 'od babičky');
  assert.equal(res.body.poukaz_id, 1);
});
