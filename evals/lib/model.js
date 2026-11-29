// A model is { chat({ system, messages, tools }) -> { text, toolCalls: [{ id, name, input }] } }. `openai` talks to any OpenAI-compatible
// endpoint (OpenAI, a local mlx/llama.cpp/Ollama server, this app's own local API); `scripted` replays a case's `script`, so the harness
// itself can be tested without a model.
function openai({ url, key, model, fetchImpl = fetch, temperature = 0 }) {
  if (!url || !model) throw new Error('need a base URL and a model (GRIZZYCODE_EVAL_URL, GRIZZYCODE_EVAL_MODEL)');
  const base = url.replace(/\/+$/, '');
  return {
    name: model,
    async chat({ system, messages, tools = [], maxTokens = 1024 }) {
      const body = { model, temperature, max_tokens: maxTokens, messages: [...(system ? [{ role: 'system', content: system }] : []), ...messages] };
      if (tools.length) body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema || { type: 'object', properties: {} } } }));
      const res = await fetchImpl(`${base}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(120000) });
      if (!res.ok) throw new Error(`model API ${res.status}: ${(await res.text()).slice(0, 300)}`);
      const m = (await res.json()).choices?.[0]?.message || {};
      const toolCalls = (m.tool_calls || []).map((c, i) => { let input = {}; try { input = JSON.parse(c.function?.arguments || '{}'); } catch {} return { id: c.id || `call_${i}`, name: c.function?.name, input }; });
      return { text: typeof m.content === 'string' ? m.content : '', toolCalls, raw: m };
    },
  };
}
// script: [{ text?, toolCalls?: [{ name, input }] }, ...] — one reply per model turn; a string is a reply that is only text.
function scripted(script) {
  let i = 0;
  return { name: 'scripted', async chat() {
    const r = script[i++]; if (r === undefined) throw new Error('script ran out of replies');
    const o = typeof r === 'string' ? { text: r } : r;
    return { text: o.text || '', toolCalls: (o.toolCalls || []).map((c, k) => ({ id: `s${i}_${k}`, ...c })) };
  } };
}
module.exports = { openai, scripted };
