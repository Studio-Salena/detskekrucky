// PDF univerzálního poukazu: sdílená šablona, čeština, EAN, bezpečné načtení obrázku.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { nacistObrazek, vytvoritPdfPoukazu, potrebujePdf, MAX_BAJTU } = require('../lib/poukazPdf');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const URL_OK = 'https://res.cloudinary.com/demo/image/upload/v1/poukaz.png';
const odpoved = (telo, hlavicky = {}) => async () => new Response(telo, { headers: hlavicky });
const db = { query: async () => ({ rows: [{ hodnota: { klasicky: { url: URL_OK } } }] }) };
const poukaz = { hodnota: 1500, poznamka: 'Pro: Žofii Říhovou', venovano_od: 'babičky a dědy', platnost_do: '2027-12-14', ean: '2100000000005', vzhled: 'klasicky' };

test('PDF: jedna stránka 210 × 140 mm, vložené písmo s diakritikou', async () => {
  const pdf = (await vytvoritPdfPoukazu(db, poukaz, { stahnout: odpoved(PNG) })).toString('latin1');
  assert.match(pdf, /^%PDF-/);
  assert.equal(pdf.match(/\/Type \/Page\b/g).length, 1);
  assert.match(pdf, /\/MediaBox \[0 0 595\.2\d+ 396\.8\d+\]/);
  assert.match(pdf, /DejaVuSans/);
});

test('obrázek: jen https z Cloudinary, limit velikosti, jen obrázek, s časovým limitem', async () => {
  for (const url of ['http://res.cloudinary.com/a/image/upload/x.png', 'https://example.com/image/upload/x.png', 'https://res.cloudinary.com.evil.test/x.png', 'file:///etc/passwd', 'nesmysl']) {
    await assert.rejects(nacistObrazek(url, async () => assert.fail('nesmí se stahovat ' + url)), /úložiště|adresa/);
  }
  await assert.rejects(nacistObrazek(URL_OK, odpoved(PNG, { 'content-length': String(MAX_BAJTU + 1) })), /velký/);
  await assert.rejects(nacistObrazek(URL_OK, odpoved(Buffer.alloc(MAX_BAJTU + 1))), /velký/);
  await assert.rejects(nacistObrazek(URL_OK, odpoved('<html>')), /není obrázek/);
  await nacistObrazek(URL_OK, async (u, volby) => {
    assert.ok(volby.signal instanceof AbortSignal);
    assert.equal(volby.redirect, 'error');
    assert.match(u.pathname, /\/upload\/f_jpg,q_85,c_limit,w_1536\//);
    return new Response(PNG);
  });
});

test('PDF jen pro univerzální vzhled; admin i server používají stejnou šablonu', () => {
  assert.equal(potrebujePdf(poukaz), true);
  assert.equal(potrebujePdf({ vzhled: 'vanocni' }), false);
  assert.equal(potrebujePdf({ vzhled: 'klasicky', karta_id: 3 }), false);
  const admin = fs.readFileSync(path.join(__dirname, '..', 'admin.html'), 'utf8');
  assert.match(admin, /<script src="poukaz-sablona\.js"><\/script>/);
  assert.match(admin, /PoukazSablona\.vytvoritPoukazPdf/);
});
