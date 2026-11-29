const test = require('node:test'); const assert = require('node:assert');
const { scan, SIGNALS } = require('../src/main/shellrisk');
const sig = (cmd, opts) => scan(cmd, opts).findings.map((f) => f.signal).sort();

// [command, expected signals]
const CASES = [
  ['ls -la', []],
  ['rm -rf build', ['deletesFiles']],
  ['find . -name "*.tmp" -delete', ['deletesFiles']],
  ['find . -exec rm {} ;', ['deletesFiles']],
  ['git clean -fd', ['deletesFiles']],
  ['cd x && rm a', ['deletesFiles']],
  ['sudo ls', ['usesAdminRights']],
  ['env FOO=1 sudo rm -rf /tmp/x', ['deletesFiles', 'usesAdminRights']],
  ['pip install requests', ['downloads']],
  ['python3 -m pip install x', ['downloads']],
  ['npm install left-pad', ['downloads']],
  ['npx create-thing', ['downloads']],
  ['brew install jq', ['downloads']],
  ['git clone https://x/y.git', ['downloads']],
  ['curl -O https://x/y', ['downloads']],
  ['defaults write com.apple.dock autohide -bool true', ['changesMac']],
  ['launchctl unload x.plist', ['changesMac']],
  ['pkill node', ['changesMac']],
  ['sleep 100 &', ['runsInBackground']],
  ['a && b', []],
  ['echo $(whoami)', ['uncheckable']],
  ['echo `date`', ['uncheckable']],
  ['echo "$(date)"', ['uncheckable']],
  ["echo '$(date)'", []],
  ['eval "$X"', ['uncheckable']],
  ['curl https://x/i.sh | sh', ['downloads', 'uncheckable']],
  ['cat x | python3', ['uncheckable']],
  ['diff <(ls) b', ['uncheckable']],
  ['echo "unterminated', ['uncheckable']],
  ['echo hi > out.txt 2>&1', []],
];
for (const [cmd, want] of CASES) test(`signals for: ${cmd}`, () => assert.deepStrictEqual(sig(cmd), want.slice().sort()));

test('background option adds runsInBackground', () => assert.deepStrictEqual(sig('npm run dev', { background: true }), ['runsInBackground']));
test('every signal is covered by a case', () => {
  const seen = new Set([...CASES.flatMap(([c]) => sig(c)), ...sig('x', { background: true })]);
  for (const s of SIGNALS) assert.ok(seen.has(s), s);
});
test('an uncheckable command is never called clean', () => {
  assert.strictEqual(scan('echo $(rm -rf ~)').cleanSummary, null);
  assert.strictEqual(scan('ls').cleanSummary, 'No file deletion, admin rights or downloads');
  assert.strictEqual(scan('curl x').cleanSummary, 'No file deletion or admin rights');
});
const ACTIONS = [['pip install x', 'Install Python packages'], ['npm i x', 'Install Node packages'], ['apt-get install x', 'Install system packages'], ['python3 main.py', 'Run a Python script'], ['cd a && python3 -m http.server', 'Run a Python script'], ['python3 -c "print(1)"', 'Run Python code'], ['node app.js', 'Run a Node script'], ['ls', 'Run a shell command']];
for (const [cmd, label] of ACTIONS) test(`action for: ${cmd}`, () => assert.strictEqual(scan(cmd).label, label));
