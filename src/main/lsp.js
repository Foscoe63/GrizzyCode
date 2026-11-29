// Diagnostics after each edit. Two layers, so there is always something:
//  1. a language server when one is installed (typescript-language-server, pyright, gopls, rust-analyzer, sourcekit-lsp, ...),
//     spoken to over stdio JSON-RPC and kept running per project folder; the edited file is sent with didOpen/didChange and the
//     publishDiagnostics answer is read back;
//  2. a built-in syntax check that needs nothing installed (node --check, JSON.parse, python ast).
// diagnose() never throws and never waits longer than its timeout: a slow or missing server just means no diagnostics.
const fs = require('fs');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { pathToFileURL } = require('url');

const SERVERS = [
  { id: 'typescript', cmd: 'typescript-language-server', args: ['--stdio'], exts: { '.ts': 'typescript', '.tsx': 'typescriptreact', '.js': 'javascript', '.jsx': 'javascriptreact', '.mjs': 'javascript', '.cjs': 'javascript' } },
  { id: 'pyright', cmd: 'pyright-langserver', args: ['--stdio'], exts: { '.py': 'python' } },
  { id: 'gopls', cmd: 'gopls', args: [], exts: { '.go': 'go' } },
  { id: 'rust', cmd: 'rust-analyzer', args: [], exts: { '.rs': 'rust' } },
  { id: 'sourcekit', cmd: 'sourcekit-lsp', args: [], exts: { '.swift': 'swift' } },
  { id: 'clangd', cmd: 'clangd', args: [], exts: { '.c': 'c', '.h': 'c', '.cpp': 'cpp', '.cc': 'cpp', '.hpp': 'cpp' } },
];
const SEVERITY = { 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' };
const MAX_SHOWN = 12;

// ---------- finding the executables ----------
const found = new Map();
function which(cmd) {
  if (found.has(cmd)) return found.get(cmd);
  const dirs = (process.env.PATH || '').split(path.delimiter).concat(['/opt/homebrew/bin', '/usr/local/bin', path.join(process.env.HOME || '', '.cargo/bin'), path.join(process.env.HOME || '', 'go/bin'), '/usr/bin']);
  let hit = null; for (const d of dirs) { const f = path.join(d, cmd); try { fs.accessSync(f, fs.constants.X_OK); hit = f; break; } catch {} }
  found.set(cmd, hit); return hit;
}
const serverFor = (file) => { const ext = path.extname(file).toLowerCase(); return SERVERS.find((s) => ext in s.exts && which(s.cmd)); };

// ---------- a minimal JSON-RPC client ----------
class Client {
  constructor(def, root) {
    this.def = def; this.root = root; this.id = 0; this.pending = new Map(); this.buf = Buffer.alloc(0); this.docs = new Map(); this.diags = new Map(); this.waiters = new Map(); this.dead = false;
    this.proc = spawn(which(def.cmd), def.args, { cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
    this.proc.on('exit', () => { this.dead = true; for (const [, p] of this.pending) p(null); this.pending.clear(); for (const [, w] of this.waiters) w(); });
    this.proc.on('error', () => { this.dead = true; });
    this.proc.stdin.on('error', () => {});
    this.proc.stdout.on('data', (d) => this.onData(d));
    this.ready = this.request('initialize', {
      processId: process.pid, rootUri: pathToFileURL(root).href, workspaceFolders: [{ uri: pathToFileURL(root).href, name: path.basename(root) }],
      capabilities: { textDocument: { publishDiagnostics: { relatedInformation: false }, synchronization: { didSave: true } }, workspace: { workspaceFolders: true } },
    }, 15000).then((r) => { if (r) this.notify('initialized', {}); return !!r; });
  }
  send(msg) { if (this.dead) return; const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...msg })); try { this.proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`); this.proc.stdin.write(body); } catch {} }
  notify(method, params) { this.send({ method, params }); }
  request(method, params, timeout = 8000) {
    return new Promise((resolve) => {
      const id = ++this.id; const t = setTimeout(() => { this.pending.delete(id); resolve(null); }, timeout);
      this.pending.set(id, (v) => { clearTimeout(t); resolve(v); }); this.send({ id, method, params });
    });
  }
  onData(d) {
    this.buf = Buffer.concat([this.buf, d]);
    for (;;) {
      const h = this.buf.indexOf('\r\n\r\n'); if (h < 0) return;
      const m = /Content-Length:\s*(\d+)/i.exec(this.buf.slice(0, h).toString()); if (!m) { this.buf = this.buf.slice(h + 4); continue; }
      const len = Number(m[1]); if (this.buf.length < h + 4 + len) return;
      let msg; try { msg = JSON.parse(this.buf.slice(h + 4, h + 4 + len).toString()); } catch { msg = null; }
      this.buf = this.buf.slice(h + 4 + len);
      if (msg) this.onMessage(msg);
    }
  }
  onMessage(msg) {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error) && this.pending.has(msg.id)) { const p = this.pending.get(msg.id); this.pending.delete(msg.id); p(msg.error ? null : (msg.result ?? true)); return; }
    if (msg.id !== undefined && msg.method) { this.send({ id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params?.items || []).map(() => null) : null }); return; } // server -> client requests: acknowledge
    if (msg.method === 'textDocument/publishDiagnostics') { const u = msg.params.uri; this.diags.set(u, msg.params.diagnostics || []); const w = this.waiters.get(u); if (w) w(); }
  }
  // Open or update the file and wait for the server to publish diagnostics for it.
  async check(file, languageId, text, timeout) {
    if (!(await this.ready) || this.dead) return null;
    const uri = pathToFileURL(file).href; const ver = (this.docs.get(uri) || 0) + 1; this.docs.set(uri, ver);
    const got = new Promise((res) => { const t = setTimeout(res, timeout); this.waiters.set(uri, () => { clearTimeout(t); res(); }); });
    this.diags.delete(uri);
    if (ver === 1) this.notify('textDocument/didOpen', { textDocument: { uri, languageId, version: ver, text } });
    else { this.notify('textDocument/didChange', { textDocument: { uri, version: ver }, contentChanges: [{ text }] }); this.notify('textDocument/didSave', { textDocument: { uri }, text }); }
    await got; this.waiters.delete(uri);
    // Some servers publish an empty list first, then the real one; give a quiet moment for the second.
    if (this.diags.get(uri)?.length === 0) await new Promise((r) => setTimeout(r, 250));
    return this.diags.get(uri) || null;
  }
  stop() { this.dead = true; try { this.notify('shutdown', null); this.notify('exit', null); this.proc.kill(); } catch {} }
}
const clients = new Map(); // `${server id}\0${root}` -> Client
function clientFor(def, root) {
  const k = def.id + '\0' + root; let c = clients.get(k);
  if (!c || c.dead) { c = new Client(def, root); clients.set(k, c); }
  return c;
}
function stopAll() { for (const c of clients.values()) c.stop(); clients.clear(); }
process.on('exit', stopAll);

// ---------- built-in syntax checks ----------
const run = (cmd, args, timeout) => new Promise((res) => { try { execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, out, errOut) => res({ err, out: String(out || ''), errOut: String(errOut || '') })); } catch { res({ err: new Error('spawn') , out: '', errOut: '' }); } });
async function syntaxCheck(file) {
  const ext = path.extname(file).toLowerCase();
  if (['.js', '.mjs', '.cjs'].includes(ext)) {
    const node = which('node') || process.execPath;
    const r = await run(node, ['--check', file], 6000); if (!r.err) return [];
    const lines = r.errOut.split('\n'); const loc = /:(\d+)$/.exec(lines[0] || ''); const msg = lines.find((l) => /^\w*Error:/.test(l)) || lines[0] || 'syntax error';
    return [{ line: loc ? Number(loc[1]) : 1, severity: 'error', message: msg.trim(), source: 'node --check' }];
  }
  if (ext === '.json') { try { JSON.parse(fs.readFileSync(file, 'utf8')); return []; } catch (e) { return [{ line: 1, severity: 'error', message: e.message, source: 'JSON' }]; } }
  if (ext === '.py') {
    const py = which('python3'); if (!py) return null;
    const r = await run(py, ['-c', 'import ast,sys\ntry:\n ast.parse(open(sys.argv[1],encoding="utf-8").read())\nexcept SyntaxError as e:\n print("%s|%s"%(e.lineno,e.msg))', file], 6000);
    const m = /^(\d+)\|(.*)/.exec(r.out.trim()); return m ? [{ line: Number(m[1]), severity: 'error', message: m[2], source: 'python ast' }] : [];
  }
  return null; // no built-in check for this file type
}

// ---------- public ----------
function format(file, root, list) {
  const rank = { error: 0, warning: 1, info: 2, hint: 3 };
  const sorted = [...list].sort((a, b) => rank[a.severity] - rank[b.severity] || a.line - b.line).filter((d) => d.severity === 'error' || d.severity === 'warning');
  if (!sorted.length) return '';
  const rel = path.relative(root, file) || file;
  const lines = sorted.slice(0, MAX_SHOWN).map((d) => `  ${rel}:${d.line} ${d.severity}: ${String(d.message).split('\n')[0].slice(0, 300)}${d.source ? ` [${d.source}]` : ''}`);
  const errs = sorted.filter((d) => d.severity === 'error').length;
  return `[diagnostics] ${errs} error${errs === 1 ? '' : 's'}, ${sorted.length - errs} warning${sorted.length - errs === 1 ? '' : 's'} after this edit:\n${lines.join('\n')}${sorted.length > MAX_SHOWN ? `\n  …and ${sorted.length - MAX_SHOWN} more` : ''}\nFix the errors you introduced before moving on.`;
}
const fromLsp = (d) => ({ line: (d.range?.start?.line ?? 0) + 1, severity: SEVERITY[d.severity] || 'error', message: d.message || '', source: d.source || d.code && String(d.code) || '' });

// Returns the text to append to an edit's result ('' when the file is clean or nothing could be checked).
async function diagnose(file, root, { timeout = 4500 } = {}) {
  try {
    if (!fs.existsSync(file) || fs.statSync(file).size > 1_500_000) return '';
    const srv = serverFor(file);
    if (srv) {
      const text = fs.readFileSync(file, 'utf8');
      const list = await clientFor(srv, root).check(file, srv.exts[path.extname(file).toLowerCase()], text, timeout);
      if (list) return format(file, root, list.map(fromLsp));
    }
    const sx = await syntaxCheck(file);
    return sx ? format(file, root, sx) : '';
  } catch { return ''; }
}
const availableServers = () => SERVERS.filter((s) => which(s.cmd)).map((s) => s.id);
module.exports = { diagnose, stopAll, availableServers, syntaxCheck, format };
