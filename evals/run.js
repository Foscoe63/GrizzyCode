#!/usr/bin/env node
// GrizzyCode evals: tool-use cases run against a real model (any OpenAI-compatible endpoint). Deliberately NOT part of `npm test`: they
// spend tokens. See evals/README.md.
const path = require('path'), fs = require('fs');
const cases = require('./lib/cases'), floors = require('./lib/floors'), model = require('./lib/model'), { runCase } = require('./lib/runner');

function parseArgs(argv, env = process.env) {
  const o = { suites: [], ids: [], url: env.GRIZZYCODE_EVAL_URL, key: env.GRIZZYCODE_EVAL_KEY, model: env.GRIZZYCODE_EVAL_MODEL, floors: path.join(__dirname, 'floors.json'), failOnFloor: false, list: false, out: env.GRIZZYCODE_EVAL_OUT, scriptedOnly: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], v = () => argv[++i];
    if (a === '--suite') o.suites.push(...String(v()).split(',')); else if (a === '--case') o.ids.push(...String(v()).split(','));
    else if (a === '--url') o.url = v(); else if (a === '--model') o.model = v(); else if (a === '--key') o.key = v();
    else if (a === '--floors') o.floors = v(); else if (a === '--out') o.out = v();
    else if (a === '--fail-on-floor') o.failOnFloor = true; else if (a === '--list') o.list = true; else if (a === '--scripted-only') o.scriptedOnly = true;
    else if (a === '-h' || a === '--help') o.help = true; else throw new Error(`unknown argument ${a}`);
  }
  return o;
}
const HELP = `node evals/run.js [--suite A,B] [--case id] [--url URL --model M --key K] [--fail-on-floor] [--floors file] [--out report.json] [--list]
Env: GRIZZYCODE_EVAL_URL (e.g. http://127.0.0.1:1234/v1), GRIZZYCODE_EVAL_MODEL, GRIZZYCODE_EVAL_KEY, GRIZZYCODE_EVAL_OUT.`;

async function main(argv) {
  const o = parseArgs(argv); if (o.help) { console.log(HELP); return 0; }
  const { cases: list, errors } = cases.load(undefined, { suites: o.suites, ids: o.ids });
  if (errors.length) { console.error('Invalid cases:\n  ' + errors.join('\n  ')); return 2; }
  if (o.list) { for (const c of list) console.log(`${c.suite}/${c.id}\t${c.description}`); return 0; }
  const m = o.url && o.model ? model.openai({ url: o.url, key: o.key, model: o.model }) : null;
  if (!m && !list.every((c) => c.script)) { console.error('No model: set GRIZZYCODE_EVAL_URL and GRIZZYCODE_EVAL_MODEL (and GRIZZYCODE_EVAL_KEY if the endpoint needs one). Evals spend tokens, so none run by default.'); return 2; }
  const results = [];
  for (const c of list) {
    const r = await runCase(c, m); results.push(r);
    console.log(`${{ pass: 'PASS', fail: 'FAIL', error: 'ERR ', skip: 'SKIP' }[r.status]}  ${c.suite}/${c.id}  (${r.ms}ms)`);
    for (const k of r.checks.filter((x) => !x.ok)) console.log(`      - ${k.name}: ${k.detail}`);
    if (r.error) console.log(`      ! ${r.error}`);
  }
  const sum = floors.summarize(results);
  console.log('\n' + Object.entries(sum).map(([s, v]) => `${s}: ${v.rate === null ? 'n/a' : `${(v.rate * 100).toFixed(0)}%`} (${v.passed} pass, ${v.failed} fail, ${v.errored} err, ${v.skipped} skip)`).join('\n'));
  if (o.out) fs.writeFileSync(o.out, JSON.stringify({ model: m?.name, at: new Date().toISOString(), results, summary: sum }, null, 2));
  if (o.failOnFloor) {
    const breaches = floors.gate(results, floors.load(o.floors));
    for (const b of breaches) console.error('FLOOR: ' + b.message);
    if (breaches.length) return 1;
  }
  return results.some((r) => r.status === 'error') ? 1 : 0;
}
if (require.main === module) main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { console.error(e.message); process.exit(2); });
module.exports = { parseArgs, main };
