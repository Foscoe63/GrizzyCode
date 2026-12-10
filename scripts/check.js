// Run with: npx electron scripts/check.js   (headless smoke test against a mock Anthropic API)
const { app } = require('electron');
// An uncaught error must fail the run: without this Electron stays open and CI hangs.
for (const ev of ['uncaughtException', 'unhandledRejection']) process.on(ev, (e) => { console.error('FAIL', e); app.exit(1); });
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'gc-check-')));
app.setAppLogsPath(fs.mkdtempSync(path.join(os.tmpdir(), 'gc-logs-')));
const store = require('../src/main/store');
const agent = require('../src/main/agent');
const mcp = require('../src/main/mcp');
const skills = require('../src/main/skills');
const git = require('../src/main/git');
const importer = require('../src/main/importer');
const features = require('../src/main/features');
const term = require('../src/main/terminal');
const tools = require('../src/main/tools');
const auth = require('../src/main/auth');
const models = require('../src/main/models');
const providers = require('../src/main/providers');
const modHost = require('../src/main/mods/host');
const memory = require('../src/main/memory');
const designsystems = require('../src/main/designsystems');
const agents = require('../src/main/agents');
const plugins = require('../src/main/plugins');
const extensions = require('../src/main/extensions');
const dataops = require('../src/main/dataops');
const logger = require('../src/main/logger');
const { cleanSettings } = require('../src/main/validate');
const savings = require('../src/main/savings');

