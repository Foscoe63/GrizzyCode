// Skills: folders containing SKILL.md with `name:` / `description:` frontmatter.
// `.skill` bundles are zip archives of such a folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const store = require('./store');

const dir = () => path.join(store.root(), 'skills');

function parse(file) {
  const t = fs.readFileSync(file, 'utf8');
  const m = t.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta = {}; let body = t;
  if (m) { body = m[2]; for (const l of m[1].split('\n')) { const k = l.match(/^(\w[\w-]*):\s*(.*)$/); if (k) meta[k[1]] = k[2].replace(/^["']|["']$/g, ''); } }
  return { meta, body };
}

// Skills that live in a project: <cwd>/.grizzycode/skills and the shared agentskills.io folder <cwd>/.agents/skills.
// They come from the repository, so they are text from a third party: loaded only when the model asks for them by id, and a project
// skill cannot shadow an installed one (the installed skill wins on an id clash, so a cloned repo cannot swap out your own skill).
const projectDirs = (cwd) => (cwd ? [path.join(cwd, '.grizzycode', 'skills'), path.join(cwd, '.agents', 'skills')] : []);
const SAFE_ID = /^[\w][\w.-]{0,63}$/;
// Agent Skills spec (agentskills.io): name 1-64 chars of lowercase letters, digits and hyphens, matching the folder; description 1-1024
// chars; SKILL.md best kept under 500 lines with detail in references/. Problems are warnings, never a reason to hide a skill.
function check(dirName, meta, body) {
  const w = [];
  if (meta.name && !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(meta.name)) w.push('name should be lowercase letters, digits and single hyphens');
  if (meta.name && meta.name.length > 64) w.push('name is longer than 64 characters');
  if (meta.name && meta.name !== dirName) w.push('name does not match the folder name');
  if (!meta.description) w.push('no description: the model cannot tell when to use it'); else if (meta.description.length > 1024) w.push('description is longer than 1024 characters');
  if (meta.compatibility && meta.compatibility.length > 500) w.push('compatibility is longer than 500 characters');
  if (body.split('\n').length > 500) w.push('SKILL.md is over 500 lines: move detail into references/');
  return w;
}
// Files that ship beside SKILL.md (references/, scripts/, assets/), relative paths, so the model can ask for one by name.
function filesOf(dirPath) {
  const out = [];
  const walk = (d, depth) => {
    let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) {
      if (out.length >= 60 || e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 2) walk(full, depth + 1); } else if (e.isFile() && !(depth === 0 && e.name === 'SKILL.md')) out.push(path.relative(dirPath, full));
    }
  };
  walk(dirPath, 0); return out;
}
function scan(root, extra) {
  const out = [];
  let names; try { names = fs.readdirSync(root); } catch { return out; }
  for (const d of names) {
    const f = path.join(root, d, 'SKILL.md');
    if (!SAFE_ID.test(d) || !fs.existsSync(f)) continue;
    try { const { meta, body } = parse(f); out.push({ id: d, name: meta.name || d, description: meta.description || '', path: f, license: meta.license || '', compatibility: meta.compatibility || '', allowedTools: meta['allowed-tools'] ? String(meta['allowed-tools']).split(/\s+/).filter(Boolean) : [], warnings: check(d, meta, body), ...extra }); } catch {}
  }
  return out;
}
function list(cwd) {
  fs.mkdirSync(dir(), { recursive: true });
  const out = scan(dir(), {});
  const have = new Set(out.map((k) => k.id));
  for (const root of projectDirs(cwd)) for (const k of scan(root, { project: true })) if (!have.has(k.id)) { have.add(k.id); out.push(k); }
  return out;
}

// fs.cpSync cannot read directories inside app.asar, so copy file by file.
function copyTree(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, e.name), b = path.join(to, e.name);
    if (e.isDirectory()) copyTree(a, b); else fs.copyFileSync(a, b);
  }
}

// Seed the skills shipped with the app into the user's skills folder once; a skill the user later removes is not restored.
function seedBundled() {
  const src = path.join(__dirname, '..', '..', 'skills');
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dir(), { recursive: true });
  const marker = path.join(dir(), '.seeded.json');
  let seeded = []; try { seeded = JSON.parse(fs.readFileSync(marker, 'utf8')); } catch {}
  for (const d of fs.readdirSync(src)) {
    if (seeded.includes(d) || !fs.existsSync(path.join(src, d, 'SKILL.md'))) continue;
    if (!fs.existsSync(path.join(dir(), d))) copyTree(path.join(src, d), path.join(dir(), d));
    seeded.push(d);
  }
  fs.writeFileSync(marker, JSON.stringify(seeded));
}

