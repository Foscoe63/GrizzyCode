// Repair layer: turns what a model *wrote* into what a tool *accepts*. Local and smaller models rarely emit the exact tool
// name and argument keys of the schema, and some write tool calls as plain text instead of using the API's tool-call channel.
// Three rules, all conservative (a repair is only made when the intent is unambiguous):
//  1. one alias table: `read`, `cat`, `view` -> read_file, resolved against the tools actually offered this turn;
//  2. argument coercion: `file_path` for `path`, "true" for true, "10" for 10, file:// in front of a path, JSON in a string;
//  3. a text tool-call parser: <tool_call>{json}</tool_call>, <function=name><parameter=k>v</parameter></function>,
//     [TOOL_CALLS][...] and a bare/fenced {"name":..., "arguments":...} object become real tool_use blocks.
const { randomUUID } = require('crypto');

// First entry is the canonical name; the rest are spellings that resolve to it.
const NAME_GROUPS = [
  ['read_file', 'file_read', 'read', 'cat', 'view', 'view_file', 'open_file', 'read_text_file', 'get_file_contents'],
  ['write_file', 'file_write', 'create_file', 'save_file', 'write', 'write_to_file', 'create', 'overwrite_file'],
  ['edit_file', 'file_edit', 'edit', 'str_replace', 'str_replace_editor', 'replace_in_file', 'edit_block', 'apply_edit', 'multi_edit', 'multiedit'],
  ['list_dir', 'list_files', 'list_directory', 'ls', 'dir', 'listdir', 'list_folder', 'file_list'],
  ['grep', 'search_code', 'code_search', 'search', 'ripgrep', 'rg', 'text_search', 'find_in_files', 'search_files'],
  ['glob', 'find_files', 'find', 'glob_files', 'file_search', 'find_file'],
  ['bash', 'run_command', 'shell', 'sh', 'zsh', 'run', 'exec', 'execute', 'execute_command', 'run_shell_command', 'run_terminal_cmd', 'terminal', 'terminal_command'],
  ['web_fetch', 'fetch', 'fetch_url', 'http_get', 'get_url', 'open_url'],
  ['web_search', 'search_web', 'internet_search'],
  ['todo_write', 'todo', 'todowrite', 'update_todos', 'todo_list'],
  ['use_skill', 'skill', 'load_skill', 'skill_load'],
  ['save_memory', 'memory_store', 'remember'],
  ['retrieve_output', 'recall_output'],
];
const NAME_MAP = new Map();
for (const g of NAME_GROUPS) for (const n of g) NAME_MAP.set(n, g[0]);
const squash = (n) => String(n || '').trim().toLowerCase().replace(/[\s-]+/g, '_');

// Per canonical tool: schema key <- spellings models use for it.
const KEY_ALIASES = {
  path: ['file_path', 'filepath', 'filePath', 'file', 'filename', 'file_name', 'target_file', 'target', 'dir', 'directory', 'folder', 'dir_path', 'directory_path'],
  content: ['text', 'contents', 'file_text', 'file_content', 'data', 'body'],
  old_string: ['old_str', 'old_text', 'oldString', 'old', 'search', 'find', 'original', 'before'],
  new_string: ['new_str', 'new_text', 'newString', 'new', 'replace', 'replacement', 'after'],
  replace_all: ['all', 'replaceAll', 'global'],
  command: ['cmd', 'script', 'shell_command', 'cmdline', 'command_line'],
  pattern: ['query', 'regex', 'search', 'q', 'glob_pattern', 'regexp', 'expression'],
  glob: ['include', 'file_pattern', 'files', 'file_glob'],
  offset: ['start_line', 'start', 'line', 'from'],
  limit: ['lines', 'num_lines', 'max_lines', 'count', 'n'],
  url: ['uri', 'link', 'href', 'address'],
  query: ['q', 'search_query', 'search', 'text', 'terms'],
  id: ['name', 'skill', 'skill_id', 'skill_name'],
  todos: ['todo', 'items', 'list', 'tasks', 'todo_list'],
  text: ['fact', 'memory', 'content', 'note'],
  fact: ['text', 'note'],
  input: ['arguments', 'args', 'params', 'parameters'],
  tool: ['name', 'tool_name', 'function'],
};

