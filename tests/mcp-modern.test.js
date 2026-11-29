const Module = require('module'), _load = Module._load; // stand-in for Electron's app paths so the data folder is a temp dir
Module._load = function (r, ...a) { return r === 'electron' ? { app: { getPath: () => require('os').tmpdir() + '/gc-test', getVersion: () => '9.9.9' } } : _load.call(this, r, ...a); };
const test = require('node:test'); const assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const m = require('../src/main/mcp-modern'); const mcp = require('../src/main/mcp');

test('header encoding, x-mcp-header rules, SSE draining', () => {
  assert.strictEqual(m.encodeHeaderValue('us-west1'), 'us-west1');
  assert.strictEqual(m.encodeHeaderValue('Hello, 世界'), '=?base64?SGVsbG8sIOS4lueVjA==?=');
  assert.strictEqual(m.encodeHeaderValue(' padded '), '=?base64?IHBhZGRlZCA=?=');
  assert.strictEqual(m.encodeHeaderValue('=?base64?literal?='), '=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=');
  const ok = { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' }, q: { type: 'string' }, n: { type: 'object', properties: { deep: { type: 'integer', 'x-mcp-header': 'Deep' } } } } };
  assert.deepStrictEqual(m.headerParams(ok).params.map((p) => p.header), ['Region', 'Deep']);
  assert.ok(m.headerParams({ type: 'object', properties: { x: { type: 'number', 'x-mcp-header': 'X' } } }).error); // number is not allowed
  assert.ok(m.headerParams({ type: 'object', properties: { a: { type: 'string', 'x-mcp-header': 'A' }, b: { type: 'string', 'x-mcp-header': 'a' } } }).error); // duplicates, case-insensitively
  assert.ok(m.headerParams({ type: 'object', properties: { l: { type: 'array', items: { type: 'object', properties: { z: { type: 'string', 'x-mcp-header': 'Z' } } } } } }).error); // through items
  const h = m.requestHeaders({ method: 'tools/call', params: { name: 'execute_sql', arguments: { region: 'us-west1', q: 'x' } } }, { inputSchema: ok });
  assert.deepStrictEqual([h['mcp-method'], h['mcp-name'], h['mcp-param-region'], h['mcp-protocol-version']], ['tools/call', 'execute_sql', 'us-west1', '2026-07-28']);
  const d = m.drainSse(': keep-alive\n\ndata: {"a":1}\n\ndata: {"b"'); assert.deepStrictEqual(d.events, ['{"a":1}']); assert.strictEqual(d.rest, 'data: {"b"');
});

const mock = path.join(__dirname, 'fixtures/mock-mcp.js');
test('stdio: modern server is detected, requests carry _meta, list_changed and cancel work', async () => {
  const log = path.join(os.tmpdir(), 'mock-modern-' + process.pid + '.log'); fs.rmSync(log + '.meta', { force: true });
  const def = { command: process.execPath, args: [mock], env: { MOCK_LOG: log, MOCK_MODE: 'modern' } };
  assert.ok((await mcp.saveServer({ name: 'modern1', def })).ok);
  const entry = mcp.status().find((s) => s.name === 'modern1'); assert.strictEqual(entry.status, 'running');
  assert.deepStrictEqual(entry.tools.slice(0, 4), ['one', 'slow', 'structured', 'two']);
  const meta = fs.readFileSync(log + '.meta', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(meta[0].method, 'server/discover'); assert.ok(!meta.some((x) => x.method === 'initialize'));
  assert.ok(meta.every((x) => JSON.stringify(x.caps) === '{}')); // no optional capabilities declared
  await new Promise((r) => setTimeout(r, 400)); // the listen stream's tools/list_changed arrives and the tools are re-read
  assert.ok(mcp.status().find((s) => s.name === 'modern1').tools.includes('late'));
  const ac = new AbortController(); const p = mcp.callTool('mcp__modern1__slow', {}, ac.signal); setTimeout(() => ac.abort(), 150);
  await assert.rejects(p, /Cancelled/); await new Promise((r) => setTimeout(r, 300));
  assert.match(fs.readFileSync(log, 'utf8'), /^cancelled:/);
  await mcp.removeServer('modern1');
});

test('stdio: a legacy server (unknown-method error on server/discover) falls back to initialize', async () => {
  const log = path.join(os.tmpdir(), 'mock-legacy-' + process.pid + '.log');
  assert.ok((await mcp.saveServer({ name: 'legacy1', def: { command: process.execPath, args: [mock], env: { MOCK_LOG: log } } })).ok);
  assert.strictEqual(mcp.status().find((s) => s.name === 'legacy1').status, 'running');
  await mcp.removeServer('legacy1');
});

function serve(handler) { return new Promise((res) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => res({ s, url: `http://127.0.0.1:${s.address().port}/mcp` })); }); }
const body = (req) => new Promise((res) => { let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => res(JSON.parse(b || '{}'))); });

