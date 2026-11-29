const Module = require('module'); const _load = Module._load;
const os = require('os'), path = require('path'), fs = require('fs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-oauth-'));
Module._load = function (r, ...a) { return r === 'electron' ? { app: { getPath: () => home, getVersion: () => '9.9.9' } } : _load.call(this, r, ...a); };
const test = require('node:test');
const assert = require('node:assert');
const auth = require('../src/main/mcpauth');

const json = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } });
const META = { issuer: 'https://auth.example', authorization_endpoint: 'https://auth.example/authorize', token_endpoint: 'https://auth.example/token', registration_endpoint: 'https://auth.example/register', revocation_endpoint: 'https://auth.example/revoke' };

// A fake server plus a fake browser: the "browser" calls the loopback redirect with whatever `callback(state)` returns.
function world({ meta = META, callback, tokens = { access_token: 'tok', refresh_token: 'r', expires_in: 3600 } }) {
  const seen = [];
  const f = async (url, opt = {}) => {
    seen.push({ url, opt });
    if (url === 'https://s.example/mcp') return new Response('', { status: 401, headers: { 'www-authenticate': 'Bearer resource_metadata="https://s.example/.well-known/oauth-protected-resource"' } });
    if (url.includes('oauth-protected-resource')) return json({ authorization_servers: ['https://auth.example'] });
    if (url.includes('oauth-authorization-server')) return json(meta);
    if (url === 'https://auth.example/register') return json({ client_id: 'registered' }, 201);
    if (url === 'https://auth.example/token') return json(tokens);
    if (url === 'https://auth.example/revoke') return new Response('', { status: 200 });
    return new Response('', { status: 404 });
  };
  const open = async (authUrl) => { const u = new URL(authUrl); const q = callback(u.searchParams.get('state')); setTimeout(() => fetch(u.searchParams.get('redirect_uri') + '?' + q).catch(() => {}), 10); };
  return { f, open, seen };
}
const def = { url: 'https://s.example/mcp' };

test('the resource URL is canonical', () => {
  assert.equal(auth.canonical('HTTPS://Example.COM:443/mcp/?a=1#frag'), 'https://example.com/mcp');
  assert.equal(auth.canonical('https://example.com/'), 'https://example.com');
  assert.equal(auth.canonical('http://127.0.0.1:4701/mcp'), 'http://127.0.0.1:4701/mcp');
  assert.equal(auth.canonical('ftp://example.com/x'), null);
});

test('issuers compare without a trailing slash or case, scopes merge without losing any', () => {
  assert.ok(auth.sameIssuer('https://auth.example/', 'HTTPS://auth.example'));
  assert.ok(!auth.sameIssuer('https://auth.example', 'https://evil.example'));
  assert.deepEqual(auth.mergeScopes('read', 'read write', ''), ['read', 'write']);
});

test('sign-in succeeds, sends the canonical resource and keeps the registered client', async () => {
  const w = world({ callback: (s) => `code=c&state=${s}&iss=${encodeURIComponent('https://auth.example')}` });
  const r = await auth.signIn('t1', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  assert.deepEqual(r, { ok: true });
  assert.equal(auth.get('t1').access, 'tok');
  assert.equal(auth.getClient('t1').id, 'registered');
  const tokenCall = w.seen.find((x) => x.url === 'https://auth.example/token');
  assert.match(tokenCall.opt.body, /resource=https%3A%2F%2Fs\.example%2Fmcp/);
});

test('a response from another issuer is refused, and so is a missing one when the server always sends it', async () => {
  let w = world({ callback: (s) => `code=c&state=${s}&iss=${encodeURIComponent('https://evil.example')}` });
  let r = await auth.signIn('t2', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  assert.equal(r.ok, false); assert.match(r.error, /different authorization server/); assert.equal(auth.get('t2'), null);
  w = world({ meta: { ...META, authorization_response_iss_parameter_supported: true }, callback: (s) => `code=c&state=${s}` });
  r = await auth.signIn('t3', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  assert.equal(r.ok, false); assert.equal(auth.get('t3'), null);
});

test('signing in again reuses the saved client and does not register twice', async () => {
  const cb = (s) => `code=c&state=${s}&iss=${encodeURIComponent('https://auth.example')}`;
  let w = world({ callback: cb });
  await auth.signIn('t4', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  await auth.revoke('t4', w.f);
  w = world({ callback: cb });
  await auth.signIn('t4', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  assert.ok(!w.seen.some((x) => x.url === 'https://auth.example/register'), 'the saved client was reused');
});

test('signing out revokes both tokens at the server', async () => {
  const w = world({ callback: (s) => `code=c&state=${s}&iss=${encodeURIComponent('https://auth.example')}` });
  await auth.signIn('t5', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  await auth.revoke('t5', w.f);
  const revokes = w.seen.filter((x) => x.url === 'https://auth.example/revoke').map((x) => x.opt.body);
  assert.equal(revokes.length, 2);
  assert.match(revokes[0], /token=r&token_type_hint=refresh_token/);
  assert.equal(auth.get('t5'), null);
});

test('a step-up request is remembered and asked for at the next sign-in', async () => {
  const cb = (s) => `code=c&state=${s}&iss=${encodeURIComponent('https://auth.example')}`;
  let w = world({ callback: cb });
  await auth.signIn('t6', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  auth.noteRequiredScope('t6', def, 'write admin');
  let asked = '';
  w = world({ callback: cb }); const open = w.open; w.open = async (u) => { asked = new URL(u).searchParams.get('scope'); return open(u); };
  await auth.signIn('t6', def, { open: w.open, fetch: w.f, timeoutMs: 5000 });
  assert.equal(asked, 'write admin');
});

test('OAuth requests never follow redirects', async () => {
  const seen = [];
  const _fetch = global.fetch; global.fetch = async (u, o) => { seen.push(o); return new Response('{}', { status: 404 }); };
  try { await auth.discover('https://s.example/mcp', ''); } finally { global.fetch = _fetch; }
  assert.ok(seen.length && seen.every((o) => o.redirect === 'manual'));
});
