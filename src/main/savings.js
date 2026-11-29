// Token savers, built in: (1) an MCP tool router that sends a short catalog instead of every tool schema,
// (2) compression of oversized tool output (the original is kept locally and the model can fetch it back),
// (3) compaction of old conversation turns into a summary, with pinned facts that always survive,
// and the running tally of what each one saved. Token figures are estimates (about 4 characters per token).
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');

const tok = (x) => Math.ceil((typeof x === 'string' ? x : JSON.stringify(x ?? '')).length / 4);
const on = (s, k, d) => (s[k] === undefined ? d : !!s[k]);
const num = (s, k, d, lo, hi) => { const v = Number(s[k]); return Number.isFinite(v) && v > 0 ? Math.max(lo, Math.min(hi, v)) : d; };

// ---------- stats ----------
const statsFile = () => path.join(store.root(), 'savings.json');
const EMPTY = () => ({ router: 0, outputs: 0, compact: 0, routerRequests: 0, outputsCompressed: 0, compactions: 0, since: Date.now() });
function totals() { try { return { ...EMPTY(), ...JSON.parse(fs.readFileSync(statsFile(), 'utf8')) }; } catch { return EMPTY(); } }
function resetStats() { fs.mkdirSync(store.root(), { recursive: true }); fs.writeFileSync(statsFile(), JSON.stringify(EMPTY())); return totals(); }
// conv.savings is the per-conversation tally; `conv` is the object the caller later saves.
function record(conv, kind, tokens, countKey) {
  if (!(tokens > 0)) return;
  const t = totals(); t[kind] += tokens; if (countKey) t[countKey] += 1;
  try { fs.mkdirSync(store.root(), { recursive: true }); fs.writeFileSync(statsFile(), JSON.stringify(t)); } catch {}
  if (conv) { const c = (conv.savings ||= { router: 0, outputs: 0, compact: 0 }); c[kind] = (c[kind] || 0) + tokens; }
}
const stats = (conv) => ({ total: totals(), conversation: conv?.savings || { router: 0, outputs: 0, compact: 0 } });

