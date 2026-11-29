const test = require('node:test'); const assert = require('node:assert');
const Module = require('module'), _load = Module._load;
Module._load = function (r, ...a) { return r === 'electron' ? { app: { getPath: () => require('os').tmpdir() + '/gc-test' } } : _load.call(this, r, ...a); };
const g = require('../src/main/toolguard'); const savings = require('../src/main/savings');
const schema = { type: 'object', required: ['path', 'mode'], properties: { path: { type: 'string' }, mode: { type: 'string', enum: ['r', 'w'] }, n: { type: 'integer' }, opts: { type: 'object', required: ['deep'], properties: { deep: { type: 'boolean' } } }, tags: { type: 'array', items: { type: 'string' } } } };

test('validator names the field for each kind of mistake', () => {
  assert.strictEqual(g.checkArgs('t', { path: 'a', mode: 'r', n: 2, opts: { deep: true }, tags: ['x'] }, schema), null);
  const msg = g.checkArgs('t', { mode: 'x', n: 1.5, opts: {}, tags: ['a', 3], extra: 1 }, schema);
  for (const re of [/path: required/, /mode: must be one of "r", "w"/, /n: expected integer/, /opts\.deep: required/, /tags\[1\]: expected string/, /extra: unknown field/]) assert.match(msg, re);
});
test('connector schemas do not reject unknown keys unless they say so', () => {
  assert.strictEqual(g.checkArgs('mcp__s__t', { path: 'a', mode: 'r', extra: 1 }, schema), null);
  assert.match(g.checkArgs('mcp__s__t', { path: 'a', mode: 'r', extra: 1 }, { ...schema, additionalProperties: false }), /extra: unknown field/);
});
test('scope refuses tools not in the request; the router tools keep working', () => {
  const routerOnly = [{ name: 'read_file' }, ...savings.routerDefs];
  g.setScope('c1', '', routerOnly);
  assert.strictEqual(g.checkScope('c1', '', 'read_file'), null);
  assert.strictEqual(g.checkScope('c1', '', 'mcp_invoke'), null); assert.strictEqual(g.checkScope('c1', '', 'mcp_tools'), null);
  assert.match(g.checkScope('c1', '', 'mcp__gh__list_issues'), /not offered in this request/);
  assert.match(g.checkScope('c1', '', 'bash'), /cannot be called/);
  g.setScope('c1', '', [{ name: 'bash' }]); // next request: the earlier tool is gone
  assert.match(g.checkScope('c1', '', 'read_file'), /not offered/);
  assert.strictEqual(g.checkScope('other', '', 'anything'), null);
});
test('mcp_invoke unwraps to a connector tool that is outside the sent schema', () => {
  const defs = [{ name: 'mcp__gh__list_issues', input_schema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] } }];
  const real = savings.unwrapInvoke({ id: '1', name: 'mcp_invoke', input: { tool: 'gh__list_issues', input: {} } }, defs);
  assert.strictEqual(real.name, 'mcp__gh__list_issues');
  assert.match(g.checkArgs(real.name, real.input, defs[0].input_schema), /repo: required/);
});
