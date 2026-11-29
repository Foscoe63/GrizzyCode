'use strict';
// Shell-command risk reader. A reading aid for the person approving a command, not a policy gate: nothing is allowed or refused from it.
// Pure and synchronous. Escalate-biased: a command it cannot fully read (command substitution, eval, a pipe into a shell) reports
// `uncheckable` as its own signal, so an approval never calls an unreadable command clean.

const ADMIN = new Set(['sudo', 'su', 'doas', 'pkexec']);
const DELETING = new Set(['rm', 'rmdir', 'unlink', 'shred', 'srm', 'truncate']);
const SETUP = new Set(['cd', 'export', 'set', 'source', '.', 'mkdir', 'echo', 'true', 'pushd', 'popd', 'ls', 'pwd']);
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'nohup', 'time', 'nice', 'timeout', 'xargs', 'exec', 'command', 'stdbuf']);
const KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', '}', 'done', 'fi', 'esac']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh', 'fish']);
// Programs that change the machine's own configuration, not just files in a project.
const MAC_CHANGERS = new Set(['defaults', 'launchctl', 'systemsetup', 'scutil', 'networksetup', 'csrutil', 'spctl', 'pmset', 'dscl', 'diskutil', 'chflags', 'kextload', 'tmutil', 'killall', 'pkill', 'kill', 'shutdown', 'reboot', 'osascript', 'crontab', 'chown', 'chmod', 'mount', 'umount']);

const isPython = (p) => p === 'python' || p === 'python2' || p.startsWith('python3');
const isAssignment = (w) => /^[A-Za-z0-9_]+=/.test(w);
const basename = (p) => (p.split('/').filter(Boolean).pop() || p).toLowerCase();
const sub = (c) => (c.args.find((a) => !a.startsWith('-')) || '').toLowerCase() || null;

// Split into simple commands on ; && || | & newlines and parentheses, honouring quotes and backslashes.
function parse(command) {
  const commands = []; let words = []; let word = ''; let hasWord = false; let opaque = false; let nextPipe = false; let quote = null;
  const s = String(command) + '\n';
  const endWord = () => { if (hasWord) words.push(word); word = ''; hasWord = false; };
  const endCmd = (pipe) => {
    endWord();
    const c = simple(words, nextPipe); if (c) commands.push(c);
    words = []; nextPipe = pipe;
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i], n = s[i + 1];
    if (quote) {
      if (c === quote) quote = null;
      else if (quote === '"' && c === '\\' && n !== undefined) { word += n; i++; }
      else { if (quote === '"' && (c === '`' || (c === '$' && n === '('))) opaque = true; word += c; }
      continue;
    }
    if (c === "'" || c === '"') { quote = c; hasWord = true; }
    else if (c === '\\') { if (n !== undefined && n !== '\n') { word += n; hasWord = true; } i++; }
    else if (c === '`') { opaque = true; endCmd(false); }
    else if (c === '$' && n === '(') { opaque = true; endCmd(false); i++; }
    else if (c === ' ' || c === '\t') endWord();
    else if (c === '\n' || c === ';' || c === '(' || c === ')') endCmd(false);
    else if (c === '&') { if (n === '&') { i++; endCmd(false); } else if (n !== '>') endCmd(false); }
    else if (c === '|') { if (n === '|') { i++; endCmd(false); } else endCmd(true); }
    else if (c === '>' || c === '<') {
      if (n === '(') { opaque = true; endCmd(false); i++; continue; } // process substitution hides a command
      if (hasWord && /^\d+$/.test(word)) { word = ''; hasWord = false; } // `2>`
      endWord();
      if (n === '>' || n === '&') i++;
      i++; while (s[i] === ' ') i++;
      while (i < s.length && !' \t\n;|&()'.includes(s[i])) i++;
      i--; // the loop's i++ lands on the delimiter
    } else { word += c; hasWord = true; }
  }
  if (quote) opaque = true;
  return { commands, opaque };
}
function simple(words, isPipeTarget) {
  let w = words.slice();
  while (w.length && (KEYWORDS.has(w[0]) || isAssignment(w[0]) || w[0] === 'for' || w[0] === 'case')) { if (w[0] === 'for' || w[0] === 'case') return null; w.shift(); }
  if (!w.length) return null;
  return { program: basename(w[0]), args: w.slice(1), pipe: isPipeTarget };
}
// The command plus, for wrappers (sudo, env, xargs…), the command they run.
function unwrap(c) {
  if (!WRAPPERS.has(c.program)) return [c];
  let r = c.args.slice();
  while (r.length && (r[0].startsWith('-') || isAssignment(r[0]) || (r[0] !== '' && !isNaN(Number(r[0]))))) r.shift();
  if (!r.length) return [c];
  return [c, ...unwrap({ program: basename(r[0]), args: r.slice(1), pipe: c.pipe })];
}
const flat = (cmd) => parse(cmd).commands.flatMap(unwrap);

