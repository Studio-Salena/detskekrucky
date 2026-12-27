// Cílený test transportní vrstvy EET (lib/eetFronta.js odeslatHttps) podle auditu
// EET_popis_rozhrani_v1.2b (16.12.2026, kap. 2.3.2 HTTP a 3.1 Kódování datových položek):
// metoda musí být vždy POST, hlavičky Content-Type/SOAPAction přesně dle spec a tělo musí
// být skutečně odeslané jako UTF-8 bajty (ne jen řetězec). Žádná skutečná síť ani EET.
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

test('odeslatHttps: metoda POST, Content-Type/SOAPAction a tělo jako UTF-8 bajty', async () => {
  const { odeslatHttps, SOAP_ACTION } = require('../lib/eetFronta');
  const zachyceneOptions = [];
  const poslanaTela = [];
  const puvodniRequest = https.request;
  https.request = (options, callback) => {
    zachyceneOptions.push(options);
    const req = new EventEmitter();
    req.setTimeout = () => {};
    req.destroy = () => {};
    req.end = telo => {
      poslanaTela.push(telo);
      const res = new EventEmitter();
      res.statusCode = 200;
      res.headers = {};
      process.nextTick(() => {
        callback(res);
        res.emit('data', Buffer.from('<soap:Envelope/>', 'utf8'));
        res.emit('end');
      });
    };
    return req;
  };
  try {
    // obsahuje víceznakové UTF-8 bajty (diakritika) - ověří, že se počítá a posílá v bajtech, ne ve znacích
    const xml = '<soap:Envelope><eet:Trzba porad_cis="žluťoučký kůň"/></soap:Envelope>';
    const vysledek = await odeslatHttps({ url: 'https://eet.example/services/EETServiceSOAP/v4', xml, timeout: 5000 });

    assert.equal(zachyceneOptions.length, 1, 'právě jeden HTTP požadavek');
    const o = zachyceneOptions[0];
    assert.equal(o.method, 'POST', 'vždy metoda POST');
    assert.equal(o.headers['Content-Type'], 'text/xml; charset=utf-8');
    assert.equal(o.headers.SOAPAction, SOAP_ACTION);

    const ocekavaneBajty = Buffer.from(xml, 'utf8');
    assert.equal(o.headers['Content-Length'], ocekavaneBajty.length, 'Content-Length v bajtech, ne ve znacích');
    assert.ok(Buffer.isBuffer(poslanaTela[0]), 'tělo se posílá jako Buffer (bajty), ne jako JS řetězec');
    assert.deepEqual(poslanaTela[0], ocekavaneBajty, 'odeslané bajty odpovídají UTF-8 kódování vstupního XML');
    assert.equal(vysledek.status, 200);
  } finally {
    https.request = puvodniRequest;
  }
});

test('odeslatHttps: odmítne jinou adresu než HTTPS, bez pokusu o připojení', async () => {
  const { odeslatHttps } = require('../lib/eetFronta');
  const puvodniRequest = https.request;
  https.request = () => { throw new Error('nemělo se volat https.request pro ne-HTTPS adresu'); };
  try {
    await assert.rejects(odeslatHttps({ url: 'http://eet.example/services', xml: '<a/>', timeout: 1000 }), /jen přes HTTPS/);
  } finally {
    https.request = puvodniRequest;
  }
});
