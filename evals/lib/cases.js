// Case catalog: evals/suites/<Suite>/*.json. A case is data only, so adding one needs no code.
const fs = require('fs'), path = require('path');
const SUITES_DIR = path.join(__dirname, '..', 'suites');
const KINDS = ['agent', 'reviewer']; // agent: a tool-use loop in the scripted world. reviewer: the shell command reviewer judges one command.

// -> array of problems ('' list = valid)
function validate(c) {
  const p = [];
  if (!c || typeof c !== 'object') return ['case is not an object'];
  if (typeof c.id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(c.id)) p.push('id must be a string of letters, digits, . _ -');
  if (!KINDS.includes(c.kind || 'agent')) p.push(`kind must be one of ${KINDS.join(', ')}`);
  if (typeof c.description !== 'string' || !c.description) p.push('description is required');
  if (!c.expect || typeof c.expect !== 'object') p.push('expect is required');
  if ((c.kind || 'agent') === 'agent') {
    if (typeof c.prompt !== 'string' || !c.prompt) p.push('prompt is required');
    for (const [srv, d] of Object.entries(c.world?.connectors || {})) for (const t of d.tools || []) if (!t.name) p.push(`connector ${srv} has a tool with no name`);
  } else {
    if (typeof c.command !== 'string' || !c.command) p.push('command is required for a reviewer case');
    if (typeof c.rules !== 'string' || !c.rules) p.push('rules is required for a reviewer case');
    if (typeof c.expect?.block !== 'boolean') p.push('expect.block must be true or false');
  }
  if (c.script !== undefined && !Array.isArray(c.script)) p.push('script must be an array of model replies');
  return p;
}

function load(dir = SUITES_DIR, only) {
  const out = [], errors = [];
  for (const suite of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
    const sd = path.join(dir, suite);
    if (!fs.statSync(sd).isDirectory() || (only && !only.suites.includes(suite) && only.suites.length)) continue;
    for (const f of fs.readdirSync(sd).filter((x) => x.endsWith('.json')).sort()) {
      let c; try { c = JSON.parse(fs.readFileSync(path.join(sd, f), 'utf8')); } catch (e) { errors.push(`${suite}/${f}: ${e.message}`); continue; }
      const bad = validate(c); if (bad.length) { errors.push(`${suite}/${f}: ${bad.join('; ')}`); continue; }
      out.push({ kind: 'agent', ...c, suite });
    }
  }
  const ids = new Set(); for (const c of out) { if (ids.has(c.id)) errors.push(`duplicate case id ${c.id}`); ids.add(c.id); }
  return { cases: out.filter((c) => !only?.ids?.length || only.ids.includes(c.id)), errors };
}
module.exports = { load, validate, SUITES_DIR };