function deletes(c) {
  if (DELETING.has(c.program)) return true;
  if (c.program === 'find') {
    if (c.args.includes('-delete')) return true;
    return c.args.some((a, i) => (a === '-exec' || a === '-execdir') && c.args[i + 1] && DELETING.has(basename(c.args[i + 1])));
  }
  if (c.program === 'git') return ['clean', 'rm'].includes(sub(c));
  return false;
}
function downloadSources(commands) {
  const out = new Set();
  for (const c of commands) {
    const s = sub(c);
    switch (c.program) {
      case 'pip': case 'pip3': case 'pipx': if (s === 'install' || s === 'download') out.add('pypi'); break;
      case 'uv': if ((s === 'pip' && c.args.includes('install')) || ['add', 'sync', 'tool'].includes(s)) out.add('pypi'); break;
      case 'uvx': out.add('pypi'); break;
      case 'npm': case 'pnpm': case 'yarn': case 'bun': if (['install', 'i', 'add', 'ci'].includes(s) || (c.program === 'yarn' && !s)) out.add('npm'); break;
      case 'npx': case 'bunx': case 'pnpx': out.add('npm'); break;
      case 'apk': case 'apt': case 'apt-get': case 'brew': case 'dnf': case 'yum': if (s === 'add' || s === 'install') out.add('system'); break;
      case 'gem': case 'cargo': case 'go': if (['install', 'add', 'get'].includes(s)) out.add('registry'); break;
      case 'git': if (['clone', 'pull', 'fetch'].includes(s)) out.add('git'); break;
      case 'curl': case 'wget': out.add('web'); break;
      default:
        if (isPython(c.program) && c.args[0] === '-m' && c.args[1] === 'pip' && c.args.includes('install')) out.add('pypi');
    }
  }
  return out;
}
const changesMac = (c) => MAC_CHANGERS.has(c.program) || (c.program === 'brew' && ['services', 'tap', 'link', 'unlink', 'cask'].includes(sub(c)));
const opaqueCode = (c) => c.program === 'eval' || (c.pipe && (SHELLS.has(c.program) || isPython(c.program)));
const backgrounded = (command) => { // a trailing `&` (not `&&`, not `&>`) after any command
  const p = parse(command); let q = null; const s = String(command);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === q) q = null; else if (c === '\\' && q === '"') i++; continue; }
    if (c === "'" || c === '"') q = c; else if (c === '\\') i++;
    else if (c === '&' && s[i + 1] !== '&' && s[i - 1] !== '&' && s[i + 1] !== '>' && s[i - 1] !== '>' && s[i - 1] !== '|' ) return p.commands.length > 0;
  }
  return false;
};

const TITLES = { deletesFiles: 'Deletes files', usesAdminRights: 'Uses admin rights', downloads: 'Downloads code from the internet', changesMac: 'Changes this Mac', runsInBackground: 'Keeps running in the background', uncheckable: "Couldn't fully check this command" };
const DOWNLOAD_DETAIL = { pypi: 'Installs packages from PyPI.', npm: 'Installs packages from the npm registry.', system: 'Installs system packages.', registry: 'Installs packages from a public registry.', git: 'Copies code from a git repository.', web: 'Fetches files from the internet. Check the address is one you trust.' };
const DETAILS = {
  deletesFiles: "Removes files or folders. Deleted files don't go to the Trash.",
  usesAdminRights: 'Asks to run part of the command as an administrator (root).',
  changesMac: "Changes the Mac's settings, services, permissions, or running processes.",
  runsInBackground: 'Starts a process that keeps running after this step until it is stopped.',
  uncheckable: "Part of it is built while it runs, so the app can't see everything it will do. Read the full command before you approve.",
};

// What a command is, for the card's title. Installs win over running, since they are what the person most needs to recognise.
function action(command) {
  const cmds = flat(command), src = downloadSources(cmds);
  if (src.has('pypi')) return 'install-python-packages';
  if (src.has('npm')) return 'install-node-packages';
  if (src.has('system')) return 'install-system-packages';
  const main = cmds.find((c) => !SETUP.has(c.program));
  if (!main) return 'shell-command';
  if (isPython(main.program)) {
    if (main.args[0] === '-c') return 'run-python-code';
    if (main.args[0] === '-m' || (main.args[0] && !main.args[0].startsWith('-'))) return 'run-python-script';
  }
  if (main.program === 'node' && main.args[0] && !main.args[0].startsWith('-')) return 'run-node-script';
  return 'shell-command';
}
const ACTION_LABELS = { 'install-python-packages': 'Install Python packages', 'install-node-packages': 'Install Node packages', 'install-system-packages': 'Install system packages', 'run-python-script': 'Run a Python script', 'run-python-code': 'Run Python code', 'run-node-script': 'Run a Node script', 'shell-command': 'Run a shell command' };

// scan(command, { background }) -> { action, label, findings: [{signal,title,detail}], cleanSummary }
function scan(command, { background = false } = {}) {
  const parsed = parse(command), cmds = parsed.commands.flatMap(unwrap), findings = [];
  const add = (signal, detail) => findings.push({ signal, title: TITLES[signal], detail: detail || DETAILS[signal] });
  if (cmds.some(deletes)) add('deletesFiles');
  if (cmds.some((c) => ADMIN.has(c.program))) add('usesAdminRights');
  const src = downloadSources(cmds);
  if (src.size) add('downloads', [...src].slice(0, 2).map((s) => DOWNLOAD_DETAIL[s]).join(' '));
  if (cmds.some(changesMac)) add('changesMac');
  if (background || backgrounded(command)) add('runsInBackground');
  const uncheckable = parsed.opaque || cmds.some(opaqueCode);
  if (uncheckable) add('uncheckable');
  const has = (s) => findings.some((f) => f.signal === s);
  const clean = ['deletesFiles', 'usesAdminRights', 'downloads'].filter((s) => !has(s)).map((s) => ({ deletesFiles: 'file deletion', usesAdminRights: 'admin rights', downloads: 'downloads' })[s]);
  const cleanSummary = uncheckable || !clean.length ? null : 'No ' + (clean.length > 1 ? clean.slice(0, -1).join(', ') + ' or ' + clean.at(-1) : clean[0]);
  const a = action(command);
  return { action: a, label: ACTION_LABELS[a], findings, cleanSummary };
}

module.exports = { scan, action, parse, SIGNALS: Object.keys(TITLES) };
