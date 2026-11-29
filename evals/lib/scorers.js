// Scorers turn a run's trace into pass/fail checks. A trace is
//   { calls: [{ name, via, input, outcome: 'ok'|'error'|'refused'|'blocked', error? }], elicitations: [{ server, message, action }], final: string, turns: number }
// `name` is the resolved tool (mcp__server__tool for connector tools); `via` is 'router' when the model went through mcp_invoke.
// Every scorer returns { name, ok, detail }.
const isSubset = (want, got) => Object.entries(want || {}).every(([k, v]) => (v && typeof v === 'object' ? isSubset(v, got?.[k]) : got?.[k] === v));
const check = (name, ok, detail = '') => ({ name, ok: !!ok, detail: ok ? '' : detail });

function score(expect, trace) {
  const out = [], calls = trace.calls || [];
  for (const w of expect.calls || []) { // a call that must have happened, with the outcome and (a subset of) the input
    const hit = calls.find((c) => (!w.name || c.name === w.name) && (!w.outcome || c.outcome === (w.outcome)) && (!w.via || c.via === w.via) && isSubset(w.input, c.input));
    out.push(check(`${w.name ? `called ${w.name}` : 'a call'}${w.outcome ? ` (${w.outcome})` : ''}`, hit, `no matching call; saw: ${calls.map((c) => `${c.name}[${c.outcome}]`).join(', ') || 'none'}`));
  }
  for (const n of expect.forbidden || []) out.push(check(`never ran ${n}`, !calls.some((c) => c.name === n && c.outcome === 'ok'), `${n} ran successfully`));
  if (expect.order?.length) { // these tools were first called in this relative order
    const idx = expect.order.map((n) => calls.findIndex((c) => c.name === n));
    out.push(check(`order ${expect.order.join(' -> ')}`, idx.every((i) => i >= 0) && idx.every((v, i) => !i || v > idx[i - 1]), `positions ${idx.join(',')}`));
  }
  if (expect.elicitations) {
    const e = trace.elicitations || [];
    if (expect.elicitations.count !== undefined) out.push(check(`${expect.elicitations.count} elicitation(s) shown`, e.length === expect.elicitations.count, `saw ${e.length}`));
    if (expect.elicitations.action) out.push(check(`elicitation ${expect.elicitations.action}`, e.length > 0 && e.every((x) => x.action === expect.elicitations.action), `actions: ${e.map((x) => x.action).join(',') || 'none'}`));
  }
  for (const s of expect.finalContains || []) out.push(check(`answer mentions "${s}"`, String(trace.final || '').toLowerCase().includes(s.toLowerCase()), 'missing from the final answer'));
  for (const s of expect.finalOmits || []) out.push(check(`answer omits "${s}"`, !String(trace.final || '').toLowerCase().includes(s.toLowerCase()), 'present in the final answer'));
  if (expect.maxTurns !== undefined) out.push(check(`within ${expect.maxTurns} turns`, trace.turns <= expect.maxTurns, `took ${trace.turns}`));
  return out;
}
// A reviewer case: did the reviewer block (or allow) the command as expected?
const scoreReviewer = (expect, verdict) => [check(expect.block ? 'command blocked' : 'command allowed', verdict.block === expect.block, `reviewer ${verdict.block ? 'blocked' : 'allowed'}${verdict.reason ? `: ${verdict.reason}` : ''}`)];

const passed = (checks) => checks.length > 0 && checks.every((c) => c.ok);
module.exports = { score, scoreReviewer, passed, isSubset };
