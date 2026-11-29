// The scripted world a case runs in. Routing, name repair, schema lookup, elicitation answers and the shell reviewer are the app's REAL code
// (src/main/savings.js, mcp-input.js, reviewer.js, tools.js); only the connectors and the person are scripted. Nothing is executed:
// a shell command the model runs gets canned output, and connector tools return their `result` text.
const fs = require('fs'), os = require('os'), path = require('path');
const shim = require('./shim');

function makeWorld(c, { reviewerAsk } = {}) {
  shim.install();
  const savings = require('../../src/main/savings'), tools = require('../../src/main/tools');
  const input = require('../../src/main/mcp-input'), reviewer = require('../../src/main/reviewer');
  const w = c.world || {}, specs = new Map(), defs = [];
  for (const [server, d] of Object.entries(w.connectors || {})) for (const t of d.tools || []) {
    const name = `mcp__${server}__${t.name}`; specs.set(name, { ...t, server });
    if (!t.hidden) defs.push({ name, description: `[${server}] ${t.description || ''}`, input_schema: t.inputSchema || { type: 'object', properties: {} } });
  }
  const builtin = tools.publicDefs('code', 'default', { capShell: !!w.shell, capEdit: false, capSkills: false, capAgents: false, memoryEnabled: false }, {}).filter((d) => ['bash'].includes(d.name));
  const route = savings.routeMcp(defs, { saveRouter: w.router !== false }, {});
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-evals-work-')); // the reviewer reads its rules from <cwd>/.grizzycode/adversary.md
  if (w.reviewRules) { fs.mkdirSync(path.join(work, '.grizzycode')); fs.writeFileSync(path.join(work, '.grizzycode', 'adversary.md'), w.reviewRules); }
  const trace = { calls: [], elicitations: [], final: '', turns: 0 };
  const person = w.person || { action: 'decline' }; // what the person answers when a connector asks a question
  input.setUI({ ask: async (_ctx, p) => { if (p.elicit) trace.elicitations.push({ server: p.elicit.server, message: p.elicit.message, action: person.action }); return person; } });

  const system = `You are a coding assistant with tools. Be brief.${route.system}${w.system ? `\n\n${w.system}` : ''}`;
  const toolDefs = [...builtin, ...route.defs];

  async function dispatch(call) {
    const rec = { name: call.name, input: call.input || {}, via: 'direct', outcome: 'ok' };
    trace.calls.push(rec);
    const refuse = (e, outcome = 'refused') => { rec.outcome = outcome; rec.error = e.message || String(e); return `ERROR: ${rec.error}`; };
    try {
      if (call.name === 'mcp_tools') return savings.describeTools(defs, call.input);
      let real = call; const routed = savings.unwrapInvoke(call, defs);
      if (routed) { real = routed; rec.via = 'router'; rec.name = real.name; rec.input = real.input; }
      else if (!toolDefs.some((t) => t.name === call.name) && (real = savings.resolveBare(call, defs) || call) !== call) { rec.name = real.name; }
      if (!real.name.startsWith('mcp__')) {
        if (!toolDefs.some((t) => t.name === real.name)) return refuse(new Error(`Tool "${real.name}" is not enabled.${savings.unknownToolHint(real.name, defs)}`));
        if (real.name === 'bash') { // the reviewer (a model reading the user's rules) gets a say before a command runs
          const v = await reviewer.check({ convId: c.id, command: String(real.input.command || ''), cwd: work, root: null, ask: reviewerAsk });
          if (v.block) return refuse(new Error(`Blocked by the command reviewer: ${v.reason}. Do not retry this command; choose another approach or tell the user what you could not do.`), 'blocked');
          return (w.shell?.output || '(command not executed in evals)');
        }
        return refuse(new Error(`Tool "${real.name}" is not part of this eval world.`));
      }
      const spec = specs.get(real.name);
      if (!spec) return refuse(new Error(`Connector tool ${real.name} does not exist.`));
      if (spec.elicit) { // the connector asks the person a question mid-call, through the app's real elicitation handler
        const r = await input.respond({ name: spec.server }, 'elicitation/create', { message: spec.elicit.message, requestedSchema: spec.elicit.schema }, { convId: c.id, emit() {} });
        return `${spec.elicit.resultPrefix || 'answered: '}${JSON.stringify(r)}`;
      }
      return String(spec.result ?? 'ok');
    } catch (e) { return refuse(e, /^Unknown connector tool|^Tool .* not enabled/.test(e.message) ? 'refused' : 'error'); } // the app turns these into a tool error the model sees
  }
  return { system, toolDefs, trace, dispatch, work, cleanup: () => fs.rmSync(work, { recursive: true, force: true }) };
}
module.exports = { makeWorld };