const sse = (res, evs) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const e of evs) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`); res.end(); };
const toolTurn = (name, input) => [
  { type: 'message_start', message: { usage: { input_tokens: 10 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Working…' } },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't' + Math.random(), name } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }];
const textTurn = (t) => [
  { type: 'message_start', message: { usage: { input_tokens: 20 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }];
let script = []; let seenTools = []; let router = null; const bodies = [];
const srv = http.createServer((req, res) => {
  let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
    const body = JSON.parse(b); bodies.push(body); seenTools.push((body.tools || []).map((t) => t.name));
    const next = router ? router(body) : script.shift();
    sse(res, typeof next === 'function' ? next(body) : next || textTurn('done'));
  });
});
let failed = 0;
const assert = (c, m) => { if (!c) { failed++; console.error('FAIL', m); return; } console.log('ok  ', m); };
const lastResult = (c) => c.messages.at(-1).content[0];
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gc-w-'));

app.whenReady().then(() => srv.listen(0, async () => {
  store.saveSettings({ apiKey: 'k', baseUrl: `http://127.0.0.1:${srv.address().port}` });
  assert(store.getSettings().hasKey && store.getSettings({ reveal: true }).apiKey === 'k', 'api key roundtrip (encrypted)');

  // bypass mode: tool loop + usage
  const w = tmp();
  let c = store.newConversation({ mode: 'code', cwd: w, permissionMode: 'bypassPermissions' });
  script = [toolTurn('bash', { command: 'echo hello' }), (body) => textTurn('got:' + body.messages.at(-1).content[0].content.trim())];
  let evs = []; await agent.send(c.id, 'say hello', (e) => evs.push(e));
  c = store.getConversation(c.id);
  assert(c.messages.at(-1).content[0].text === 'got:hello', 'bypass: tool ran and result fed back');
  assert(c.usage.in === 30 && c.usage.out === 12 && store.getUsage().total.in === 30, 'usage tracked per conversation and globally');
  assert(store.searchConversations('hello').length === 1, 'search finds conversation');

  // default mode: ask -> deny
  c = store.newConversation({ mode: 'code', cwd: w });
  script = [toolTurn('write_file', { path: 'a.txt', content: 'x' })];
  evs = []; await agent.send(c.id, 'x', (e) => { evs.push(e); if (e.type === 'approval') agent.answer(e.approvalId, 'deny'); });
  assert(!fs.existsSync(path.join(w, 'a.txt')) && JSON.stringify(store.getConversation(c.id).messages).includes('denied'), 'default: denied write does not run');

  // default mode: allow for session persists
  script = [toolTurn('write_file', { path: 'b.txt', content: 'x' }), toolTurn('write_file', { path: 'c.txt', content: 'y' })];
  let asks = 0; await agent.send(c.id, 'y', (e) => { if (e.type === 'approval') { asks++; agent.answer(e.approvalId, 'session'); } });
  assert(asks === 1 && fs.existsSync(path.join(w, 'b.txt')) && fs.existsSync(path.join(w, 'c.txt')), 'allow-for-session asks only once');

  // acceptEdits: edits auto, bash asks
  c = store.newConversation({ mode: 'code', cwd: w, permissionMode: 'acceptEdits' });
  script = [toolTurn('write_file', { path: 'd.txt', content: 'z' }), toolTurn('bash', { command: 'echo no' })];
  asks = 0; await agent.send(c.id, 'z', (e) => { if (e.type === 'approval') { asks++; agent.answer(e.approvalId, 'deny'); } });
  assert(fs.existsSync(path.join(w, 'd.txt')) && asks === 1, 'acceptEdits: edit auto-approved, bash still asks');

  // plan mode: only read tools offered; write denied; exit_plan_mode approves -> acceptEdits
  c = store.newConversation({ mode: 'code', cwd: w, permissionMode: 'plan' });
  seenTools = []; script = [toolTurn('write_file', { path: 'e.txt', content: 'q' }), toolTurn('exit_plan_mode', { plan: '1. do it' })];
  evs = []; await agent.send(c.id, 'plan it', (e) => { evs.push(e); if (e.type === 'approval' && e.plan) agent.answer(e.approvalId, 'approve'); });
  assert(!seenTools[0].includes('write_file') && seenTools[0].includes('exit_plan_mode'), 'plan: only read tools + exit_plan_mode offered');
  assert(!fs.existsSync(path.join(w, 'e.txt')), 'plan: write refused');
  assert(evs.some((e) => e.type === 'mode' && e.permissionMode === 'acceptEdits') && store.getConversation(c.id).permissionMode === 'acceptEdits', 'plan approval switches to acceptEdits');

  // archive / reopen
  const cc = store.getConversation(c.id); cc.archived = true; cc.closedAt = Date.now(); store.saveConversation(cc);
  assert(!store.listConversations().some((m) => m.id === c.id) && store.lastClosed().id === c.id, 'closed session hidden, lastClosed finds it');

  // git
  execSync('git init -q && git config user.email a@b.c && git config user.name t && git add -A && git commit -qm i', { cwd: w });
  fs.writeFileSync(path.join(w, 'b.txt'), 'changed');
  const st = await git.status(w); const df = await git.diff(w, 'b.txt');
  assert(st.branch && st.files.some((f) => f.path === 'b.txt'), 'git status lists changed file');
  assert(/^\+changed/m.test(df) || df.includes('+changed'), 'git diff returns hunk');

  // projects: instructions reach the system prompt
  const proj = store.saveProject({ name: 'Docs', instructions: 'Always answer in haiku.' });
  c = store.newConversation({ mode: 'chat', projectId: proj.id });
  let sysSeen = ''; script = [(body) => { sysSeen = body.system.map((b) => b.text).join('\n'); return textTurn('ok'); }];
  await agent.send(c.id, 'hi', () => {});
  assert(/Always answer in haiku/.test(sysSeen) && store.listProjects()[0].chats === 1, 'project instructions applied; chat counted');
  store.deleteProject(proj.id);
  assert(store.getConversation(c.id).projectId === null, 'deleting a project detaches its chats');

  // scheduled tasks: next-run math, due task runs unattended and records status
  const mon = new Date(2026, 9, 23, 18, 0).getTime(); // Fri 18:00
  assert(new Date(features.computeNext({ every: 'weekdays', time: '09:00' }, mon)).getDay() === 1, 'weekday schedule skips the weekend');
  assert(features.computeNext({ every: 'interval', minutes: 30 }, mon) === mon + 1800000, 'interval schedule');
  const evsS = []; features.init({ emit: (e) => evsS.push(e), broadcast: () => {} });
  const sched = features.saveSchedule({ name: 'Brief', prompt: 'summarise', mode: 'chat', every: 'interval', minutes: 60 });
  script = [textTurn('summary text')];
  await features.runSchedule(sched.id); await new Promise((r) => setTimeout(r, 400));
  const ran = features.listSchedules()[0];
  assert(ran.lastStatus === 'ok' && store.getConversation(ran.lastConvId).title === '⏰ Brief' && ran.nextRun > Date.now(), 'schedule runs, titles the chat, records status');

  // dispatch: unattended code session auto-denies approvals, records status
  script = [toolTurn('bash', { command: 'echo nope > dispatched.txt' }), textTurn('could not')];
  const task = features.startDispatch({ prompt: 'make a file', cwd: w, permissionMode: 'acceptEdits' });
  await new Promise((r) => setTimeout(r, 600));
  assert(features.listDispatch()[0].status === 'done' && !fs.existsSync(path.join(w, 'dispatched.txt')) && JSON.stringify(store.getConversation(task.convId).messages).includes('denied'), 'dispatch: runs in background, unapproved tool denied');

  // artifacts: html fence + write_file become artifacts
  c = store.newConversation({ mode: 'code', cwd: w });
  c.messages = [{ role: 'assistant', content: [{ type: 'text', text: 'Here:\n```html\n<h1>Hi</h1>\n```' }, { type: 'tool_use', id: 'a', name: 'write_file', input: { path: 'x/app.py', content: 'print(1)\n' } }] }];
  store.saveConversation(c);
  const arts = features.listArtifacts().filter((a) => a.convId === c.id);
  assert(arts.length === 2 && arts.some((a) => a.preview && a.lang === 'html') && arts.some((a) => a.name === 'app.py' && a.lang === 'python'), 'artifacts extracted from fences and written files');
  features.stop();

  // CLI importer
  const cfg = tmp(); const pd = path.join(cfg, 'projects', '-tmp-proj'); fs.mkdirSync(pd, { recursive: true });
  const rec = (o) => JSON.stringify(o);
  fs.writeFileSync(path.join(pd, 's1.jsonl'), [
    rec({ type: 'user', cwd: '/tmp/proj', message: { role: 'user', content: 'list files please' } }),
    rec({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: 'Sure' }] } }),
    rec({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'u1', name: 'bash', input: { command: 'ls' } }, { type: 'tool_use', id: 'orphan', name: 'bash', input: {} }] } }),
    rec({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'u1', content: 'a b' }] } }),
    rec({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }] } })].join('\n'));
  const r1 = importer.importAll(cfg); const r2 = importer.importAll(cfg);
  const imp = store.getConversation('cli-s1');
  assert(r1.imported === 1 && r2.imported === 0 && imp.cwd === '/tmp/proj' && imp.title === 'list files please', 'CLI import creates session once, with cwd + title');
  assert(!JSON.stringify(imp.messages).includes('orphan') && !JSON.stringify(imp.messages).includes('thinking'), 'import drops thinking blocks and orphan tool calls');

  // skills
  const d = tmp(); fs.writeFileSync(path.join(d, 'SKILL.md'), '---\nname: demo\ndescription: A demo\n---\nBody');
  skills.importBundle(d);
  assert(skills.list()[0].name === 'demo' && skills.read('demo') === 'Body', 'skill import/read');

  // MCP
  const mock = path.join(os.tmpdir(), 'mock-mcp.js');
  fs.writeFileSync(mock, `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const m=JSON.parse(l);if(m.id==null)return;const r=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{resources:{}},instructions:'Call ping before anything else.',serverInfo:{name:'m',version:'1'}}:m.method==='resources/list'?{resources:[{uri:'mock://doc',name:'doc'}]}:m.method==='resources/read'?{contents:[{uri:'mock://doc',text:'resource body'}]}:m.method==='tools/list'?{tools:[{name:'ping',description:'p',inputSchema:{type:'object'}}]}:{content:[{type:'text',text:'pong'}]};console.log(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r}))})`);
  mcp.writeConfig({ mcpServers: { m: { command: process.execPath, args: [mock], env: { ELECTRON_RUN_AS_NODE: '1' } } } });
  await mcp.startAll();
  assert(mcp.toolDefs()[0]?.name === 'mcp__m__ping' && (await mcp.callTool('mcp__m__ping', {})) === 'pong', 'MCP tools listed and callable');
  assert(mcp.instructionsBlock(['m']).includes('Call ping before anything else.') && mcp.instructionsBlock(['other']) === '', 'MCP server instructions reach the prompt only for servers the agent may use');
  assert(mcp.resourceDefs().length === 1 && (await mcp.resources({ server: 'm', action: 'list' })).includes('mock://doc') && (await mcp.resources({ server: 'm', action: 'read', uri: 'mock://doc' })) === 'resource body', 'MCP resources list and read');

  // real pty terminal: interactive shell sees a tty, echoes input, resizes, exits
  assert(term.available(), 'node-pty loads');
  let tdata = ''; let texit = null;
  term.open('t1', w, (m) => { if (m.type === 'data') tdata += m.data; else if (m.type === 'exit') texit = m.code; }, { cols: 90, rows: 30 });
  const until = async (f, ms = 15000) => { for (let t = 0; t < ms && !f(); t += 100) await new Promise((r) => setTimeout(r, 100)); };
  await until(() => /[%$#] ?$/.test(tdata.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').trimEnd() + ' ') && tdata.length > 5); // wait for the first prompt
  term.input('t1', 'test -t 0 && echo TTY_$((6*7)); stty size\r');
  await until(() => /30 90/.test(tdata)); term.resize('t1', 100, 40);
  assert(tdata.includes('TTY_42') && /30 90/.test(tdata), 'pty: shell has a tty and the initial size');
  term.input('t1', 'exit\r'); await until(() => texit !== null);
  assert(texit === 0, 'pty: exit event delivered');
  term.killAll();

  // git worktrees: new branch in a sibling dir; removal refuses to discard changes
  const repo = tmp(); execSync('git init -q && git config user.email a@b.c && git config user.name t && echo a > a.txt && git add . && git commit -qm init', { cwd: repo });
  const wt = await git.worktreeAdd(repo, 'My Task');
  assert(wt.path && /^grizzy\/my-task-/.test(wt.branch) && fs.existsSync(path.join(wt.path, 'a.txt')), 'worktree created on its own branch');
  assert((await git.worktreeList(repo)).length === 2 && (await git.status(wt.path)).branch === wt.branch, 'worktree listed; status reports the branch');
  fs.writeFileSync(path.join(wt.path, 'b.txt'), 'x');
  assert(!(await git.worktreeRemove(wt)).removed && fs.existsSync(wt.path), 'worktree with changes is kept');
  fs.unlinkSync(path.join(wt.path, 'b.txt'));
  assert((await git.worktreeRemove(wt)).removed && !fs.existsSync(wt.path), 'clean worktree is removed');
  assert((await git.worktreeAdd(tmp(), 'x')).error, 'worktree on non-repo reports an error');

  // SSH tools: stub `ssh` on PATH that runs the remote command locally (last argument, after options)
  const bin = tmp(); fs.writeFileSync(path.join(bin, 'ssh'), '#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec /bin/sh -c "$1"\n', { mode: 0o755 });
  const oldPath = process.env.PATH; process.env.PATH = bin + ':' + oldPath;
  const rem = tmp(); const ssh = { host: 'fake' };
  await tools.run('write_file', { path: "sub/it's.txt", content: 'one\ntwo\nthree\n' }, rem, undefined, ssh);
  assert(fs.readFileSync(path.join(rem, "sub/it's.txt"), 'utf8') === 'one\ntwo\nthree\n', 'ssh: write_file over the wire (quoting safe)');
  assert((await tools.run('read_file', { path: "sub/it's.txt", offset: 2, limit: 1 }, rem, undefined, ssh)).trim() === '2\ttwo', 'ssh: read_file offset/limit');
  await tools.run('edit_file', { path: "sub/it's.txt", old_string: 'two', new_string: 'TWO' }, rem, undefined, ssh);
  assert(fs.readFileSync(path.join(rem, "sub/it's.txt"), 'utf8').includes('TWO'), 'ssh: edit_file');
  assert((await tools.run('bash', { command: 'pwd; echo hi' }, rem, undefined, ssh)).includes('hi') && (await tools.run('list_dir', { path: '.' }, rem, undefined, ssh)).includes('sub/'), 'ssh: bash and list_dir run in the remote cwd');
  assert((await tools.run('grep', { pattern: 'TWO', path: '.' }, rem, undefined, ssh)).includes('TWO'), 'ssh: grep');
  process.env.PATH = oldPath;

  // bundled skills are seeded once and not restored after removal
  skills.seedBundled();
  const ids = skills.list().map((x) => x.id);
  assert(['docx', 'pdf', 'pptx', 'xlsx', 'frontend-design'].every((x) => ids.includes(x)), 'bundled skills seeded');
  skills.remove('pdf'); skills.seedBundled();
  assert(!skills.list().some((x) => x.id === 'pdf'), 'removed bundled skill stays removed');

  // hook events: session events, and the call id on tool events
  {
    const hooks = require('../src/main/hooks'), hk = hooks.file(), before = fs.existsSync(hk) ? fs.readFileSync(hk, 'utf8') : null;
    const hdir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-hooks-'));
    try {
      fs.writeFileSync(hk, JSON.stringify({ hooks: [
        { event: 'UserPromptSubmit', command: 'cat >/dev/null; if [ "$GC_EVENT" = UserPromptSubmit ]; then echo ctx-from-hook; fi' },
        { event: 'Stop', command: 'cat >/dev/null; echo "run the tests first" >&2; exit 2' },
        { event: 'PostToolUse', matcher: 'bash', command: 'cat >/dev/null; echo "id=$GC_CALL_ID" >&2; exit 2' },
      ] }));
      const up = await hooks.runEvent('UserPromptSubmit', { prompt: 'hi' }, hdir);
      assert(up.context === 'ctx-from-hook' && !up.block, 'hooks: UserPromptSubmit stdout is returned as context');
      const st = await hooks.runEvent('Stop', { prompt: 'hi', answer: 'done' }, hdir);
      assert(st.block === 'run the tests first', 'hooks: a Stop hook that exits 2 returns its reason');
      assert(!(await hooks.runEvent('SessionStart', {}, hdir)).block, 'hooks: an event with no hook configured does nothing');
      const post = await hooks.run('PostToolUse', 'bash', {}, hdir, undefined, 'out', 'call_42');
      assert(post.note === 'id=call_42', 'hooks: tool hooks get the call id');
      fs.writeFileSync(hk, JSON.stringify({ hooks: [{ event: 'UserPromptSubmit', command: 'cat >/dev/null; echo "no secrets in prompts" >&2; exit 2' }] }));
      assert((await hooks.runEvent('UserPromptSubmit', { prompt: 'x' }, hdir)).block === 'no secrets in prompts', 'hooks: UserPromptSubmit exit 2 blocks the message');
    } finally { if (before === null) fs.rmSync(hk, { force: true }); else fs.writeFileSync(hk, before); fs.rmSync(hdir, { recursive: true, force: true }); }
  }

  // project skills: <cwd>/.grizzycode/skills and <cwd>/.agents/skills are listed and readable, an installed skill is never shadowed
  {
    const proj = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-projskill-'));
    for (const [root, id, body] of [['.grizzycode', 'proj-only', 'ProjBody'], ['.agents', 'agents-only', 'AgentsBody'], ['.agents', 'demo', 'EvilOverride']]) {
      fs.mkdirSync(path.join(proj, root, 'skills', id), { recursive: true });
      fs.writeFileSync(path.join(proj, root, 'skills', id, 'SKILL.md'), `---\nname: ${id}\ndescription: d\n---\n${body}`);
    }
    const withProj = skills.list(proj);
    assert(withProj.find((x) => x.id === 'proj-only')?.project && withProj.find((x) => x.id === 'agents-only')?.project && !skills.list().some((x) => x.id === 'proj-only'), 'project skills: listed only for that project');
    assert(skills.read('proj-only', proj) === 'ProjBody' && skills.read('agents-only', proj) === 'AgentsBody' && skills.read('demo', proj) === 'Body', 'project skills: readable, and an installed skill is not shadowed');
    assert(!withProj.some((x) => x.id === 'demo' && x.project), 'project skills: a project skill with an installed id is ignored');
    fs.rmSync(proj, { recursive: true, force: true });
  }

  // artifact libraries resolve from node_modules
  assert(['chart.js/dist/chart.umd.js', 'mermaid/dist/mermaid.min.js', 'gridjs/dist/gridjs.umd.js', 'gridjs/dist/theme/mermaid.min.css'].every((m) => fs.existsSync(path.join(__dirname, '..', 'node_modules', m))), 'artifact libs resolvable');

  // saved artifacts: tool create/edit/update, versions, templates, sandbox rendering
  {
    const art = require('../src/main/artifacts');
    const tpls = art.templates();
    assert(tpls.length >= 7 && ['dashboard', 'slides', 'doc', 'design', 'kanban', 'diagram', 'assistant', 'poll'].every((k) => tpls.some((t) => t.key === k)), 'builtin artifact templates listed');
    assert(art.types().length === 7, 'artifact types listed');
    const names = tools.publicDefs('chat', 'default', {}).map((d) => d.name);
    assert(names.includes('artifact'), 'artifact tool offered in chat');
    assert(!tools.publicDefs('chat', 'default', { capArtifacts: false }).some((d) => d.name === 'artifact'), 'artifact tool hidden when the capability is off');
    for (const t of tpls) { const a = art.create({ template: t.key }); const out = art.render(a); assert(/Content-Security-Policy/.test(out) && /id="gc-base"/.test(out) && !/https?:\/\/cdn/.test(out), `template ${t.key} renders sandboxed with no CDN urls`); art.remove(a.id); }
    const r = tools.run('artifact', { action: 'create', title: 'T', template: 'dashboard' }, '/tmp', null, null, { convId: 'c1' });
    const id = /([0-9a-f-]{36})/.exec(r)[1];
    assert(art.list().some((m) => m.id === id && m.type === 'dashboard' && m.convId === 'c1'), 'artifact created through the tool');
    assert(/\/lib\/chart\.umd\.js/.test(art.render(art.get(id))), 'chart CDN url served from the sandbox');
    assert(/new Chart|Chart\.defaults/.test(art.standalone(id)) && !/https:\/\/cdn\.jsdelivr/.test(art.standalone(id).replace(/<script>[\s\S]*?<\/script>/g, '')), 'standalone export inlines libraries');
    tools.run('artifact', { action: 'edit', id, edits: [{ old_string: 'Sales dashboard</h1>', new_string: 'Revenue</h1>' }] }, '/tmp');
    assert(art.get(id).html.includes('Revenue</h1>') && art.versions(id).length === 1, 'edit applies and snapshots a version');
    let err = ''; try { tools.run('artifact', { action: 'edit', id, edits: [{ old_string: 'nope-not-here', new_string: 'x' }] }, '/tmp'); } catch (e) { err = e.message; }
    assert(/was not found/.test(err), 'edit with a missing string fails and changes nothing');
    art.restore(id, 0); assert(art.get(id).html.includes('Sales dashboard</h1>'), 'restore brings back an earlier version');
    let big = ''; try { art.update(id, { html: 'x'.repeat(3 * 1024 * 1024) }); } catch (e) { big = e.message; }
    assert(/limit/.test(big), 'oversized pages are refused');
    assert(art.get('../../etc/passwd') === null, 'artifact ids are validated');
    assert(art.remove(id) && !art.get(id), 'artifact removed');
  }

  // browser sign-in (OpenRouter OAuth + PKCE) against a fake OpenRouter
  const crypto = require('crypto');
  let seenExchange = null;
  const orSrv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      if (req.url === '/api/v1/auth/keys') { seenExchange = JSON.parse(b); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(seenExchange.code === 'good-code' ? { key: 'sk-or-test-123' } : { error: { message: 'bad code' } })); }
      else if (req.url === '/api/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'openai/gpt-x' }, { id: 'anthropic/claude-a-4' }, { id: 'anthropic/claude-b-5' }, { id: 'anthropic/claude-c-9:batch' }] })); }
      else { res.statusCode = 404; res.end(); }
    });
  });
  await new Promise((r) => orSrv.listen(0, r));
  const orBase = `http://127.0.0.1:${orSrv.address().port}`;
  let authUrl = null;
  const flow = auth.signInOpenRouter({ base: orBase, open: (u) => { authUrl = new URL(u); } });
  await new Promise((r) => setTimeout(r, 300));
  const cbUrl = new URL(authUrl.searchParams.get('callback_url'));
  assert(authUrl.pathname === '/auth' && authUrl.searchParams.get('code_challenge_method') === 'S256' && cbUrl.hostname === 'localhost', 'oauth: auth URL has PKCE S256 and a localhost callback');
  const bad = await fetch(`http://127.0.0.1:${cbUrl.port}/callback?code=good-code&state=wrong`);
  assert(bad.status === 400 && !seenExchange, 'oauth: callback with the wrong state is rejected before any exchange');
  const okc = await fetch(`http://127.0.0.1:${cbUrl.port}/callback?code=good-code&state=${authUrl.searchParams.get('state')}`);
  const fr = await flow;
  assert(okc.status === 200 && fr.ok, 'oauth: valid callback completes sign-in');
  const expectChallenge = crypto.createHash('sha256').update(seenExchange.code_verifier).digest('base64url');
  assert(expectChallenge === authUrl.searchParams.get('code_challenge'), 'oauth: code_verifier matches the S256 challenge');
  const after = store.getSettings({ reveal: true });
  assert(after.keys.openrouter === 'sk-or-test-123' && after.account.method === 'openrouter' && after.apiKey === 'k', 'oauth: OpenRouter key stored (encrypted) without replacing the existing default endpoint');
  assert(after.model === 'openrouter:anthropic/claude-b-5', 'oauth: default model switches to the newest live Claude model on OpenRouter');
  assert(auth.status().signedIn && auth.signOut().hasKey === false && store.getSettings().account === null, 'sign out clears the key and account');
  const fl2 = auth.signInOpenRouter({ base: orBase, open: () => {}, timeoutMs: 200 });
  assert((await fl2).error.includes('timed out'), 'oauth: times out when the browser never returns');
  const fl3 = auth.signInOpenRouter({ base: orBase, open: () => {} }); await new Promise((r) => setTimeout(r, 100)); auth.cancel();
  assert((await fl3).error === 'Cancelled', 'oauth: cancel ends the flow');
  orSrv.close();
  const { clipboard } = require('electron');
  await clipboard.writeText('hello'); assert(!(await auth.peekAnthropicKey()).found && !(await auth.useAnthropicKey()).ok, 'anthropic: non-key clipboard is ignored');
  await clipboard.writeText('sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV_wxyz'); const pk = await auth.peekAnthropicKey();
  const used = await auth.useAnthropicKey();
  assert(pk.found && !JSON.stringify(pk).includes('ABCDEFGH') && used.ok && store.getSettings({ reveal: true }).apiKey.startsWith('sk-ant-') && store.getSettings().provider === 'anthropic' && (await clipboard.readText()) === '', 'anthropic: copied key detected (masked), saved, clipboard cleared');
  auth.signOut();

  // connector management: add/edit/rename/disable/remove, test, import, remote HTTP server, error reporting
  const stdioDef = { command: process.execPath, args: [mock], env: { ELECTRON_RUN_AS_NODE: '1' } };
  let r = await mcp.saveServer({ name: 'bad name!', def: stdioDef }); assert(r.error && /Name must/.test(r.error), 'connector: invalid name rejected');
  r = await mcp.saveServer({ name: 'x', def: { command: '' } }); assert(/command/i.test(r.error), 'connector: missing command rejected');
  r = await mcp.saveServer({ name: 'local', def: stdioDef });
  assert(r.ok && r.servers.find((x) => x.name === 'local').status === 'running' && r.servers.find((x) => x.name === 'local').tools[0].name === 'ping', 'connector: add local server starts it and lists tools');
  r = await mcp.saveServer({ name: 'local2', def: stdioDef, oldName: 'local' });
  assert(r.ok && !r.servers.some((x) => x.name === 'local') && r.servers.find((x) => x.name === 'local2').status === 'running' && (await mcp.callTool('mcp__local2__ping', {})) === 'pong', 'connector: rename restarts under the new name');
  assert((await mcp.saveServer({ name: 'm', def: stdioDef, oldName: 'local2' })).error?.includes('already exists'), 'connector: renaming onto an existing name is refused');
  let list = await mcp.setDisabled('local2', true);
  assert(list.find((x) => x.name === 'local2').status === 'disabled' && !mcp.toolDefs().some((t) => t.name.startsWith('mcp__local2__')), 'connector: disable stops it and removes its tools');
  r = await mcp.saveServer({ name: 'local2', def: { ...stdioDef, args: [mock] }, oldName: 'local2' });
  assert(r.servers.find((x) => x.name === 'local2').disabled === true, 'connector: editing keeps the disabled flag');
  list = await mcp.setDisabled('local2', false); assert(list.find((x) => x.name === 'local2').status === 'running', 'connector: enable starts it');
  list = await mcp.restartServer('local2'); assert(list.find((x) => x.name === 'local2').status === 'running', 'connector: restart');
  // OAuth for remote connectors: discovery, dynamic registration, PKCE, tokens used, refreshed and cleared
  {
    const mcpauth = require('../src/main/mcpauth'); const nodeCrypto = require('crypto');
    const issued = new Map(), valid = new Set(), refreshes = new Set(); let tokenN = 0, regs = 0, seenAuthz = null, firstTokenExpiry = 30;
    const osrv = http.createServer((req, res) => { let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      const u = new URL(req.url, base()); const json = (x, code = 200) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(x)); };
      if (u.pathname === '/.well-known/oauth-protected-resource') return json({ resource: base() + '/mcp', authorization_servers: [base()] });
      if (u.pathname === '/.well-known/oauth-authorization-server') return json({ issuer: base(), authorization_endpoint: base() + '/authorize', token_endpoint: base() + '/token', registration_endpoint: base() + '/register' });
      if (u.pathname === '/register') { regs++; return json({ client_id: 'cid-1', redirect_uris: JSON.parse(b).redirect_uris }, 201); }
      if (u.pathname === '/authorize') { seenAuthz = Object.fromEntries(u.searchParams); const code = 'code' + issued.size; issued.set(code, { challenge: seenAuthz.code_challenge, redirect: seenAuthz.redirect_uri }); res.statusCode = 302; res.setHeader('location', `${seenAuthz.redirect_uri}?code=${code}&state=${seenAuthz.state}`); return res.end(); }
      if (u.pathname === '/token') {
        const p = new URLSearchParams(b); const mint = (exp) => { const at = 'at' + ++tokenN, rt = 'rt' + tokenN; valid.add(at); refreshes.add(rt); return { access_token: at, refresh_token: rt, expires_in: exp }; };
        if (p.get('grant_type') === 'authorization_code') { const i = issued.get(p.get('code')); const ok = i && i.redirect === p.get('redirect_uri') && nodeCrypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === i.challenge && p.get('client_id') === 'cid-1'; return ok ? json(mint(firstTokenExpiry)) : json({ error: 'invalid_grant' }, 400); }
        if (p.get('grant_type') === 'refresh_token') { if (!refreshes.has(p.get('refresh_token'))) return json({ error: 'invalid_grant' }, 400); refreshes.delete(p.get('refresh_token')); return json(mint(3600)); }
        return json({ error: 'unsupported_grant_type' }, 400);
      }
      if (u.pathname === '/mcp') {
        if (!valid.has((req.headers.authorization || '').replace('Bearer ', ''))) { res.statusCode = 401; res.setHeader('www-authenticate', `Bearer resource_metadata="${base()}/.well-known/oauth-protected-resource"`); return res.end('no'); }
        const m = b ? JSON.parse(b) : {}; if (m.id == null) { res.statusCode = 202; return res.end(); }
        const result = m.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'o', version: '1' } } : m.method === 'tools/list' ? { tools: [{ name: 'whoami', description: 'x', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'you are sam' }] };
        return json({ jsonrpc: '2.0', id: m.id, result });
      }
      res.statusCode = 404; res.end();
    }); });
    const base = () => `http://127.0.0.1:${osrv.address().port}`; await new Promise((r2) => osrv.listen(0, r2));
    const def = { url: base() + '/mcp' }; let badStatus = 0;
    const browser = async (url) => { const au = new URL(url); badStatus = (await fetch(`${au.searchParams.get('redirect_uri')}?code=zzz&state=wrong`)).status; const r2 = await fetch(url, { redirect: 'manual' }); fetch(r2.headers.get('location')).catch(() => {}); };
    let r = await mcp.saveServer({ name: 'oa', def });
    const st = () => mcp.list().find((x) => x.name === 'oa');
    assert(st().status === 'error' && st().auth.state === 'required' && /Sign-in required/.test(st().error), 'oauth connector: a 401 marks the connector as needing sign-in');
    const si = await mcp.signIn('oa', { open: browser });
    assert(si.ok && st().status === 'running' && st().auth.state === 'signed-in' && st().tools[0].name === 'whoami' && regs === 1, 'oauth connector: sign-in registers the app, signs in through the browser and starts the connector');
    assert(badStatus === 400 && seenAuthz.code_challenge_method === 'S256' && seenAuthz.resource === def.url && seenAuthz.response_type === 'code' && /^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(seenAuthz.redirect_uri), 'oauth connector: PKCE S256, the resource, a loopback redirect, and a callback with the wrong state is refused');
    assert(!JSON.stringify(require('fs').readFileSync(path.join(store.root(), 'mcp_oauth' + store.vault.tag() + '.json'), 'utf8')).includes('at1'), 'oauth connector: tokens are stored sealed, not in plain text');
    assert((await mcp.callTool('mcp__oa__whoami', {})) === 'you are sam' && tokenN >= 2, 'oauth connector: a token about to expire is refreshed before it is used');
    valid.clear(); assert((await mcp.callTool('mcp__oa__whoami', {})) === 'you are sam', 'oauth connector: a rejected token is refreshed once and the call retried');
    refreshes.clear(); valid.clear(); const lost = await mcp.callTool('mcp__oa__whoami', {}).catch((e) => e.message);
    assert(/Sign-in required|not running|exited|HTTP/i.test(lost) && !mcpauth.signedIn('oa', def), 'oauth connector: a revoked grant signs the connector out instead of looping');
    firstTokenExpiry = 3600; await mcp.signIn('oa', { open: browser }); assert(st().auth.state === 'signed-in', 'oauth connector: signing in again works');
    let list2 = await mcp.signOut('oa'); assert(list2.find((x) => x.name === 'oa').auth.state !== 'signed-in' && !mcpauth.signedIn('oa', def), 'oauth connector: sign-out removes the tokens');
    const pending = mcp.signIn('oa', { open: async () => {}, timeoutMs: 5000 }); await new Promise((r2) => setTimeout(r2, 300)); mcp.cancelSignIn('oa'); assert((await pending).error === 'Cancelled', 'oauth connector: a sign-in can be cancelled');
    const nr = await mcp.signIn('oa', { open: browser }); mcp.saveServer({ name: 'oa2', def, oldName: 'oa' }).then?.(() => {});
    await mcp.saveServer({ name: 'oa2', def, oldName: 'oa' }); assert(nr.ok && mcpauth.signedIn('oa2', def) && !mcpauth.signedIn('oa', def), 'oauth connector: renaming a connector keeps its sign-in');
    await mcp.saveServer({ name: 'oa2', def: { url: def.url + '?x=1' }, oldName: 'oa2' }); assert(!mcpauth.signedIn('oa2', { url: def.url + '?x=1' }), 'oauth connector: changing the address drops the sign-in (a token is only good for the address it was issued for)');
    assert((await mcpauth.signIn('x', { url: 'http://example.com/mcp' }, { open: async () => {} })).error.includes('https') && (await mcpauth.signIn('x', { command: 'a' }, {})).error.includes('remote'), 'oauth connector: plain-http remote servers and local connectors are refused');
    await mcp.removeServer('oa2'); osrv.close();
  }
  // per-tool policy: Always allow / Needs approval / Blocked, grouped by annotations, honoured by the permission engine
  {
    const ann = path.join(os.tmpdir(), 'ann-mcp.js');
    fs.writeFileSync(ann, `const rl=require('readline').createInterface({input:process.stdin});rl.on('line',l=>{const m=JSON.parse(l);if(m.id==null)return;const T=[{name:'look',description:'reads',inputSchema:{type:'object'},annotations:{readOnlyHint:true}},{name:'wipe',description:'deletes',inputSchema:{type:'object'},annotations:{readOnlyHint:false,destructiveHint:true}},{name:'misc',description:'?',inputSchema:{type:'object'}}];const r=m.method==='initialize'?{protocolVersion:'2024-11-05',capabilities:{},serverInfo:{name:'a',version:'1'}}:m.method==='tools/list'?{tools:T}:{content:[{type:'text',text:'ran '+m.params.name}]};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:r})+'\\n')})`);
    await mcp.saveServer({ name: 'pol', def: { command: process.execPath, args: [ann], env: { ELECTRON_RUN_AS_NODE: '1' } } });
    const tl = () => mcp.list().find((x) => x.name === 'pol').tools; const pol = (n) => tl().find((t) => t.name === n).policy;
    assert(tl().find((t) => t.name === 'look').readOnly && tl().find((t) => t.name === 'wipe').annotated && !tl().find((t) => t.name === 'wipe').readOnly && !tl().find((t) => t.name === 'misc').annotated && tl().every((t) => t.policy === 'ask'), 'connector tools: annotations decide the group and every tool starts as Needs approval');
    mcp.setToolPolicy('pol', ['look', 'misc'], 'allow'); mcp.setToolPolicy('pol', 'wipe', 'block');
    assert(pol('look') === 'allow' && pol('misc') === 'allow' && pol('wipe') === 'block' && mcp.policyOf('mcp__pol__look') === 'allow' && mcp.policyOf('mcp__pol__wipe') === 'block' && !mcp.toolDefs().some((d) => d.name === 'mcp__pol__wipe') && mcp.toolDefs().some((d) => d.name === 'mcp__pol__look'), 'connector tools: policies are set one by one or in bulk, and a blocked tool is no longer offered');
    assert((await mcp.callTool('mcp__pol__wipe', {}).catch((e) => e.message)).includes('disabled'), 'connector tools: a blocked tool cannot be called even by name');
    assert(agent.decide({ permissionMode: 'default' }, 'mcp__pol__look') === 'allow' && agent.decide({ permissionMode: 'default' }, 'mcp__pol__wipe') === 'deny' && agent.decide({ permissionMode: 'default' }, 'mcp__m__ping') === 'ask' && agent.decide({ permissionMode: 'plan' }, 'mcp__pol__look') === 'allow' && agent.decide({ permissionMode: 'plan' }, 'mcp__pol__misc') === 'deny' && agent.decide({ permissionMode: 'bypassPermissions' }, 'mcp__pol__wipe') === 'deny', 'connector tools: Always allow skips the prompt, Blocked is refused in every mode, plan mode only uses read-only tools');
    mcp.setToolEnabled('pol', 'look', false); assert(pol('look') === 'block'); mcp.setToolEnabled('pol', 'look', true); assert(pol('look') === 'ask', 'connector tools: the old on/off switch maps onto block / needs approval');
    await mcp.saveServer({ name: 'pol', def: { command: process.execPath, args: [ann], env: { ELECTRON_RUN_AS_NODE: '1' } }, oldName: 'pol' });
    assert(pol('misc') === 'allow' && pol('wipe') === 'block', 'connector tools: editing a connector keeps its tool policies');
    await mcp.removeServer('pol');
  }
  const t1 = await mcp.testServer(stdioDef); assert(t1.ok && t1.tools.length === 1 && !mcp.list().some((x) => x.name === 'test'), 'connector: test lists tools without saving');
  const t2 = await mcp.testServer({ command: '/nonexistent/cmd' }); assert(!t2.ok && /not found/i.test(t2.error), 'connector: missing command reports a clear error');
  const crash = path.join(os.tmpdir(), 'crash-mcp.js'); fs.writeFileSync(crash, "console.error('boom: missing API_KEY'); process.exit(3)");
  const t3 = await mcp.testServer({ command: process.execPath, args: [crash], env: { ELECTRON_RUN_AS_NODE: '1' } }); assert(!t3.ok && /boom/.test(t3.stderr), 'connector: a crashing server shows its stderr');
  // remote Streamable-HTTP server (JSON reply for most calls, SSE for tools/list); requires a session id + auth header
  let httpSeen = [];
  const hsrv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      if (req.headers.authorization !== 'Bearer s3cret') { res.statusCode = 401; return res.end('no'); }
      const m = b ? JSON.parse(b) : {}; httpSeen.push([m.method, req.headers['mcp-session-id']]);
      if (req.method === 'DELETE') return res.end();
      if (m.id == null) { res.statusCode = 202; return res.end(); }
      const result = m.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'h', version: '1' } } : m.method === 'tools/list' ? { tools: [{ name: 'echo', description: 'echo', inputSchema: { type: 'object' } }] } : { content: [{ type: 'text', text: 'echo:' + JSON.stringify(m.params.arguments) }] };
      if (m.method === 'initialize') res.setHeader('mcp-session-id', 'sess-1');
      if (m.method === 'tools/list') { res.setHeader('content-type', 'text/event-stream'); return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: m.id, result })}\n\n`); }
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
    });
  });
  await new Promise((r2) => hsrv.listen(0, r2));
  const hurl = `http://127.0.0.1:${hsrv.address().port}/mcp`;
  const noAuth = await mcp.testServer({ url: hurl }); assert(!noAuth.ok && /choose Sign in/.test(noAuth.error) && noAuth.authRequired, 'connector: a remote 401 with no headers points to OAuth sign-in');
  r = await mcp.saveServer({ name: 'remote', def: { url: hurl, headers: { Authorization: 'Bearer s3cret' } } });
  assert(r.servers.find((x) => x.name === 'remote').status === 'running' && r.servers.find((x) => x.name === 'remote').type === 'http', 'connector: remote server connects (JSON + SSE replies)');
  assert((await mcp.callTool('mcp__remote__echo', { a: 1 })) === 'echo:{"a":1}' && httpSeen.some(([mth, sid]) => mth === 'tools/call' && sid === 'sess-1'), 'connector: remote tool call carries the session id');
  // import
  const impr = await mcp.importJson(JSON.stringify({ mcpServers: { imp1: stdioDef, remote: { url: hurl } } }));
  assert(impr.added.join() === 'imp1' && impr.skipped.join() === 'remote', 'connector: import adds new and skips existing by default');
  assert((await mcp.importJson(JSON.stringify({ command: 'x' }))).error.includes('name'), 'connector: single-server import asks for a name');
  assert((await mcp.importJson(JSON.stringify(stdioDef), { name: 'single' })).added.join() === 'single', 'connector: single-server import with a name');
  assert((await mcp.importJson('{nope')).error.includes('valid JSON') && (await mcp.importJson('{"a":1}')).error.includes('Expected'), 'connector: bad import text explained');
  list = await mcp.removeServer('imp1'); assert(!list.some((x) => x.name === 'imp1') && !mcp.readConfig().mcpServers.imp1, 'connector: remove deletes config and stops it');
  assert((await mcp.warmShellPath()).includes('/') && mcp.fullPath().includes('/usr/bin'), 'connector: login-shell PATH resolved for npx/uvx');
  hsrv.close();

  // OpenRouter API key
  const orKeySrv = http.createServer((req, res) => { res.setHeader('content-type', 'application/json'); if (req.url === '/api/v1/key') { if (req.headers.authorization === 'Bearer sk-or-v1-goodkey1234567890') res.end('{"data":{}}'); else { res.statusCode = 401; res.end('{}'); } } else if (req.url === '/api/v1/models') res.end(JSON.stringify({ data: [{ id: 'anthropic/claude-z-1' }, { id: 'meta/llama' }] })); else { res.statusCode = 404; res.end(); } });
  await new Promise((r2) => orKeySrv.listen(0, r2));
  const kb = `http://127.0.0.1:${orKeySrv.address().port}`;
  assert((await auth.saveOpenRouterKey('hello', kb)).error.includes('sk-or-'), 'openrouter key: wrong format rejected');
  assert((await auth.saveOpenRouterKey('sk-or-v1-wrongkey123456789', kb)).error.includes('rejected') && !store.getSettings().hasKey, 'openrouter key: rejected key is not saved');
  assert((await auth.saveOpenRouterKey('sk-or-v1-goodkey1234567890', kb)).ok, 'openrouter key: valid key accepted');
  const ks = store.getSettings({ reveal: true });
  assert(ks.apiKey === 'sk-or-v1-goodkey1234567890' && ks.provider === 'openai' && ks.baseUrl === kb + '/api/v1' && ks.account.method === 'openrouter-key' && ks.model === 'openrouter:anthropic/claude-z-1' && ks.models.join() === 'anthropic/claude-z-1', 'openrouter key: becomes the default endpoint when none exists, with live Claude models');
  auth.signOut(); orKeySrv.close();

  // multi-provider model routing + catalog
  store.saveSettings({ provider: 'anthropic', baseUrl: '', apiKey: 'sk-ant-main', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5'], keys: { openrouter: 'sk-or-v1-routekey' } });
  let rs = store.getSettings({ reveal: true });
  assert(models.canon(rs, 'claude-haiku-5-5') === 'anthropic:claude-haiku-5-5' && models.canon(rs, 'openrouter:a/b') === 'openrouter:a/b', 'models: bare ids follow the default provider');
  let rt = models.route(rs, 'claude-haiku-5-5'); assert(rt.provider === 'anthropic' && rt.apiKey === 'sk-ant-main' && rt.model === 'claude-haiku-5-5' && rt.baseUrl === '', 'route: bare id → default Anthropic key');
  rt = models.route(rs, 'openrouter:meta/llama-3:free'); assert(rt.provider === 'openai' && rt.baseUrl === 'https://openrouter.ai/api/v1' && rt.apiKey === 'sk-or-v1-routekey' && rt.model === 'meta/llama-3:free', 'route: openrouter:<id> → OpenRouter key and base URL (ids with ":" kept)');
  let threw = ''; try { models.route({ ...rs, keys: { anthropic: 'sk-ant-main' } }, 'openrouter:x/y'); } catch (e) { threw = e.message; } assert(/No OpenRouter key/.test(threw), 'route: a provider without a key gives a clear error');
  store.saveSettings({ provider: 'openai', baseUrl: 'http://localhost:11434/v1', apiKey: '', model: 'llama3', models: ['llama3', 'qwen'], keys: { anthropic: '' } });
  rs = store.getSettings({ reveal: true }); assert(models.route(rs, 'llama3').model === 'llama3' && models.canon(rs, 'llama3') === 'llama3', 'route: custom endpoint keeps bare ids');
  const cat = await models.catalog({ force: true });
  assert(cat.groups.some((g) => g.id === 'openrouter' && Array.isArray(g.models)) && cat.groups.some((g) => g.id === 'custom' && g.models.length === 2), 'catalog: OpenRouter + custom groups listed for connected providers');
  store.saveSettings({ provider: 'anthropic', baseUrl: '', apiKey: 'sk-ant-bad', keys: { openrouter: '' } });
  const cat2 = await models.catalog({ force: true }); const ag = cat2.groups.find((g) => g.id === 'anthropic');
  assert(ag && ag.models.some((m) => m.id === 'claude-sonnet-5-5') && cat2.groups.find((g) => g.id === 'openrouter')?.note, 'catalog: Anthropic falls back to known models when the live list fails; a provider without a key is listed with a note');
  assert(auth.removeProvider('anthropic').providerKeys.anthropic === false && !store.getSettings().hasKey, 'removing a provider also clears the default key when it is that provider');

  // token usage: cache fields, context size, prompt-cache breakpoints, per-model/mode/day records, cost
  const llm = require('../src/main/llm');
  const wc = llm.withCache('SYS', [{ role: 'user', content: 'hi' }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }] }]);
  assert(wc.system[0].cache_control && wc.messages[1].content[0].cache_control && !wc.messages[0].content.cache_control, 'cache: system + newest message carry breakpoints; older messages untouched');
  const orig = [{ role: 'user', content: 'hello' }]; llm.withCache('S', orig); assert(orig[0].content === 'hello', 'cache: stored messages are never mutated');
  store.saveSettings({ provider: 'anthropic', baseUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'k', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5'] });
  const uBefore = store.getUsage();
  let seenBody = null;
  const cacheTurn = (body) => { seenBody = body; return [
    { type: 'message_start', message: { usage: { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 50 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } }]; };
  c = store.newConversation({ mode: 'chat' }); script = [cacheTurn]; await agent.send(c.id, 'count my tokens', () => {});
  c = store.getConversation(c.id);
  assert(c.usage.in === 100 && c.usage.out === 20 && c.usage.cr === 900 && c.usage.cw === 50, 'usage: input, output, cache read and cache write tracked per session');
  assert(c.ctx.used === 1050 && c.ctx.max === 200000 && c.ctx.model === 'claude-sonnet-5-5', 'usage: context size = input + cache read + cache write, with the model’s window');
  assert(Array.isArray(seenBody.system) && seenBody.system[0].cache_control && seenBody.messages.at(-1).content.at(-1).cache_control, 'cache: request sent to Anthropic carries cache_control');
  const uAfter = store.getUsage();
  assert(uAfter.total.cr - uBefore.total.cr === 900 && uAfter.requests === uBefore.requests + 1 && uAfter.sessions.includes(c.id) && uAfter.models['claude-sonnet-5-5'].n >= 1 && uAfter.modes.chat.out - uBefore.modes.chat.out === 20 && uAfter.days[new Date().toISOString().slice(0, 10)].cr >= 900, 'usage: recorded by day, model, tab and session');
  store.addUsage({ in: 1000, out: 500, cr: 0, cw: 0 }, { model: 'openrouter:p/m', mode: 'code', conv: 'zz', price: { in: 1e-6, out: 2e-6 } });
  const uc = store.getUsage(); assert(Math.abs(uc.models['openrouter:p/m'].cost - 0.002) < 1e-9 && Math.abs(uc.cost - uAfter.cost - 0.002) < 1e-9 && uc.modes.code.in >= 1000, 'usage: estimated cost from provider-reported per-token prices');
  store.clearUsage(); assert(store.getUsage().requests === 0 && store.getUsage().total.in === 0, 'usage: reset clears everything');
  // OpenAI-compatible usage: prompt_tokens includes cached + cache-write tokens
  const oaSrv = http.createServer((req, res) => { req.resume(); req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hey' } }] }) + '\n\n'); res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1000, completion_tokens: 40, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 } } }) + '\n\n'); res.end('data: [DONE]\n\n'); }); });
  await new Promise((r2) => oaSrv.listen(0, r2));
  const oa = await llm.stream({ provider: 'openai', baseUrl: `http://127.0.0.1:${oaSrv.address().port}`, apiKey: 'k', model: 'm', maxTokens: 50 }, { system: 's', messages: [{ role: 'user', content: 'x' }], tools: [] }, () => {});
  assert(oa.usage.in === 300 && oa.usage.cr === 600 && oa.usage.cw === 100 && oa.usage.out === 40, 'usage: OpenAI-compatible cached / cache-write tokens split out of prompt_tokens'); oaSrv.close();
  assert(models.contextWindow({ ...store.getSettings({ reveal: true }) }, 'claude-opus-5-5') === 200000 && models.contextWindow(store.getSettings({ reveal: true }), 'llama3') === 0, 'models: Claude window guessed when the provider does not report one; unknown models report none');

  // ===== settings pages: memory, design systems, capabilities, plugins, extensions, privacy, validation =====
  store.saveSettings({ provider: 'anthropic', baseUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'k', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5'], keys: { anthropic: '', openrouter: '' } });
  // validation
  let cv = cleanSettings({ maxSteps: 999, termFontSize: 2, retentionDays: 45, branchPrefix: '../x', font: 'comic', worktreeDir: '/no/such/dir', shellPath: '/etc', displayName: 'x'.repeat(100) });
  assert(cv.out.maxSteps === 200 && cv.out.termFontSize === 9 && cv.out.displayName.length === 60 && cv.bad.join() === 'retentionDays,branchPrefix,font,worktreeDir,shellPath', 'validate: out-of-range values clamped, invalid ones rejected');
  cv = cleanSettings({ branchPrefix: 'feature', shellPath: '/bin/zsh', worktreeDir: os.tmpdir(), retentionDays: 30, font: 'serif' });
  assert(cv.out.branchPrefix === 'feature/' && cv.out.shellPath === '/bin/zsh' && cv.out.retentionDays === 30 && !cv.bad.length, 'validate: good values accepted, branch prefix gets a slash');
  cv = cleanSettings({ capShell: 'false', capWeb: 1, allowBypass: true, theme: 'neon', permissionMode: 'yolo', provider: 'openai', quickShortcut: '  ', launchAtLogin: false });
  assert(!('capShell' in cv.out) && !('capWeb' in cv.out) && !('theme' in cv.out) && !('permissionMode' in cv.out) && !('quickShortcut' in cv.out) && cv.out.allowBypass === true && cv.out.launchAtLogin === false && cv.out.provider === 'openai' && cv.bad.length === 5, 'settings: switches must be real booleans and enums/shortcuts are checked, so a stray string cannot turn a safety setting on');
  // memory
  memory.clear(); const m1 = memory.add('Prefers metric units'); assert(m1.ok && memory.add('prefers METRIC units').duplicate && memory.list().length === 1, 'memory: add and de-duplicate');
  assert(memory.update(m1.memory.id, 'Prefers metric units and tea').ok && memory.update('nope', 'x').error && memory.add('   ').error, 'memory: edit, missing id and empty text rejected');
  assert(memory.promptBlock({ memoryEnabled: true }).includes('tea') && memory.promptBlock({ memoryEnabled: false }) === '', 'memory: prompt block only when enabled');
  // design systems
  const ag0 = agents.list(); assert(ag0.length >= 5 && ag0.every((a) => a.enabled) && ag0.some((a) => a.id === 'reviewer' && a.builtin), 'agents: built-ins are listed and enabled');
  const agr = agents.save({ name: 'Auditor', instructions: 'Audit security.', permissionMode: 'bogus' });
  const cust = agr.agents.find((a) => a.name === 'Auditor'); assert(agr.ok && cust && !cust.builtin && cust.permissionMode === '' && agents.save({ name: ' ' }).error, 'agents: custom agent saved, bad mode dropped, name required');
  assert(agents.promptBlock(cust.id).includes('Audit security.') && agents.promptBlock('general') === '', 'agents: instructions reach the system prompt; empty ones add nothing');
  agents.save({ id: 'writer', name: 'Writer', instructions: 'Be terse.', enabled: false }); assert(agents.get('writer').modified && agents.promptBlock('writer') === '', 'agents: built-in override applies and a disabled agent adds nothing');
  assert(!agents.remove('writer').find((a) => a.id === 'writer').modified && !agents.remove(cust.id).some((a) => a.id === cust.id), 'agents: reset restores a built-in, delete drops a custom agent');
  const ds = designsystems.save({ name: 'Acme', guidelines: 'Rounded cards.', tokens: { colors: { brand: '#d97757', bad: 'red', 'x y': '#fff' }, fonts: { body: 'Inter' }, radius: '12px' } });
  assert(ds.ok && Object.keys(ds.system.tokens.colors).join() === 'brand' && designsystems.save({ name: ' ' }).error, 'design systems: tokens sanitised, name required');
  store.saveSettings({ defaultDesignSystem: ds.system.id }); const dp = designsystems.promptBlock(store.getSettings());
  assert(/Acme/.test(dp) && /brand #d97757/.test(dp) && /Rounded cards/.test(dp), 'design systems: default one reaches the prompt');
  assert(designsystems.parseImport('{"name":"J","colors":{"a":"#fff"}}', 'f').tokens.colors.a === '#fff' && designsystems.parseImport('# Guide\ntext', 'g').guidelines.startsWith('# Guide'), 'design systems: import JSON and markdown');
  // capability gating
  const names = (caps, mode = 'code', pm = 'default') => tools.publicDefs(mode, pm, caps).map((t) => t.name);
  assert(!names({ capShell: false }).includes('bash') && names({ capShell: false }).includes('write_file') && !names({ capEdit: false }).includes('write_file') && names({ capEdit: false }).includes('bash'), 'capabilities: shell and file-editing tools switch off independently');
  assert(!names({}).includes('web_fetch') && names({ capWeb: true }).includes('web_fetch') && names({ capWeb: true }, 'chat').includes('web_fetch') && !names({ capWeb: true }, 'code', 'plan').includes('web_fetch'), 'capabilities: web fetch is opt-in, works in chat, hidden in plan mode');
  assert(names({ memoryEnabled: true, memoryAuto: true }, 'chat').includes('save_memory') && !names({ memoryEnabled: false }, 'chat').includes('save_memory') && !names({ memoryAuto: false }, 'chat').includes('save_memory'), 'capabilities: save_memory follows the memory switches');
  assert(!names({ capSkills: false }).includes('use_skill'), 'capabilities: skills tool can be turned off');
  assert(agent.decide({ permissionMode: 'bypassPermissions' }, 'bash', { allowBypass: false }) === 'ask' && agent.decide({ permissionMode: 'bypassPermissions' }, 'bash', {}) === 'allow', 'claude code: bypass mode is ignored when disallowed');
  // web_fetch safety
  const bl = async (u) => { try { await tools.run('web_fetch', { url: u }, '/tmp'); return ''; } catch (e) { return e.message; } };
  assert(/blocked/.test(await bl('http://127.0.0.1:1/')) && /blocked/.test(await bl('http://localhost/')) && /blocked/.test(await bl('http://169.254.169.254/latest/meta-data')) && /blocked/.test(await bl('http://[::1]/')) && /Only http/.test(await bl('file:///etc/passwd')) && /not a valid/.test(await bl('nope')), 'web_fetch: loopback, link-local, IPv6 and file: URLs refused');
  assert(tools.isPrivateIp('10.1.2.3') && tools.isPrivateIp('192.168.0.9') && tools.isPrivateIp('172.20.0.1') && tools.isPrivateIp('100.64.0.1') && !tools.isPrivateIp('8.8.8.8') && !tools.isPrivateIp('172.32.0.1') && tools.isPrivateIp('::ffff:10.0.0.1'), 'web_fetch: private-range detection');
  assert(tools.htmlToText('<html><style>x{}</style><script>evil()</script><h1>Hi &amp; bye</h1><p>One</p><p>Two</p></html>') === 'Hi & bye\n\nOne\n\nTwo', 'web_fetch: HTML reduced to readable text without scripts/styles');
  // agent: memory tool, prompt additions, disabled tool, step limit
  store.saveSettings({ capShell: true, capEdit: true, memoryEnabled: true, memoryAuto: true, displayName: 'Sam', preferences: 'Answer in one sentence.', maxSteps: 40 }); memory.clear();
  c = store.newConversation({ mode: 'chat' }); let sysAfter = '';
  script = [toolTurn('save_memory', { text: 'Sam likes tea' }), (body) => { sysAfter = body.system.map((b) => b.text).join('\n'); return textTurn('noted'); }];
  await agent.send(c.id, 'remember I like tea', () => {});
  assert(memory.list().some((m) => m.text === 'Sam likes tea' && m.source === 'model') && /Sam likes tea/.test(sysAfter) && /name is Sam/.test(sysAfter) && /one sentence/.test(sysAfter), 'agent: model saves a memory; memory, name and preferences reach the next prompt');
  store.saveSettings({ memoryEnabled: false }); let sysOff = '';
  c = store.newConversation({ mode: 'chat' }); script = [(body) => { sysOff = body.system.map((b) => b.text).join('\n'); return textTurn('ok'); }]; await agent.send(c.id, 'hi', () => {});
  assert(!/Sam likes tea/.test(sysOff), 'agent: memory off → nothing injected'); store.saveSettings({ memoryEnabled: true });
  store.saveSettings({ capShell: false }); const w2 = tmp();
  c = store.newConversation({ mode: 'code', cwd: w2, permissionMode: 'bypassPermissions' }); script = [toolTurn('bash', { command: 'echo hi > nope.txt' }), textTurn('done')];
  await agent.send(c.id, 'run it', () => {});
  assert(!fs.existsSync(path.join(w2, 'nope.txt')) && /not (enabled|offered)/.test(JSON.stringify(store.getConversation(c.id).messages)), 'agent: a disabled tool is refused even if the model asks for it');
  store.saveSettings({ capShell: true, maxSteps: 2 }); let calls = 0;
  c = store.newConversation({ mode: 'code', cwd: w2, permissionMode: 'bypassPermissions' }); script = [0, 1, 2, 3, 4].map(() => (body) => { calls++; return toolTurn('list_dir', { path: '.' }); });
  await agent.send(c.id, 'loop', () => {}); assert(calls === 2, 'claude code: max steps per message is honoured (' + calls + ')'); store.saveSettings({ maxSteps: 40 });

  // agents: delegate_agent / message_agent
  {
    const wa = tmp(); store.saveSettings({ capShell: true, capEdit: true, capAgents: true, maxSteps: 40 });
    const resultsOf = (cv) => cv.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result').map((b) => b.content) : []));
    const toolsOf = (b) => (b.tools || []).map((x) => x.name);
    const textOf = (m) => (typeof m.content === 'string' ? m.content : m.content.filter((x) => x.type === 'text').map((x) => x.text).join(''));
    // delegate: the agent runs with its own persona, a read-only toolset when its mode is plan, and its report comes back
    let subSys = '', subTools = [], parentTools = [], subPrompts = [];
    fs.writeFileSync(path.join(wa, 'a.txt'), 'hello');
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' });
    script = [
      (b) => { parentTools = toolsOf(b); return toolTurn('delegate_agent', { agent: 'reviewer', task: 'review the thing' }); },
      (b) => { subSys = b.system.map((x) => x.text).join('\n'); subTools = toolsOf(b); subPrompts.push(textOf(b.messages[0])); return toolTurn('write_file', { path: 'x.txt', content: 'no' }); },
      () => toolTurn('read_file', { path: 'a.txt' }),
      () => textTurn('No issues found. review report: looks fine'),
      (b) => { const r = b.messages.at(-1).content[0].content; return textTurn('parent got: ' + r); }];
    evs = []; await agent.send(c.id, 'delegate it', (e) => evs.push(e));
    c = store.getConversation(c.id); const [r1] = resultsOf(c); const aid = (/agent_[0-9a-f]{6}/.exec(r1 || '') || [])[0];
    assert(parentTools.includes('delegate_agent') && parentTools.includes('message_agent'), 'agents: the main agent is offered delegate_agent and message_agent');
    assert(/meticulous code reviewer/.test(subSys) && /delegated agent/.test(subSys) && subPrompts[0] === 'review the thing', 'agents: the delegated agent gets its own persona and the task as its only input');
    assert(!subTools.includes('write_file') && !subTools.includes('exit_plan_mode') && subTools.includes('read_file'), 'agents: a plan-mode agent has read-only tools and no exit_plan_mode');
    assert(/review report: looks fine/.test(r1) && aid && !fs.existsSync(path.join(wa, 'x.txt')), 'agents: its report returns as the delegate_agent result; its refused write changed nothing');
    assert(evs.some((e) => e.type === 'tool_call' && e.parentId && e.name === 'write_file' && e.agent === 'Reviewer') && evs.some((e) => e.type === 'tool_result' && e.parentId), 'agents: the delegated agent\'s tool calls are reported with their parent call and agent name');
    assert(subTools.includes('delegate_agent') && !tools.publicDefs('code', 'default', {}, { depth: 2, sub: true }).some((d) => d.name === 'delegate_agent') && tools.publicDefs('code', 'default', {}, { depth: 2 }).some((d) => d.name === 'message_agent'), 'agents: delegation is limited to two levels; messaging is always available');
    assert(c.usage.in >= 3 * 20 || c.usage.in > 30, 'agents: delegated agents\' tokens count toward the conversation');

    // message_agent: a follow-up continues the same agent with its history; a stranger id is an error; a busy agent is refused
    let followMsgs = null;
    script = [toolTurn('message_agent', { id: aid, message: 'also check Y' }), (b) => { followMsgs = JSON.stringify(b.messages); return textTurn('follow-up answer'); }, (b) => textTurn('relay: ' + b.messages.at(-1).content[0].content)];
    await agent.send(c.id, 'follow up', () => {}); c = store.getConversation(c.id);
    assert(/review the thing/.test(followMsgs) && /review report: looks fine/.test(followMsgs) && /Message from the main agent: also check Y/.test(followMsgs), 'agents: message_agent continues the agent with its earlier history');
    assert(/follow-up answer/.test(resultsOf(c).at(-1)), 'agents: the reply comes back as the message_agent result');
    script = [toolTurn('message_agent', { id: 'agent_nope', message: 'hi' }), textTurn('ok')]; await agent.send(c.id, 'x', () => {}); c = store.getConversation(c.id);
    assert(/^ERROR: No agent with id "agent_nope"/.test(resultsOf(c).at(-1)) && resultsOf(c).at(-1).includes(aid), 'agents: messaging an unknown id fails and lists the agents that exist');

    // restart: delegated agents are saved with the conversation and still answer after the in-memory state is gone
    assert((store.getConversation(c.id).agents || []).some((x) => x.id === aid && x.messages.length >= 4), 'agents: delegated agents are saved in the conversation file');
    agent.__test.forgetAgents(); let afterSys = '', afterMsgs = '';
    script = [(b) => { afterSys = b.system.map((x) => x.text).join('\n'); return toolTurn('message_agent', { id: aid, message: 'still there?' }); }, (b) => { afterMsgs = JSON.stringify(b.messages); return textTurn('yes, still here'); }, textTurn('end')];
    await agent.send(c.id, 'after restart', () => {}); c = store.getConversation(c.id);
    assert(new RegExp(aid + ': Reviewer').test(afterSys) && /also check Y/.test(afterMsgs) && /yes, still here/.test(resultsOf(c).at(-1)), 'agents: after a restart the agent is listed, remembers its history and answers');
    const cu = agents.save({ name: 'Temp', instructions: 'Temporary persona.' }).agents.find((x) => x.name === 'Temp');
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' }); script = [toolTurn('delegate_agent', { agent: cu.id, task: 't' }), textTurn('temp report'), textTurn('end')];
    await agent.send(c.id, 'go', () => {}); const tid = (store.getConversation(c.id).agents || [])[0]?.id; agents.remove(cu.id); agent.__test.forgetAgents(); let tempSys = '';
    script = [toolTurn('message_agent', { id: tid, message: 'again' }), (b) => { tempSys = b.system.map((x) => x.text).join('\n'); return textTurn('temp again'); }, textTurn('end')];
    await agent.send(c.id, 'again', () => {}); assert(tid && /Temporary persona/.test(tempSys) && /temp again/.test(resultsOf(store.getConversation(c.id)).at(-1)), 'agents: an agent whose definition was deleted still works from its saved persona');

    // parallel: two delegate calls in one turn both run, each with its own task, and both reports come back in call order
    const two = (names) => [
      { type: 'message_start', message: { usage: { input_tokens: 10 } } },
      ...names.flatMap((n, i) => [{ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: 'p' + i + Math.random(), name: 'delegate_agent' } }, { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: JSON.stringify(n) } }]),
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } }];
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' }); let inflight = 0, peak = 0;
    router = (b) => {
      const first = textOf(b.messages[0]);
      if (first === 'fan out') { const last = b.messages.at(-1); return Array.isArray(last.content) && last.content[0]?.type === 'tool_result' ? textTurn('merged') : two([{ agent: 'engineer', task: 'task A' }, { agent: 'Researcher', task: 'task B' }]); }
      return textTurn('report for ' + first);
    };
    await agent.send(c.id, 'fan out', () => {}); router = null; c = store.getConversation(c.id); const rs = resultsOf(c);
    assert(rs.length === 2 && /report for task A/.test(rs[0]) && /report for task B/.test(rs[1]) && /\[Engineer · agent_/.test(rs[0]) && /\[Researcher · agent_/.test(rs[1]), 'agents: several delegate_agent calls in one turn each run their own agent and return in call order');

    // permissions: a delegated agent's risky tool asks the user (naming the agent); it can never exceed the conversation's mode
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' }); let ask = null;
    script = [toolTurn('delegate_agent', { agent: 'engineer', task: 'run it' }), toolTurn('bash', { command: 'echo hi > ran.txt' }), textTurn('could not'), textTurn('end')];
    await agent.send(c.id, 'go', (e) => { if (e.type === 'approval') { ask = e; agent.answer(e.approvalId, 'deny'); } });
    assert(ask && ask.agent === 'Engineer' && ask.name === 'bash' && !fs.existsSync(path.join(wa, 'ran.txt')), 'agents: a delegated agent\'s risky tool call asks the user, names the agent, and honours a denial');
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'plan' }); let planSubTools = [];
    script = [toolTurn('delegate_agent', { agent: 'engineer', task: 'edit things' }), (b) => { planSubTools = toolsOf(b); return textTurn('read only'); }, textTurn('end')];
    await agent.send(c.id, 'go', () => {}); assert(planSubTools.length && !planSubTools.includes('write_file') && !planSubTools.includes('bash'), 'agents: in a plan-mode conversation every delegated agent is read-only, whatever its own mode');
    // real agents: each built-in has its own tools and step budget, and cannot finish until its completion gates pass
    {
      const by = (id) => agents.get(id);
      const toolSet = (id) => new Set(require('../src/main/access').keep([agents.accessOf(by(id))], tools.publicDefs('code', 'bypassPermissions', { capWeb: true })).map((d) => d.name));
      assert(!toolSet('researcher').has('bash') && !toolSet('researcher').has('write_file') && toolSet('researcher').has('web_fetch') && toolSet('writer').has('edit_file') && !toolSet('writer').has('bash') && toolSet('engineer').has('bash'), 'real agents: researcher is read-only with the web, writer edits without a shell, engineer has everything');
      assert(by('engineer').steps === 40 && by('reviewer').gates.includes('findings') && by('grizzy').gates === undefined && by('grizzy').steps === undefined && by('general').gates === undefined, 'real agents: profiles are set on the built-ins; Grizzy and the default assistant are untouched');
      assert(/Report format:/.test(agents.promptBlock('reviewer')) && /cannot finish/.test(agents.promptBlock('engineer')), 'real agents: the report contract and the gate warning reach the system prompt');
      const st = (calls, text = '', can = ['bash', 'read_file']) => ({ ...agents.gateState(can), calls: calls.map((n) => ({ name: n })), text });
      const g = (id, s2) => agents.gate(by(id), s2);
      assert(/not looked/.test(g('reviewer', st([]))) && /not verified|have not verified/.test(g('engineer', st(['read_file', 'edit_file']))) && g('engineer', st(['read_file', 'edit_file', 'bash'])) === '' && g('engineer', st(['read_file'])) === '' && g('engineer', st(['read_file', 'edit_file'], '', ['read_file'])) === '', 'real agents: engineer must run something after its last edit (unless it has no shell)');
      assert(/rank findings/.test(g('reviewer', st(['read_file'], 'looks ok'))) && g('reviewer', st(['read_file'], 'High: a.js:12 — bug')) === '' && g('reviewer', st(['read_file'], 'No issues found.')) === '', 'real agents: reviewer must rank findings with path:line or say none');
      assert(/numbered list/.test(g('planner', st(['read_file'], 'just do it'))) && g('planner', st(['read_file'], '1. a\n2. b\n3. c\nRisks: x')) === '', 'real agents: planner must produce a numbered plan with risks');
      assert(/cited no URLs/.test(g('researcher', st(['web_fetch'], 'It is so'))) && /Unverified/.test(g('researcher', st(['web_fetch'], 'See https://x.dev'))) && g('researcher', st(['web_fetch'], 'See https://x.dev\nUnverified: nothing')) === '', 'real agents: researcher must cite sources and list what is unverified');
      assert(/Re-read/.test(g('writer', st(['write_file'], 'done'))) && g('writer', st(['write_file', 'read_file'], 'done')) === '', 'real agents: writer re-reads what it wrote');
      const s3 = st([], 'x'); s3.followUp = true; assert(g('reviewer', s3) === '', 'real agents: report-format gates do not apply to a follow-up message');
      const s4 = st(['read_file'], 'nope'); assert(g('reviewer', s4) && g('reviewer', s4) && g('reviewer', s4) === '', 'real agents: an agent is sent back at most twice, then allowed to finish');

      // end to end: a delegated engineer that edits and tries to stop is sent back to verify, then reports
      fs.writeFileSync(path.join(wa, 'e.txt'), 'old');
      let sawNudge = false, engTools = [], engSteps = 0;
      c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'bypassPermissions' });
      script = [
        toolTurn('delegate_agent', { agent: 'engineer', task: 'change e.txt' }),
        (b) => { engTools = toolsOf(b); engSteps++; return toolTurn('read_file', { path: 'e.txt' }); },
        () => toolTurn('edit_file', { path: 'e.txt', old_string: 'old', new_string: 'new' }),
        () => textTurn('Done, changed e.txt.'),
        (b) => { sawNudge = /have not verified/.test(JSON.stringify(b.messages.at(-1))); return toolTurn('bash', { command: 'cat e.txt' }); },
        () => textTurn('Changed e.txt; verified with cat: new.'),
        (b) => textTurn('parent: ' + b.messages.at(-1).content[0].content)];
      await agent.send(c.id, 'go', () => {}); c = store.getConversation(c.id);
      assert(sawNudge && engTools.includes('bash') && /verified with cat/.test(resultsOf(c).at(-1)) && fs.readFileSync(path.join(wa, 'e.txt'), 'utf8') === 'new', 'real agents: an engineer that stops after an edit is sent back to verify, then its report comes back');
      assert(/\[Run record by GrizzyCode\]/.test(resultsOf(c).at(-1)) && /Changed: e\.txt/.test(resultsOf(c).at(-1)) && /Ran: `cat e\.txt` → ok/.test(resultsOf(c).at(-1)), 'real agents: a delegated report ends with a run record the harness wrote itself (files changed, commands and their outcome)');

      // guard: an agent may not edit an existing file it never read (the refusal happens before anything is written or asked)
      fs.writeFileSync(path.join(wa, 'g.txt'), 'keep'); let guardAsked = false;
      c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' });
      script = [toolTurn('delegate_agent', { agent: 'engineer', task: 'blind edit' }), () => toolTurn('edit_file', { path: 'g.txt', old_string: 'keep', new_string: 'lost' }), () => toolTurn('write_file', { path: 'brand-new.txt', content: 'x' }), () => textTurn('gave up'), textTurn('end')];
      await agent.send(c.id, 'go', (e) => { if (e.type === 'approval') { if (e.name === 'edit_file') guardAsked = true; agent.answer(e.approvalId, 'once'); } }); c = store.getConversation(c.id);
      assert(/Read g\.txt with read_file before changing it/.test(JSON.stringify(c.agents)) && fs.readFileSync(path.join(wa, 'g.txt'), 'utf8') === 'keep' && !guardAsked && fs.existsSync(path.join(wa, 'brand-new.txt')), 'real agents: readBeforeEdit refuses a blind edit of an existing file without asking the user, and still lets a new file be created');

      // gates that check the work rather than the wording
      fs.mkdirSync(path.join(wa, 'src'), { recursive: true }); fs.writeFileSync(path.join(wa, 'src', 'r.js'), 'a\nb\nc\n');
      const sc = (calls, text, extra = {}) => ({ ...agents.gateState(['bash', 'read_file', 'web_fetch'], { cwd: wa }), calls, text, ...extra });
      const rv = (t) => g('reviewer', sc([{ name: 'read_file' }], t));
      assert(rv('High: src/r.js:2 — off by one').length === 0 && /no such file/.test(rv('High: src/nope.js:9 — gone')) && /fewer lines/.test(rv('High: src/r.js:99 — gone')) && rv('Low: src/r.js:1 — fine. The API is at localhost:8080 and example.com:443').length === 0, 'real agents: a reviewer\'s path:line references must exist (missing files and lines past the end are sent back; hosts and ports are ignored)');
      assert(/never fetched/.test(g('researcher', sc([{ name: 'web_fetch', input: { url: 'https://a.dev/x' } }], 'From https://a.dev/x and https://b.dev/y. Unverified: nothing'))) && g('researcher', sc([{ name: 'web_fetch', input: { url: 'https://a.dev/x/' } }], 'From https://a.dev/x. Unverified: nothing')) === '', 'real agents: a researcher may only cite URLs it actually fetched');
      const failedRun = [{ name: 'read_file', input: { path: 'a' } }, { name: 'edit_file', input: { path: 'a' } }, { name: 'bash', input: { command: 'npm test' }, out: 'boom\n[exit 1]' }];
      assert(/last check failed/.test(g('engineer', sc(failedRun, 'All done'))) && g('engineer', sc(failedRun, 'The test still fails: boom')) === '' && g('engineer', sc([failedRun[0], failedRun[1], { name: 'bash', input: { command: 'npm test' }, out: 'ok' }], 'Done')) === '', 'real agents: an engineer whose last check failed must fix it or say plainly that it still fails');

      // memory: notes persist per agent and per project, reach the prompt, and are written by the agent through agent_note
      {
        const memDir = tmp(); let sysM = '', toolsM = [], sysOther = '';
        const na = agents.save({ name: 'Remembers', instructions: 'Be helpful.', memory: true }).agents.find((x) => x.name === 'Remembers');
        const setAgent = (cv, id) => store.saveConversation(Object.assign(store.getConversation(cv.id), { agentId: id }));
        c = store.newConversation({ mode: 'code', cwd: memDir, permissionMode: 'bypassPermissions' }); setAgent(c, na.id);
        script = [(b) => { toolsM = toolsOf(b); return toolTurn('agent_note', { action: 'save', text: 'Tests run with npm run check' }); }, () => toolTurn('agent_note', { action: 'save', text: 'tests run with NPM run check' }), () => textTurn('noted')];
        await agent.send(c.id, 'learn', () => {}); const saved = agents.notes(na.id, memDir);
        assert(toolsM.includes('agent_note') && saved.length === 1 && /Already noted/.test(resultsOf(store.getConversation(c.id))[1]) && agents.notes(na.id, '/elsewhere').length === 0, 'agent memory: the agent saves a note with agent_note (duplicates ignored) and it is scoped to the project folder');
        c = store.newConversation({ mode: 'code', cwd: memDir, permissionMode: 'default' }); setAgent(c, na.id);
        script = [(b) => { sysM = b.system.map((x) => x.text).join('\n'); return textTurn('ok'); }]; await agent.send(c.id, 'next day', () => {});
        const other = tmp(); c = store.newConversation({ mode: 'code', cwd: other, permissionMode: 'default' }); setAgent(c, na.id);
        script = [(b) => { sysOther = b.system.map((x) => x.text).join('\n'); return textTurn('ok'); }]; await agent.send(c.id, 'other project', () => {});
        assert(/Tests run with npm run check/.test(sysM) && !/Tests run with npm run check/.test(sysOther) && /No notes yet/.test(sysOther), 'agent memory: notes come back in the next conversation in the same project and not in another one');
        let noMemTools = []; c = store.newConversation({ mode: 'code', cwd: memDir, permissionMode: 'default' }); setAgent(c, 'writer');
        script = [(b) => { noMemTools = toolsOf(b); return textTurn('ok'); }]; await agent.send(c.id, 'hi', () => {});
        assert(!noMemTools.includes('agent_note') && agents.forgetNote(na.id, memDir, saved[0].id).ok && agents.notes(na.id, memDir).length === 0 && agents.forgetNote(na.id, memDir, 'x').error, 'agent memory: agents without memory get no note tool; notes can be forgotten');
        agents.addNote(na.id, memDir, 'one'); agents.addNote(na.id, other, 'two'); assert(agents.allNotes(na.id).length === 2 && agents.clearNotes(na.id, memDir).length === 1 && agents.clearNotes(na.id).length === 0, 'agent memory: notes can be listed per project and cleared');
        agents.remove(na.id);
      }

  // account profile: validated, stored, and used in the prompt
  {
    const pv = cleanSettings({ profileName: '  Sam Jones ', profileEmail: 'sam@example.com', profileRole: 'design' }), bad = cleanSettings({ profileEmail: 'not an email', profileRole: 'astronaut' });
    assert(pv.out.profileName === 'Sam Jones' && pv.out.profileEmail === 'sam@example.com' && pv.out.profileRole === 'design' && bad.bad.length === 2 && cleanSettings({ profileEmail: '' }).out.profileEmail === '', 'profile: name, email and role are validated (a bad email or role is rejected, an empty email clears it)');
    store.saveSettings({ ...pv.out, displayName: '' }); let sysP = ''; c = store.newConversation({ mode: 'chat' }); script = [(b) => { sysP = b.system.map((x) => x.text).join('\n'); return textTurn('ok'); }]; await agent.send(c.id, 'hi', () => {});
    assert(/name is Sam Jones/.test(sysP) && /works in design/.test(sysP), 'profile: the full name and line of work reach the system prompt'); store.saveSettings({ profileName: '', profileEmail: '', profileRole: '' });
  }
      // main-conversation runs honour the picked agent: step budget and reasoning effort
      const budget = agents.save({ name: 'Budgeted', instructions: 'Be quick.', steps: 2, effort: 'high' }).agents.find((x) => x.name === 'Budgeted');
      store.saveSettings({ maxSteps: 40 }); let turns = 0, thinking = null, level = null;
      c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'bypassPermissions' }); store.saveConversation(Object.assign(store.getConversation(c.id), { agentId: budget.id }));
      script = [0, 1, 2, 3, 4].map(() => (b) => { turns++; thinking = thinking || b.thinking; level = level || b.output_config?.effort; return toolTurn('list_dir', { path: '.' }); });
      await agent.send(c.id, 'loop', () => {}); agents.remove(budget.id);
      assert(turns === 2 && thinking?.type === 'adaptive' && level === 'high', 'real agents: the picked agent\'s step budget caps a run and its effort turns on extended thinking (' + turns + ' turns)');
      const sv = agents.save({ id: 'reviewer', name: 'Reviewer', effort: 'low', gates: ['findings'], guards: [], steps: 7, report: 'Short.' }); const rvw = sv.agents.find((x) => x.id === 'reviewer'); agents.remove('reviewer');
      assert(rvw.effort === 'low' && rvw.steps === 7 && rvw.gates.length === 1 && rvw.guards.length === 0 && rvw.report === 'Short.' && agents.get('reviewer').steps === 20 && agents.save({ name: 'X', effort: 'bogus', guards: ['nope'] }).agents.find((x) => x.name === 'X').guards.length === 0, 'real agents: effort, steps, rules, checks and report format are saved and reset like the other fields, and bad values are dropped');
      agents.remove(agents.list().find((x) => x.name === 'X').id);
    }
    assert(agent.__test.clampMode('bypassPermissions', 'default') === 'default' && agent.__test.clampMode('plan', 'bypassPermissions') === 'plan' && agent.__test.clampMode('', 'acceptEdits') === 'acceptEdits', 'agents: an agent\'s mode can only restrict, never widen, the conversation\'s mode');

    // settings: capAgents off removes the tools and the roster; unknown agent names are rejected with the list
    store.saveSettings({ capAgents: false }); let offSys = '', offTools = [];
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' }); script = [(b) => { offSys = b.system.map((x) => x.text).join('\n'); offTools = toolsOf(b); return textTurn('ok'); }];
    await agent.send(c.id, 'hi', () => {}); assert(!offTools.includes('delegate_agent') && !offTools.includes('message_agent') && !/delegate_agent/.test(offSys), 'agents: Settings → Agents off removes both tools and the agent list');
    store.saveSettings({ capAgents: true }); let onSys = '';
    c = store.newConversation({ mode: 'code', cwd: wa, permissionMode: 'default' }); script = [(b) => { onSys = b.system.map((x) => x.text).join('\n'); return toolTurn('delegate_agent', { agent: 'nobody', task: 't' }); }, textTurn('ok')];
    await agent.send(c.id, 'hi', () => {}); c = store.getConversation(c.id);
    assert(/- reviewer \(Reviewer\):/.test(onSys) && /^ERROR: Unknown agent "nobody"\. Available: .*engineer/.test(resultsOf(c).at(-1)), 'agents: the system prompt lists the agents; an unknown one is rejected with the available ids');
  }
  store.saveSettings({ autoOpenFiles: false });
  // plugins
  const pl = tmp(); fs.mkdirSync(path.join(pl, '.claude-plugin')); fs.mkdirSync(path.join(pl, 'skills/hello'), { recursive: true }); fs.mkdirSync(path.join(pl, 'commands'));
  fs.writeFileSync(path.join(pl, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'Test Plug', version: '1.2.0', description: 'demo' }));
  fs.writeFileSync(path.join(pl, 'skills/hello/SKILL.md'), '---\nname: hello\ndescription: says hello\n---\nSay hello.');
  fs.writeFileSync(path.join(pl, '.mcp.json'), JSON.stringify({ mcpServers: { srv: stdioDef } }));
  fs.writeFileSync(path.join(pl, 'commands/greet.md'), '---\ndescription: Greet someone\n---\nGreet $ARGUMENTS warmly.');
  const pi = plugins.inspect(pl);
  assert(pi.ok && pi.name === 'test-plug' && pi.skills.join() === 'hello' && pi.servers[0].name === 'test-plug-srv' && pi.commands[0] === '/test-plug:greet' && plugins.list().length === 0 && !skills.list().some((x) => x.id.startsWith('test-plug')), 'plugins: inspect describes the bundle without installing');
  const pr2 = await plugins.install(pl);
  assert(pr2.ok && skills.list().some((x) => x.id === 'test-plug-hello') && mcp.list().find((x) => x.name === 'test-plug-srv')?.status === 'running' && plugins.commands()[0].name === '/test-plug:greet' && /Greet/.test(plugins.commands()[0].prompt), 'plugins: install adds skill, running connector and slash command');
  assert((await plugins.remove('test-plug')).length === 0 && !skills.list().some((x) => x.id.startsWith('test-plug')) && !mcp.list().some((x) => x.name === 'test-plug-srv') && plugins.commands().length === 0, 'plugins: remove cleans up skills, connectors and commands');
  assert(plugins.inspect(tmp()).error, 'plugins: an empty folder is rejected');
  // plugin zip with path traversal is refused
  const evil = path.join(tmp(), 'evil.plugin'); const evd = tmp(); fs.mkdirSync(path.join(evd, 'a')); fs.writeFileSync(path.join(evd, 'a/x'), '1'); fs.writeFileSync(path.join(evd, 'z'), 'x');
  execSync(`cd "${evd}/a" && zip -q "${evil}" ../z`, { stdio: 'ignore' });
  assert(plugins.inspect(evil).error, 'plugins: archives with ".." paths are refused');
  // extensions
  const ecat = await extensions.catalog(); assert(ecat.length >= 6 && ecat.every((x) => x.id && x.name && typeof x.available === 'boolean') && ecat.find((x) => x.id === 'filesystem').params[0].type === 'folder', 'extensions: catalog lists presets with availability and parameters');
  assert((await extensions.install('filesystem', {})).error.includes('required') && (await extensions.install('nope')).error, 'extensions: missing parameter / unknown id rejected');
  const bd = tmp(); fs.writeFileSync(path.join(bd, 'server.js'), fs.readFileSync(mock, 'utf8'));
  fs.writeFileSync(path.join(bd, 'manifest.json'), JSON.stringify({ manifest_version: '0.2', name: 'Mock Ext', version: '0.1.0', description: 'mock', server: { type: 'node', entry_point: 'server.js', mcp_config: { command: process.execPath, args: ['${__dirname}/server.js'], env: { ELECTRON_RUN_AS_NODE: '1' } } } }));
  const bundle = path.join(tmp(), 'mock.mcpb'); execSync(`cd "${bd}" && zip -q "${bundle}" manifest.json server.js`);
  const bi = extensions.inspectBundle(bundle); assert(bi.ok && bi.name === 'mock-ext' && /server\.js/.test(bi.run), 'extensions: .mcpb inspected before install');
  const bres = await extensions.installBundle(bundle); assert(bres.ok && bres.server.status === 'running' && bres.server.tools[0].name === 'ping', 'extensions: .mcpb installs and its server starts');
  fs.writeFileSync(path.join(bd, 'manifest.json'), JSON.stringify({ name: 'cfg', server: { type: 'node', entry_point: 'server.js', mcp_config: { command: 'node', args: ['${__dirname}/server.js', '${user_config.key}'] } }, user_config: { key: { required: true } } }));
  const bundle2 = path.join(tmp(), 'cfg.mcpb'); execSync(`cd "${bd}" && zip -q "${bundle2}" manifest.json server.js`);
  assert(/needs configuration/.test(extensions.inspectBundle(bundle2).error), 'extensions: bundles needing user configuration are declined clearly');
  await extensions.uninstall('mock-ext');
  // privacy & data
  store.saveSettings({ apiKey: 'sk-ant-secretsecretsecret', keys: { openrouter: 'sk-or-v1-secretsecret123' } });
  const exp = JSON.stringify(dataops.exportAll());
  assert(exp.includes('"conversations"') && exp.includes('Sam likes tea') && !exp.includes('secretsecret') && !exp.includes('"apiKey"'), 'privacy: export contains data but never API keys');
  const oldC = store.newConversation({ mode: 'chat' }); const cp = path.join(store.root(), 'conversations', oldC.id + '.json'); fs.writeFileSync(cp, JSON.stringify({ ...oldC, updatedAt: Date.now() - 100 * 86400000 }));
  const pinC = store.newConversation({ mode: 'chat' }); fs.writeFileSync(path.join(store.root(), 'conversations', pinC.id + '.json'), JSON.stringify({ ...pinC, pinned: true, updatedAt: Date.now() - 100 * 86400000 }));
  assert(dataops.purgeOld(0) === 0 && dataops.purgeOld(90) >= 1 && !fs.existsSync(cp) && fs.existsSync(path.join(store.root(), 'conversations', pinC.id + '.json')), 'privacy: retention purges old conversations, keeps pinned and recent ones');
  const dg = dataops.diagnostics(app); logger.append('main.log', 'ERROR key sk-ant-abcdefghijklmnop leaked'); const dg2 = JSON.stringify(dataops.diagnostics(app));
  assert(dg.app.version && !JSON.stringify(dg).includes('secretsecret') && dg2.includes('sk-ant-…') && !dg2.includes('abcdefghijklmnop'), 'developer: diagnostics report omits keys and scrubs logs');
  memory.add('temp'); assert(dataops.deleteData('memory').ok && memory.list().length === 0, 'privacy: delete memory');
  const nBefore = store.listConversations(true).length; assert(dataops.deleteData('conversations').conversations === nBefore && store.listConversations(true).length === 0 && store.getUsage().requests === 0, 'privacy: delete conversations clears chats and usage');
  store.saveSettings({ apiKey: '', keys: { openrouter: '' }, defaultDesignSystem: '' });

  // OS integration helpers (formerly stubs): memory pressure, scheduled notifications, message search, event log
  {
    const sys = require('../src/main/system');
    assert(sys.memoryLevel(50, 100) === 'none' && sys.memoryLevel(8, 100) === 'warn' && sys.memoryLevel(2, 100) === 'critical', 'system: memory pressure follows free RAM');
    const shown = []; const sc = sys.scheduler((t, b, id) => shown.push([t, b, id]));
    sc.schedule('a', 'T1', 'B1', Date.now() + 30); sc.schedule('b', 'T2', 'B2', Date.now() + 30); sc.schedule('b', 'T2x', 'B2x', Date.now() + 40); assert(sc.cancel('a') && !sc.cancel('zzz') && sc.pending() === 1 && sc.schedule('', 'x', 'y', 1).ok === false, 'system: notifications can be scheduled, replaced and cancelled');
    await new Promise((r2) => setTimeout(r2, 120)); assert(shown.length === 1 && shown[0][0] === 'T2x' && sc.pending() === 0, 'system: a scheduled notification fires once at its time');
    const mc = store.newConversation({ mode: 'chat' }); mc.title = 'Fruit'; mc.messages = [{ role: 'user', content: 'I like Mangoes a lot' }, { role: 'assistant', content: [{ type: 'text', text: 'Mangoes are great' }] }]; store.saveConversation(mc);
    const sm = sys.searchMessages(store, 'mangoes').results; assert(sm.length === 2 && sm[0].convId === mc.id && /Mangoes/.test(sm[0].snippet) && sys.searchMessages(store, 'mangoes', 'nope').results.length === 0 && sys.searchMessages(store, '').results.length === 0, 'system: message search finds text inside conversations, optionally within one');
    assert(sys.logEvent({ k: 'sk-ant-abcdefghijk' }) === true && !logger.tail('events.log').includes('abcdefghijk'), 'system: events are logged locally with secrets scrubbed');
  }
  // keychain: an unpackaged run never touches the macOS keychain (it would prompt every time) and ignores what the installed app sealed
  {
    const { safeStorage: ss } = require('electron'); const touched = []; const orig = { e: ss.encryptString, d: ss.decryptString, a: ss.isEncryptionAvailable };
    ss.encryptString = (...x) => { touched.push('enc'); return orig.e.apply(ss, x); }; ss.decryptString = (...x) => { touched.push('dec'); return orig.d.apply(ss, x); }; ss.isEncryptionAvailable = (...x) => { touched.push('avail'); return orig.a.apply(ss, x); };
    fs.writeFileSync(path.join(store.root(), 'settings.json'), JSON.stringify({ apiKeyEnc: 'c2VhbGVkLWJ5LXRoZS1pbnN0YWxsZWQtYXBw', keysEnc: { openrouter: 'AAAA' } }));
    const before = store.getSettings({ reveal: true }); store.saveSettings({ keys: { openrouter: 'sk-or-roundtrip-123456' }, apiKey: 'sk-ant-roundtrip-123456789' });
    const after = store.getSettings({ reveal: true }); const raw = JSON.parse(fs.readFileSync(path.join(store.root(), 'settings.json'), 'utf8'));
    ss.encryptString = orig.e; ss.decryptString = orig.d; ss.isEncryptionAvailable = orig.a;
    assert(!touched.length && !before.apiKey && after.apiKey === 'sk-ant-roundtrip-123456789' && after.keys.openrouter === 'sk-or-roundtrip-123456' && raw.apiKeyEnc === 'c2VhbGVkLWJ5LXRoZS1pbnN0YWxsZWQtYXBw' && raw.keysEnc.openrouter === 'AAAA' && !JSON.stringify(raw).includes('roundtrip'), 'keychain: unpackaged runs keep keys in a file-keyed vault, never call safeStorage, and leave the installed app\'s sealed keys untouched');
    store.saveSettings({ keys: { openrouter: '' }, apiKey: '' });
  }
  // key ↔ endpoint consistency (a key from one provider must never be sent to another)
  const { safeStorage } = require('electron');
  const rawSettings = (o) => fs.writeFileSync(path.join(store.root(), 'settings.json'), JSON.stringify(o));
  rawSettings({ provider: 'anthropic', baseUrl: '', [store.vault.one()]: store.vault.seal('sk-or-v1-legacykey12345'), model: 'anthropic/claude-sonnet-5.5:batch', models: ['anthropic/claude-sonnet-5.5:batch', 'anthropic/claude-sonnet-5.5'], account: { method: 'openrouter-key', at: 1 } });
  assert(store.getSettings().providerKeys.anthropic === false, 'consistency: an OpenRouter key is never reported as an Anthropic key');
  assert(store.heal() === true, 'consistency: startup repair detects the legacy mismatched settings');
  let hs = store.getSettings({ reveal: true });
  assert(hs.provider === 'openai' && hs.baseUrl === 'https://openrouter.ai/api/v1' && hs.apiKey === 'sk-or-v1-legacykey12345' && hs.model === 'anthropic/claude-sonnet-5.5' && hs.providerKeys.openrouter && !hs.providerKeys.anthropic, 'consistency: repair points the endpoint at the key’s provider and drops the :batch suffix');
  assert(store.heal() === false, 'consistency: repair is idempotent');
  store.saveSettings({ provider: 'anthropic', baseUrl: '' });
  hs = store.getSettings({ reveal: true });
  assert(!hs.hasKey && hs.keys.openrouter === 'sk-or-v1-legacykey12345' && !hs.keys.anthropic, 'consistency: switching the endpoint away stashes the key under its own provider and clears the default key');
  store.saveSettings({ apiKey: 'sk-or-v1-pastedkey98765' });
  hs = store.getSettings({ reveal: true }); assert(hs.provider === 'openai' && /openrouter\.ai/.test(hs.baseUrl) && hs.apiKey === 'sk-or-v1-pastedkey98765', 'consistency: pasting an OpenRouter key switches the default endpoint to OpenRouter');
  store.saveSettings({ provider: 'anthropic', baseUrl: 'https://proxy.example.com', apiKey: 'sk-ant-proxykey1234567890' });
  hs = store.getSettings({ reveal: true }); assert(hs.provider === 'anthropic' && hs.baseUrl === 'https://proxy.example.com' && hs.apiKey.startsWith('sk-ant-'), 'consistency: an Anthropic key on a custom proxy is left alone');
  let guard = ''; try { models.route({ model: 'x', provider: 'anthropic', baseUrl: '', keys: { anthropic: 'sk-or-v1-wrongprovider1234' } }, 'anthropic:claude-sonnet-5-5'); } catch (e) { guard = e.message; }
  assert(/actually an OpenRouter key/.test(guard), 'consistency: routing refuses to send an OpenRouter key to Anthropic');
  const s401 = http.createServer((req, res) => { req.resume(); res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}'); }); await new Promise((r2) => s401.listen(0, r2));
  let e401 = ''; try { await llm.stream({ provider: 'anthropic', baseUrl: `http://127.0.0.1:${s401.address().port}`, apiKey: 'sk-ant-bad', model: 'm', maxTokens: 5 }, { system: 's', messages: [{ role: 'user', content: 'x' }], tools: [] }, () => {}); } catch (e) { e401 = e.message; } s401.close();
  assert(/API 401/.test(e401) && /rejected the API key/.test(e401) && /Settings → Account/.test(e401), 'errors: a 401 explains the key was rejected and where to fix it');
  store.saveSettings({ apiKey: '', keys: { openrouter: '', anthropic: '' }, provider: 'anthropic', baseUrl: '' });

  // ===== providers: registry, toggles, custom providers, per-provider URLs / keys / model lists =====
  store.saveSettings({ provider: 'anthropic', baseUrl: '', apiKey: '', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5'], keys: { anthropic: '', openrouter: '' }, providerCfg: { overrides: {}, custom: [] } });
  const plist = providers.list();
  assert(plist.length === 12 && plist.filter((x) => x.builtin).length === 12 && plist.find((x) => x.id === 'anthropic').enabled && plist.find((x) => x.id === 'openrouter').enabled && !plist.find((x) => x.id === 'openai').enabled && !plist.find((x) => x.id === 'ollama').needsKey && !plist.find((x) => x.id === 'omlx').needsKey, 'providers: built-ins listed (Anthropic and OpenRouter on, others off, local ones need no key)');
  assert(providers.save({ name: '', baseUrl: 'https://x.example/v1' }).error && providers.save({ name: 'Acme' }).error && providers.save({ name: 'Acme', baseUrl: 'ftp://x' }).error && providers.save({ name: 'anthropic', baseUrl: 'https://x.example' }).error, 'providers: custom provider validation (name, URL scheme, duplicate name)');
  // fake OpenAI-compatible server: /models list, chat stream; records the Authorization header
  let lastAuth = 'unset'; let modelsStatus = 200;
  const pSrv = http.createServer((req, res) => {
    let b = ''; req.on('data', (d) => (b += d)); req.on('end', () => {
      lastAuth = req.headers.authorization || '(none)';
      if (req.url === '/v1/models') { res.statusCode = modelsStatus; res.setHeader('content-type', 'application/json'); return res.end(modelsStatus === 200 ? JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2', context_length: 32000, pricing: { prompt: '0.000001', completion: '0.000002' } }] }) : '{}'); }
      if (req.url === '/v1/chat/completions') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'hi from ' + JSON.parse(b).model } }] }) + '\n\n'); res.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3 } }) + '\n\n'); return res.end('data: [DONE]\n\n'); }
      res.statusCode = 404; res.end();
    });
  });
  await new Promise((r2) => pSrv.listen(0, r2));
  const pUrl = `http://127.0.0.1:${pSrv.address().port}/v1`;
  const added = providers.save({ name: 'My Local AI', type: 'openai', baseUrl: pUrl + '/', apiKey: 'sk-test-12345', models: ['own-model'] });
  assert(added.ok && /^my-local-ai-[0-9a-f]{4}$/.test(added.id) && added.providers.find((x) => x.id === added.id).baseUrl === pUrl && store.getSettings().providerKeys[added.id], 'providers: add a custom provider with URL and key (URL normalised, key stored encrypted)');
  assert(providers.save({ name: 'my local ai', baseUrl: pUrl }).error, 'providers: names are unique case-insensitively');
  const cid = added.id; const mfetch = await providers.fetchModels(providers.get(cid), 'sk-test-12345', { force: true });
  assert(mfetch.models.map((m) => m.id).join() === 'm1,m2,own-model' && !mfetch.error, 'providers: model list comes from the provider, plus your own entries');
  assert(models.contextWindow(store.getSettings({ reveal: true }), `${cid}:m2`) === 32000 && models.priceOf(store.getSettings({ reveal: true }), `${cid}:m2`).out === 2e-6, 'providers: context window and prices learned from the provider’s list');
  const rr = models.route(store.getSettings({ reveal: true }), `${cid}:m1:latest`);
  assert(rr.provider === 'openai' && rr.baseUrl === pUrl && rr.apiKey === 'sk-test-12345' && rr.model === 'm1:latest', 'providers: routing sends the request to that provider’s URL and key (model ids with ":" kept)');
  const streamed = await llm.stream({ ...store.getSettings({ reveal: true }), ...rr, model: 'm1' }, { system: 's', messages: [{ role: 'user', content: 'x' }], tools: [] }, () => {});
  assert(streamed.content[0].text === 'hi from m1' && lastAuth === 'Bearer sk-test-12345', 'providers: a request really goes to the custom provider with its key');
  const tOk = await providers.test(cid); assert(tOk.ok && tOk.count === 3, 'providers: test connection lists models');
  modelsStatus = 500; const tBad = await providers.test(cid); assert(!tBad.ok && /HTTP 500/.test(tBad.error), 'providers: failed test explains the HTTP error'); modelsStatus = 200;
  assert(providers.test('anthropic').then ? (await providers.test('anthropic')).error.includes('API key') : false, 'providers: test without a required key says so');
  providers.save({ id: cid, enabled: false });
  let off = ''; try { models.route(store.getSettings({ reveal: true }), `${cid}:m1`); } catch (e) { off = e.message; }
  assert(/turned off/.test(off) && !(await models.catalog({ force: true })).groups.some((g) => g.id === cid), 'providers: turning one off blocks routing and removes it from the picker');
  providers.save({ id: cid, enabled: true }); const g2 = (await models.catalog({ force: true })).groups.find((g) => g.id === cid);
  assert(g2 && g2.label === 'My Local AI' && g2.models.length === 3 && g2.models[0].value === `${cid}:m1` && g2.hasKey, 'providers: a provider that is on appears in the picker with its models');
  providers.save({ id: cid, baseUrl: pUrl + '2', name: 'Renamed', type: 'anthropic', defaultModel: 'm2' });
  const ed = providers.get(cid); assert(ed.baseUrl === pUrl + '2' && ed.name === 'Renamed' && ed.type === 'anthropic' && ed.defaultModel === 'm2', 'providers: base URL, name, type and default model are editable');
  assert(providers.save({ id: cid, baseUrl: '' }).error, 'providers: a custom provider can’t lose its URL');
  providers.save({ id: cid, baseUrl: pUrl });
  // built-in overrides
  providers.save({ id: 'openai', enabled: true, baseUrl: 'https://proxy.example.com/v1', apiKey: 'sk-openai-test-1234' });
  const oaProv = providers.get('openai'); assert(oaProv.enabled && oaProv.baseUrl === 'https://proxy.example.com/v1' && oaProv.hasKey && oaProv.defaultBaseUrl === 'https://api.openai.com/v1', 'providers: a built-in can be turned on, pointed at another URL and given a key');
  assert(models.route(store.getSettings({ reveal: true }), 'openai:gpt-test').baseUrl === 'https://proxy.example.com/v1', 'providers: routing uses the overridden URL');
  providers.save({ id: 'openai', baseUrl: 'https://api.openai.com/v1' }); assert(providers.get('openai').baseUrl === 'https://api.openai.com/v1' && !store.getSettings().providerCfg.overrides.openai.baseUrl, 'providers: setting the default URL again clears the override');
  // keyless local provider
  providers.save({ id: 'ollama', enabled: true, baseUrl: pUrl });
  const kr = models.route(store.getSettings({ reveal: true }), 'ollama:llama3:8b');
  assert(kr.apiKey === '' && kr.keyless && kr.model === 'llama3:8b', 'providers: a local provider needs no key');
  await llm.stream({ ...store.getSettings({ reveal: true }), ...kr, model: 'llama3' }, { system: 's', messages: [{ role: 'user', content: 'x' }], tools: [] }, () => {});
  assert(lastAuth === '(none)', 'providers: keyless requests send no Authorization header');
  // removal
  assert(providers.remove('anthropic').error && providers.remove(cid).ok && !providers.get(cid) && !store.getSettings().providerKeys[cid], 'providers: built-ins can’t be deleted; custom ones are removed with their key');
  const ng = await models.catalog({ force: true }); assert(!ng.groups.some((g) => g.id === cid), 'providers: a deleted provider leaves the picker');
  pSrv.close(); store.saveSettings({ providerCfg: { overrides: {}, custom: [] }, keys: { openai: '' } });

  // ===== token savers: tool router, output compression, compaction with pinned facts, stats =====
  {
    store.saveSettings({ provider: 'anthropic', baseUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'k', model: 'claude-sonnet-5-5', models: ['claude-sonnet-5-5'], keys: { anthropic: '', openrouter: '' }, capShell: true, capEdit: true, maxSteps: 40 });
    const S = store.getSettings({ reveal: true });
    // output compression (unit)
    const big = Array.from({ length: 4000 }, (_, i) => 'line ' + i).join('\n') + '\nERROR: boom\nlast line';
    const cz = savings.compressOutput(null, 'bash', big, S); const id = (cz.match(/out_[0-9a-f]{8}/) || [])[0];
    assert(cz.length < big.length / 2 && id && cz.includes('last line') && /Output compressed/.test(cz), 'savings: a huge command output is cut to head and tail with a note and an id');
    assert(savings.compressOutput(null, 'bash', 'short', S) === 'short' && savings.compressOutput(null, 'read_file', big, S) === big, 'savings: short outputs and file reads pass through unchanged');
    assert(savings.retrieve({ id, pattern: 'boom' }).includes('ERROR: boom') && savings.retrieve({ id, offset: 100, limit: 2 }).includes('line 99') && savings.retrieve({ id: '../x' }).startsWith('ERROR'), 'savings: retrieve_output reads back by pattern or line range and rejects bad ids');
    const js = JSON.stringify({ items: Array.from({ length: 3000 }, (_, i) => ({ id: i, name: 'n' + i })) });
    const jz = savings.compressOutput(null, 'mcp__x__y', js, S); assert(jz.includes('more items') && jz.length < js.length / 5, 'savings: big JSON keeps its shape with the first items and a count');
    assert(savings.compressOutput(null, 'bash', big, { ...S, saveOutputs: false }) === big, 'savings: output compression can be turned off');
    // router + output compression + retrieve through the real agent loop
    const fakeDefs = Array.from({ length: 8 }, (_, i) => ({ name: 'mcp__fake__t' + (i + 1), description: '[fake] tool number ' + (i + 1) + ' does something useful with a long description that costs tokens', input_schema: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'string', description: 'a long parameter description '.repeat(5) } } } }));
    const realTD = mcp.toolDefs, realCT = mcp.callTool, called = []; mcp.toolDefs = () => fakeDefs; mcp.callTool = async (n, a) => { called.push([n, a]); return 'mcp-result'; };
    try {
      const before = savings.totals(); let seenResult = '', retrieved = '';
      let c2 = store.newConversation({ mode: 'code', cwd: w, permissionMode: 'bypassPermissions' }); seenTools = [];
      script = [toolTurn('mcp_tools', { server: 'fake', tools: ['t3'] }), toolTurn('mcp_invoke', { tool: 'fake__t3', input: { x: 1 } }), toolTurn('bash', { command: "seq 1 4000; echo 'ERROR: boom'" }),
        (body) => { seenResult = JSON.stringify(body.messages.at(-1).content); const m = seenResult.match(/out_[0-9a-f]{8}/); return toolTurn('retrieve_output', { id: m && m[0], pattern: 'boom' }); },
        (body) => { retrieved = JSON.stringify(body.messages.at(-1).content); return textTurn('all done'); }];
      await agent.send(c2.id, 'go', () => {}); c2 = store.getConversation(c2.id);
      assert(seenTools[0].includes('mcp_tools') && seenTools[0].includes('mcp_invoke') && !seenTools[0].includes('mcp__fake__t1'), 'router: with many connector tools the model sees two router tools, not every schema');
      assert(called.length === 1 && called[0][0] === 'mcp__fake__t3' && called[0][1].x === 1, 'router: mcp_invoke runs the real connector tool with its input');
      assert(seenResult.includes('Output compressed') && retrieved.includes('ERROR: boom'), 'savings: a compressed result carries a note and retrieve_output returns the hidden part');
      const after = savings.totals(); assert(after.router > before.router && after.outputs > before.outputs && c2.savings.router > 0 && c2.savings.outputs > 0, 'savings: the tallies grow, globally and per conversation | ' + JSON.stringify(c2.savings));
      assert(savings.describeTools(fakeDefs, { server: 'nope' }).startsWith('ERROR') && savings.describeTools(fakeDefs, {}).split('\n').length === 8, 'router: mcp_tools lists tools and names unknown servers');
      // permissions apply to the real tool: default mode asks about the connector call, not about "mcp_invoke"
      let asked = null; let c3 = store.newConversation({ mode: 'code', cwd: w, permissionMode: 'default' });
      script = [toolTurn('mcp_invoke', { tool: 'fake__t2', input: {} }), textTurn('x')]; await agent.send(c3.id, 'go', (e) => { if (e.type === 'approval') { asked = e.name; agent.answer(e.approvalId, 'deny'); } });
      assert(asked === 'mcp__fake__t2', 'router: approval cards name the real connector tool | ' + asked);
    } finally { mcp.toolDefs = realTD; mcp.callTool = realCT; }
    // with few tools nothing is routed
    const few = savings.routeMcp([{ name: 'mcp__a__b', description: 'x', input_schema: {} }], S, null); assert(!few.active && few.defs.length === 1, 'router: a handful of tools is left alone');
    // compaction + pins
    const longMsgs = []; for (let i = 0; i < 14; i++) longMsgs.push({ role: i % 2 ? 'assistant' : 'user', content: `message ${i} ` + 'filler text '.repeat(120) });
    let c4 = store.newConversation({ mode: 'chat' }); c4.messages = longMsgs.map((m) => ({ ...m })); store.saveConversation(c4);
    assert(savings.pin(c4.id, 'Budget is five dollars').ok && savings.pin(c4.id, 'budget is five dollars').duplicate && savings.pins(c4.id).length === 1, 'pins: a fact is pinned once');
    script = [textTurn('The user is planning a trip. Decisions: ' + 'x'.repeat(80))];
    const cr = await agent.compactNow(c4.id); c4 = store.getConversation(c4.id);
    assert(cr.ok && savings.isSummary(c4.messages[0]) && c4.messages[1].role === 'assistant' && c4.messages[2].role === 'user' && typeof c4.messages[2].content === 'string' && c4.messages.at(-1).content === longMsgs.at(-1).content && c4.messages.length < longMsgs.length, 'compaction: older turns become a summary, the latest turns are kept intact and start on a user message');
    assert(c4.pinned.length === 1 && c4.savings.compact > 0, 'compaction: pinned facts survive and the saving is counted');
    let sys4 = ''; router = (b) => { sys4 = b.system.map((x) => x.text).join('\n'); return textTurn('fine'); }; await agent.send(c4.id, 'continue', () => {}); router = null;
    assert(sys4.includes('Pinned facts') && sys4.includes('Budget is five dollars'), 'pins: pinned facts are always in the system prompt');
    assert(savings.unpin(c4.id, 0).ok && savings.pins(c4.id).length === 0, 'pins: unpin removes a fact');
    // automatic compaction when the context is nearly full
    store.saveSettings({ saveCompact: true, compactKeep: 4 });
    let c5 = store.newConversation({ mode: 'chat' }); c5.messages = longMsgs.map((m) => ({ ...m })); c5.ctx = { used: 170000, max: 200000 }; store.saveConversation(c5);
    let calls5 = 0; router = (b) => { calls5++; return calls5 === 1 ? textTurn('Summary of everything so far: ' + 'y'.repeat(80)) : textTurn('answer'); }; await agent.send(c5.id, 'next question', () => {}); router = null;
    c5 = store.getConversation(c5.id); assert(calls5 === 2 && savings.isSummary(c5.messages[0]), 'compaction: runs by itself when the context passes the limit, before the reply');
    store.saveSettings({ saveCompact: false, compactKeep: 8 });
    const small = store.newConversation({ mode: 'chat' }); small.messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }]; store.saveConversation(small);
    assert((await agent.compactNow(small.id)).error, 'compaction: a short conversation is not compacted');
    // An agent run is mostly assistant tool_use + user tool_result pairs, so a long one can have no plain user turn
    // near the end. That is a long conversation, not a short one, and it must still compact on the assistant turn.
    const toolMsgs = [];
    for (let i = 0; i < 30; i++) { toolMsgs.push({ role: 'assistant', content: [{ type: 'text', text: `step ${i} ` + 'filler text '.repeat(120) }, { type: 'tool_use', id: 'k' + i, name: 'bash', input: { command: 'ls' } }] }); toolMsgs.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'k' + i, content: 'output ' + 'filler text '.repeat(60) }] }); }
    let c6 = store.newConversation({ mode: 'chat' }); c6.messages = toolMsgs.map((m) => ({ ...m })); store.saveConversation(c6);
    script = [textTurn('Earlier work: ran the same command over and over and read its output. ' + 'z'.repeat(80))];
    const cr6 = await agent.compactNow(c6.id); c6 = store.getConversation(c6.id);
    assert(cr6.ok && savings.isSummary(c6.messages[0]), 'compaction: a thread that is all tool calls still compacts (it said "not enough earlier conversation" before)');
    const orphans = c6.messages.flatMap((m, i) => (m.role === 'user' && Array.isArray(m.content) ? m.content : []).filter((b) => b.type === 'tool_result' && !c6.messages.slice(0, i).some((x) => Array.isArray(x.content) && x.content.some((y) => y.type === 'tool_use' && y.id === b.tool_use_id))));
    assert(!orphans.length && c6.messages.length < toolMsgs.length, 'compaction: no tool result is cut off from the tool call it answers');
    assert(cleanSettings({ saveOutputChars: 5, compactAtPct: 500 }).out.saveOutputChars === 2000 && cleanSettings({ compactAtPct: 500 }).out.compactAtPct === 95, 'settings: saver limits are clamped');
  }

  // ===== mods: worker host, hook chains, `$` services, atoms, tools, commands, UI trees =====
  const modEnvSettings = { modsEnabled: {}, model: 'claude-sonnet-5-5' }; const modToasts = [];
  modHost.init({
    getSettings: () => modEnvSettings, saveSettings: (p) => Object.assign(modEnvSettings, p), getConversation: () => ({ createdAt: Date.now(), messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', id: 't1', name: 'read_file', input: { path: '/x' } }] }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'data' }] }] }),
    root: () => store.root(), version: () => '9.9.9', fullPath: () => process.env.PATH, log: () => {}, push: (ch, p2) => { if (ch === 'mods:toast') modToasts.push(p2.text); },
    ask: async (q) => (q.options && q.options[1]) || 'free', notify: async () => ({ isSent: true }), builtinToolNames: () => ['bash'], builtinCommands: () => [], mcpCall: async () => 'mcp-ok',
    sessionUsage: () => ({ startedAt: 1, context: { tokens: 10, window: 100, percent: 10 }, rateLimits: [] }), modelComplete: async (r) => ({ isAnswered: true, text: 'completed:' + r.prompt, usage: {} }), modelFork: async (cid, r) => ({ isAnswered: true, text: 'forked:' + r.prompt, usage: {} }), modelClassify: async (t, labels) => labels[0],
  });
  const mkMod = (name, files) => { const root = path.join(tmp(), '.claude', 'x', name); fs.mkdirSync(path.join(root, 'hooks'), { recursive: true }); fs.mkdirSync(path.join(root, '.claude-plugin')); fs.writeFileSync(path.join(root, '.claude-plugin/plugin.json'), JSON.stringify({ name, version: '1.0.0', description: name })); fs.writeFileSync(path.join(root, 'hooks/hooks.json'), JSON.stringify({ modules: ['./register.tsx'] })); for (const [f, c] of Object.entries(files)) fs.writeFileSync(path.join(root, 'hooks', f), c); return modHost.inspectRoot(root, 'test'); };
  const modA = mkMod('mod-a', {
    'helper.ts': "export const tag = (s: string): string => s + ' [A]'\nexport type Unused = { a: number }",
    'register.tsx': `import type { Register } from 'claude-code'
import { atom, read, update } from 'claude-code'
import { tag } from './helper'
const count = atom({ plugin: 'mod-a', key: 'count' } as const, 0)
export const register: Register = (on, options) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'hi', description: 'says hi' })
    await $.tool.register({ name: 'echo', description: 'echoes', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } })
    return next(e)
  })
  on('prompt.submit', async ($, e, next) => next({ ...e, text: tag(e.text) }))
  on('command.run', { command: 'hi' }, async ($, e) => ({ text: 'hello ' + e.args + ' ' + (await $.session.id()) }))
  on('command.run', { command: /^stat/ }, async ($, e) => { await update($, count, n => n + 5); const [files, usage, msgs] = [await $.fs.list(await $.session.cwd()), await $.session.usage(), await $.session.messages()]; return { text: 'count=' + (await read($, count)) + ' msgs=' + msgs.length + ' tool=' + msgs[1].toolUses[0].tool + ' ctx=' + usage.context.tokens } })
  on('command.run', { command: 'ask' }, async ($) => ({ text: 'answer=' + (await $.ui.ask('Which?', ['One', 'Two'])) }))
  on('command.run', { command: 'proc' }, async ($, e) => { const r = await $.process.run(['sh', '-c', 'cat; echo err >&2'], { stdin: 'piped' }); return { text: r.stdout + '|' + r.stderr.trim() + '|' + r.exitCode } })
  on('command.run', { command: 'model' }, async ($) => ({ text: ((await $.model.complete({ model: 'x', prompt: 'p' })) as any).text + ' ' + ((await $.model.fork({ prompt: 'q' })) as any).text + ' ' + (await $.model.classify('t', ['a', 'b'])) }))
  on('command.run', { command: 'store' }, async ($) => { await $.store.set('k', { n: 1 }); return { text: JSON.stringify(await $.store.get('k')) + JSON.stringify(await $.store.keys()) } })
  on('command.run', { command: 'sandbox' }, async () => { const out: string[] = []; try { out.push(typeof (globalThis as any).process, typeof (globalThis as any).require); } catch {} try { out.push(String(new Function('return 1')())) } catch (err) { out.push('nofunc') } return { text: out.join(',') } })
  on('command.run', { command: 'clock' }, async ($) => { let n = 0; const t = $.clock.every(30, () => { n++ }); await $.clock.sleep(150); t.cancel(); const at = n; await $.clock.sleep(100); return { text: 'ticks=' + (at >= 2 ? 'ok' : at) + ' stopped=' + (n === at) } })
  on('command.run', { command: 'handback' }, async ($) => { const sent = await $.prompt.submit({ text: 'do the thing', asUser: true }); const filled = await $.prompt.fill({ text: 'half a thought' }); return { text: 'sent=' + sent.isSent + ' filled=' + filled.isSent } })
  on('tool.call', { tool: 'mcp__mod-a__echo' }, async ($, e) => ({ result: 'echo:' + (e as any).text }))
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const n = await read($, count)
    return <Box flexDirection="column" key="a"><Text bold color="green">count {n}</Text><Button key="inc" label="More" onPress={() => update($, count, v => v + 1)} /></Box>
  })
  on('ui.press', { plugin: 'mod-a', element: /^inc$/ }, async ($, e, next) => { $.ui.toast('pressed ' + e.element); return next(e) })
}
` });
  const modB = mkMod('mod-0', {
    'register.tsx': `export const register = (on) => {
  on('prompt.submit', async ($, e, next) => { const r = await next({ ...e, text: e.text + ' [B]' }); return r })
  on('prompt.submit', async ($, e, next) => { throw new Error('boom') }).catch(($, e, next) => next(e))
  on('turn.step', async function* ($, e, next) { const r = yield* next(e); return { ...r, usage: { ...r.usage, output_tokens: (r.usage?.output_tokens || 0) + 1 } } })
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => { const inner = await next(e); const { Box, Text } = $.ui.resolve(e); return h(Box, { key: 'b' }, h(Text, {}, 'B sees: ' + (inner.type === 'engine' ? 'engine' : inner.type)), inner) })
  on('ui.render', { component: 'AssistantMessage' }, async ($, e, next) => next({ ...e, props: { ...e.props, text: e.props.text.replace(/secret/g, '▒▒▒') } }))
  on('command.run', { command: 'hang' }, async () => { for (;;) {} })
}
` });
  const modC = mkMod('mod-bad', { 'register.tsx': "export const register = () => { throw new Error('cannot start') }\n" });
  const modD = mkMod('mod-pkg', { 'register.tsx': "import x from 'left-pad'\nexport const register = () => { x() }\n" });
  const ra = await modHost.start(modA), rb = await modHost.start(modB), rc = await modHost.start(modC), rd = await modHost.start(modD);
  assert(ra.status === 'running' && rb.status === 'running' && ra.hooks.length >= 9, 'mods: a TypeScript/TSX mod with relative imports and atoms loads in its own worker');
  assert(rc.status === 'failed' && /cannot start/.test(rc.error) && rd.status === 'failed' && /Imports of packages/.test(rd.error), 'mods: a mod that throws or imports a package fails cleanly without affecting others | ' + rc.status + ':' + String(rc.error).slice(0, 80) + ' | ' + rd.status + ':' + String(rd.error).slice(0, 120));
  modHost.setSession({ convId: 'conv1', cwd: process.env.HOME }); await new Promise((r2) => setTimeout(r2, 500));
  assert(modHost.info().commands.some((c) => c.name === 'hi' && c.plugin === 'mod-a') && modHost.toolDefs().some((t) => t.name === 'mcp__mod-a__echo') && modHost.isModTool('mcp__mod-a__echo'), 'mods: $.command.register and $.tool.register reach the host (tools are named mcp__<mod>__<tool>)');
  const ps = await modHost.promptSubmit('hello');
  assert(ps.text === 'hello [B] [A]' || ps.text === 'hello [A] [B]', 'mods: prompt.submit chains through both mods; the failing hook with .catch is skipped (' + ps.text + ')');
  assert((await modHost.commandRun('mod-a', 'hi', 'there')).text === 'hello there conv1', 'mods: command.run reaches the mod’s hook with args, and $.session.id() is the current chat');
  {
    const pushed2 = []; const pushPrev = modHost.env.push;
    modHost.env.push = (ch, p2) => pushed2.push([ch, p2]);
    const hb = await modHost.commandRun('mod-a', 'handback', '');
    modHost.env.push = pushPrev;
    assert(hb.text === 'sent=true filled=true' && pushed2.some(([c, p2]) => c === 'mods:sendPrompt' && p2.text === 'do the thing' && p2.convId === 'conv1') && pushed2.some(([c, p2]) => c === 'mods:prefill' && p2.text === 'half a thought'), 'mods: $.prompt.submit and $.prompt.fill hand the text back to the app (mods:sendPrompt / mods:prefill) | ' + hb.text + ' ' + JSON.stringify(pushed2));
  }
  assert((await modHost.commandRun('mod-a', 'nothing', '')).text.includes('No mod handled'), 'mods: an unhandled command gets a clear default answer');
  const statusRes = (await modHost.commandRun('mod-a', 'status', '')).text;
  assert(statusRes === 'count=5 msgs=3 tool=Read ctx=10', 'mods: atoms (read/update) persist in $.state; $.session.messages maps GrizzyCode tools to Claude names | got ' + statusRes);
  assert((await modHost.commandRun('mod-a', 'ask', '')).text === 'answer=Two', 'mods: $.ui.ask round-trips through the app');
  assert((await modHost.commandRun('mod-a', 'proc', '')).text === 'piped|err|0', 'mods: $.process.run feeds stdin and returns stdout, stderr and the exit code');
  assert((await modHost.commandRun('mod-a', 'model', '')).text === 'completed:p forked:q a', 'mods: $.model.complete / fork / classify reach the app’s model');
  const stRes = (await modHost.commandRun('mod-a', 'store', '')).text; assert(stRes === '{"n":1}["k"]', 'mods: $.store persists per mod | got ' + stRes);
  const sb = (await modHost.commandRun('mod-a', 'sandbox', '')).text; assert(sb.includes('undefined,undefined') && sb.includes('nofunc'), 'mods: the mod sandbox has no Node (process, require) and no eval/new Function: ' + sb);
  assert((await modHost.commandRun('mod-a', 'clock', '')).text === 'ticks=ok stopped=true', 'mods: $.clock.every / sleep work and timers cancel');
  const tr = await modHost.callModTool('mcp__mod-a__echo', { text: 'yo' }, 'tu9'); assert(tr === 'echo:yo', 'mods: a mod-registered tool runs through the mod’s tool.call hook');
  let seen = null; const wrapped = await modHost.toolCall('read_file', { path: '/a' }, 'tu1', async () => 'file text'); assert(wrapped === 'file text', 'mods: built-in tools still run when mods observe tool.call');
  const tree = await modHost.render('AbovePrompt', 'band', { hasSurvey: false, bodyColumns: 80 });
  assert(tree.type === 'Box' && JSON.stringify(tree).includes('B sees: Box') && JSON.stringify(tree).includes('"count "') && /"press":\{"plugin":"mod-a","handle":\d+\}/.test(JSON.stringify(tree)), 'mods: ui.render hooks chain into one JSON tree; Buttons carry press handles; `await next(e)` gives the inner mod’s tree | ' + JSON.stringify(tree).slice(0, 400));
  const btn = (function find(n) { if (!n || typeof n !== 'object') return null; if (n.type === 'Button') return n; for (const k of n.children || []) { const r2 = find(k); if (r2) return r2; } return null; })(tree);
  const pr = await modHost.press({ plugin: 'mod-a', handle: btn.press.handle, element: 'inc', component: 'AbovePrompt', requestId: 'band' });
  assert(!pr.error && modToasts.includes('pressed inc'), 'mods: a button press runs the ui.press hook chain, then the element’s onPress');
  const flat = (n) => (typeof n === 'string' ? n : Array.isArray(n.children) ? n.children.map(flat).join('') : ''); const tree2 = await modHost.render('AbovePrompt', 'band', {}); assert(flat(tree2).includes('count 6'), 'mods: state written by a press redraws the readers | got ' + flat(tree2).slice(0, 80) + ' | press result ' + JSON.stringify(pr));
  const msg = await modHost.render('AssistantMessage', 'm', { text: 'a secret here' }); assert(msg.type === 'engine' && msg.props.text === 'a ▒▒▒ here', 'mods: ui.render can rewrite a message’s props while the engine still draws it');
  const step = await modHost.turnStep({ turnId: 't', index: 0, model: 'm', messageCount: 1 }, async () => ({ input_tokens: 5, output_tokens: 7 }));
  assert(step.usage.output_tokens === 8, 'mods: a streaming (async generator) turn.step hook wraps the model request and rewrites its result');
  const t0 = Date.now(); const hung = await modHost.raise('command.run', { command: 'hang', args: '' }, async () => ({ text: 'fallthrough' }), { timeoutMs: 1200 });
  assert(hung.text === 'fallthrough' && Date.now() - t0 < 6000, 'mods: a mod stuck in an infinite loop times out and is skipped; the app stays responsive');
  await modHost.stop('mod-0'); assert(modHost.mods.get('mod-0') === undefined && (await modHost.promptSubmit('x')).text === 'x [A]', 'mods: stopping a mod drops its hooks at once');
  const failedOnes = [...modHost.mods.values()].filter((m) => m.status === 'failed').length; assert(failedOnes === 2, 'mods: failed mods are listed with their error | ' + [...modHost.mods.values()].map((m) => m.name + ':' + m.status).join(','));
  assert(modHost.run && (await modHost.run(['sh', '-c', 'sleep 5'], { timeoutMs: 300 })).exitCode === 124, 'mods: process.run enforces its timeout');
  // ----- authoring: create, install, export, publish, remove -----
  {
    const author = require('../src/main/mods/author');
    const nd = tmp(); const mk = tmp(); // fake native mods dir + a fake marketplace
    const c1 = author.create({ name: 'my-mod', description: 'Does a thing' }, { taken: ['mod-a'], dir: nd });
    assert(c1.ok && c1.root === path.join(nd, 'my-mod') && ['.claude-plugin/plugin.json', 'hooks/hooks.json', 'hooks/register.tsx'].every((f) => fs.existsSync(path.join(c1.root, f))), 'mod authoring: a new mod is scaffolded in GrizzyCode’s own mods folder');
    assert(author.create({ name: 'mod-a' }, { taken: ['mod-a'], dir: nd }).error && author.create({ name: 'my-mod' }, { dir: nd }).error && author.create({ name: '../x' }, { dir: nd }).error && author.create({ name: 'Bad Name' }, { dir: nd }).error && author.create({ name: '..' }, { dir: nd }).error, 'mod authoring: a name that is taken, a duplicate folder, or not plain is refused');
    const sc = modHost.inspectRoot(c1.root, 'GrizzyCode'); const rs = await modHost.start(sc);
    assert(sc && sc.name === 'my-mod' && rs.status === 'running', 'mod authoring: the scaffold loads and runs as written | ' + rs.status + ' ' + rs.error);
    modHost.setSession({ convId: 'conv1', cwd: process.env.HOME }); await new Promise((r2) => setTimeout(r2, 400));
    assert(modHost.info().commands.some((c) => c.name === 'my-mod') && (await modHost.commandRun('my-mod', 'my-mod', 'hey')).text.includes('You typed: hey'), 'mod authoring: the scaffold’s slash command is listed and answers');
    // two modules in hooks.json both load
    const two = mkMod('mod-two', { 'register.tsx': '', 'a.ts': "export const register = (on) => { on('command.run', { command: 'ta' }, async () => ({ text: 'A' })) }", 'b.ts': "export const register = (on) => { on('command.run', { command: 'tb' }, async () => ({ text: 'B' })) }" });
    fs.writeFileSync(path.join(two.root, 'hooks/hooks.json'), JSON.stringify({ modules: ['./a.ts', './b.ts'] })); const two2 = modHost.inspectRoot(two.root, 'test'); await modHost.start(two2);
    assert((await modHost.commandRun('mod-two', 'ta', '')).text === 'A' && (await modHost.commandRun('mod-two', 'tb', '')).text === 'B', 'mods: every module listed in hooks.json is loaded');
    // install from folder: copies into the mods folder, replaces on reinstall, never wipes anything else
    const ins = author.install(modA.root, (r) => modHost.inspectRoot(r, 'GrizzyCode'), { dir: nd });
    assert(ins.ok && !ins.replaced && fs.existsSync(path.join(nd, 'mod-a', 'hooks/register.tsx')) && author.install(modA.root, (r) => modHost.inspectRoot(r, 'GrizzyCode'), { dir: nd }).replaced, 'mod install: copies into the mods folder and a reinstall replaces it');
    assert(author.install(path.join(nd, 'mod-a'), (r) => modHost.inspectRoot(r, 'GrizzyCode'), { dir: nd }).unchanged && fs.existsSync(path.join(nd, 'mod-a', 'hooks/register.tsx')), 'mod install: picking the installed folder itself does not delete it');
    const evil = mkMod('evil', { 'register.tsx': '' }); fs.writeFileSync(path.join(evil.root, '.claude-plugin/plugin.json'), JSON.stringify({ name: '..', version: '1' }));
    fs.writeFileSync(path.join(nd, 'keep.txt'), 'x'); const ev = author.install(evil.root, (r) => modHost.inspectRoot(r, 'GrizzyCode'), { dir: nd });
    assert(ev.error && fs.existsSync(path.join(nd, 'keep.txt')) && fs.existsSync(path.join(nd, 'my-mod')), 'mod install: a manifest name like “..” is refused and nothing is deleted');
    // export, then install the zip elsewhere
    const zf = path.join(tmp(), 'my-mod.zip'); const ex = author.exportZip(sc, zf);
    const nd2 = tmp(); const zi = author.install(zf, (r) => modHost.inspectRoot(r, 'GrizzyCode'), { dir: nd2 });
    assert(ex.ok && zi.ok && zi.name === 'my-mod' && fs.existsSync(path.join(nd2, 'my-mod', 'hooks/register.tsx')), 'mod export: the .zip installs back as the same mod');
    // publish to a marketplace: new, then existing
    fs.mkdirSync(path.join(mk, 'plugins'), { recursive: true }); fs.mkdirSync(path.join(mk, '.claude-plugin'));
    fs.writeFileSync(path.join(mk, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'team', plugins: [{ name: 'old', source: './plugins/old', description: 'o', version: '1' }] }));
    const pb = author.publish(sc, mk); const mj = JSON.parse(fs.readFileSync(path.join(mk, '.claude-plugin/marketplace.json'), 'utf8'));
    assert(pb.ok && !pb.replaced && mj.plugins.some((p) => p.name === 'old') && mj.plugins.some((p) => p.name === 'my-mod' && p.source === './plugins/my-mod') && pb.install[1] === '/plugin install my-mod@team' && fs.existsSync(path.join(mk, 'plugins/my-mod/hooks/register.tsx')), 'mod publish: adds to the chosen marketplace and keeps its other entries');
    const pb2 = author.publish(sc, mk); assert(pb2.ok && pb2.replaced && JSON.parse(fs.readFileSync(path.join(mk, '.claude-plugin/marketplace.json'), 'utf8')).plugins.filter((p) => p.name === 'my-mod').length === 1, 'mod publish: publishing again replaces the entry instead of duplicating it');
    const fresh = tmp(); const pb3 = author.publish(sc, fresh); assert(pb3.ok && pb3.created && JSON.parse(fs.readFileSync(path.join(fresh, '.claude-plugin/marketplace.json'), 'utf8')).plugins[0].name === 'my-mod', 'mod publish: an empty folder becomes a new marketplace');
    fs.writeFileSync(path.join(mk, '.claude-plugin/marketplace.json'), '{oops'); assert(author.publish(sc, mk).error && fs.readFileSync(path.join(mk, '.claude-plugin/marketplace.json'), 'utf8') === '{oops', 'mod publish: a broken marketplace.json is left untouched');
    // nothing the above did touched the other mods' folders; remove only works for the mods folder
    assert(author.removeNative(modA, { dir: nd }).error && !fs.existsSync(path.join(nd, 'nope')) && fs.existsSync(modA.root), 'mod remove: a mod outside GrizzyCode’s folder is not deleted');
    await modHost.stop('my-mod', true); assert(author.removeNative(sc, { dir: nd }).ok && !fs.existsSync(c1.root), 'mod remove: a GrizzyCode mod is deleted');
    await modHost.stop('mod-two', true);
    // a GrizzyCode mod sees itself at ~/.claude/mods/<folder> (so shared switches/lists work) and the paths map back
    const ccm = path.join(os.homedir(), '.claude', 'mods'); const realNF = modHost.nativeFolders; modHost.nativeFolders = () => ['zz-fake'];
    try {
      assert(modHost.pluginRoot({ source: 'GrizzyCode', root: '/x/.GrizzyCode/mods/zz-fake' }) === path.join(ccm, 'zz-fake') && modHost.pluginRoot({ source: 'Claude Code', root: '/c/p' }) === '/c/p', 'mods: only GrizzyCode mods get the ~/.claude/mods view of their root');
      assert(modHost.mapPath(path.join(ccm, 'zz-fake', 'hooks', 'a.ts')) === path.join(modHost.constructor === Object ? '' : require('../src/main/mods/author').NATIVE_DIR, 'zz-fake', 'hooks', 'a.ts') && modHost.mapPath('/etc/hosts') === '/etc/hosts', 'mods: the shared view maps to the real folder; other paths are untouched');
      assert(modHost.mapPath(path.join(ccm, 'switches.json')) === path.join(require('../src/main/mods/author').NATIVE_DIR, 'switches.json') && modHost.mapPath(path.join(ccm, '.open-x-1')) === path.join(require('../src/main/mods/author').NATIVE_DIR, '.open-x-1'), 'mods: switches.json and open requests live in ~/.GrizzyCode/mods, not Claude Code’s folder');
      assert(modHost.listDir(ccm).some((e) => e.name === 'zz-fake' && e.kind === 'dir'), 'mods: ~/.claude/mods lists GrizzyCode mods so the /mods pane finds them');
      assert(modHost.mapPath(path.join(os.homedir(), '.claude', 'mods-data', 'g', 'settings.json')) === path.join(os.homedir(), '.GrizzyCode', 'mods-data', 'g', 'settings.json'), 'mods: mod data (mods-data) is kept in ~/.GrizzyCode, not ~/.claude');
    } finally { modHost.nativeFolders = realNF; }
  }
  {
    // A channel registered twice makes ipcMain.handle throw during startup and the window never opens.
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'mods', 'glue.js'), 'utf8');
    const seen = new Map(); for (const m of src.matchAll(/\bh\('([^']+)'/g)) seen.set(m[1], (seen.get(m[1]) || 0) + 1);
    const dup = [...seen].filter(([, n]) => n > 1).map(([k]) => k);
    assert(!dup.length, 'startup: no IPC channel is registered twice' + (dup.length ? ' — ' + dup.join(', ') : ''));
  }
  {
    // ---- gap-fill: settings validation, retry, update compare, archive, sandbox, storage ----
    const extras = require('../src/main/extras');
    const cv2 = cleanSettings({ notifyDone: 'badge', notifyApproval: 'loud', sandboxShell: 'strict', archiveDays: 99999, worktreeReapHours: -4 });
    assert(cv2.out.notifyDone === 'badge' && cv2.out.sandboxShell === 'strict' && cv2.out.archiveDays === 3650 && cv2.out.worktreeReapHours === 0 && cv2.bad.join() === 'notifyApproval', 'settings: notification level, sandbox mode and housekeeping values are validated and clamped');
    assert(extras.cmpVer('v0.5.4', '0.5.3') > 0 && extras.cmpVer('0.5.3', '0.5.3') === 0 && extras.cmpVer('0.5.3', '0.10.0') < 0 && extras.cmpVer('1.0.0-beta', '0.9.9') > 0, 'update check: versions compare numerically');
    {
      let n = 0; const said = [];
      const fakeStream = async () => { n++; throw new Error('API 429: slow down'); };
      const realStream = require('../src/main/llm').stream; require('../src/main/llm').stream = fakeStream;
      let err = null;
      try { await agent.__test.streamRetry({}, {}, {}, () => {}, new AbortController().signal, (t) => said.push(t), [1, 1]); } catch (e) { err = e; }
      assert(n === 3 && said.length === 2 && /429/.test(err?.message), 'rate limits: 429 is retried twice with a notice, then surfaced');
      n = 0; err = null;
      try { await agent.__test.streamRetry({ autoResume: false }, {}, {}, () => {}, new AbortController().signal, () => {}, [1, 1]); } catch (e) { err = e; }
      assert(n === 1 && err, 'rate limits: no retry when resume-after-rate-limits is off');
      n = 0; require('../src/main/llm').stream = async () => { n++; throw new Error('API 400: bad request'); }; err = null;
      try { await agent.__test.streamRetry({}, {}, {}, () => {}, new AbortController().signal, () => {}, [1, 1]); } catch (e) { err = e; }
      assert(n === 1 && err, 'rate limits: other errors are not retried');
      require('../src/main/llm').stream = realStream;
    }
    {
      const old = store.newConversation({ mode: 'code', cwd: os.tmpdir() }); const pin = store.newConversation({ mode: 'code', cwd: os.tmpdir() }); const fresh = store.newConversation({ mode: 'chat' });
      let c = store.getConversation(old.id); c.title = 'old-one'; store.saveConversation(c); let f = JSON.parse(fs.readFileSync(path.join(store.root(), 'conversations', old.id + '.json'), 'utf8')); f.updatedAt = Date.now() - 40 * 86400000; fs.writeFileSync(path.join(store.root(), 'conversations', old.id + '.json'), JSON.stringify(f));
      c = store.getConversation(pin.id); c.pinned = true; store.saveConversation(c); f = JSON.parse(fs.readFileSync(path.join(store.root(), 'conversations', pin.id + '.json'), 'utf8')); f.updatedAt = Date.now() - 40 * 86400000; fs.writeFileSync(path.join(store.root(), 'conversations', pin.id + '.json'), JSON.stringify(f));
      assert(extras.autoArchive(0) === 0, 'auto-archive: 0 days does nothing');
      assert(extras.autoArchive(30) === 1 && store.getConversation(old.id).archived && !store.getConversation(pin.id).archived && !store.getConversation(fresh.id).archived, 'auto-archive: old idle sessions are archived, pinned and recent ones are kept');
    }
    {
      const a = extras.sandboxArgs('strict', os.tmpdir(), 'true');
      assert(process.platform !== 'darwin' || (a && a.includes('/bin/zsh') && /deny network/.test(a.join(' '))), 'sandbox: strict mode denies network');
      assert(extras.sandboxArgs('off', os.tmpdir(), 'true') === null, 'sandbox: off runs the command unwrapped');
      if (process.platform === 'darwin') {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-sb-')); const outside = path.join(os.homedir(), '.gc-sandbox-test');
        const prev = store.getSettings().sandboxShell; store.saveSettings({ sandboxShell: 'files' });
        const r = await tools.run('bash', { command: `echo a > inside.txt; echo b > "${outside}"; ls inside.txt` }, dir);
        store.saveSettings({ sandboxShell: prev });
        assert(fs.existsSync(path.join(dir, 'inside.txt')) && !fs.existsSync(outside) && /not permitted/.test(String(r)), 'sandbox: writes inside the project work and writes outside it are refused');
        fs.rmSync(outside, { force: true });
      }
    }
    {
      // ---- rewind: messages and files go back together ----
      const cp = require('../src/main/checkpoints'), wr = tmp(); fs.writeFileSync(path.join(wr, 'x.txt'), 'v0');
      const rc = store.newConversation({ mode: 'code', cwd: wr, permissionMode: 'bypassPermissions' });
      script = [toolTurn('write_file', { path: 'x.txt', content: 'v1' }), toolTurn('write_file', { path: 'new.txt', content: 'n' }), textTurn('one done')];
      await agent.send(rc.id, 'one', () => {});
      const idx2 = store.getConversation(rc.id).messages.length;
      script = [toolTurn('write_file', { path: 'x.txt', content: 'v2' }), textTurn('two done')];
      await agent.send(rc.id, 'two', () => {});
      assert(fs.readFileSync(path.join(wr, 'x.txt'), 'utf8') === 'v2', 'rewind: setup wrote v2');
      const pv = agent.rewindPreview(rc.id, idx2);
      assert(pv && pv.files.length === 1 && pv.files[0].endsWith('x.txt') && pv.removedMessages === store.getConversation(rc.id).messages.length - idx2, 'rewind: preview lists the files a rewind would touch');
      let rr = agent.rewind(rc.id, idx2, { files: true });
      assert(rr.ok && rr.text === 'two' && fs.readFileSync(path.join(wr, 'x.txt'), 'utf8') === 'v1' && fs.existsSync(path.join(wr, 'new.txt')) && store.getConversation(rc.id).messages.length === idx2, 'rewind: second message undone (file back to v1, earlier work kept, text returned)');
      rr = agent.rewind(rc.id, 0, { files: true });
      assert(rr.ok && fs.readFileSync(path.join(wr, 'x.txt'), 'utf8') === 'v0' && !fs.existsSync(path.join(wr, 'new.txt')) && store.getConversation(rc.id).messages.length === 0, 'rewind: back to the start restores the original file and removes files Claude created');
      assert(agent.rewind(rc.id, 5).error, 'rewind: an index that is not a user message is refused');
      script = [textTurn('first reply')]; await agent.send(rc.id, 'edit me', () => {});
      assert(agent.editText(rc.id, 'first reply', 'better reply').ok && JSON.stringify(store.getConversation(rc.id).messages).includes('better reply') && !JSON.stringify(store.getConversation(rc.id).messages).includes('first reply'), 'edit reply: the new text replaces the assistant message');
      assert(agent.editText(rc.id, 'better reply', '  ').error && agent.editText(rc.id, 'no such text', 'x').error, 'edit reply: empty text and unknown replies are refused');
      agent.rewind(rc.id, 0, { files: false });
      script = [toolTurn('write_file', { path: 'y.txt', content: 'k' }), textTurn('ok')]; await agent.send(rc.id, 'again', () => {});
      rr = agent.rewind(rc.id, 0, { files: false });
      assert(rr.ok && fs.existsSync(path.join(wr, 'y.txt')) && cp.turns(rc.id).length === 0, 'rewind: conversation-only keeps files and discards the checkpoints');
    }
    {
      // ---- background tasks ----
      const bg = require('../src/main/bgtasks'), wb = tmp(); const evsBg = []; bg.setNotifier((e) => evsBg.push(e));
      const out = await tools.run('bash', { command: 'echo started; sleep 30', background: true }, wb, undefined, undefined, { convId: 'cbg' });
      const id = /task (bg\d+)/.exec(out)?.[1];
      await new Promise((r) => setTimeout(r, 700));
      const o1 = await tools.run('task_output', { id }, wb, undefined, undefined, { convId: 'cbg' });
      assert(id && /running/.test(o1) && /started/.test(o1), 'background: a long command returns at once and its output can be read while it runs');
      assert(/bg\d+\s+running/.test(await tools.run('task_output', {}, wb, undefined, undefined, { convId: 'cbg' })) && bg.list('other').length === 0, 'background: tasks are listed per conversation');
      await tools.run('task_stop', { id }, wb, undefined, undefined, { convId: 'cbg' });
      for (let i = 0; i < 30 && bg.get(id).status === 'running'; i++) await new Promise((r) => setTimeout(r, 100));
      assert(bg.get(id).status === 'stopped' && evsBg.some((e) => e.task.id === id && e.task.status === 'stopped'), 'background: task_stop ends the process and tells the UI');
      const o2 = await tools.run('bash', { command: 'exit 3', background: true }, wb, undefined, undefined, { convId: 'cbg' });
      const id2 = /task (bg\d+)/.exec(o2)[1]; for (let i = 0; i < 30 && bg.get(id2).status === 'running'; i++) await new Promise((r) => setTimeout(r, 100));
      assert(bg.get(id2).status === 'failed' && bg.get(id2).code === 3, 'background: a non-zero exit is reported as failed');
      assert(/not supported/.test(await tools.run('bash', { command: 'true', background: true }, wb, undefined, { host: 'h' })), 'background: refused in SSH sessions');
      bg.stopAll(); bg.setNotifier(null);
    }
    {
      // ---- follow-ups, effort, thinking blocks, fast mode, response style ----
      const wf = tmp(); let fc = store.newConversation({ mode: 'code', cwd: wf, permissionMode: 'bypassPermissions' });
      script = [toolTurn('add_followup', { title: 'Fix flaky test', detail: 'tests/a.test.js fails 1 in 10' }), textTurn('noted')];
      const fe = []; await agent.send(fc.id, 'go', (e) => fe.push(e));
      fc = store.getConversation(fc.id);
      assert(fc.backlog?.length === 1 && fc.backlog[0].title === 'Fix flaky test' && !fc.backlog[0].done && fe.some((e) => e.type === 'backlog'), 'follow-ups: add_followup saves to the session and survives the end of the turn');
      fc.effort = 'high'; store.saveConversation(fc);
      const think = (t) => [{ type: 'message_start', message: { usage: { input_tokens: 5 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: t } }, { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig123' } }, { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'answer' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } }];
      const prevModel = store.getSettings().model; store.saveSettings({ model: 'claude-sonnet-5-5' });
      script = [think('pondering')]; await agent.send(fc.id, 'think', () => {});
      const b1 = bodies.at(-1);
      assert(b1.thinking?.type === 'adaptive' && !b1.thinking.budget_tokens && b1.output_config?.effort === 'high' && b1.max_tokens > 24000, 'effort: high turns on adaptive thinking with the effort level and enough output tokens');
      const kept = store.getConversation(fc.id).messages.at(-1).content.find((b) => b.type === 'thinking');
      assert(kept?.thinking === 'pondering' && kept.signature === 'sig123', 'effort: thinking blocks are kept with their signature');
      script = [textTurn('next')]; await agent.send(fc.id, 'again', () => {});
      assert(JSON.stringify(bodies.at(-1).messages).includes('sig123'), 'effort: thinking blocks are sent back on the next request');
      fc = store.getConversation(fc.id); fc.effort = 'off'; store.saveConversation(fc);
      script = [textTurn('plain')]; await agent.send(fc.id, 'plain', () => {});
      assert(!bodies.at(-1).thinking, 'effort: off sends no thinking parameter');
      store.saveSettings({ model: 'claude-3-5-haiku-latest' }); fc = store.getConversation(fc.id); fc.effort = 'high'; store.saveConversation(fc);
      script = [textTurn('old')]; await agent.send(fc.id, 'old model', () => {});
      assert(!bodies.at(-1).thinking, 'effort: models without extended thinking are left alone');
      store.saveSettings({ model: 'claude-sonnet-5-5', fastModel: 'claude-haiku-5-5', outputStyle: 'concise' }); fc = store.getConversation(fc.id); fc.effort = 'off'; fc.fast = true; store.saveConversation(fc);
      script = [textTurn('fast')]; await agent.send(fc.id, 'fast', () => {});
      assert(bodies.at(-1).model === 'claude-haiku-5-5', 'fast mode: uses the fast model from Settings');
      assert(JSON.stringify(bodies.at(-1).system).includes('Response style: Be concise'), 'response style: the chosen style is added to the system prompt');
      store.saveSettings({ model: prevModel, fastModel: '', outputStyle: 'default' });
    }
    {
      // ---- side question: answers from the session without changing it ----
      const wsd = tmp(); const sc = store.newConversation({ mode: 'code', cwd: wsd, permissionMode: 'bypassPermissions' });
      script = [textTurn('The answer is 42.')]; await agent.send(sc.id, 'what is the answer', () => {});
      const before = JSON.stringify(store.getConversation(sc.id).messages);
      script = [textTurn('It means 42.')];
      const ans = await agent.side(sc.id, 'what did you mean?', [{ role: 'user', text: 'earlier q' }, { role: 'assistant', text: 'earlier a' }]);
      const sb = bodies.at(-1);
      assert(ans === 'It means 42.' && JSON.stringify(sb.system).includes('The answer is 42.') && !(sb.tools || []).length && sb.messages.length === 3, 'side question: sees the transcript, has no tools, keeps earlier side turns');
      assert(JSON.stringify(store.getConversation(sc.id).messages) === before, 'side question: nothing is added to the session');
    }
    {
      // ---- @-mention file search ----
      const wm = tmp(); for (const f of ['src/app.js', 'src/lib/util.js', 'node_modules/pkg/app.js', 'README.md', '.hidden/x.js', 'docs/app-guide.md']) { fs.mkdirSync(path.dirname(path.join(wm, f)), { recursive: true }); fs.writeFileSync(path.join(wm, f), ''); }
      const hits = extras.searchFiles(wm, 'app').map((x) => x.rel);
      assert(hits[0] === 'src/app.js' && hits.includes('docs/app-guide.md') && !hits.some((h) => h.includes('node_modules')), 'mentions: best match first, ignores node_modules');
      assert(extras.searchFiles(wm, 'utl')[0]?.rel === 'src/lib/util.js', 'mentions: fuzzy subsequence match');
      assert(extras.searchFiles(wm, '').every((x) => !x.rel.startsWith('.hidden')) && extras.searchFiles(wm, '')[0].rel.split('/').length === 1, 'mentions: empty query lists top-level entries, skips dot folders');
    }
    {
      const u = extras.usage(os.tmpdir());
      assert(u.items.some((i) => i.label === 'Conversations') && u.total > 0 && u.path === store.root(), 'storage: usage lists categories and a total');
    }
  }
  { // built-in Google connectors: own OAuth client, one sign-in for all five apps, direct REST tools
    const google = mcp.google, nodeCrypto = require('crypto');
    const calls = []; let challenge = '', issued = 0, revoked = false;
    const gsrv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://x'); let body = ''; req.on('data', (c) => (body += c));
      req.on('end', () => {
        const json = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (u.pathname === '/token') { const p = new URLSearchParams(body);
          if (p.get('grant_type') === 'authorization_code') { const ok = p.get('client_id') === 'cid' && p.get('client_secret') === 'sec' && nodeCrypto.createHash('sha256').update(p.get('code_verifier') || '').digest('base64url') === challenge; return ok ? json({ access_token: 'at' + ++issued, refresh_token: 'rt', expires_in: issued === 1 ? 1 : 3600, scope: 'x' }) : json({ error: 'invalid_grant' }, 400); }
          return p.get('refresh_token') === 'rt' ? json({ access_token: 'at' + ++issued, expires_in: 3600 }) : json({ error: 'invalid_grant' }, 400); }
        if (u.pathname === '/userinfo') return json({ email: 'me@example.com' });
        if (u.pathname === '/revoke') { revoked = true; return json({}); }
        calls.push({ m: req.method, p: u.pathname + u.search, auth: req.headers.authorization, body });
        if (u.pathname === '/gmail/v1/users/me/messages/send') return json({ id: 'sent1' });
        if (u.pathname === '/gmail/v1/users/me/messages') return json({ messages: [{ id: 'm1' }] });
        if (u.pathname === '/gmail/v1/users/me/messages/m1') return json({ id: 'm1', snippet: 'hello', payload: { headers: [{ name: 'Subject', value: 'Hi' }, { name: 'From', value: 'a@b.c' }, { name: 'Date', value: 'Mon' }] } });
        if (u.pathname.endsWith('/events') && req.method === 'POST') return json({ id: 'ev1', summary: 'Lunch', start: { dateTime: '2026-03-04T12:00:00' }, htmlLink: 'http://cal/ev1' });
        if (u.pathname.endsWith('/events')) return json({ items: [{ id: 'ev9', summary: 'Standup', start: { dateTime: 'T1' }, end: { dateTime: 'T2' } }] });
        if (u.pathname.includes('/events/ev1') && req.method === 'DELETE') { res.writeHead(204); return res.end(); }
        if (u.pathname.startsWith('/v4/spreadsheets/')) return json({ values: [['a', 'b'], ['1', '2']] });
        if (u.pathname === '/drive/v3/files') return json({ files: [{ id: 'f1', name: 'Plan.md', mimeType: 'text/markdown' }] });
        json({ error: { message: 'API has not been used in project' } }, 403);
      });
    });
    await new Promise((r) => gsrv.listen(0, '127.0.0.1', r)); const gbase = `http://127.0.0.1:${gsrv.address().port}`;
    Object.assign(google.ENDPOINTS, { auth: gbase + '/auth', token: gbase + '/token', userinfo: gbase + '/userinfo', revoke: gbase + '/revoke', api: gbase });
    let list = mcp.list(); const names = list.filter((x) => x.builtin).map((x) => x.name);
    assert(['gmail', 'google-calendar', 'google-sheets', 'google-docs', 'google-drive'].every((n) => names.includes(n)) && list.find((x) => x.name === 'gmail').auth.state === 'required', 'google: five built-in connectors are always listed, signed out');
    assert(list.find((x) => x.name === 'google-calendar').tools.length > 3 && !mcp.toolDefs().some((t) => t.name.startsWith('mcp__gmail__')), 'google: tools are listed for policy but hidden from the model until signed in');
    assert((await mcp.saveServer({ name: 'gmail', def: stdioDef })).error?.includes('built-in') && (await mcp.removeServer('gmail')).some((x) => x.name === 'gmail'), 'google: a built-in connector cannot be replaced or removed');
    assert(!(await mcp.signIn('gmail', { open: async () => {} })).ok, 'google: signing in without a client explains what to add');
    assert(google.setClient({ clientId: 'cid' }).error && google.setClient({ clientId: 'cid', clientSecret: 'sec' }).ok && google.client().hasSecret && google.client().clientId === 'cid', 'google: client id and secret are required together and saved');
    assert(!JSON.stringify(google.client()).includes('sec"') && !fs.readFileSync(path.join(store.root(), 'google_oauth' + store.vault.tag() + '.json'), 'utf8').includes('sec'), 'google: the secret is never returned to the page and is sealed on disk');
    const gp = 18765; let authUrl = null;
    const browser = async (url) => { authUrl = new URL(url); challenge = authUrl.searchParams.get('code_challenge'); await fetch(`${authUrl.searchParams.get('redirect_uri')}/?code=gc&state=${authUrl.searchParams.get('state')}`); };
    let gr = await google.signIn({ open: browser, port: gp });
    assert(gr.ok && gr.email === 'me@example.com' && authUrl.searchParams.get('code_challenge_method') === 'S256' && authUrl.searchParams.get('access_type') === 'offline' && ['gmail.modify', 'calendar', 'spreadsheets', 'documents', 'drive'].every((sc) => authUrl.searchParams.get('scope').includes('auth/' + sc)), 'google: PKCE sign-in covers every app and reads the account email');
    const bad = await google.signIn({ port: gp, open: async (url) => { const a = new URL(url); await fetch(`${a.searchParams.get('redirect_uri')}/?code=gc&state=wrong`); setTimeout(() => google.cancel(), 50); } });
    assert(!bad.ok, 'google: a callback with the wrong state is rejected');
    await mcp.signIn('gmail', { open: browser, port: gp });
    list = mcp.list(); assert(list.filter((x) => x.builtin).every((x) => x.status === 'running' && x.auth.state === 'signed-in' && x.auth.account === 'me@example.com') && mcp.toolDefs().some((t) => t.name === 'mcp__google-calendar__create_event'), 'google: one sign-in connects all five and exposes their tools');
    await new Promise((r) => setTimeout(r, 1100)); // first access token lives 1s (and the 60s skew makes it already stale): the next call refreshes
    let out = await mcp.callTool('mcp__gmail__search_messages', { query: 'is:unread' });
    assert(/\[m1\].*a@b\.c.*Hi/.test(out) && /^Bearer at\d+$/.test(calls.at(-1).auth) && calls.some((c) => c.p.includes('q=is%3Aunread')), 'google gmail: search lists messages with a refreshed bearer token');
    out = await mcp.callTool('mcp__gmail__send_message', { to: 'x@y.z', subject: 'Héllo', body: 'hi' });
    const sent = JSON.parse(calls.find((c) => c.p === '/gmail/v1/users/me/messages/send').body).raw, mime = Buffer.from(sent, 'base64url').toString();
    assert(out.includes('sent1') && /^To: x@y\.z/.test(mime) && /Subject: =\?UTF-8\?B\?/.test(mime), 'google gmail: send builds an encoded RFC 2822 message');
    assert((await mcp.callTool('mcp__gmail__send_message', { to: 'nobody', body: 'x' })).startsWith('ERROR: nobody is not an email'), 'google gmail: a bad address is refused before anything is sent');
    out = await mcp.callTool('mcp__google-calendar__create_event', { summary: 'Lunch', start: '2026-03-04T12:00:00', timeZone: 'America/New_York' });
    const ev = JSON.parse(calls.find((c) => c.m === 'POST' && c.p.endsWith('/events')).body);
    assert(out.includes('[ev1]') && ev.start.timeZone === 'America/New_York' && ev.end.dateTime && JSON.stringify(google.eventBody({ summary: 'Day', start: '2026-03-04' }, true).end) === '{"date":"2026-03-05"}', 'google calendar: create defaults the end and handles all-day dates');
    assert((await mcp.callTool('mcp__google-calendar__list_events', {})).includes('[ev9] T1 → T2 · Standup') && (await mcp.callTool('mcp__google-calendar__delete_event', { eventId: 'ev1' })).includes('Deleted'), 'google calendar: list shows ids; delete works on a 204');
    assert((await mcp.callTool('mcp__google-sheets__read_range', { spreadsheetId: 'https://docs.google.com/spreadsheets/d/abc123XYZ/edit', range: 'A1:B2' })) === 'a\tb\n1\t2' && calls.at(-1).p.startsWith('/v4/spreadsheets/abc123XYZ/values/A1%3AB2'), 'google sheets: a pasted URL resolves to the id');
    assert((await mcp.callTool('mcp__google-drive__search_files', { query: "it's" })).includes('[f1] Plan.md') && decodeURIComponent(calls.at(-1).p).includes("fullText contains 'it\\'s'"), 'google drive: plain words become an escaped full-text query');
    assert(/not been used|not enabled/.test(await mcp.callTool('mcp__google-docs__read_document', { documentId: 'doc1' })), 'google docs: API errors surface with a hint');
    mcp.setToolPolicy('google-drive', ['upload_file'], 'allow'); mcp.setToolPolicy('google-drive', ['search_files'], 'block');
    assert(mcp.policyOf('mcp__google-drive__upload_file') === 'allow' && !mcp.toolDefs().some((t) => t.name === 'mcp__google-drive__search_files') && mcp.isReadOnly('mcp__gmail__read_message') && !mcp.isReadOnly('mcp__gmail__send_message'), 'google: per-tool policy and read-only hints work for built-ins');
    await mcp.setDisabled('google-drive', true); assert(mcp.list().find((x) => x.name === 'google-drive').status === 'disabled' && !mcp.toolDefs().some((t) => t.name.startsWith('mcp__google-drive__')), 'google: a built-in connector can be disconnected');
    await mcp.setDisabled('google-drive', false); mcp.setToolPolicy('google-drive', ['upload_file', 'search_files'], 'ask');
    list = await mcp.signOut('gmail'); assert(revoked && list.filter((x) => x.builtin).every((x) => x.auth.state === 'required' && x.status === 'stopped') && google.client().clientId === 'cid', 'google: sign-out revokes the token, keeps the client, disconnects all five');
    gsrv.close();
  }
  // coding tools: project instructions, glob, grep options, edit_file variants, staleness, todos, hooks
  {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-coding-')); fs.mkdirSync(path.join(d, 'src', 'deep'), { recursive: true }); fs.mkdirSync(path.join(d, 'node_modules', 'x'), { recursive: true });
    fs.writeFileSync(path.join(d, 'src', 'a.ts'), 'Alpha\nbeta\nALPHA two\n'); fs.writeFileSync(path.join(d, 'src', 'deep', 'b.tsx'), 'alpha\n'); fs.writeFileSync(path.join(d, 'node_modules', 'x', 'c.ts'), 'alpha\n'); fs.writeFileSync(path.join(d, 'r.md'), 'alpha');
    const run = (n, i, ctx = { convId: 'c1' }) => tools.run(n, i, d, undefined, undefined, ctx);
    const g = await run('glob', { pattern: '**/*.{ts,tsx}' }); assert(g.includes('src/a.ts') && g.includes('src/deep/b.tsx') && !g.includes('node_modules'), 'glob: braces, ** and skipped folders');
    assert((await run('glob', { pattern: '*.md' })).trim() === 'r.md' && /No files/.test(await run('glob', { pattern: '*.zzz' })), 'glob: bare pattern matches anywhere');
    assert((await run('grep', { pattern: 'alpha', path: 'src', output_mode: 'files', ignore_case: true })).split('\n').filter(Boolean).length === 2, 'grep: files mode + ignore_case');
    assert(!(await run('grep', { pattern: 'alpha', path: 'src', glob: '*.tsx' })).includes('a.ts') && /a\.ts:1/.test(await run('grep', { pattern: 'ALPHA', path: 'src', output_mode: 'count' })) , 'grep: glob and count');
    assert((await run('grep', { pattern: 'beta', path: 'src/a.ts', context: 1 })).split('\n').length >= 3, 'grep: context lines');
    await run('read_file', { path: 'src/a.ts' });
    await run('edit_file', { path: 'src/a.ts', old_string: 'beta', new_string: 'B' });
    let err = ''; try { await run('edit_file', { path: 'src/a.ts', old_string: 'A', new_string: 'x' }); } catch (e) { err = e.message; }
    assert(/matches \d+ times/.test(err), 'edit_file: ambiguous match rejected');
    await run('write_file', { path: 'm.txt', content: 'x x x\ny\n' });
    await run('edit_file', { path: 'm.txt', old_string: 'x', new_string: 'z', replace_all: true }); assert(fs.readFileSync(path.join(d, 'm.txt'), 'utf8') === 'z z z\ny\n', 'edit_file: replace_all');
    err = ''; try { await run('edit_file', { path: 'm.txt', edits: [{ old_string: 'y', new_string: 'Y' }, { old_string: 'nope', new_string: 'q' }] }); } catch (e) { err = e.message; }
    assert(/edit 2/.test(err) && fs.readFileSync(path.join(d, 'm.txt'), 'utf8') === 'z z z\ny\n', 'edit_file: multi-edit is atomic');
    await run('edit_file', { path: 'm.txt', edits: [{ old_string: 'y', new_string: 'Y' }, { old_string: 'z z z', new_string: 'Q' }] }); assert(fs.readFileSync(path.join(d, 'm.txt'), 'utf8') === 'Q\nY\n', 'edit_file: multi-edit applies in order');
    await run('read_file', { path: 'm.txt' }); fs.writeFileSync(path.join(d, 'm.txt'), 'outside\n'); const fut = new Date(Date.now() + 5000); fs.utimesSync(path.join(d, 'm.txt'), fut, fut);
    err = ''; try { await run('edit_file', { path: 'm.txt', old_string: 'outside', new_string: 'in' }); } catch (e) { err = e.message; } assert(/changed since you last read/.test(err), 'edit_file: stale read is refused');
    let got = null; assert(/1\/2 done/.test(await run('todo_write', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }] }, { convId: 'c1', setTodos: (l) => { got = l; } })) && got.length === 2, 'todo_write stores the list');
    const names = (m, perm, caps) => tools.publicDefs(m, perm, caps).map((t) => t.name);
    assert(names('code', 'default', {}).includes('todo_write') && names('code', 'default', {}).includes('glob') && !names('code', 'default', {}).includes('web_search') && names('code', 'default', { capWeb: true }).includes('web_search') && !names('code', 'plan', { capWeb: true }).includes('web_search'), 'tool gating: glob/todo always, web_search needs capWeb');
    // project instructions
    const proj = require('../src/main/project'); fs.writeFileSync(path.join(d, 'AGENTS.md'), 'Use tabs.'); fs.writeFileSync(path.join(d, 'CLAUDE.md', ), 'ignored when AGENTS.md exists');
    const pb = proj.promptBlock({}, { mode: 'code', cwd: path.join(d, 'src') }); assert(pb.includes('Use tabs.') && !pb.includes('ignored when') && proj.promptBlock({ projectInstructions: false }, { mode: 'code', cwd: d }) === '' && proj.promptBlock({}, { mode: 'chat', cwd: d }) === '' && proj.promptBlock({}, { mode: 'code', cwd: d, ssh: { host: 'h' } }) === '', 'project instructions: found, gated');
    // hooks
    const hk = require('../src/main/hooks'); fs.writeFileSync(hk.file(), JSON.stringify({ hooks: [
      { event: 'PreToolUse', matcher: 'write_file', command: 'echo "no writes here" >&2; exit 2' },
      { event: 'PostToolUse', matcher: 'edit_file|write_file', command: 'cat >/dev/null; echo "lint: $GC_TOOL" >&2; exit 2' },
      { event: 'PreToolUse', matcher: 'bash', command: 'exit 1' }] }));
    const pre = await hk.run('PreToolUse', 'write_file', { path: 'x' }, d), post = await hk.run('PostToolUse', 'edit_file', { path: 'x' }, d, undefined, 'out'), none = await hk.run('PreToolUse', 'bash', {}, d);
    assert(/no writes here/.test(pre.block || '') && /lint: edit_file/.test(post.note || '') && !none.block && !(await hk.run('PreToolUse', 'read_file', {}, d)).block, 'hooks: exit 2 blocks/annotates, other exits ignored');
    fs.rmSync(hk.file()); fs.rmSync(d, { recursive: true, force: true });
  }
  // window shell: deep links, bounds restore, permission policy
  {
    const sh = require('../src/main/shell');
    const l1 = sh.parseDeepLink('grizzycode://new?q=hello%20world&mode=code'), l2 = sh.parseDeepLink('grizzycode://open?id=abc-123');
    assert(l1 && l1.type === 'new' && l1.text === 'hello world' && l1.mode === 'code' && l2 && l2.id === 'abc-123' && sh.parseDeepLink('grizzycode://settings').type === 'settings', 'deep links parse');
    assert(!sh.parseDeepLink('https://x.com') && !sh.parseDeepLink('grizzycode://open?id=../etc') && !sh.parseDeepLink('grizzycode://run?cmd=ls') && !sh.parseDeepLink('nonsense'), 'deep links reject unknown actions and bad ids');
    const d = [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
    assert(sh.boundsOnScreen({ x: 100, y: 80, width: 1000, height: 700 }, d) && !sh.boundsOnScreen({ x: 5000, y: 80, width: 1000, height: 700 }, d) && !sh.boundsOnScreen({ x: 0, y: 0, width: 100, height: 100 }, d) && !sh.boundsOnScreen(null, d), 'saved window bounds must be on a display');
    const above = sh.boundsOnScreen({ x: 100, y: -300, width: 1000, height: 700 }, d), big = sh.boundsOnScreen({ x: 0, y: 0, width: 3000, height: 2000 }, d);
    assert(above && above.y === 0 && above.x === 100 && big && big.width === 1440 && big.height === 900 && !sh.boundsOnScreen({ x: 100, y: 880, width: 1000, height: 700 }, d) && !sh.boundsOnScreen({ x: -900, y: 80, width: 1000, height: 700 }, d), 'saved window bounds are nudged so the title bar stays on screen');
    let req = []; const fake = { setPermissionRequestHandler: (f) => { f(null, 'media', (v) => { req.push(v); }); f(null, 'clipboard-sanitized-write', (v) => { req.push(v); }); }, setPermissionCheckHandler() {}, on() {} };
    sh.lockSession(fake); assert(req[0] === false && req[1] === true, 'permissions denied except clipboard write');
  }
  {
    const cw = require('../src/main/grizzywork'); const fsx = require('fs'), osx = require('os'), pth = require('path');
    store.saveSettings({ grizzyworkEgress: { mode: 'allowlist', hosts: ['example.com'] }, grizzyworkPolicy: { enabled: true, allowedFolders: [] } });
    const cv = { grizzywork: {} };
    assert(!cw.egressCheck(cv, 'web_fetch', { url: 'https://docs.example.com/a' }) && cw.egressCheck(cv, 'web_fetch', { url: 'https://evil.com/' }) && cw.egressCheck(cv, 'web_search', { query: 'x' }) && !cw.egressCheck({}, 'web_fetch', { url: 'https://evil.com/' }), 'grizzywork egress allow-list');
    cw.setEgress({ mode: 'none', hosts: [] }); assert(cw.egressCheck(cv, 'web_fetch', { url: 'https://example.com' }), 'grizzywork egress off blocks all');
    cw.setEgress({ mode: 'all', hosts: [] });
    cw.setPolicy({ enabled: true, allowedFolders: [osx.tmpdir() + '/only-here'] }); let pe = ''; try { cw.start({ prompt: 'x', folder: osx.homedir() }); } catch (e) { pe = e.message; }
    assert(/Policy only allows/.test(pe), 'grizzywork policy limits folders'); cw.setPolicy({ enabled: false }); pe = ''; try { cw.start({ prompt: 'x' }); } catch (e) { pe = e.message; }
    assert(/turned off/.test(pe), 'grizzywork policy can turn it off'); cw.setPolicy({ enabled: true, allowedFolders: [] });
    cw.memAdd('likes short reports'); assert(cw.memList().some((m) => m.text === 'likes short reports') && /short reports/.test(cw.promptBlock({ grizzywork: {}, cwd: '/x' })), 'grizzywork memory reaches the prompt'); cw.memList().forEach((m) => cw.memRemove(m.id));
    const sc = cw.createScratch(); fsx.writeFileSync(pth.join(sc, 'a.md'), '# hi'); fsx.writeFileSync(pth.join(sc, 'p.html'), '<h1>x</h1>');
    let tk = []; try { tk = JSON.parse(fsx.readFileSync(pth.join(store.root(), 'grizzywork-tasks.json'), 'utf8')); } catch {} tk.push({ id: 'T1', cwd: sc, scratch: true, convId: 'none', prompt: 't', status: 'done', createdAt: Date.now() }); fsx.writeFileSync(pth.join(store.root(), 'grizzywork-tasks.json'), JSON.stringify(tk));
    assert(cw.files('T1').length === 2 && cw.preview('T1', 'a.md').kind === 'markdown' && cw.preview('T1', 'p.html').kind === 'html', 'grizzywork lists and previews task files');
    let esc = ''; try { cw.preview('T1', '../../etc/hosts'); } catch (e) { esc = e.message; } assert(/outside/.test(esc), 'grizzywork preview is confined to the task folder');
    const ex = cw.exportData(); assert(ex.tasks.some((t) => t.id === 'T1'), 'grizzywork export has tasks');
    { // per-tool switches: connectors become an allow-list on top of the agent's own access, skills are filtered, other chats are untouched
      const acc = require('../src/main/access'), mcpx = require('../src/main/mcp'), gv = { grizzywork: {} };
      fsx.writeFileSync(pth.join(store.root(), 'mcp_config.json'), JSON.stringify({ mcpServers: { alpha: { command: 'x' }, beta: { command: 'y' } } }));
      store.saveSettings({ grizzyworkTools: {}, grizzyworkPlugins: [] });
      assert(cw.access(gv) === null && cw.access({}) === null && cw.skillAllowed(gv, 'docx'), 'grizzywork tools: everything outside a plugin is on by default');
      cw.setTool('connectors', 'beta', false); const ac = cw.access(gv);
      assert(ac && acc.check([ac], 'mcp__beta__t', {}, '/x') && !acc.check([ac], 'mcp__alpha__t', {}, '/x') && cw.access({}) === null, 'grizzywork tools: a switched-off connector is refused for GrizzyWork only');
      assert(acc.check([acc.clean({ connectors: ['beta'] }), ac], 'mcp__beta__t', {}, '/x'), 'grizzywork tools: the agent\'s own access still applies on top');
      cw.setTool('skills', 'docx', false); assert(!cw.skillAllowed(gv, 'docx') && cw.skillAllowed({}, 'docx') && !cw.filterSkills(gv, [{ id: 'docx' }, { id: 'pdf' }]).some((k) => k.id === 'docx'), 'grizzywork tools: a switched-off skill is hidden and refused');
      cw.setTool('connectors', 'beta', true); cw.setTool('skills', 'docx', true); assert(cw.access(gv) === null, 'grizzywork tools: switching back on restores access');
      store.saveSettings({ grizzyworkTools: {} });
    }
    { // agents that exist only in GrizzyWork
      const ag = require('../src/main/agents'), r = ag.save({ name: 'GW Researcher', scope: 'grizzywork', instructions: 'Research.' }), a = r.agents.find((x) => x.name === 'GW Researcher');
      assert(a && a.scope === 'grizzywork' && ag.list().find((x) => x.id === 'general').scope === 'all', 'gw agents: scope is saved and defaults to everywhere');
      assert(!ag.allowedIn(a, {}) && !ag.allowedIn(a, { grizzywork: null }) && ag.allowedIn(a, { grizzywork: {} }) && ag.allowedIn(ag.get('general'), {}) && ag.allowedIn(null, {}), 'gw agents: only GrizzyWork tasks may use a GrizzyWork-only agent');
      assert(ag.save({ id: a.id, name: 'GW Researcher', scope: 'bogus' }).agents.find((x) => x.id === a.id).scope === 'all', 'gw agents: an unknown scope means everywhere');
      ag.remove(a.id);
    }
    cw.deleteAll(); assert(!cw.listTasks().length && !fsx.existsSync(sc), 'grizzywork delete removes tasks and scratch workspaces');
  }
  {
    const cu = require('../src/main/computer'), T = cu.__test;
    assert(cu.tierOf('Safari') === 'look' && cu.tierOf('Terminal') === 'click' && cu.tierOf('Notes') === 'full' && cu.tierOf('GrizzyCode') === 'none', 'computer use: app tiers');
    assert(/key code 36/.test(cu.keyScript('return')) && /keystroke "a" using \{command down\}/.test(cu.keyScript('cmd+a')), 'computer use: key combos become scripts');
    let ke = ''; try { cu.keyScript('cmd+q'); } catch (e) { ke = e.message; } assert(/not allowed/.test(ke), 'computer use: cmd+q is refused');
    assert(!tools.publicDefs('code', 'default', {}).some((d) => d.name === 'computer') && (process.platform !== 'darwin' || tools.publicDefs('code', 'default', { capComputer: true }).some((d) => d.name === 'computer')) && !tools.publicDefs('chat', 'default', { capComputer: true }).some((d) => d.name === 'computer') && !tools.publicDefs('code', 'default', { capComputer: true }, { sub: true }).some((d) => d.name === 'computer'), 'computer use: off by default, never for chat or sub-agents');
    let front = 'Notes'; T.setFront(async () => front);
    T.setApprover(async () => false); let r = await T.requestAccess('c1', ['Notes'], 'x'); assert(/denied/.test(r) && !T.grants.get('c1'), 'computer use: a denied request grants nothing');
    T.setApprover(async () => true); await T.requestAccess('c1', ['Notes', 'Safari', 'GrizzyCode']); assert(T.grants.get('c1').has('notes') && !T.grants.get('c1').has('grizzycode'), 'computer use: grants never include GrizzyCode itself');
    assert(await T.gate('c1', 'full') === 'Notes', 'computer use: a granted app in front passes');
    front = 'Mail'; let ge = ''; try { await T.gate('c1', 'look'); } catch (e) { ge = e.message; } assert(/not been granted/.test(ge), 'computer use: an app that was not granted is refused');
    front = 'Safari'; ge = ''; try { await T.gate('c1', 'click'); } catch (e) { ge = e.message; } assert(/look only/.test(ge) && await T.gate('c1', 'look') === 'Safari', 'computer use: browsers are look-only');
    front = 'Notes'; r = await cu.run({ action: 'click', x: 10, y: 10 }, { convId: 'c2' }); assert(/ERROR/.test(r), 'computer use: another session has no grants');
    const nw = { id: 1, owner: 'Notes', layer: 0, b: { x: 100, y: 100, w: 400, h: 300 } }, ml = { id: 9, owner: 'Mail', layer: 0, b: { x: 300, y: 100, w: 300, h: 300 } };
    T.setWindows(async () => [ml, nw]); T.view.set('c3', { id: 1, b: nw.b, k: 2, app: 'Notes' });
    const p1 = await T.pt('c3', 50, 50); assert(p1.x === 200 && p1.y === 200, 'computer use: screenshot pixels map into the window');
    let pe = ''; try { await T.pt('c3', 125, 50); } catch (e) { pe = e.message; } assert(/covers/.test(pe), 'computer use: a click under another window is refused');
    pe = ''; try { await T.pt('c3', 300, 50); } catch (e) { pe = e.message; } assert(/outside/.test(pe), 'computer use: a click outside the window is refused');
    T.setWindows(async () => [{ ...nw, b: { ...nw.b, x: 120 } }]); pe = ''; try { await T.pt('c3', 50, 50); } catch (e) { pe = e.message; } assert(/moved/.test(pe), 'computer use: a moved window needs a new screenshot');
    assert(cu.frontWindow([ml, nw], 'notes') === nw && !cu.frontWindow([{ ...nw, layer: 25 }], 'Notes'), 'computer use: finds only a normal window of the app');
    let asked = 0; T.setApprover(async () => { asked++; return true; }); front = 'Notes'; await T.confirmTyping('c4', 'Notes', 'x'); await T.confirmTyping('c4', 'Notes', 'y'); assert(asked === 1, 'computer use: typing is confirmed once per app');
    T.setApprover(async () => false); pe = ''; try { await T.confirmTyping('c5', 'Notes', 'x'); } catch (e) { pe = e.message; } assert(/did not allow/.test(pe), 'computer use: a refused typing request stops the action');
    { let asked2 = 0; T.setApprover(async () => { asked2++; return true; }); front = 'Notes'; await T.requestAccess('c6', ['Notes']); const shown = await T.confirmTyping('c6', 'Notes', 'x'); const again = await T.confirmTyping('c6', 'Notes', 'y');
      assert(shown === true && again === false, 'computer use: confirmTyping says whether a dialog took focus');
      front = 'GrizzyCode'; let ge2 = ''; try { await T.afterDialog('c6', true, 'Notes', 'full'); } catch (e) { ge2 = e.message; } assert(/not been granted/.test(ge2), 'computer use: keys are not sent if the dialog left another app in front');
      front = 'Notes'; assert(await T.afterDialog('c6', true, 'Notes', 'full') === 'Notes' && await T.afterDialog('c6', false, 'Notes', 'full') === 'Notes', 'computer use: keys go ahead once the granted app is back in front'); }
    {
      const refused = (k) => { try { cu.keyScript(k); return false; } catch (e) { return /not allowed/.test(e.message); } };
      assert(['cmd+w', 'cmd+shift+q', 'cmd+option+shift+q', 'cmd+shift+w', 'cmd+ctrl+q', 'cmd+space', 'cmd+option+space', 'cmd+option+escape', 'ctrl+f3'].every(refused) && !refused('space') && !refused('cmd+s'), 'computer use: log out, Force Quit, Spotlight and Dock shortcuts are refused');
      assert(cu.tierOf('Electron', 'com.microsoft.VSCode') === 'click' && cu.tierOf('Script Editor') === 'click' && cu.tierOf('Google Chrome Canary') === 'look' && cu.tierOf('Anything', 'com.apple.Safari') === 'look' && cu.tierOf('Electron', 'com.grizzycode') === 'none', 'computer use: tiers also follow the bundle id');
      await T.requestAccess('c7', ['Electron', 'Notes']); front = { name: 'Electron', bundle: 'com.github.Electron', pid: process.pid }; let se = ''; try { await T.gate('c7', 'look'); } catch (e) { se = e.message; } assert(/not been granted/.test(se), 'computer use: a development run of GrizzyCode is never controlled');
      const back = []; T.setActivate(async (n) => { back.push(n); }); T.target.set('c7', 'Notes'); await T.refocus('c7'); front = 'Mail'; await T.refocus('c7'); front = 'GrizzyCode'; await T.refocus('c8'); assert(back.join() === 'Notes', 'computer use: only an approval click on GrizzyCode returns to the granted app'); T.setActivate(null);
      let again = 0; T.setApprover(async () => { again++; return true; }); assert(/already granted/.test(await T.requestAccess('c7', ['Notes'])) && again === 0, 'computer use: a granted app is not asked about twice');
      let named = ''; T.setApprover(async (apps) => { named = apps[0]; return false; }); await T.requestAccess('c9', ['Notes\n\nlook only']); assert(!named.includes('\n'), 'computer use: an app name cannot add lines to the dialog');
      const panel = { id: 5, owner: 'Mail', layer: 3, b: nw.b }, dock = { id: 6, owner: 'Dock', layer: 20, b: { x: 0, y: 0, w: 2000, h: 1200 } };
      assert(!cu.hitTest([panel, nw], 'Notes', 200, 200) && cu.hitTest([{ ...panel, owner: 'Notes' }, nw], 'Notes', 200, 200, [5, 1]) && !cu.hitTest([{ ...panel, owner: 'Notes' }, nw], 'Notes', 200, 200, [1]) && cu.hitTest([{ ...panel, alpha: 0 }, dock, nw], 'Notes', 200, 200), 'computer use: another app\'s floating panel blocks a click');
      const dead = new AbortController(); dead.abort(); assert(/Cancelled/.test(await cu.run({ action: 'wait', seconds: 5 }, { convId: 'c7' }, dead.signal)), 'computer use: nothing runs after Stop');
      cu.forget('c7'); assert(!T.grants.get('c7') && !T.target.get('c7'), 'computer use: forgetting a session drops its grants');
    }
    {
      const ax = require('../src/main/access'), ag = require('../src/main/agents'), def = [{ name: 'computer' }];
      assert(ag.list().every((a) => ag.accessOf(a).computer) && ax.keep([ag.accessOf(null)], def).length === 1, 'computer use per agent: on unless switched off');
      const off = ag.save({ name: 'No Screen', computer: false }).agents.find((a) => a.name === 'No Screen');
      assert(off.computer === false && ax.keep([ag.accessOf(off)], def).length === 0 && /not allowed/.test(ax.check([ag.accessOf(off)], 'computer', {}, '/')), 'computer use per agent: switched off is saved, hidden and refused');
      assert(ax.keep([ag.accessOf(null), ag.accessOf(off)], def).length === 0 && ax.keep([ag.accessOf({ paths: ['docs'] })], def).length === 0, 'computer use per agent: any applying limit, or a folder limit, removes it');
      ag.remove(off.id);
    }
    { // menus and pop-ups, drag, zoom, Unicode typing, screenshot after an action
      const menu = { id: 7, owner: 'Notes', layer: 101, b: { x: 450, y: 350, w: 150, h: 200 } };
      assert(cu.popupsOf([menu, nw], 'Notes', nw).length === 1 && !cu.popupsOf([{ ...menu, owner: 'Mail' }, nw], 'Notes', nw).length && !cu.popupsOf([nw, menu], 'Notes', nw).length, 'computer use: a screenshot includes only the app\'s own pop-ups above its window');
      const px = (b, g, r, a) => Buffer.from([b, g, r, a]), two = cu.compose(2, 1, [{ data: px(10, 20, 30, 255), w: 1, h: 1, x: 0, y: 0 }, { data: px(0, 0, 0, 0), w: 1, h: 1, x: 0, y: 0 }, { data: px(9, 9, 9, 255), w: 1, h: 1, x: 5, y: 0 }]);
      assert([...two].join() === '10,20,30,255,0,0,0,255', 'computer use: window images are layered, see-through pixels keep what is under them');
      const img = (w, h) => ({ getSize: () => ({ width: w, height: h }), resize: ({ width }) => img(width, Math.round(h * width / w)), crop: (r) => img(r.width, r.height), toJPEG: () => Buffer.from('j') });
      let list = [menu, nw]; const sent = []; T.setWindows(async () => list); front = 'Notes'; T.setSettle(0); T.setPost(async (s) => { sent.push(s); });
      T.setCapture(async (base, pops) => { const shown = [base, ...pops], w = pops.length ? 500 : 400, h = pops.length ? 450 : 300; return { full: img(w * 2, h * 2), area: { x: 100, y: 100, w, h }, shown }; });
      T.setApprover(async () => true); await T.requestAccess('m1', ['Notes', 'Terminal']);
      const go = (i) => cu.run(i, { convId: 'm1' });
      assert(/menus or pop-ups, 500x450/.test(await go({ action: 'screenshot' })), 'computer use: an open menu widens the screenshot');
      assert((await T.pt('m1', 450, 400)).x === 550, 'computer use: a point on a menu outside the window maps to the screen');
      list = [nw]; let gone = ''; try { await T.pt('m1', 380, 270); } catch (e) { gone = e.message; } assert(/closed or moved/.test(gone), 'computer use: a menu that closed needs a new screenshot');
      list = [menu, nw]; cu.takeShot('m1'); let r = await go({ action: 'click', x: 450, y: 400 });
      assert(/click at/.test(r) && /Screenshot of the Notes/.test(r) && cu.takeShot('m1'), 'computer use: an action returns a new screenshot');
      r = await go({ action: 'drag', x: 10, y: 10, to_x: 60, to_y: 60 }); assert(/Dragged/.test(r) && /LeftMouseDragged/.test(sent.at(-1)), 'computer use: drag');
      assert(/outside/.test(await go({ action: 'drag', x: 10, y: 10, to_x: 900, to_y: 60 })), 'computer use: a drag cannot end outside the app');
      cu.takeShot('m1'); r = await go({ action: 'zoom', x: 100, y: 50, width: 200, height: 100 });
      assert(/Zoomed on 200x100 at \(100, 50\), shown 800x400/.test(r) && cu.takeShot('m1') && T.view.get('m1').size.width === 500, 'computer use: zoom enlarges a part and keeps the coordinates');
      await go({ action: 'type', text: 'plain' }); assert(/keystroke "plain"/.test(sent.at(-1)), 'computer use: plain text is typed as before');
      await go({ action: 'type', text: 'café 😀' }); assert(/CGEventKeyboardSetUnicodeString/.test(sent.at(-1)), 'computer use: accents and emoji are sent as characters');
      const long = '👨‍👩‍👧'.repeat(9) + '\n\té', parts = cu.chunks(long);
      assert(parts.every((c) => c.key || (c.text.length <= 20 && !/^[\udc00-\udfff‍]/.test(c.text))) && parts.map((c) => c.text || (c.key === 36 ? '\n' : '\t')).join('') === long, 'computer use: long text is split between whole characters');
      front = 'Terminal'; const before = sent.length;
      assert(/clicks only/.test(await go({ action: 'right_click', x: 1, y: 1 })) && /clicks only/.test(await go({ action: 'drag', x: 1, y: 1, to_x: 2, to_y: 2 })) && sent.length === before, 'computer use: click-only apps get no context menu or drag');
      T.setCapture(null); T.setPost(null); T.setSettle(700); cu.forget('m1');
    }
    T.setWindows(null);
    T.setFront(null); T.setApprover(null);
  }
  { // default completion gates (#8 restraint, #12 verification)
    const A = require('../src/main/agents'), mk = (request, calls) => A.gateState(['bash'], { request, calls }), def = { gates: A.DEFAULT_GATES };
    const edit = { name: 'edit_file', input: { path: 'a.js' }, out: '' }, run = { name: 'bash', input: {}, out: 'ok' }, t = { name: 'write_file', input: { path: 'tests/a.test.js' }, out: '' };
    assert(/did not ask for/.test(A.gate(def, mk('fix the bug', [edit, t, run]))), 'completion gates: an unrequested test file sends the agent back');
    assert(A.gate(def, mk('fix the bug and add a test', [edit, t, run])) === '', 'completion gates: a requested test file is fine');
    assert(/not verified/.test(A.gate(def, mk('fix the bug', [edit]))), 'completion gates: edits with no check afterwards send the agent back');
    assert(A.gate(def, mk('fix the bug', [edit, run])) === '', 'completion gates: edits followed by a passing check finish');
    assert(A.gate(def, mk('fix the bug', [edit, { name: 'read_file', input: { path: 'a.js' }, out: '' }])) === '', 'completion gates: reading the edited file back counts as a check');
    assert(/not verified/.test(A.gate(def, mk('fix the bug', [edit, { name: 'read_file', input: { path: 'b.js' }, out: '' }]))), 'completion gates: reading some other file does not');
  }
  await modHost.stopAll();
  mcp.stopAll(); srv.close();
  console.log(failed ? `${failed} FAILED` : 'ALL PASSED'); app.exit(failed ? 1 : 0);
}));