test('http: modern server gets mirrored headers, no session; legacy server (400, no body) falls back', async () => {
  const seen = [];
  const modernSrv = await serve(async (req, res) => {
    const msg = await body(req); seen.push({ h: req.headers, msg });
    const reply = (result) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })); };
    if (msg.method === 'server/discover') return reply({ resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {} } });
    if (msg.method === 'subscriptions/listen') { res.writeHead(200, { 'content-type': 'text/event-stream' }); return res.write(': keep-alive\n\n'); }
    if (msg.method === 'tools/list') return reply({ tools: [{ name: 'sql', inputSchema: { type: 'object', properties: { region: { type: 'string', 'x-mcp-header': 'Region' } } } }, { name: 'bad', inputSchema: { type: 'object', properties: { n: { type: 'number', 'x-mcp-header': 'N' } } } }] });
    if (msg.method === 'tools/call') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: {} }) + '\n\n'); return res.end('data: ' + JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'ran ' + msg.params.arguments.region }] } }) + '\n\n'); }
    reply({});
  });
  assert.ok((await mcp.saveServer({ name: 'h1', def: { url: modernSrv.url } })).ok);
  const st = mcp.status().find((s) => s.name === 'h1'); assert.strictEqual(st.status, 'running'); assert.deepStrictEqual(st.tools, ['sql']); // the invalid x-mcp-header tool was dropped
  assert.strictEqual(await mcp.callTool('mcp__h1__sql', { region: 'us-west1' }), 'ran us-west1');
  const call = seen.find((x) => x.msg.method === 'tools/call');
  assert.deepStrictEqual([call.h['mcp-method'], call.h['mcp-name'], call.h['mcp-param-region'], call.h['mcp-protocol-version']], ['tools/call', 'sql', 'us-west1', '2026-07-28']);
  assert.strictEqual(call.msg.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.ok(seen.every((x) => !x.h['mcp-session-id'] && x.msg.method !== 'initialize'));
  await mcp.removeServer('h1'); modernSrv.s.closeAllConnections?.(); modernSrv.s.close();

  const legacySrv = await serve(async (req, res) => {
    const msg = await body(req);
    if (msg.method === 'server/discover') { res.writeHead(400); return res.end(); }
    res.setHeader('content-type', 'application/json'); res.setHeader('mcp-session-id', 'S1');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: msg.method === 'initialize' ? { protocolVersion: '2025-03-26', capabilities: {} } : { tools: [{ name: 'old', inputSchema: { type: 'object' } }] } }));
  });
  assert.ok((await mcp.saveServer({ name: 'h2', def: { url: legacySrv.url } })).ok);
  assert.deepStrictEqual(mcp.status().find((s) => s.name === 'h2').tools, ['old']);
  await mcp.removeServer('h2'); legacySrv.s.close(); mcp.stopAll();
});

// ---- elicitation and sampling ----
const input = require('../src/main/mcp-input');
const fakeUI = () => { const asked = []; return { asked, ui: { ask: async (ctx, p) => { asked.push(p); return p.elicit ? { action: 'accept', content: { name: 'Ada' } } : 'once'; }, complete: async () => ({ text: 'generated', model: 'm1' }) } }; };

