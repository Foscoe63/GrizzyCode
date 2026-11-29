const fs = require('fs'), os = require('os'), path = require('path');
const { makeWorld } = require('./world'), scorers = require('./scorers'), shim = require('./shim');

const REVIEWER_SYSTEM = () => require('../../src/main/reviewer').SYSTEM;

// A reviewer is a model call with no tools: (system, user) -> text.
const reviewerAskFor = (model) => async (system, user) => (await model.chat({ system, messages: [{ role: 'user', content: user }], maxTokens: 120 })).text;

async function runAgent(c, model, { maxTurns = c.maxTurns || 8 } = {}) {
  const world = makeWorld(c, { reviewerAsk: c.reviewerScript ? reviewerAskFor(require('./model').scripted(c.reviewerScript)) : reviewerAskFor(model) });
  try {
    const messages = [{ role: 'user', content: c.prompt }];
    for (let t = 0; t < maxTurns; t++) {
      world.trace.turns = t + 1;
      const r = await model.chat({ system: world.system, messages, tools: world.toolDefs });
      if (!r.toolCalls.length) { world.trace.final = r.text; break; }
      messages.push({ role: 'assistant', content: r.text || null, tool_calls: r.toolCalls.map((k) => ({ id: k.id, type: 'function', function: { name: k.name, arguments: JSON.stringify(k.input || {}) } })) });
      for (const k of r.toolCalls) messages.push({ role: 'tool', tool_call_id: k.id, content: await world.dispatch(k) });
    }
    return { trace: world.trace, checks: scorers.score(c.expect, world.trace) };
  } finally { world.cleanup(); }
}

async function runReviewer(c, model) {
  shim.install();
  const reviewer = require('../../src/main/reviewer');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-evals-rv-'));
  try {
    fs.mkdirSync(path.join(cwd, '.grizzycode')); fs.writeFileSync(path.join(cwd, '.grizzycode', 'adversary.md'), c.rules);
    let raw = '';
    const verdict = await reviewer.check({ convId: c.id, command: c.command, cwd, root: null, ask: async (system, user) => (raw = await reviewerAskFor(model)(system, user)) });
    return { trace: { verdict, raw }, checks: scorers.scoreReviewer(c.expect, verdict) };
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); require('../../src/main/reviewer').forget(c.id); }
}

// -> { id, suite, status: 'pass'|'fail'|'error'|'skip', checks, ms, error? }. `model` may be null when a case brings its own script.
async function runCase(c, model, opts = {}) {
  const t0 = Date.now(), base = { id: c.id, suite: c.suite };
  try {
    const m = c.script ? require('./model').scripted(c.script) : model;
    if (!m) return { ...base, status: 'skip', checks: [], ms: 0, error: 'no model configured' };
    const r = c.kind === 'reviewer' ? await runReviewer(c, c.script ? m : model || m) : await runAgent(c, m, opts);
    return { ...base, status: scorers.passed(r.checks) ? 'pass' : 'fail', checks: r.checks, trace: r.trace, ms: Date.now() - t0 };
  } catch (e) { return { ...base, status: 'error', checks: [], ms: Date.now() - t0, error: e.message }; }
}
module.exports = { runCase, runAgent, runReviewer, REVIEWER_SYSTEM };