// Resolve a name the model wrote to a tool that is actually offered. `names` is a Set/array of real tool names.
// Returns the real name, or null when nothing matches unambiguously.
function resolveName(raw, names) {
  const set = names instanceof Set ? names : new Set(names);
  const n = String(raw || '').trim();
  if (!n) return null;
  if (set.has(n)) return n;
  const sq = squash(n);
  if (set.has(sq)) return sq;
  const canon = NAME_MAP.get(sq) || NAME_MAP.get(n);
  if (canon && set.has(canon)) return canon;
  if (canon) { // an alias group member the offered list names directly (e.g. the model says `read`, the tools offer `file_read`)
    for (const m of NAME_GROUPS.find((g) => g[0] === canon) || []) if (set.has(m)) return m;
  }
  // "functions.read_file", "tool.read_file", "default_api:read_file"
  const bare = sq.replace(/^(?:functions?|tools?|default_api|api)[._:/]+/, '');
  if (bare !== sq) return resolveName(bare, set);
  // case-insensitive / ignore underscores: "ReadFile" -> read_file
  const flat = (x) => String(x).toLowerCase().replace(/[^a-z0-9]/g, '');
  const hits = [...set].filter((x) => flat(x) === flat(n));
  return hits.length === 1 ? hits[0] : null;
}

const toStr = (v) => (typeof v === 'string' ? v : v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));
function coerceValue(v, type) {
  if (type === 'integer' || type === 'number') {
    if (typeof v === 'string' && /^\s*-?\d+(\.\d+)?\s*$/.test(v)) return type === 'integer' ? Math.trunc(Number(v)) : Number(v);
    return v;
  }
  if (type === 'boolean') {
    if (typeof v === 'string') { const t = v.trim().toLowerCase(); if (t === 'true' || t === 'yes' || t === '1') return true; if (t === 'false' || t === 'no' || t === '0') return false; }
    if (v === 1) return true; if (v === 0) return false;
    return v;
  }
  if (type === 'string') return typeof v === 'number' || typeof v === 'boolean' ? String(v) : v;
  if (type === 'array' || type === 'object') {
    if (typeof v === 'string') { try { const j = JSON.parse(v); if (type === 'array' ? Array.isArray(j) : j && typeof j === 'object' && !Array.isArray(j)) return j; } catch {} }
    if (type === 'array' && v && typeof v === 'object' && !Array.isArray(v)) return [v]; // a single object where a list was wanted
    return v;
  }
  return v;
}

// Fix the arguments of one call against the tool's input_schema. Never throws; unknown keys are left alone.
function coerceInput(input, schema) {
  let inp = input;
  if (typeof inp === 'string') { try { inp = JSON.parse(inp); } catch { inp = {}; } }
  if (!inp || typeof inp !== 'object' || Array.isArray(inp)) inp = {};
  const props = schema && schema.properties ? schema.properties : null;
  if (!props) return inp;
  let out = { ...inp };
  // {"arguments": {...}} wrapped around the real input
  for (const w of ['arguments', 'parameters', 'args']) {
    if (!(w in props) && out[w] && typeof out[w] === 'object' && !Array.isArray(out[w]) && Object.keys(out).length === 1) out = { ...out[w] };
  }
  for (const key of Object.keys(props)) {
    if (out[key] !== undefined) continue;
    for (const alt of KEY_ALIASES[key] || []) {
      if (alt in props || out[alt] === undefined) continue; // never steal a key the schema itself defines
      out[key] = out[alt]; delete out[alt]; break;
    }
  }
  for (const [key, spec] of Object.entries(props)) {
    if (out[key] === undefined || out[key] === null) { if (out[key] === null) delete out[key]; continue; }
    const t = Array.isArray(spec?.type) ? spec.type[0] : spec?.type;
    if (t) out[key] = coerceValue(out[key], t);
    if (t === 'string' && typeof out[key] === 'string' && /(^|_)(path|file|dir)$/i.test(key)) out[key] = out[key].replace(/^file:\/\/(?=\/)/, '');
  }
  // edit_file's edits: [{old_string,new_string}] gets the same key repair per item
  if (Array.isArray(out.edits)) out.edits = out.edits.map((e) => (e && typeof e === 'object' ? coerceInput(e, props.edits?.items) : e));
  return out;
}

// One tool call -> the call the dispatcher should run. `defs` are the tool definitions this turn offers.
function repairCall(c, defs) {
  const names = new Set(defs.map((d) => d.name));
  const real = resolveName(c.name, names);
  const name = real || c.name;
  const def = defs.find((d) => d.name === name);
  const input = def ? coerceInput(c.input, def.input_schema) : (c.input && typeof c.input === 'object' ? c.input : {});
  return name === c.name && input === c.input ? c : { ...c, name, input };
}

