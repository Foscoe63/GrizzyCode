// Elicitation and sampling: a connector asks the person a question (elicitation/create) or asks the app's model to write something
// (sampling/createMessage) in the middle of a tool call. Under the stateless protocol these arrive as inputRequests in an `input_required`
// result and are answered by retrying the call; on older servers they arrive as requests on the connection. Both end up in respond().
// Nothing here talks to a window: the UI is injected with setUI(), and with none set the client declares no capabilities at all.
let ui = null; // { ask(ctx, payload) -> Promise<decision>, complete(ctx, req) -> Promise<{ text, model, stopReason }> }
const setUI = (u) => { ui = u; };
const capabilities = () => (ui ? { sampling: {}, elicitation: { form: {} } } : {});
const MAX_SAMPLES = 5, MAX_TOKENS = 4000;

const fail = (code, message) => Object.assign(new Error(message), { code });

// A form schema is a flat object of primitives (string, number, integer, boolean, enum). Anything richer is refused, not guessed at.
function checkSchema(schema) {
  if (!schema || schema.type !== 'object' || typeof schema.properties !== 'object') return 'requestedSchema must be an object with properties';
  for (const [k, p] of Object.entries(schema.properties)) {
    if (!p || typeof p !== 'object') return `property ${k} is not a schema`;
    if (!['string', 'number', 'integer', 'boolean'].includes(p.type)) return `property ${k} must be a string, number, integer or boolean`;
  }
  return '';
}
// The values the person entered, checked against the schema. Returns the cleaned content, or an error string.
function cleanContent(schema, content) {
  const out = {}; const props = schema.properties || {};
  for (const [k, p] of Object.entries(props)) {
    let v = content?.[k];
    if (v === undefined || v === null || v === '') { if ((schema.required || []).includes(k)) return `${k} is required`; continue; }
    if (p.type === 'boolean') { if (typeof v === 'string') v = v === 'true'; if (typeof v !== 'boolean') return `${k} must be true or false`; }
    else if (p.type === 'number' || p.type === 'integer') { v = typeof v === 'string' ? Number(v) : v; if (typeof v !== 'number' || !Number.isFinite(v)) return `${k} must be a number`; if (p.type === 'integer' && !Number.isInteger(v)) return `${k} must be a whole number`; if (p.minimum != null && v < p.minimum) return `${k} must be at least ${p.minimum}`; if (p.maximum != null && v > p.maximum) return `${k} must be at most ${p.maximum}`; }
    else { v = String(v); const opts = p.enum || (p.oneOf || []).map((o) => o.const); if (opts?.length && !opts.includes(v)) return `${k} must be one of ${opts.join(', ')}`; if (p.minLength != null && v.length < p.minLength) return `${k} is too short`; if (p.maxLength != null && v.length > p.maxLength) return `${k} is too long`; }
    out[k] = v;
  }
  return { content: out };
}

// The answer to one request from server `entry`. `ctx` is { convId, emit, samples } of the call in progress, or null when nobody is looking.
async function respond(entry, method, params, ctx) {
  if (!ui) throw fail(-32601, `${method} is not supported by this client`);
  if (method === 'elicitation/create') {
    if (params?.mode && params.mode !== 'form') return { action: 'decline' }; // URL-mode elicitation sends the person to a web page; not supported
    const bad = checkSchema(params?.requestedSchema); if (bad) throw fail(-32602, bad);
    if (!ctx) return { action: 'decline' };
    const d = await ui.ask(ctx, { elicit: { server: entry.name, message: String(params?.message || '').slice(0, 2000), schema: params.requestedSchema } });
    if (!d || typeof d !== 'object' || d.action === 'decline' || d.action === 'cancel') return { action: d?.action === 'cancel' ? 'cancel' : 'decline' };
    const r = cleanContent(params.requestedSchema, d.content); if (typeof r === 'string') throw fail(-32602, r);
    return { action: 'accept', content: r.content };
  }
  if (method === 'sampling/createMessage') {
    if (!ctx) throw fail(-1, 'No one is available to approve this request');
    if ((ctx.samples = (ctx.samples || 0) + 1) > MAX_SAMPLES) throw fail(-32602, `Too many sampling requests in one call (limit ${MAX_SAMPLES})`);
    const messages = (params?.messages || []).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: [].concat(m.content || []).map((b) => (b?.type === 'text' ? b.text : `[${b?.type || 'content'} omitted]`)).join('\n').slice(0, 4000) })).filter((m) => m.content.trim()); // what is sent is what the card shows: nothing past 4000 characters
    if (!messages.length) throw fail(-32602, 'messages is empty');
    const req = { system: params?.systemPrompt ? String(params.systemPrompt).slice(0, 8000) : '', messages, maxTokens: Math.min(Number(params?.maxTokens) || 1000, MAX_TOKENS) };
    const d = await ui.ask(ctx, { sample: { server: entry.name, system: req.system, messages: req.messages.map((m) => ({ role: m.role, text: m.content.slice(0, 4000) })), maxTokens: req.maxTokens } });
    if (d !== 'once' && d !== 'allow') throw fail(-1, 'The user declined this request');
    const r = await ui.complete(ctx, req);
    return { role: 'assistant', content: { type: 'text', text: r.text }, model: r.model || 'unknown', stopReason: r.stopReason || 'endTurn' };
  }
  throw fail(-32601, `${method} is not supported by this client`);
}
module.exports = { setUI, capabilities, respond, checkSchema, cleanContent, MAX_SAMPLES };
