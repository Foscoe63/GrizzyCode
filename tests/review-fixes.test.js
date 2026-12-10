// Model request shapes, stream parsing, shell output and Stop, and the private-address filter.
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const os = require('node:os');
const llm = require('../src/main/llm');
const tools = require('../src/main/tools');

test('current Claude models get adaptive thinking, older ones a budget', () => {
  for (const model of ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-opus-4-8', 'anthropic/claude-sonnet-4.6']) {
    const r = llm.anthropicEffort({ model, effort: 'medium', maxTokens: 8192 });
    assert.deepStrictEqual(r.thinking, { type: 'adaptive' }, model);
    assert.deepStrictEqual(r.output_config, { effort: 'medium' }, model);
    assert.strictEqual(r.max_tokens, 10240);
  }
  for (const model of ['claude-haiku-4-5', 'claude-sonnet-4-5-20250929', 'claude-sonnet-4-20250514', 'claude-opus-4-1']) {
    assert.deepStrictEqual(llm.thinkingFor({ model, effort: 'low' }), { type: 'enabled', budget_tokens: 2048 }, model);
  }
  assert.deepStrictEqual(llm.anthropicEffort({ model: 'claude-sonnet-5-5', effort: 'off', maxTokens: 8192 }), { max_tokens: 8192 });
});

test('a stream with CRLF line endings, or no closing blank line, is read', async () => {
  const event = 'data: ' + JSON.stringify({ choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] });
  const srv = http.createServer((q, r) => { r.writeHead(200); r.end(q.url.startsWith('/crlf') ? `${event}\r\n\r\ndata: [DONE]\r\n\r\n` : event); });
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  try {
    for (const p of ['crlf', 'open']) {
      const r = await llm.stream({ provider: 'openai', baseUrl: `http://127.0.0.1:${srv.address().port}/${p}`, apiKey: 'x', model: 'm', maxTokens: 10 }, { system: '', messages: [{ role: 'user', content: 'hi' }] }, () => {});
      assert.deepStrictEqual(r.content, [{ type: 'text', text: 'hello' }], p);
    }
  } finally { srv.close(); }
});

test('retry kinds', () => {
  assert.strictEqual(llm.retryKind(new Error('API 429: slow down')), 'limit');
  assert.strictEqual(llm.retryKind(new Error('API 502: bad gateway')), 'brief');
  assert.strictEqual(llm.retryKind(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } })), 'brief');
  assert.strictEqual(llm.retryKind(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })), '');
  assert.strictEqual(llm.retryKind(new Error('API 400: bad request')), '');
});

test('private addresses are blocked in every IPv6 spelling', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.1', '169.254.169.254', '::1', '::', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:c0a8:1', 'fd00::1', 'fe80::1', 'febf::1', '64:ff9b::7f00:1']) assert.ok(tools.isPrivateIp(ip), ip);
  for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111', '::ffff:8.8.8.8']) assert.ok(!tools.isPrivateIp(ip), ip);
});

const bash = (command, signal) => tools.run('bash', { command }, os.tmpdir(), signal, undefined, {});

test('long command output keeps its start and its end', async () => {
  const out = await bash('echo FIRST-LINE; for i in {1..5000}; do echo "line $i padding padding"; done; echo LAST-ERROR; exit 1');
  assert.match(out, /^FIRST-LINE/);
  assert.match(out, /truncated \d+ chars/);
  assert.match(out, /LAST-ERROR\n\n\[exit 1\]$/);
  assert.ok(out.length < 31000);
});

test('Stop ends everything a command started', async () => {
  const ac = new AbortController(); setTimeout(() => ac.abort(), 500);
  const start = Date.now();
  await bash('sleep 30; echo done', ac.signal);
  assert.ok(Date.now() - start < 5000);
});

test('a background process does not hold the call open', async () => {
  const start = Date.now();
  const out = await bash('sleep 8 & echo started');
  assert.match(out, /started/);
  assert.ok(Date.now() - start < 5000);
});