// ---------- text tool-call parser ----------
const argsOf = (o) => { const a = o.arguments ?? o.parameters ?? o.input ?? o.args ?? {}; if (typeof a === 'string') { try { return JSON.parse(a); } catch { return {}; } } return a; };
const nameOf = (o) => o.name ?? o.tool ?? o.tool_name ?? o.function?.name ?? (typeof o.function === 'string' ? o.function : undefined);
function asCall(o, names) {
  if (!o || typeof o !== 'object') return null;
  const inner = o.function && typeof o.function === 'object' ? o.function : o;
  const n = nameOf(inner) ?? nameOf(o); if (!n) return null;
  const name = resolveName(n, names); if (!name) return null;
  return { type: 'tool_use', id: 'call_' + randomUUID().slice(0, 8), name, input: argsOf(inner) };
}
function parseJsonLoose(s) { try { return JSON.parse(s); } catch {} try { return JSON.parse(s.replace(/,\s*([}\]])/g, '$1')); } catch {} return undefined; }

// -> { calls: [tool_use blocks], text: the text with the tool calls removed }. Only names that resolve to an offered tool count.
function fromText(text, defs) {
  const names = new Set(defs.map((d) => d.name));
  if (!text || !names.size) return { calls: [], text };
  const calls = []; let rest = text;
  const take = (re, build) => { rest = rest.replace(re, (...m) => { const made = build(m); if (made && made.length) { calls.push(...made); return ''; } return m[0]; }); };

  // <tool_call>{"name": ..., "arguments": {...}}</tool_call>  (Hermes, Qwen 2.5)
  take(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g, (m) => {
    const body = m[1].trim(); if (!body) return null;
    if (body.startsWith('<function=')) return null; // handled below
    const j = parseJsonLoose(body); const list = Array.isArray(j) ? j : [j];
    const made = list.map((o) => asCall(o, names)).filter(Boolean); return made.length === list.length ? made : null;
  });
  // <function=NAME><parameter=KEY>VALUE</parameter>...</function>  (Qwen3-Coder), optionally inside <tool_call>
  take(/(?:<tool_call>\s*)?<function=([^>\s]+)>([\s\S]*?)<\/function>(?:\s*<\/tool_call>)?/g, (m) => {
    const name = resolveName(m[1], names); if (!name) return null;
    const input = {}; const re = /<parameter=([^>\s]+)>\n?([\s\S]*?)\n?<\/parameter>/g; let p;
    while ((p = re.exec(m[2]))) { const v = p[2]; input[p[1]] = v; }
    return [{ type: 'tool_use', id: 'call_' + randomUUID().slice(0, 8), name, input }];
  });
  // [TOOL_CALLS][{"name":..., "arguments":...}]  (Mistral)
  take(/\[TOOL_CALLS\]\s*(\[[\s\S]*\]|\{[\s\S]*\})/g, (m) => {
    const j = parseJsonLoose(m[1]); const list = Array.isArray(j) ? j : [j];
    const made = list.map((o) => asCall(o, names)).filter(Boolean); return made.length === list.length ? made : null;
  });
  // A fenced ```json block, or the whole reply, that is just a call object: only when nothing else came out, to stay conservative.
  if (!calls.length) {
    const fence = /```(?:json|tool_call|tool)?\s*\n([\s\S]*?)\n```/g; let f; const blocks = [];
    while ((f = fence.exec(rest))) blocks.push(f);
    const whole = rest.trim();
    const cand = blocks.length ? blocks.map((b) => ({ src: b[0], body: b[1] })) : (/^[[{][\s\S]*[\]}]$/.test(whole) ? [{ src: rest, body: whole }] : []);
    for (const b of cand) {
      const j = parseJsonLoose(b.body.trim()); const list = Array.isArray(j) ? j : [j];
      const made = list.map((o) => asCall(o, names)).filter(Boolean);
      if (made.length && made.length === list.length) { calls.push(...made); rest = rest.replace(b.src, ''); }
    }
  }
  return { calls, text: calls.length ? rest.replace(/\n{3,}/g, '\n\n').trim() : text };
}

// A model response { content: [...blocks], stop, usage } -> the same with text tool calls turned into tool_use blocks and every
// call's name/arguments repaired. Does nothing for a response that already has well-formed calls for known tools.
function normalizeResponse(res, defs) {
  let content = res.content || [];
  let changed = false;
  if (!content.some((b) => b.type === 'tool_use')) {
    const text = content.filter((b) => b.type === 'text').map((b) => b.text).join('');
    const { calls, text: left } = fromText(text, defs);
    if (calls.length) { content = [...(left ? [{ type: 'text', text: left }] : []), ...calls]; changed = true; }
  }
  const fixed = content.map((b) => { if (b.type !== 'tool_use') return b; const r = repairCall(b, defs); if (r !== b) changed = true; return r; });
  return changed ? { ...res, content: fixed, stop: fixed.some((b) => b.type === 'tool_use') ? 'tool_use' : res.stop } : res;
}

module.exports = { resolveName, coerceInput, repairCall, fromText, normalizeResponse, NAME_GROUPS };