// ---------- 1. MCP tool router ----------
const ROUTER_MIN_TOOLS = 6; // below this the catalog saves nothing worth the extra hop
const routerDefs = [
  { name: 'mcp_tools', description: 'Look up connector (MCP) tools. With no arguments lists every connector and its tools. With "server" lists that server\'s tools; add "tools" (names) to get their full parameter schemas. Call this before mcp_invoke when you do not know a tool\'s parameters.',
    input_schema: { type: 'object', properties: { server: { type: 'string' }, tools: { type: 'array', items: { type: 'string' } } } } },
  { name: 'mcp_invoke', description: 'Call a connector tool by its name from the catalog (for example "github__list_issues" or "mcp__github__list_issues") with its input object.',
    input_schema: { type: 'object', properties: { tool: { type: 'string' }, input: { type: 'object' } }, required: ['tool'] } },
];
// mcp__server__tool -> { server, tool }. mcp.js knows the running servers, so a connector saved before "__" was banned in names ("old__srv") still splits correctly.
const split = (full) => require('./mcp').splitName(full);
function catalog(mcpDefs) {
  const by = new Map();
  for (const d of mcpDefs) { const { server, tool } = split(d.name); (by.get(server) || by.set(server, []).get(server)).push([tool, String(d.description || '').replace(/^\[[^\]]*\]\s*/, '').replace(/\s+/g, ' ').slice(0, 70)]); }
  return '\n\nConnector (MCP) tools are not listed individually to save context. Use mcp_tools to see parameter schemas and mcp_invoke to call one. Catalog:\n' +
    [...by].map(([srv, ts]) => ts.length > 8 ? `- ${srv} (${ts.length} tools; mcp_tools with server "${srv}" gives descriptions): ${ts.map(([n]) => n).join(', ')}` : `- ${srv}: ${ts.map(([n, d]) => (d ? `${n} (${d.slice(0, 50)})` : n)).join('; ')}`).join('\n');
}
// -> { defs: tool definitions to send, exec: the full list used to validate a call, system: text to add, active }
function routeMcp(mcpDefs, s, conv) {
  if (!on(s, 'saveRouter', true) || mcpDefs.length < ROUTER_MIN_TOOLS) return { defs: mcpDefs, extra: [], system: '', active: false };
  const system = catalog(mcpDefs);
  const saved = tok(mcpDefs) - tok(routerDefs) - tok(system);
  if (saved <= 0) return { defs: mcpDefs, extra: [], system: '', active: false };
  record(conv, 'router', saved, 'routerRequests');
  return { defs: routerDefs, extra: [], system, active: true };
}
// What mcp_tools returns.
function describeTools(mcpDefs, input = {}) {
  const server = String(input.server || '').trim(), want = Array.isArray(input.tools) ? input.tools.map(String) : [];
  const rows = mcpDefs.map((d) => ({ ...split(d.name), d })).filter((r) => !server || r.server === server);
  if (server && !rows.length) return `ERROR: no connector named "${server}". Connectors: ${[...new Set(mcpDefs.map((d) => split(d.name).server))].join(', ')}`;
  if (!want.length) return rows.map((r) => `${r.server}__${r.tool}: ${String(r.d.description || '').replace(/^\[[^\]]*\]\s*/, '').slice(0, 200)}`).join('\n') || 'No connector tools are available.';
  const pick = rows.filter((r) => want.some((w) => w === r.tool || w === `${r.server}__${r.tool}` || w === r.d.name));
  if (!pick.length) return `ERROR: none of those tools exist${server ? ` on ${server}` : ''}. Call mcp_tools without "tools" to list them.`;
  return pick.map((r) => JSON.stringify({ tool: r.d.name, description: r.d.description, input_schema: r.d.input_schema }, null, 1)).join('\n\n');
}
// mcp_invoke -> the call it stands for (so permissions, approval cards and mods see the real tool). Returns null if it is not a router call.
// Models write "rea.inspect_artifact", "rea/inspect_artifact" or "rea:inspect_artifact"; the real name is "rea__inspect_artifact".
const normName = (n) => String(n || '').trim().replace(/^mcp[._/:]+/, 'mcp__').replace(/^([A-Za-z0-9-]+)[./:]+(?=[A-Za-z0-9_])/, '$1__');
function unwrapInvoke(call, mcpDefs) {
  if (call.name !== 'mcp_invoke') return null;
  let t = String(call.input?.tool || '').trim();
  if (!mcpDefs.some((d) => d.name === t || d.name === `mcp__${t}` || d.name.replace(/^mcp__/, '') === t)) t = normName(t);
  const real = mcpDefs.find((d) => d.name === t || d.name === `mcp__${t}` || d.name.replace(/^mcp__/, '') === t);
  if (!real) {
    const { server } = split(t.startsWith('mcp__') ? t : `mcp__${t}`);
    const known = [...new Set(mcpDefs.map((d) => split(d.name).server))];
    throw new Error(`Unknown connector tool "${t}". ${server && !known.includes(server) ? `There is no connector named "${server}"; connectors are: ${known.join(', ') || 'none'}. ` : ''}Built-in tools (todo_write, read_file, grep, ...) are called directly, not through mcp_invoke. Call mcp_tools to list connector tools.`);
  }
  return { ...call, name: real.name, input: call.input?.input && typeof call.input.input === 'object' ? call.input.input : {} };
}

