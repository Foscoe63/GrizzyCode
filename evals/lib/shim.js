// The app modules the harness reuses (savings, mcp-input, reviewer, mcp) load outside Electron once `electron` is stubbed.
// The stub points the data folder at a throwaway temp dir so an eval can never read or write the user's real GrizzyCode data.
const Module = require('module');
const os = require('os'), fs = require('fs'), path = require('path');
let installed = null;
function install() {
  if (installed) return installed;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-evals-'));
  const _load = Module._load;
  Module._load = function (r, ...a) { return r === 'electron' ? { app: { getPath: () => dir, getVersion: () => '0.0.0-evals' } } : _load.call(this, r, ...a); };
  return (installed = dir);
}
module.exports = { install };
