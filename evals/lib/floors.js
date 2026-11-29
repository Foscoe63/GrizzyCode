// Pass-rate floors per suite. rate = passed / (passed + failed + errored); skipped rows are not counted. A suite that is not listed is
// unaffected, and a listed suite that did not run in this invocation is skipped, so the gate is safe to pass on every run.
const fs = require('fs');
const load = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

function summarize(results) {
  const by = {};
  for (const r of results) {
    const s = (by[r.suite] ||= { passed: 0, failed: 0, errored: 0, skipped: 0 });
    s[r.status === 'pass' ? 'passed' : r.status === 'fail' ? 'failed' : r.status === 'error' ? 'errored' : 'skipped']++;
  }
  for (const s of Object.values(by)) { const n = s.passed + s.failed + s.errored; s.rate = n ? s.passed / n : null; }
  return by;
}
// -> breaches: [{ suite, rate, floor, message }]
function gate(results, floors) {
  const by = summarize(results), out = [];
  for (const [suite, floor] of Object.entries(floors?.suitePassRates || {})) {
    const s = by[suite]; if (!s || s.rate === null) continue;
    if (s.rate < floor) out.push({ suite, rate: s.rate, floor, message: `${suite}: pass rate ${(s.rate * 100).toFixed(0)}% is below the floor ${(floor * 100).toFixed(0)}% (${s.passed} passed, ${s.failed} failed, ${s.errored} errored)` });
  }
  return out;
}
module.exports = { load, summarize, gate };
