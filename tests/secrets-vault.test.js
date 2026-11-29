const test = require('node:test'), assert = require('node:assert');
const Module = require('module'); const orig = Module._load;
const fake = { app: { isPackaged: false, getPath: () => require('os').tmpdir() + '/gc-vault-' + process.pid }, safeStorage: {} };
Module._load = function (r, ...a) { return r === 'electron' ? fake : orig.call(this, r, ...a); };
const secrets = require('../src/main/secrets');

test('references are found, deduplicated and ignore other text', () => {
  assert.deepEqual(secrets.refs('Bearer ${secret:GH_TOKEN} ${vault:GH_TOKEN} ${secret:other} $GH_TOKEN'), ['GH_TOKEN']);
});
test('a saved value replaces its reference; an unsaved one is left as typed and reported', () => {
  secrets.save('VAULT_T1', 'sekret-value-1');
  assert.equal(secrets.expand('Bearer ${secret:VAULT_T1}'), 'Bearer sekret-value-1');
  assert.equal(secrets.expand('x ${secret:VAULT_NOPE}'), 'x ${secret:VAULT_NOPE}');
  assert.deepEqual(secrets.missing({ headers: { a: '${secret:VAULT_T1}' }, env: { b: '${vault:VAULT_NOPE}' } }), ['VAULT_NOPE']);
  secrets.remove('VAULT_T1');
});
test('expandMap leaves non-strings and plain values alone', () => {
  assert.deepEqual(secrets.expandMap({ a: 'plain', b: 3 }), { a: 'plain', b: 3 });
  assert.deepEqual(secrets.expandMap(undefined), {});
});
test('a saved value is redacted from output and never stored in the clear', () => {
  secrets.save('VAULT_T2', 'another-long-value');
  assert.equal(secrets.redact('token another-long-value ok'), 'token [secret VAULT_T2] ok');
  const fs = require('fs'), path = require('path'); const dir = fake.app.getPath() + '/data';
  for (const f of fs.readdirSync(dir)) if (f.startsWith('agent-secrets')) assert.ok(!fs.readFileSync(path.join(dir, f), 'utf8').includes('another-long-value'));
  secrets.remove('VAULT_T2');
});
