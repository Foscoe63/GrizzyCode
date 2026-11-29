// Two checks run before a tool executes: (1) execution scope — the call must name a tool in the exact schema list sent for this
// request; (2) argument validation against that tool's JSON schema. Errors name the field so the model can fix its call.
const scopes = new Map(); // key -> Set of tool names exposed in the latest request
const keyOf = (convId, who = '') => convId + '|' + who;
function setScope(convId, who, defs) { scopes.set(keyOf(convId, who), new Set(defs.map((d) => d.name))); }
function clearScope(convId) { for (const k of [...scopes.keys()]) if (k.startsWith(convId + '|')) scopes.delete(k); }
// Names that are answered by the app itself and always allowed; everything else must have been exposed.
const ALWAYS = new Set(['exit_plan_mode']);
// Returns an error string when `name` was not exposed in the recorded request, else null. No recorded scope = no opinion.
function checkScope(convId, who, name, mcpHint = '') {
  const set = scopes.get(keyOf(convId, who));
  if (!set || set.has(name) || ALWAYS.has(name)) return null;
  const near = [...set].filter((n) => n.toLowerCase().includes(String(name).toLowerCase().slice(0, 6)) && name.length >= 3).slice(0, 5);
  return `The tool "${name}" was not offered in this request, so it cannot be called. Use only the tools you were given${near.length ? ` (did you mean ${near.join(', ')}?)` : ''}.${mcpHint}`;
}

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v);
function typeOk(v, t) {
  switch (t) {
    case 'string': return typeof v === 'string';
    case 'number': return typeof v === 'number' && Number.isFinite(v);
    case 'integer': return Number.isInteger(v);
    case 'boolean': return typeof v === 'boolean';
    case 'array': return Array.isArray(v);
    case 'object': return !!v && typeof v === 'object' && !Array.isArray(v);
    case 'null': return v === null;
    default: return true;
  }
}
// Validate `value` against a JSON schema subset (type, enum, const, required, properties, additionalProperties, items, min/max, minLength/maxLength).
// Returns a list of messages like `path: expected integer, got string`. Unsupported keywords are ignored, never rejected.
function validate(value, schema, path = '', out = []) {
  if (!schema || typeof schema !== 'object') return out;
  const at = path || '(input)';
  if (Array.isArray(schema.oneOf) || Array.isArray(schema.anyOf)) {
    const alts = schema.oneOf || schema.anyOf;
    if (!alts.some((a) => validate(value, a, path, []).length === 0)) out.push(`${at}: does not match any allowed shape`);
    return out;
  }
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) { out.push(`${at}: must be ${JSON.stringify(schema.const)}`); return out; }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) { out.push(`${at}: must be one of ${schema.enum.map((e) => JSON.stringify(e)).join(', ')}, got ${JSON.stringify(value)}`); return out; }
  const types = schema.type ? [].concat(schema.type) : null;
  if (types && !types.some((t) => typeOk(value, t))) { out.push(`${at}: expected ${types.join(' or ')}, got ${typeOf(value)}`); return out; }
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) out.push(`${at}: must be at least ${schema.minLength} characters`);
    if (schema.maxLength != null && value.length > schema.maxLength) out.push(`${at}: must be at most ${schema.maxLength} characters`);
  } else if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) out.push(`${at}: must be >= ${schema.minimum}`);
    if (schema.maximum != null && value > schema.maximum) out.push(`${at}: must be <= ${schema.maximum}`);
  } else if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === 'object') value.forEach((v, i) => validate(v, schema.items, `${path}[${i}]`, out));
  } else if (value && typeof value === 'object') {
    const props = schema.properties || {};
    for (const r of schema.required || []) if (value[r] === undefined) out.push(`${path ? path + '.' : ''}${r}: required field is missing`);
    for (const [k, v] of Object.entries(value)) {
      const p = path ? `${path}.${k}` : k;
      if (props[k]) validate(v, props[k], p, out);
      else if (schema.additionalProperties === false || (schema.properties && schema.additionalProperties === undefined && schema.strict)) out.push(`${p}: unknown field${Object.keys(props).length ? ` (allowed: ${Object.keys(props).join(', ')})` : ''}`);
      else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') validate(v, schema.additionalProperties, p, out);
    }
  }
  return out;
}
// Unknown keys are rejected for every tool that declares properties (the model has the schema; a stray key is a mistake worth naming),
// except where the schema itself opens the object with additionalProperties: true/{...}.
function strictify(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const s = { ...schema };
  if (s.properties && s.additionalProperties === undefined) s.additionalProperties = false;
  if (s.properties) s.properties = Object.fromEntries(Object.entries(s.properties).map(([k, v]) => [k, strictify(v)]));
  if (s.items) s.items = strictify(s.items);
  return s;
}
// Connector (mcp__) schemas are written by third parties and often incomplete, so they only reject unknown keys when they say so themselves.
function checkArgs(toolName, input, schema) {
  if (!schema || typeof schema !== 'object') return null;
  const errs = validate(input && typeof input === 'object' ? input : {}, toolName.startsWith('mcp__') ? schema : strictify(schema));
  if (!errs.length) return null;
  return `Invalid arguments for ${toolName}:\n- ${errs.slice(0, 8).join('\n- ')}${errs.length > 8 ? `\n- …and ${errs.length - 8} more` : ''}\nFix the call and try again.`;
}
module.exports = { setScope, clearScope, checkScope, validate, checkArgs };
