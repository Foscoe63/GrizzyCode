const test = require('node:test');
const assert = require('node:assert');
const macapps = require('../src/main/macapps');
const tools = require('../src/main/tools');

const calls = [];
test.beforeEach(() => { calls.length = 0; macapps.setRunner(async (script, args) => { calls.push({ script, args }); return 'ok'; }); });
test.after(() => macapps.setRunner(null));

test('the Mac app tools are off unless the capability is on', { skip: process.platform !== 'darwin' }, () => {
  const names = (caps, mode = 'ask') => tools.publicDefs('code', mode, { capSkills: false, memoryEnabled: false, capArtifacts: false, capAgents: false, ...caps }).map((d) => d.name);
  assert.ok(!names({}).includes('mac_look'));
  assert.ok(names({ capMacApps: true }).includes('mac_look'));
  assert.ok(names({ capMacApps: true }).includes('mac_do'));
});

test('plan mode and SSH sessions get no changes', { skip: process.platform !== 'darwin' }, () => {
  const plan = tools.publicDefs('code', 'plan', { capSkills: false, memoryEnabled: false, capArtifacts: false, capAgents: false, capMacApps: true }).map((d) => d.name);
  assert.ok(plan.includes('mac_look') && !plan.includes('mac_do'));
  const ssh = tools.publicDefs('code', 'ask', { capSkills: false, memoryEnabled: false, capArtifacts: false, capAgents: false, capMacApps: true }, { ssh: { host: 'h' } }).map((d) => d.name);
  assert.ok(!ssh.includes('mac_look') && !ssh.includes('mac_do'));
});

test('reads need no approval and changes do', () => {
  assert.strictEqual(tools.kindOf('mac_look'), 'read');
  assert.strictEqual(tools.kindOf('mac_do'), 'exec');
});

test('values go to AppleScript as arguments, never inside the script', async () => {
  const hostile = 'x" & (do shell script "rm -rf ~") & "';
  await macapps.run('mac_look', { app: 'notes', action: 'search', query: hostile });
  assert.strictEqual(calls.length, 1);
  assert.ok(!calls[0].script.includes('rm -rf'));
  assert.strictEqual(calls[0].args[0], hostile);
});

test('text from notes, mail and contacts is marked as untrusted', async () => {
  assert.match(await macapps.run('mac_look', { app: 'notes', action: 'search', query: 'a' }), /Untrusted content/);
  assert.match(await macapps.run('mac_look', { app: 'mail', action: 'unread' }), /Untrusted content/);
  assert.doesNotMatch(await macapps.run('mac_look', { app: 'music', action: 'status' }), /Untrusted/);
});

test('unknown actions are refused before any app is touched', async () => {
  await assert.rejects(() => macapps.run('mac_look', { app: 'mail', action: 'delete' }), /Unknown read/);
  await assert.rejects(() => macapps.run('mac_do', { app: 'mail', action: 'send' }), /Unknown change/);
  await assert.rejects(() => macapps.run('mac_do', { app: 'music', action: 'format' }), /Unknown change/);
  assert.strictEqual(calls.length, 0);
});

test('dates are read as local time and bad ones are refused', async () => {
  assert.strictEqual(macapps.stamp('2026-12-01T14:30'), '2026-12-01 14:30');
  assert.strictEqual(macapps.stamp('2026-12-01'), '2026-12-01 09:00');
  assert.strictEqual(macapps.stamp('next tuesday'), null);
  await assert.rejects(() => macapps.run('mac_do', { app: 'calendar', action: 'add', title: 't', start: 'soon' }), /ISO 8601/);
  await assert.rejects(() => macapps.run('mac_do', { app: 'reminders', action: 'add', title: 't', due: 'later' }), /ISO 8601/);
});

test('an event with no end lasts an hour, and a title is required', async () => {
  await macapps.run('mac_do', { app: 'calendar', action: 'add', title: 'Lunch', start: '2026-12-01T12:00' });
  assert.deepStrictEqual(calls[0].args.slice(0, 3), ['Lunch', '2026-12-01 12:00', '2026-12-01 13:00']);
  await assert.rejects(() => macapps.run('mac_do', { app: 'notes', action: 'create' }), /title is required/);
});

test('note bodies are escaped before they reach Notes', () => {
  assert.strictEqual(macapps.htmlBody('a < b & c\nd'), 'a &lt; b &amp; c<br>d');
});

test('every AppleScript compiles', { skip: process.platform !== 'darwin' }, () => {
  const { execFileSync } = require('child_process'); const fs = require('fs'); const os = require('os'); const path = require('path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'macapps-'));
  const all = Object.entries(macapps.scripts).flatMap(([k, v]) => (typeof v === 'string' ? [[k, v]] : Object.entries(v).map(([a, t]) => [`music-${a}`, t])));
  for (const [name, text] of all) {
    const src = path.join(dir, `${name}.applescript`); fs.writeFileSync(src, text);
    assert.doesNotThrow(() => execFileSync('osacompile', ['-o', path.join(dir, `${name}.scpt`), src], { stdio: 'pipe' }), name);
  }
});
