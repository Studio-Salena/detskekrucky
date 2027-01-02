// Soubory pro provoz na Forpsi VPS (deploy/vps/, docs/stehovani-na-vps.md)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ADR = path.join(__dirname, '..', 'deploy', 'vps');
const cist = f => fs.readFileSync(path.join(ADR, f), 'utf8');

test('skripty nasazení jdou zkompilovat (bash -n)', t => {
  if (spawnSync('bash', ['--version']).status !== 0) return t.skip('bash není k dispozici');
  for (const f of fs.readdirSync(ADR).filter(f => f.endsWith('.sh'))) {
    const r = spawnSync('bash', ['-n', path.join(ADR, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${f}: ${r.stderr}`);
  }
});

test('backend na VPS poslouchá jen lokálně a nginx ho zpřístupní jako api.detskekrucky.cz', () => {
  const sluzba = cist('detskekrucky.service');
  assert.match(sluzba, /^Environment=HOST=127\.0\.0\.1$/m);
  assert.match(sluzba, /^Environment=PORT=3000$/m);
  assert.match(sluzba, /^EnvironmentFile=\/etc\/detskekrucky\/env$/m);
  const nginx = cist('nginx-detskekrucky.conf');
  assert.match(nginx, /server_name api\.detskekrucky\.cz;[\s\S]*proxy_pass http:\/\/127\.0\.0\.1:3000;/);
  // trust proxy = 1 → nginx musí X-Forwarded-For přepsat, ne doplnit (jinak by šlo podvrhnout IP)
  assert.match(nginx, /proxy_set_header X-Forwarded-For \$remote_addr;/);
});

test('klíč nasazení nespustí nic jiného než web / backend / backend <sha>', () => {
  const s = cist('nasazeni.sh');
  assert.match(s, /\[\[ ! "\$sha" =~ \^\[0-9a-f\]\{7,40\}\$ \]\]/);
  assert.match(s, /\*\)\s*\n\s*echo "Neznámý příkaz nasazení" >&2; exit 2/);
});

test('zkouška obnovy nesmí nikdy mazat/přepsat dk_app ani databázi bez zkouska/test/kopie ve jméně', () => {
  const s = cist('zkouska-obnovy.sh');
  assert.match(s, /CIL" = "dk_app" \]; then echo/);
  assert.match(s, /\(zkouska\|test\|kopie\)/);
  assert.match(s, /dropdb --if-exists "\$CIL"/);
});

test('vzor zkušebního prostředí má EET, Fio a e-maily vypnuté', () => {
  const env = cist('env-zkouska.priklad');
  assert.match(env, /^EET_PROSTREDI=\s*$/m);
  assert.match(env, /^EET_DOHLED_EMAIL=\s*$/m);
  assert.match(env, /^FIO_SYNC_ZAPNUTO=false\s*$/m);
  assert.match(env, /^RESEND_API_KEY=\s*$/m);
  assert.match(env, /DATABASE_URL=.*dk_zkouska/);
});

test('v deploy/vps nejsou hesla ani klíče', () => {
  for (const f of fs.readdirSync(ADR)) {
    const obsah = cist(f);
    assert.doesNotMatch(obsah, /BEGIN [A-Z ]*PRIVATE KEY|postgres(ql)?:\/\/[^\s"']+:[^\s"'@]+@/, f);
  }
});
