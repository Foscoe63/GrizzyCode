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
      if (m.params.name === 'slow') { out({ jsonrpc: '2.0', id: 900, method: 'ping' }); continue; } // never answers
      out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'resource_link', uri: 'file:///x', name: 'x' }], structuredContent: { ok: true } } });
    } else if (m.method === 'prompts/list') out({ jsonrpc: '2.0', id: m.id, result: { prompts: [{ name: 'hello', description: 'greet' }] } });
    else out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