// A model that names a connector tool directly ("inspect_desktop_application", "hindsight__recall") instead of going through mcp_invoke:
// run the real tool when exactly one connector tool matches. Returns null when the name is not a connector tool.
function resolveBare(call, mcpDefs) {
  const raw = String(call.name || '');
  if (!raw || raw === 'mcp_invoke' || raw === 'mcp_tools' || mcpDefs.some((d) => d.name === raw)) return null;
  const n = normName(raw);
  const hits = mcpDefs.filter((d) => d.name === n || d.name === `mcp__${n}` || split(d.name).tool === n || split(d.name).tool === raw);
  return hits.length === 1 ? { ...call, name: hits[0].name } : null;
}
// Extra hint for a tool name that does not exist: connector tools are reached through mcp_invoke.
const unknownToolHint = (name, mcpDefs) => (mcpDefs.length ? ` If you meant a connector tool, call mcp_tools to list them and mcp_invoke with {"tool": "<server>__<tool>", "input": {...}} — "${name}" is not a tool name.` : '');

// ---------- 2. Output compression ----------
const outDir = () => path.join(store.root(), 'outputs');
const retrieveDef = { name: 'retrieve_output', description: 'Read back a tool output that was compressed to save context. Give the id from the note; optionally "pattern" (regex, returns matching lines with context), or "offset"/"limit" (1-based line range).',
  input_schema: { type: 'object', properties: { id: { type: 'string' }, pattern: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['id'] } };
const EXEMPT = new Set(['read_file', 'retrieve_output', 'mcp_tools', 'delegate_agent', 'message_agent', 'exit_plan_mode', 'use_skill', 'pin_fact', 'save_memory', 'write_file', 'edit_file']);
const SIGNAL = /\b(error|errors|fail|failed|failure|fatal|exception|panic|traceback|warn|warning|denied|refused|timeout|timed out|cannot|undefined|not found)\b/i;

function dedupeLines(lines) {
  const out = []; let prev = null, n = 0;
  const flush = () => { if (prev !== null) out.push(n > 1 ? `${prev}  [×${n}]` : prev); };
  for (const l of lines) { if (l === prev) n++; else { flush(); prev = l; n = 1; } }
  flush(); return out;
}
function crushJson(v, depth = 0) {
  if (Array.isArray(v)) { const keep = v.slice(0, 5).map((x) => crushJson(x, depth + 1)); return v.length > 5 ? [...keep, `… ${v.length - 5} more items`] : keep; }
  if (v && typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = depth > 6 ? '…' : crushJson(x, depth + 1); return o; }
  if (typeof v === 'string' && v.length > 300) return v.slice(0, 280) + `…[+${v.length - 280} chars]`;
  return v;
}
function crushText(text, target) {
  let lines = dedupeLines(text.split('\n').map((l) => (l.length > 400 ? l.slice(0, 380) + `…[+${l.length - 380} chars]` : l)));
  let joined = lines.join('\n'); if (joined.length <= target) return joined;
  const headN = Math.max(10, Math.floor(target / 160)), tailN = Math.max(10, Math.floor(target / 240));
  const head = lines.slice(0, headN), tail = lines.slice(-tailN), mid = lines.slice(headN, Math.max(headN, lines.length - tailN));
  let budget = Math.floor(target * 0.35); const sig = [];
  for (const l of mid) { if (SIGNAL.test(l) && budget > 0) { sig.push(l); budget -= l.length + 1; } }
  const skipped = mid.length - sig.length;
  return [...head, `… [${skipped} lines omitted${sig.length ? '; lines that look like errors or warnings kept below' : ''}] …`, ...sig, ...(sig.length ? ['… [end of kept lines] …'] : []), ...tail].join('\n');
}
function keep(id, text) {
  fs.mkdirSync(outDir(), { recursive: true }); fs.writeFileSync(path.join(outDir(), id + '.txt'), text);
  try { // keep the newest 300 and nothing older than 14 days
    const files = fs.readdirSync(outDir()).filter((f) => f.endsWith('.txt')).map((f) => ({ f, t: fs.statSync(path.join(outDir(), f)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const x of files.slice(300)) fs.rmSync(path.join(outDir(), x.f), { force: true });
    for (const x of files) if (Date.now() - x.t > 14 * 86400000) fs.rmSync(path.join(outDir(), x.f), { force: true });
  } catch {}
}
// Returns the text the model should see. Short outputs, errors and exempt tools pass through unchanged.
function compressOutput(conv, name, out, s) {
  const text = String(out ?? '');
  const limit = num(s, 'saveOutputChars', 12000, 2000, 200000);
  if (!on(s, 'saveOutputs', true) || EXEMPT.has(name) || text.length <= limit) return text;
  const target = Math.min(5000, Math.floor(limit / 2));
  let body = null;
  const t = text.trim();
  if (/^[[{]/.test(t)) { try { body = JSON.stringify(crushJson(JSON.parse(t)), null, 1); if (body.length > target * 1.5) body = null; } catch { body = null; } }
  if (body === null) body = crushText(text, target);
  const id = 'out_' + crypto.randomBytes(4).toString('hex');
  const note = `\n\n[Output compressed: ${text.length.toLocaleString('en-US')} → ${body.length.toLocaleString('en-US')} characters to save context. Full text saved as ${id}; call retrieve_output with id "${id}" (optionally "pattern", or "offset" and "limit" lines) to read more.]`;
  if (body.length + note.length >= text.length) return text;
  try { keep(id, text); } catch { return text; } // never hide output we could not save
  record(conv, 'outputs', tok(text) - tok(body + note), 'outputsCompressed');
  return body + note;
}
function retrieve(input = {}) {
  const id = String(input.id || '').trim();
  if (!/^out_[0-9a-f]{8}$/.test(id)) return 'ERROR: that is not a saved output id.';
  let text; try { text = fs.readFileSync(path.join(outDir(), id + '.txt'), 'utf8'); } catch { return 'ERROR: that output is no longer available (saved outputs are kept for up to 14 days).'; }
  const lines = text.split('\n');
  if (input.pattern) {
    let re; try { re = new RegExp(String(input.pattern), 'i'); } catch { return 'ERROR: the pattern is not a valid regular expression.'; }
    const hits = []; lines.forEach((l, i) => { if (re.test(l)) hits.push(i); });
    if (!hits.length) return `No lines match /${input.pattern}/ (${lines.length} lines in total).`;
    const shown = new Set(); for (const i of hits.slice(0, 60)) for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) shown.add(j);
    let o = '', last = -2; for (const j of [...shown].sort((a, b) => a - b)) { if (j !== last + 1) o += '--\n'; o += `${j + 1}: ${lines[j]}\n`; last = j; }
    return `${hits.length} matching line(s)${hits.length > 60 ? ' (first 60 shown)' : ''}:\n${o}`.slice(0, 30000);
  }
  const off = Math.max(1, Number(input.offset) || 1), lim = Math.max(1, Math.min(2000, Number(input.limit) || 300));
  const part = lines.slice(off - 1, off - 1 + lim).join('\n');
  return `${part.length > 30000 ? part.slice(0, 30000) + '\n…[truncated]' : part}\n\n[lines ${off}–${Math.min(lines.length, off + lim - 1)} of ${lines.length}]`;
}

// ---------- 3. Pinned facts and history compaction ----------
const pinDef = { name: 'pin_fact', description: 'Pin one short fact that must survive conversation compaction (a decision, a constraint, an id, a path, a user preference for this task). Use sparingly.',
  input_schema: { type: 'object', properties: { fact: { type: 'string' } }, required: ['fact'] } };
const MAX_PINS = 40;
function pins(convId) { try { return store.getConversation(convId).pinned || []; } catch { return []; } }
function pin(convId, fact) {
  fact = String(fact || '').replace(/\s+/g, ' ').trim().slice(0, 400); if (!fact) return { error: 'Nothing to pin.' };
  const c = store.getConversation(convId); const l = c.pinned || [];
  if (l.some((x) => x.toLowerCase() === fact.toLowerCase())) return { ok: true, pinned: l, duplicate: true };
  if (l.length >= MAX_PINS) return { error: `You can pin up to ${MAX_PINS} facts. Unpin one first.` };
  c.pinned = [...l, fact]; store.saveConversation(c); return { ok: true, pinned: c.pinned };
}
function unpin(convId, index) { const c = store.getConversation(convId); const l = [...(c.pinned || [])]; if (!(index >= 0 && index < l.length)) return { error: 'No such pinned fact.' }; l.splice(index, 1); c.pinned = l; store.saveConversation(c); return { ok: true, pinned: l }; }
const pinBlock = (list) => (list && list.length ? '\n\nPinned facts (always true for this conversation; never contradict or drop them):\n' + list.map((f) => `- ${f}`).join('\n') : '');

const SUMMARY_TAG = '[Summary of the earlier conversation';
const isSummary = (m) => m && m.role === 'user' && typeof m.content === 'string' && m.content.startsWith(SUMMARY_TAG);
const hasToolResult = (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result');
const noImages = (x) => (typeof x === 'string' ? x : (Array.isArray(x) ? x.map((b) => (b && b.type === 'image' ? '[image]' : b)) : x)); // images are not counted as text: base64 is not tokens
const msgTokens = (msgs) => tok(msgs.map(noImages));
function transcript(msgs) {
  const lines = [];
  for (const m of msgs) {
    const who = m.role === 'user' ? 'User' : 'Assistant';
    if (typeof m.content === 'string') { lines.push(`${who}: ${m.content.slice(0, 6000)}`); continue; }
    for (const b of m.content) {
      if (b.type === 'text') lines.push(`${who}: ${b.text.slice(0, 6000)}`);
      else if (b.type === 'tool_use') lines.push(`[tool ${b.name} ${JSON.stringify(b.input).slice(0, 400)}]`);
      else if (b.type === 'tool_result') lines.push(`[result ${String(b.content).slice(0, 500)}]`);
      else if (b.type === 'image') lines.push('[image]');
    }
  }
  const t = lines.join('\n\n'); return t.length > 240000 ? '…\n' + t.slice(-240000) : t;
}
// Index of the first message to keep, at least `keepRecent` from the end. A real user turn is the clean cut, but an
// agent run is mostly `assistant tool_use` + `user tool_result` pairs, so a long stretch of tool calls can leave no
// user turn near the end at all — that is not "not enough conversation", it just needs a different boundary. An
// assistant message works: the tool results that answer it follow it, so the pair stays in the kept tail. Cutting
// before a tool_result would strand it from the tool_use it answers, which every provider rejects, so those are never a cut.
function cutPoint(msgs, keepRecent) {
  let assistant = -1;
  for (let i = Math.max(1, msgs.length - keepRecent); i < msgs.length; i++) {
    const m = msgs[i];
    if (m.role === 'user') { if (!hasToolResult(m) && !isSummary(m)) return i; }
    else if (assistant < 0 && Array.isArray(m.content) && m.content.length) assistant = i;
  }
  return assistant;
}

// ---- deterministic digest of tool activity: what was edited, read and run, and whether it passed. No model involved. ----
const resText = (b) => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((x) => (x && x.text) || '').join('') : String(b.content ?? ''));
const resultOk = (t) => !/^ERROR/.test(t) && !/\[exit [1-9]\d*\]\s*$/.test(t.trimEnd().split('\n').slice(-2).join('\n')) && !/\[exit [1-9]/.test(t.slice(-200));
const oneLine = (x, n) => String(x ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
function digest(msgs) {
  const uses = new Map(), edited = new Map(), created = new Set(), read = new Set(), cmds = [], other = new Map(), asks = [];
  for (const m of msgs) {
    if (m.role === 'user' && typeof m.content === 'string' && !isSummary(m)) { const t = oneLine(m.content, 220); if (t && !t.startsWith('<background-result')) asks.push(t); }
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type === 'tool_use') uses.set(b.id, b);
      else if (b.type === 'text' && m.role === 'user') { const t = oneLine(b.text, 220); if (t) asks.push(t); }
      else if (b.type === 'tool_result') {
        const u = uses.get(b.tool_use_id); if (!u) continue; const ok = resultOk(resText(b)), i = u.input || {};
        if ((u.name === 'edit_file' || u.name === 'write_file') && i.path) { if (ok) { edited.set(i.path, (edited.get(i.path) || 0) + 1); if (u.name === 'write_file') created.add(i.path); } else cmds.push({ cmd: `${u.name} ${i.path}`, ok: false }); }
        else if (u.name === 'read_file' && i.path) read.add(i.path);
        else if (u.name === 'bash') cmds.push({ cmd: oneLine(i.command, 110), ok });
        else if (!['grep', 'glob', 'list_dir', 'todo_write', 'retrieve_output', 'pin_fact'].includes(u.name)) other.set(u.name, (other.get(u.name) || 0) + 1);
      }
    }
  }
  const out = [];
  if (asks.length) out.push('User requests so far:\n' + asks.slice(-6).map((a) => `- ${a}`).join('\n'));
  if (edited.size) out.push('Files edited:\n' + [...edited].slice(0, 40).map(([f, n]) => `- ${f}${created.has(f) ? ' (created)' : ''}${n > 1 ? ` ×${n}` : ''}`).join('\n') + (edited.size > 40 ? `\n- …and ${edited.size - 40} more` : ''));
  const readOnly = [...read].filter((f) => !edited.has(f)); if (readOnly.length) out.push(`Files read (not edited): ${readOnly.slice(0, 25).join(', ')}${readOnly.length > 25 ? `, …and ${readOnly.length - 25} more` : ''}`);
  if (cmds.length) { // the last run of a command decides its status, so a failure that was later fixed shows as passing
    const last = new Map(); for (const c of cmds) last.set(c.cmd, c.ok);
    const rows = [...last].slice(-25).map(([c, ok]) => `- ${ok ? 'PASS' : 'FAIL'} ${c}`); out.push('Commands run (latest result of each):\n' + rows.join('\n'));
  }
  if (other.size) out.push('Other tool calls: ' + [...other].map(([n, c]) => `${n} ×${c}`).join(', '));
  return out.join('\n\n');
}
// Under context pressure only: shorten old tool results (everything before the most recent `keepRecent` messages). The block stays,
// so every tool_use keeps its tool_result; the full text is saved and readable with retrieve_output. Returns tokens saved.
function fold(conv, s) {
  const keepRecent = num(s, 'compactKeep', 8, 2, 40), msgs = conv.messages, end = Math.max(0, msgs.length - keepRecent);
  let saved = 0;
  for (let i = 0; i < end; i++) {
    const m = msgs[i]; if (m.role !== 'user' || !Array.isArray(m.content)) continue;
    m.content = m.content.map((b) => {
      if (b.type !== 'tool_result' || typeof b.content !== 'string' || b.content.length < 700 || b.content.startsWith('[folded')) return b;
      const id = 'out_' + crypto.randomBytes(4).toString('hex');
      try { keep(id, b.content); } catch { return b; }
      const head = b.content.slice(0, 240).trimEnd(), tail = /^ERROR|\[exit [1-9]/.test(b.content) ? '\n…\n' + b.content.slice(-200).trimStart() : '';
      const next = `[folded older result, ${b.content.length.toLocaleString('en-US')} chars; retrieve_output id "${id}" to read it]\n${head}${tail}`;
      saved += tok(b.content) - tok(next); return { ...b, content: next };
    });
  }
  if (saved > 0) record(conv, 'compact', saved, null);
  return saved;
}
// summarize(prompt) -> text. Mutates conv.messages. Returns { compacted, before, after, tokensSaved } or { skipped: reason }.
async function compact(conv, s, summarize, { force = false, usedRatio = 0 } = {}) {
  const keepRecent = num(s, 'compactKeep', 8, 2, 40);
  if (!force && (!on(s, 'saveCompact', true) || usedRatio < num(s, 'compactAtPct', 60, 20, 95) / 100)) return { skipped: 'below threshold' };
  const msgs = conv.messages; const cut = cutPoint(msgs, keepRecent);
  if (cut < 3) return { skipped: 'not enough earlier conversation' };
  const older = msgs.slice(0, cut), tail = msgs.slice(cut);
  const before = msgTokens(older);
  if (before < 1500 && !force) return { skipped: 'earlier conversation is already small' };
  const prior = isSummary(older[0]) ? older[0].content : '';
  const facts = digest(prior ? older.slice(1) : older);
  const prompt = `You are compacting a long conversation so it can continue with less context. A mechanical digest of the tool activity (files edited, files read, commands and whether they passed) is already kept separately, so do NOT repeat it. Write a dense summary of only what the digest cannot capture: the user's goals and constraints, decisions made and why, the current state of the work, errors hit and how they were resolved, open questions and the next step.\n${(conv.pinned || []).length ? `\nThese facts are pinned and are added separately; do not repeat them:\n${conv.pinned.map((f) => `- ${f}`).join('\n')}\n` : ''}${prior ? `\nPrevious summary to fold in:\n${prior}\n` : ''}\n<digest>\n${facts || '(no tool activity)'}\n</digest>\n\n<earlier_conversation>\n${transcript(prior ? older.slice(1) : older)}\n</earlier_conversation>\n\nReply with the summary only, as plain text or short bullet lists, under 400 words.`;
  let text = ''; let note = '';
  try { text = String((summarize && await summarize(prompt)) || '').trim(); } catch (e) { note = ` (the summary model failed: ${e.message}; the mechanical digest stands alone)`; }
  if (text.length < 40) text = ''; // a model that returns nothing leaves the digest, which is deterministic and always available
  if (!text && !facts) return { skipped: 'nothing to summarize' };
  text = [prior && !text ? prior.slice(prior.indexOf(']') + 1).trim() : '', facts && `Mechanical digest of earlier tool activity:\n${facts}`, text && `Summary:\n${text}`].filter(Boolean).join('\n\n') + note;
  try { fs.mkdirSync(outDir(), { recursive: true }); fs.writeFileSync(path.join(outDir(), `compact-${conv.id}-${Date.now()}.json`), JSON.stringify(older)); } catch {}
  const summary = { role: 'user', content: `${SUMMARY_TAG}, written by GrizzyCode to save context. Treat it as what happened so far.]\n\n${text}` };
  // The acknowledgment is an assistant turn, so it only fits when the tail starts with a user message; starting on an
  // assistant message would put two assistant turns in a row, which providers reject — the summary alone opens those.
  const ack = tail[0] && tail[0].role === 'user' ? [{ role: 'assistant', content: 'Understood. I have the summary of the earlier conversation and will continue from it.' }] : [];
  conv.messages = [summary, ...ack, ...tail];
  const after = msgTokens(conv.messages.slice(0, ack.length + 1)); const saved = before - after;
  record(conv, 'compact', saved, 'compactions');
  return { compacted: older.length, before, after, tokensSaved: saved };
}

// Tools offered to the model: reading back compressed output (only when compression is on) and pinning facts.
const defs = (s) => [...(on(s, 'saveOutputs', true) ? [retrieveDef] : []), pinDef];
module.exports = { digest, fold, resolveBare, unknownToolHint, tok, record, stats, totals, resetStats, routeMcp, describeTools, unwrapInvoke, routerDefs, compressOutput, retrieve, retrieveDef, pinDef, pin, unpin, pins, pinBlock, compact, isSummary, cutPoint, defs, ROUTER_MIN_TOOLS, noImages };
