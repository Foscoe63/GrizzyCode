// A tiny stdio MCP server for tests: paginated tools, a slow tool that records cancellation, structured output, a ping request.
const fs = require('fs');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (m.method === 'notifications/cancelled') { fs.writeFileSync(process.env.MOCK_LOG, 'cancelled:' + m.params.requestId); continue; }
    if (m.id === undefined) continue;
    if (m.method === undefined && m.id >= 7000) { // the client's answer to a request this server made mid-call
      const pend = globalThis.waiting?.get(m.id); if (pend) { globalThis.waiting.delete(m.id); out({ jsonrpc: '2.0', id: pend, result: { content: [{ type: 'text', text: 'answered:' + JSON.stringify(m.result ?? m.error) }] } }); }
      continue;
    }
    const MODERN = process.env.MOCK_MODE === 'modern';
    if (MODERN) { // a stateless 2026-07-28 server: no initialize, every request carries its version in _meta
      const meta = m.params && m.params._meta;
      if (m.method === 'initialize') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'initialize is not supported; use server/discover' } }); continue; }
      if (!meta || meta['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32022, message: 'Unsupported protocol version', data: { supported: ['2026-07-28'], requested: meta && meta['io.modelcontextprotocol/protocolVersion'] } } }); continue; }
      fs.appendFileSync(process.env.MOCK_LOG + '.meta', JSON.stringify({ method: m.method, caps: meta['io.modelcontextprotocol/clientCapabilities'] }) + '\n');
      if (m.method === 'server/discover') { out({ jsonrpc: '2.0', id: m.id, result: { resultType: 'complete', supportedVersions: ['2026-07-28'], capabilities: { tools: {}, prompts: {} }, instructions: 'be nice', ttlMs: 1000, cacheScope: 'public' } }); continue; }
      if (m.method === 'subscriptions/listen') { out({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': m.id } } }); setTimeout(() => out({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: { 'io.modelcontextprotocol/subscriptionId': m.id } } }), 100); continue; }
    } else if (m.method === 'server/discover') { out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }); continue; }
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'mock' } } });
    else if (m.method === 'tools/list') {
      const page = m.params?.cursor === 'p2'; globalThis.lists = (globalThis.lists || 0) + (m.params?.cursor ? 0 : 1);
      out({ jsonrpc: '2.0', id: m.id, result: page ? { tools: [{ name: 'two', inputSchema: { type: 'object' } }, ...(globalThis.lists > 1 ? [{ name: 'late', inputSchema: { type: 'object' } }] : [])] } : { tools: [{ name: 'one', inputSchema: { type: 'object' } }, { name: 'slow', inputSchema: { type: 'object' } }, { name: 'structured', inputSchema: { type: 'object' } }], nextCursor: 'p2' } });
    } else if (m.method === 'tools/call') {
      if (m.params.name === 'ask') {
        if (process.env.MOCK_MODE === 'modern') { // MRTR: ask for input, then finish once the answers come back
          const got = m.params.inputResponses;
          if (!got) { out({ jsonrpc: '2.0', id: m.id, result: { resultType: 'input_required', requestState: 'st1', inputRequests: { who: { method: 'elicitation/create', params: { message: 'Who?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] } } }, gen: { method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'hi' } }], maxTokens: 50 } } } } }); continue; }
          out({ jsonrpc: '2.0', id: m.id, result: { resultType: 'complete', content: [{ type: 'text', text: 'state:' + m.params.requestState + ' ' + JSON.stringify(got) }] } }); continue;
        }
        globalThis.waiting = globalThis.waiting || new Map(); globalThis.waiting.set(7001, m.id); // legacy: a request to the client mid-call
        out({ jsonrpc: '2.0', id: 7001, method: 'elicitation/create', params: { message: 'Who?', requestedSchema: { type: 'object', properties: { name: { type: 'string' } } } } }); continue;
      }
      if (m.params.name === 'slow') { out({ jsonrpc: '2.0', id: 900, method: 'ping' }); continue; } // never answers
      out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'resource_link', uri: 'file:///x', name: 'x' }], structuredContent: { ok: true } } });
    } else if (m.method === 'prompts/list') out({ jsonrpc: '2.0', id: m.id, result: { prompts: [{ name: 'hello', description: 'greet' }] } });
    else out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
