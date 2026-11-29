const test = require('node:test'); const assert = require('node:assert');
const Module = require('module'), _load = Module._load; // stand-in for Electron's app paths so the data folder is a temp dir
Module._load = function (r, ...a) { return r === 'electron' ? { app: { getPath: () => require('os').tmpdir() + '/gc-test' } } : _load.call(this, r, ...a); };
const repair = require('../src/main/repair'); const savings = require('../src/main/savings'); const lsp = require('../src/main/lsp');
const defs = [
  { name: 'read_file', input_schema: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } } } },
  { name: 'bash', input_schema: { type: 'object', properties: { command: { type: 'string' }, background: { type: 'boolean' } } } },
  { name: 'edit_file', input_schema: { type: 'object', properties: { path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' } } } },
];
test('alias names and argument keys are repaired', () => {
  const c = repair.repairCall({ id: '1', name: 'cat', input: { file_path: 'file:///a/b.js', start_line: '3' } }, defs);
  assert.deepStrictEqual([c.name, c.input], ['read_file', { path: '/a/b.js', offset: 3 }]);
  assert.strictEqual(repair.repairCall({ id: '2', name: 'Bash', input: { cmd: 'ls', background: 'true' } }, defs).input.background, true);
});
test('text tool calls become tool_use blocks', () => {
  const a = repair.fromText('Sure.\n<tool_call>{"name":"read","arguments":{"file_path":"x.js"}}</tool_call>', defs);
  assert.strictEqual(a.calls[0].name, 'read_file'); assert.strictEqual(a.text, 'Sure.');
  const b = repair.fromText('<function=bash>\n<parameter=command>\nls -la\n</parameter>\n</function>', defs);
  assert.deepStrictEqual(b.calls[0].input, { command: 'ls -la' });
  const r = repair.normalizeResponse({ content: [{ type: 'text', text: '```json\n{"name":"bash","arguments":{"cmd":"pwd"}}\n```' }], usage: {} }, defs);
  assert.deepStrictEqual([r.stop, r.content[0].input], ['tool_use', { command: 'pwd' }]);
  assert.strictEqual(repair.fromText('{"name":"nothing"}', defs).calls.length, 0); // unknown tools are never invented
});
test('digest reports edits and pass/fail, fold keeps pairs', () => {
  const msgs = [{ role: 'user', content: 'fix it' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'edit_file', input: { path: 'x.js' } }, { type: 'tool_use', id: 'b', name: 'bash', input: { command: 'npm test' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }, { type: 'tool_result', tool_use_id: 'b', content: 'x'.repeat(900) + '\n[exit 1]' }] }];
  const d = savings.digest(msgs); assert.match(d, /x\.js/); assert.match(d, /FAIL npm test/);
  const conv = { messages: [...msgs, ...Array(10).fill({ role: 'assistant', content: 'hi' })] };
  assert.ok(savings.fold(conv, {}) > 0); assert.match(conv.messages[2].content[1].content, /^\[folded/);
});
test('syntax diagnostics', async () => {
  const fs = require('fs'), os = require('os'), path = require('path'); const f = path.join(os.tmpdir(), 'gc-lsp-' + process.pid + '.js');
  fs.writeFileSync(f, 'const = ;'); assert.match(await lsp.diagnose(f, os.tmpdir()), /1 error/);
  fs.writeFileSync(f, 'const a = 1;'); assert.strictEqual(await lsp.diagnose(f, os.tmpdir()), ''); fs.rmSync(f);
});

test('MCP client: pagination, cancellation, result formatting', async () => {
  const mcp = require('../src/main/mcp'), fs = require('fs'), os = require('os'), path = require('path');
  const log = path.join(os.tmpdir(), 'mock-mcp-' + process.pid + '.log');
  const def = { command: process.execPath, args: [path.join(__dirname, 'fixtures/mock-mcp.js')], env: { MOCK_LOG: log } };
  const t = await mcp.testServer(def);
  assert.deepStrictEqual(t.tools.map((x) => x.name), ['one', 'slow', 'structured', 'two']); // both pages
  const r = await mcp.saveServer({ name: 'mock', def }); assert.ok(r.ok);
  assert.match(await mcp.callTool('mcp__mock__one', {}), /\[resource file:\/\/\/x/);
  const ac = new AbortController(); const p = mcp.callTool('mcp__mock__slow', {}, ac.signal);
  setTimeout(() => ac.abort(), 200);
  await assert.rejects(p, /Cancelled/);
  await new Promise((r2) => setTimeout(r2, 300));
  assert.match(fs.readFileSync(log, 'utf8'), /^cancelled:/); // the server was told
  await mcp.removeServer('mock'); mcp.stopAll();
});

test('skills: validation warnings, files listed, file reads stay inside the folder', () => {
  const fs = require('fs'), os = require('os'), path = require('path'), skills = require('../src/main/skills');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-sk-')); const d = path.join(root, '.agents', 'skills', 'demo');
  fs.mkdirSync(path.join(d, 'references'), { recursive: true });
  fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: Demo_Skill\ndescription: Does a demo\nallowed-tools: Read Bash\n---\nBody');
  fs.writeFileSync(path.join(d, 'references', 'a.md'), 'REF');
  const k = skills.list(root).find((x) => x.id === 'demo');
  assert.ok(k.warnings.some((w) => /lowercase/.test(w))); assert.deepStrictEqual(k.allowedTools, ['Read', 'Bash']);
  assert.match(skills.read('demo', root), /references[\\/]a\.md/);
  assert.strictEqual(skills.read('demo', root, 'references/a.md'), 'REF');
  assert.throws(() => skills.read('demo', root, '../../../../etc/hosts'), /outside/);
});