// The folder of an installed or project skill, or null.
function folderOf(id, cwd) {
  const base = path.basename(String(id));
  const installed = path.join(dir(), base);
  if (fs.existsSync(path.join(installed, 'SKILL.md'))) return installed;
  if (SAFE_ID.test(base)) for (const root of projectDirs(cwd)) { const f = path.join(root, base); if (fs.existsSync(path.join(f, 'SKILL.md'))) return f; }
  return null;
}
// use_skill: the skill's instructions, or (with `file`) one file from beside it. Progressive disclosure: SKILL.md says which files to open.
function read(id, cwd, file) {
  const folder = folderOf(id, cwd);
  if (!folder) return parse(path.join(dir(), path.basename(String(id)), 'SKILL.md')).body; // same error as before for an unknown id
  if (file) {
    const target = path.resolve(folder, String(file));
    if (target !== folder && !target.startsWith(folder + path.sep)) throw new Error('That file is outside the skill folder.');
    let real; try { real = fs.realpathSync(target); } catch { throw new Error(`No file "${file}" in this skill. Files: ${filesOf(folder).join(', ') || 'none'}.`); }
    const realRoot = fs.realpathSync(folder); if (!real.startsWith(realRoot + path.sep)) throw new Error('That file is outside the skill folder.'); // a symlink must not lead out
    const st = fs.statSync(real); if (!st.isFile()) throw new Error('Not a file.');
    if (st.size > 200 * 1024) throw new Error(`File is ${(st.size / 1024).toFixed(0)} KB; skill files are limited to 200 KB.`);
    return fs.readFileSync(real, 'utf8');
  }
  const { meta, body } = parse(path.join(folder, 'SKILL.md')), files = filesOf(folder);
  return body + (meta['allowed-tools'] ? `\n\n[This skill expects these tools: ${meta['allowed-tools']}. Using them still needs the usual permissions.]` : '') + (files.length ? `\n\n[Files in this skill; read one with use_skill id "${path.basename(String(id))}" and file "<path>": ${files.join(', ')}]` : '');
}

function importBundle(file) {
  fs.mkdirSync(dir(), { recursive: true });
  const st = fs.statSync(file);
  if (st.size > 30 * 1024 * 1024) throw new Error('Skill file is too large (30 MB max).');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gc-skill-'));
  try {
    if (st.isDirectory()) fs.cpSync(file, tmp, { recursive: true });
    else execFileSync('unzip', ['-q', '-o', file, '-d', tmp]);
    let root = tmp;
    if (!fs.existsSync(path.join(root, 'SKILL.md'))) {
      const sub = fs.readdirSync(tmp).find((x) => fs.existsSync(path.join(tmp, x, 'SKILL.md')));
      if (!sub) throw new Error('No SKILL.md found in bundle.');
      root = path.join(tmp, sub);
    }
    const { meta } = parse(path.join(root, 'SKILL.md'));
    const id = (meta.name || path.basename(root)).replace(/[^\w.-]/g, '-');
    fs.rmSync(path.join(dir(), id), { recursive: true, force: true });
    fs.cpSync(root, path.join(dir(), id), { recursive: true });
    return id;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

function remove(id) { fs.rmSync(path.join(dir(), path.basename(id)), { recursive: true, force: true }); }

// ---- Skill groups: a user-editable set of categories. Unassigned skills are placed by keyword; dragging a skill pins it to a group.
const gfile = () => path.join(store.root(), 'skill-groups.json');
const DEFAULT_GROUPS = [
  { id: 'testing', name: 'Testing & debugging', re: /\b(test|tdd|debug|verif|lint|qa)/i },
  { id: 'ui', name: 'UI & design', re: /\b(design|ui|ux|layout|icon|frontend|css|brand)/i },
  { id: 'swift', name: 'Swift & Apple', re: /\b(swift|swiftui|xcode|ios|macos|mac-app|appkit)/i },
  { id: 'planning', name: 'Planning & workflow', re: /\b(plan|brainstorm|workflow|flow|ship|start|build|research|improve|architecture|performance)/i },
  { id: 'git', name: 'Git & review', re: /\b(git|commit|review|pr|issue|merge|branch|repo)/i },
  { id: 'docs', name: 'Documents', re: /\b(docx|pdf|pptx|xlsx|readme|document|diagram|gif)/i },
  { id: 'other', name: 'Other', re: /./ },
];
function readGroups() { try { return JSON.parse(fs.readFileSync(gfile(), 'utf8')); } catch { return {}; } }
function groupState() {
  const st = readGroups();
  const custom = (st.custom || []).filter((g) => g && g.id && g.name);
  const groups = [...DEFAULT_GROUPS.filter((g) => g.id !== 'other').map(({ id, name }) => ({ id, name })), ...custom.map((g) => ({ ...g, custom: true })), { id: 'other', name: 'Other' }];
  const ids = new Set(groups.map((g) => g.id)), assign = st.assign || {};
  const items = list().map((k) => {
    let g = ids.has(assign[k.id]) ? assign[k.id] : null;
    if (!g) { const hay = `${k.id} ${k.name} ${k.description}`; g = DEFAULT_GROUPS.find((d) => d.id !== 'other' && d.re.test(k.id + ' ' + k.name)) ?.id || DEFAULT_GROUPS.find((d) => d.id !== 'other' && d.re.test(hay))?.id || 'other'; }
    return { ...k, group: g, pinned: !!assign[k.id] };
  });
  return { groups, skills: items, collapsed: st.collapsed || {} };
}
// patch: { assign: {skillId: groupId}, collapsed: {groupId: bool}, addGroup: name, removeGroup: id }
function updateGroups(patch = {}) {
  const st = readGroups(); st.assign = st.assign || {}; st.collapsed = st.collapsed || {}; st.custom = st.custom || [];
  if (patch.assign) for (const [k, g] of Object.entries(patch.assign)) st.assign[path.basename(k)] = String(g);
  if (patch.collapsed) Object.assign(st.collapsed, patch.collapsed);
  if (patch.addGroup) { const name = String(patch.addGroup).trim().slice(0, 40); if (name) st.custom.push({ id: 'g' + Date.now().toString(36), name }); }
  if (patch.removeGroup) { st.custom = st.custom.filter((g) => g.id !== patch.removeGroup); for (const k of Object.keys(st.assign)) if (st.assign[k] === patch.removeGroup) delete st.assign[k]; }
  fs.writeFileSync(gfile(), JSON.stringify(st, null, 2));
  return groupState();
}

module.exports = { groupState, updateGroups, seedBundled, list, read, importBundle, remove, dir };
