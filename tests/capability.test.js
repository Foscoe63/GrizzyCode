const test = require('node:test'), assert = require('node:assert');
const { capability } = require('../src/main/capability');
const tool = (enabled = true) => ({ enabled });

test('running with a usable tool is callable', () => {
  const c = capability({ status: 'running', tools: [tool(), tool(false)] });
  assert.deepEqual([c.configured, c.effective, c.callable, c.tools.usable, c.tools.total], [true, true, true, 1, 2]);
});
test('disconnected is configured but neither effective nor callable', () => {
  const c = capability({ disabled: true, status: 'running', tools: [tool()] });
  assert.deepEqual([c.effective, c.callable, c.reason], [false, false, 'Disconnected']);
});
test('a missing credential blocks it and is named', () => {
  const c = capability({ status: 'stopped', missingSecrets: ['GH_TOKEN'], tools: [] });
  assert.equal(c.effective, false); assert.match(c.reason, /GH_TOKEN/);
});
test('sign-in needed blocks it', () => {
  assert.equal(capability({ status: 'error', auth: { state: 'required' } }).reason, 'Sign-in needed');
});
test('effective but not running is not callable', () => {
  const c = capability({ status: 'error', error: 'spawn ENOENT', tools: [] });
  assert.deepEqual([c.effective, c.callable], [true, false]); assert.match(c.reason, /spawn ENOENT/);
});
test('running with every tool off is effective but not callable', () => {
  const c = capability({ status: 'running', tools: [tool(false)] });
  assert.deepEqual([c.effective, c.callable, c.reason], [true, false, 'Every tool is turned off']);
});