test('no UI: no capabilities are declared, and the requests are refused', async () => {
  input.setUI(null); assert.deepStrictEqual(input.capabilities(), {});
  await assert.rejects(input.respond({ name: 's' }, 'elicitation/create', {}, null), /not supported/);
});

test('elicitation: flat schemas only, values are checked, declining is an answer', async () => {
  const f = fakeUI(); input.setUI(f.ui); const ctx = { convId: 'c', emit() {} };
  assert.deepStrictEqual(input.capabilities(), { sampling: {}, elicitation: { form: {} } });
  const schema = { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] };
  assert.deepStrictEqual(await input.respond({ name: 's' }, 'elicitation/create', { message: 'Who?', requestedSchema: schema }, ctx), { action: 'accept', content: { name: 'Ada' } });
  await assert.rejects(input.respond({ name: 's' }, 'elicitation/create', { requestedSchema: { type: 'object', properties: { x: { type: 'object' } } } }, ctx), /string, number/);
  assert.deepStrictEqual(await input.respond({ name: 's' }, 'elicitation/create', { mode: 'url', url: 'https://x' }, ctx), { action: 'decline' });
  assert.deepStrictEqual(input.cleanContent({ properties: { n: { type: 'integer', minimum: 1 } } }, { n: '0' }), 'n must be at least 1');
  input.setUI(null);
});

test('sampling: needs approval, text only, capped per call', async () => {
  const f = fakeUI(); input.setUI(f.ui); const ctx = { convId: 'c', emit() {} };
  const r = await input.respond({ name: 's' }, 'sampling/createMessage', { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 99999 }, ctx);
  assert.deepStrictEqual([r.role, r.content.text, r.model], ['assistant', 'generated', 'm1']);
  assert.strictEqual(f.asked[0].sample.maxTokens, 4000);
  input.setUI({ ...f.ui, ask: async () => 'deny' });
  await assert.rejects(input.respond({ name: 's' }, 'sampling/createMessage', { messages: [{ role: 'user', content: 'x' }] }, ctx), /declined/);
  for (let i = 0; i < input.MAX_SAMPLES; i++) await input.respond({ name: 's' }, 'sampling/createMessage', { messages: [{ role: 'user', content: 'x' }] }, ctx).catch(() => {});
  await assert.rejects(input.respond({ name: 's' }, 'sampling/createMessage', { messages: [{ role: 'user', content: 'x' }] }, ctx), /Too many/);
  input.setUI(null);
});

