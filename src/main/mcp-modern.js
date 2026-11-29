// The stateless MCP protocol (revision 2026-07-28): no initialize handshake, no sessions. Every request carries its protocol version and the
// client's capabilities in `_meta`, and over HTTP they are mirrored into headers. Pure helpers, so they can be tested without a server.
const MODERN = '2026-07-28';
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const K = { version: 'io.modelcontextprotocol/protocolVersion', info: 'io.modelcontextprotocol/clientInfo', caps: 'io.modelcontextprotocol/clientCapabilities', server: 'io.modelcontextprotocol/serverInfo' };
// Error codes this revision reserves (-32020..-32099): a JSON-RPC error with one of these identifies a modern server.
const ERR = { HEADER_MISMATCH: -32020, MISSING_CAPABILITY: -32021, UNSUPPORTED_VERSION: -32022 };
const isModernError = (code) => code === ERR.HEADER_MISMATCH || code === ERR.MISSING_CAPABILITY || code === ERR.UNSUPPORTED_VERSION;

// The capabilities come from mcp-input (sampling and elicitation when the app can show them, none otherwise). A conforming server never
// returns an inputRequest for a capability the client has not declared. Roots are never declared.
const meta = (clientInfo, extra = {}, caps = {}) => ({ [K.version]: MODERN, [K.info]: clientInfo, [K.caps]: caps, ...extra });
function withMeta(params, clientInfo, caps = {}) { const p = { ...(params || {}) }; p._meta = { ...meta(clientInfo, {}, caps), ...(p._meta || {}) }; return p; }

// ---- HTTP header mirroring ----
const SAFE = /^[\x20-\x7E]*$/; // visible ASCII and space; control characters and anything outside are not
const SENTINEL = /^=\?base64\?.*\?=$/;
function encodeHeaderValue(v) {
  const s = String(v);
  if (!SAFE.test(s) || s !== s.trim() || SENTINEL.test(s) || /[\r\n]/.test(s)) return `=?base64?${Buffer.from(s, 'utf8').toString('base64')}?=`;
  return s;
}
const nameOf = (msg) => (msg.method === 'tools/call' || msg.method === 'prompts/get' ? msg.params?.name : msg.method === 'resources/read' ? msg.params?.uri : undefined);

// x-mcp-header: a tool parameter the server wants mirrored into an `Mcp-Param-{Name}` header. Valid only on a primitive (not `number`)
// reached through `properties` keys alone, with a unique token name. A tool with an invalid annotation is dropped, not the whole list.
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
function headerParams(inputSchema) {
  const found = []; let bad = null;
  const walk = (schema, path) => {
    if (!schema || typeof schema !== 'object' || bad) return;
    for (const k of ['items', 'oneOf', 'anyOf', 'allOf', 'not', 'if', 'then', 'else', '$ref', 'prefixItems']) if (k in schema) { for (const sub of [].concat(schema[k])) { if (sub && typeof sub === 'object') scanForbidden(sub, `${path.join('.')}/${k}`); } }
    for (const [name, p] of Object.entries(schema.properties || {})) {
      if (p && typeof p === 'object' && 'x-mcp-header' in p) {
        const h = p['x-mcp-header'], t = Array.isArray(p.type) ? p.type[0] : p.type;
        if (typeof h !== 'string' || !h || !TOKEN.test(h)) { bad = `x-mcp-header on "${[...path, name].join('.')}" is not a valid header name`; return; }
        if (!['string', 'integer', 'boolean'].includes(t)) { bad = `x-mcp-header on "${[...path, name].join('.')}" must be a string, integer or boolean`; return; }
        if (found.some((f) => f.header.toLowerCase() === h.toLowerCase())) { bad = `x-mcp-header "${h}" is used twice`; return; }
        found.push({ path: [...path, name], header: h });
      }
      walk(p, [...path, name]);
    }
  };
  const scanForbidden = (schema, where) => { // an annotation reached through items/composition/$ref makes the tool invalid
    if (!schema || typeof schema !== 'object' || bad) return;
    if (schema['x-mcp-header'] !== undefined) { bad = `x-mcp-header at ${where} is not reachable through properties alone`; return; }
    for (const v of Object.values(schema)) { if (v && typeof v === 'object') for (const sub of Array.isArray(v) ? v : [v]) scanForbidden(sub, where); }
  };
  walk(inputSchema, []);
  return bad ? { error: bad } : { params: found };
}
// The headers a request needs, beyond Content-Type/Accept/Authorization.
function requestHeaders(msg, tool) {
  const h = { 'mcp-protocol-version': MODERN, 'mcp-method': msg.method };
  const n = nameOf(msg); if (n !== undefined && n !== null) h['mcp-name'] = encodeHeaderValue(n);
  if (msg.method === 'tools/call' && tool?.inputSchema) {
    const hp = headerParams(tool.inputSchema);
    for (const { path, header } of hp.params || []) {
      let v = msg.params?.arguments; for (const k of path) v = v && typeof v === 'object' ? v[k] : undefined;
      if (v === undefined || v === null) continue; // absent or null: the header is omitted
      h[`mcp-param-${header.toLowerCase()}`] = encodeHeaderValue(typeof v === 'boolean' ? (v ? 'true' : 'false') : v);
    }
  }
  return h;
}

// ---- SSE ----
// Splits the buffered text into complete events: { events: [data strings], rest: the unfinished tail }. Comment lines (": keep-alive") are ignored.
function drainSse(buf) {
  const events = []; let rest = buf, i;
  while ((i = rest.search(/\r?\n\r?\n/)) >= 0) {
    const sep = rest.slice(i).startsWith('\r\n\r\n') ? 4 : 2, raw = rest.slice(0, i); rest = rest.slice(i + sep);
    const data = raw.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (data) events.push(data);
  }
  return { events, rest };
}
module.exports = { MODERN, LEGACY_VERSIONS, K, ERR, isModernError, meta, withMeta, encodeHeaderValue, headerParams, requestHeaders, drainSse };
