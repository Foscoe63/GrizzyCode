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
    if (m.method === 'initialize') out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {}, prompts: {} }, serverInfo: { name: 'mock' } } });
    else if (m.method === 'tools/list') {
      const page = m.params?.cursor === 'p2';
      out({ jsonrpc: '2.0', id: m.id, result: page ? { tools: [{ name: 'two', inputSchema: { type: 'object' } }] } : { tools: [{ name: 'one', inputSchema: { type: 'object' } }, { name: 'slow', inputSchema: { type: 'object' } }, { name: 'structured', inputSchema: { type: 'object' } }], nextCursor: 'p2' } });
    } else if (m.method === 'tools/call') {
      if (m.params.name === 'slow') { out({ jsonrpc: '2.0', id: 900, method: 'ping' }); continue; } // never answers
      out({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'resource_link', uri: 'file:///x', name: 'x' }], structuredContent: { ok: true } } });
    } else if (m.method === 'prompts/list') out({ jsonrpc: '2.0', id: m.id, result: { prompts: [{ name: 'hello', description: 'greet' }] } });
    else out({ jsonrpc: '2.0', id: m.id, result: {} });
  }
});