test('modern stdio: input_required is answered and the call retried with inputResponses and requestState', async () => {
  const f = fakeUI(); input.setUI(f.ui);
  const log = path.join(os.tmpdir(), 'mock-mrtr-' + process.pid + '.log');
  assert.ok((await mcp.saveServer({ name: 'mrtr1', def: { command: process.execPath, args: [mock], env: { MOCK_LOG: log, MOCK_MODE: 'modern' } } })).ok);
  const meta = fs.readFileSync(log + '.meta', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepStrictEqual(meta[0].caps, { sampling: {}, elicitation: { form: {} } });
  const out = await mcp.callTool('mcp__mrtr1__ask', {}, null, { convId: 'c', emit() {} });
  assert.match(out, /state:st1/); assert.match(out, /"action":"accept"/); assert.match(out, /generated/);
  await mcp.removeServer('mrtr1'); input.setUI(null);
});

test('legacy stdio: a mid-call elicitation request is answered on the same connection', async () => {
  const f = fakeUI(); input.setUI(f.ui);
  assert.ok((await mcp.saveServer({ name: 'leg2', def: { command: process.execPath, args: [mock], env: { MOCK_LOG: path.join(os.tmpdir(), 'mock-leg2.log') } } })).ok);
  const out = await mcp.callTool('mcp__leg2__ask', {}, null, { convId: 'c', emit() {} });
  assert.match(out, /answered:.*"action":"accept"/);
  await mcp.removeServer('leg2'); input.setUI(null);
});

test('server names: "__" and a trailing "_" are refused because they break mcp__server__tool', () => {
  const def = { command: 'x' };
  for (const bad of ['a__b', 'a_', 'my__srv', '_a', '']) assert.ok(mcp.validate(bad, def), bad);
  for (const good of ['a', 'ab', 'my-srv', 'my_srv', 'srv2', 'a-b_c']) assert.strictEqual(mcp.validate(good, def), null, good);
});

test('a config that cannot be parsed is kept as .corrupt, not silently overwritten', async () => {
  fs.mkdirSync(path.dirname(mcp.configPath()), { recursive: true });
  fs.writeFileSync(mcp.configPath(), '{ "mcpServers": { "keep": { "command": "x" } '); // a typo from a hand edit
  assert.deepStrictEqual(mcp.readConfig().mcpServers, {});
  assert.match(fs.readFileSync(mcp.configPath() + '.corrupt', 'utf8'), /"keep"/);
  fs.rmSync(mcp.configPath() + '.corrupt', { force: true }); fs.rmSync(mcp.configPath(), { force: true });
});

test('sampling: what is sent is what the card shows (nothing past 4000 characters)', async () => {
  const f = fakeUI(); input.setUI(f.ui); const ctx = { convId: 'c', emit() {} };
  let sent; input.setUI({ ...f.ui, complete: async (c, req) => { sent = req; return { text: 'ok', model: 'm', stopReason: 'endTurn' }; } });
  await input.respond({ name: 's' }, 'sampling/createMessage', { messages: [{ role: 'user', content: { type: 'text', text: 'x'.repeat(9000) } }] }, ctx);
  assert.strictEqual(sent.messages[0].content.length, 4000);
  input.setUI(null);
});

test('a connector saved with "__" in its name (before it was banned) still groups, lists and runs', async () => {
  const savings = require('../src/main/savings');
  const cfg = mcp.readConfig(); cfg.mcpServers['old__srv'] = { command: process.execPath, args: [mock], env: { MOCK_LOG: path.join(os.tmpdir(), 'mock-old.log'), MOCK_MODE: 'modern' } }; mcp.writeConfig(cfg);
  await mcp.startAll();
  try {
    const defs = mcp.toolDefs().filter((d) => d.name.startsWith('mcp__old__srv__'));
    assert.ok(defs.length, 'its tools are offered');
    assert.deepStrictEqual(mcp.splitName(defs[0].name), { server: 'old__srv', tool: defs[0].name.slice('mcp__old__srv__'.length) });
    const listed = savings.describeTools(mcp.toolDefs(), { server: 'old__srv' });
    assert.match(listed, /^old__srv__one: /m); // grouped under the whole name, not under "old"
    assert.ok(!/no connector named/.test(listed));
    assert.strictEqual(savings.unwrapInvoke({ name: 'mcp_invoke', input: { tool: 'old__srv__one', input: {} } }, mcp.toolDefs()).name, 'mcp__old__srv__one');
    assert.match(String(await mcp.callTool('mcp__old__srv__one', {})), /./);
  } finally { const c = mcp.readConfig(); delete c.mcpServers['old__srv']; mcp.writeConfig(c); mcp.stopAll(); }
});

test('legacy server: two calls at once are asked one at a time, each question going to its own conversation', async () => {
  const seen = []; let open = 0, most = 0;
  input.setUI({ ask: async (ctx, p) => { open++; most = Math.max(most, open); seen.push(ctx.convId); await new Promise((r) => setTimeout(r, 60)); open--; return { action: 'accept', content: { name: 'Ada' } }; }, complete: async () => ({ text: 'x' }) });
  assert.ok((await mcp.saveServer({ name: 'leg3', def: { command: process.execPath, args: [mock], env: { MOCK_LOG: path.join(os.tmpdir(), 'mock-leg3.log') } } })).ok);
  const [a, b] = await Promise.all([mcp.callTool('mcp__leg3__ask', {}, null, { convId: 'c1', emit() {} }), mcp.callTool('mcp__leg3__ask', {}, null, { convId: 'c2', emit() {} })]);
  assert.match(a, /answered:/); assert.match(b, /answered:/);
  assert.deepStrictEqual(seen.sort(), ['c1', 'c2']); assert.strictEqual(most, 1, 'never asked two at once');
  await mcp.removeServer('leg3'); input.setUI(null);
});
