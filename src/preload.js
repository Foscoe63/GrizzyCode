const { contextBridge, ipcRenderer, webUtils } = require('electron');

// Claude.app exposes 54 context-bridge APIs across mainWindow/quickWindow/aboutWindow/mainView.
// GrizzyCode consolidates tool APIs under the `gc` namespace; this file expands
// that surface to cover Claude.app's missing APIs with stub implementations.

const inv = (n) => (...a) => ipcRenderer.invoke(n, ...a);
const on = (ch) => (cb) => { const f = (_e, ...a) => cb(...a); ipcRenderer.on(ch, f); return () => ipcRenderer.removeListener(ch, f); };

// Lightweight wrapper for async IPC calls that fall back to undefined gracefully.
const opt = (n) => (...a) => ipcRenderer.invoke(n, ...a).catch(() => undefined);

contextBridge.exposeInMainWorld('gc', {
  mlx: { status: inv('mlx:status'), install: inv('mlx:install'), locations: inv('mlx:locations'), search: inv('mlx:search'), download: inv('mlx:download'), onProgress: on('mlx:progress') },
  winDrag: { start: () => ipcRenderer.send('win:dragStart'), move: (dx, dy) => ipcRenderer.send('win:dragMove', dx, dy), zoom: () => ipcRenderer.send('win:zoom') },
  settings: { get: inv('settings:get'), set: inv('settings:set') },
  voice: { status: inv('voice:status'), allowMic: inv('voice:allowMic'), download: inv('voice:download'), remove: inv('voice:remove'), transcribe: inv('voice:transcribe'), onProgress: on('voice:progress') },
  savings: { stats: inv('savings:stats'), reset: inv('savings:reset'), compact: inv('savings:compact'), pin: inv('savings:pin'), unpin: inv('savings:unpin') },
  usage: inv('usage:get'), clearUsage: inv('usage:clear'),
  data: { path: inv('data:path'), open: inv('data:open') },
  storage: { usage: inv('storage:usage'), cleanWorktrees: inv('storage:cleanWorktrees') },
  app: { checkUpdate: inv('app:checkUpdate'), openUrl: inv('app:openUrl'), feedback: inv('app:feedback') },
  perm: { status: inv('perm:status'), open: inv('perm:open') },
  suggest: inv('agent:suggest'),
  editText: inv('conv:editText'),
  rewind: { preview: inv('conv:rewindPreview'), run: inv('conv:rewind') },
  side: inv('agent:side'),
  backlog: { list: inv('backlog:list'), update: inv('backlog:update') },
  tasks: { list: inv('tasks:list'), output: inv('tasks:output'), stop: inv('tasks:stop'), clear: inv('tasks:clear') },
  searchFiles: inv('files:search'),
  splitWindow: inv('window:split'),
  openUrl: inv('app:openUrl'),
  auth: { status: inv('auth:status'), openrouter: inv('auth:openrouter'), openrouterKey: inv('auth:openrouterKey'), cancel: inv('auth:cancel'), anthropicOpen: inv('auth:anthropicOpen'), anthropicPeek: inv('auth:anthropicPeek'), anthropicUse: inv('auth:anthropicUse'), signOut: inv('auth:signout'), removeProvider: inv('auth:removeProvider') },
  models: { list: inv('models:list') },
  mods: { list: inv('mods:list'), info: inv('mods:info'), setEnabled: inv('mods:setEnabled'), session: inv('mods:session'), render: inv('mods:render'), press: inv('mods:press'), debugState: inv('mods:debugState'), closePane: inv('mods:closePane'), command: inv('mods:command'), askAnswer: inv('mods:askAnswer'), pickInstall: inv('mods:pickInstall'), create: inv('mods:create'), reload: inv('mods:reload'), reveal: inv('mods:reveal'), export: inv('mods:export'), publish: inv('mods:publish'), remove: inv('mods:remove'), onDirty: on('mods:dirty'), onToast: on('mods:toast'), onLog: on('mods:log'), onAsk: on('mods:ask'), onOpenPane: on('mods:openPane'), onPrefill: on('mods:prefill'), onSendPrompt: on('mods:sendPrompt') },
  providers: { list: inv('providers:list'), save: inv('providers:save'), remove: inv('providers:remove'), models: inv('providers:models'), test: inv('providers:test') },
  memory: { list: inv('memory:list'), add: inv('memory:add'), update: inv('memory:update'), remove: inv('memory:remove'), clear: inv('memory:clear') },
  teams: { snapshot: inv('teams:snapshot'), create: inv('teams:create'), importPreview: inv('teams:importPreview'), importConfirm: inv('teams:importConfirm'), rename: inv('teams:rename'), remove: inv('teams:delete'), move: inv('teams:move'), setLead: inv('teams:setLead'), setPosition: inv('teams:setPosition'), setManaged: inv('teams:setManaged'),
    getInstructions: inv('teams:getInstructions'), setInstructions: inv('teams:setInstructions'), facts: inv('teams:facts'), memAdd: inv('teams:memAdd'), memResolve: inv('teams:memResolve'), memUpdate: inv('teams:memUpdate'), memRemove: inv('teams:memRemove'), memUndo: inv('teams:memUndo'), usage: inv('teams:usage'), pending: inv('teams:pending'), tags: inv('teams:tags') },
  agents: { list: inv('agents:list'), save: inv('agents:save'), remove: inv('agents:remove'), schema: inv('agents:schema'), notes: inv('agents:notes'), forgetNote: inv('agents:forgetNote'), clearNotes: inv('agents:clearNotes') },
  themes: { list: inv('themes:list'), accentVars: inv('themes:accentVars') },
  designSystems: { list: inv('ds:list'), save: inv('ds:save'), remove: inv('ds:remove'), import: inv('ds:import') },
  plugins: { list: inv('plugins:list'), commands: inv('plugins:commands'), pick: inv('plugins:pick'), install: inv('plugins:install'), remove: inv('plugins:remove') },
  market: { plugins: inv('market:plugins'), skills: inv('market:skills'), connectors: inv('market:connectors'), featured: inv('market:featured'), connectorFields: inv('market:connectorFields'), installPlugin: inv('market:installPlugin'), installSkill: inv('market:installSkill'), installConnector: inv('market:installConnector') },
  extensions: { catalog: inv('ext:catalog'), install: inv('ext:install'), uninstall: inv('ext:uninstall'), pickBundle: inv('ext:pickBundle'), installBundle: inv('ext:installBundle'), openFolder: inv('ext:openFolder') },
  privacy: { export: inv('privacy:export'), delete: inv('privacy:delete') },
  billing: { openrouter: inv('billing:openrouter') },
  system: { status: inv('system:status'), testNotification: inv('system:testNotification'), relaunch: inv('system:relaunch') },
  dev: { devtools: inv('dev:devtools'), openLogs: inv('dev:openLogs'), openSettingsFile: inv('dev:openSettingsFile'), openMcpConfig: inv('dev:openMcpConfig'), reloadMcp: inv('dev:reloadMcp'), openMcpLog: inv('dev:openMcpLog'), report: inv('dev:report'), clearCache: inv('dev:clearCache') },
  zoom: inv('zoom:set'), testApi: inv('api:test'),
  conv: { list: inv('conv:list'), get: inv('conv:get'), create: inv('conv:new'), update: inv('conv:update'), close: inv('conv:close'), reopen: inv('conv:reopen'), remove: inv('conv:delete'), export: inv('conv:export'), clear: inv('conv:clear') },
  agent: { send: inv('agent:send'), stop: inv('agent:stop'), approve: inv('agent:approve'), running: inv('agent:running'), onEvent: on('agent:event') },
  pickFolder: inv('dialog:folder'), confirm: inv('dialog:confirm'),
  files: { list: inv('files:list') },
  attach: { pick: inv('attach:pick'), read: inv('attach:read'), pathOf: (f) => { try { return webUtils.getPathForFile(f); } catch { return ''; } } },
  git: { status: inv('git:status'), diff: inv('git:diff'), isRepo: inv('git:isRepo'), worktreeAdd: inv('git:worktreeAdd'), worktreeList: inv('git:worktreeList') },
  ssh: { hosts: inv('ssh:hosts'), test: inv('ssh:test') },
  term: { open: inv('term:open'), input: inv('term:input'), resize: inv('term:resize'), run: inv('term:run'), kill: inv('term:kill'), onEvent: on('term:event') },
  google: { client: inv('google:client'), setClient: inv('google:setClient') },
  vault: { list: inv('vault:list'), save: inv('vault:save'), remove: inv('vault:remove') },
  mcp: { status: inv('mcp:status'), config: inv('mcp:config'), save: inv('mcp:saveConfig'), list: inv('mcp:list'), saveServer: inv('mcp:save'), remove: inv('mcp:remove'), toggle: inv('mcp:toggle'), toolToggle: inv('mcp:toolToggle'), toolPolicy: inv('mcp:toolPolicy'), signIn: inv('mcp:signIn'), signOut: inv('mcp:signOut'), cancelSignIn: inv('mcp:cancelSignIn'), restart: inv('mcp:restart'), test: inv('mcp:test'), importJson: inv('mcp:import') },
  skills: { list: inv('skills:list'), import: inv('skills:import'), remove: inv('skills:remove'), groups: inv('skills:groups'), groupsUpdate: inv('skills:groupsUpdate') },
  importCli: inv('cli:import'),
  find: inv('find'), findStop: inv('find:stop'),
  newWindow: inv('window:new'), build: inv('app:build'),
  quick: { submit: inv('quick:submit'), dismiss: inv('quick:dismiss'), skooch: inv('quick:skooch'), onReset: on('quick:reset') },
  onCommand: on('ui:command'),
  projects: { pickFiles: inv('projects:pickFiles'), list: inv('projects:list'), save: inv('projects:save'), remove: inv('projects:delete'), chats: inv('projects:chats') },
  schedules: { list: inv('schedules:list'), save: inv('schedules:save'), remove: inv('schedules:delete'), run: inv('schedules:run') },
  grizzywork: { tasks: inv('grizzywork:tasks'), start: inv('grizzywork:start'), stop: inv('grizzywork:stop'), remove: inv('grizzywork:remove'), spaces: inv('grizzywork:spaces'), saveSpace: inv('grizzywork:saveSpace'), removeSpace: inv('grizzywork:removeSpace'), cleanup: inv('grizzywork:cleanup'), reveal: inv('grizzywork:reveal'), branch: inv('grizzywork:branch'), files: inv('grizzywork:files'), preview: inv('grizzywork:preview'), openFile: inv('grizzywork:openFile'), toArtifact: inv('grizzywork:toArtifact'), memory: inv('grizzywork:memory'), memAdd: inv('grizzywork:memAdd'), memRemove: inv('grizzywork:memRemove'), plugins: inv('grizzywork:plugins'), setPlugin: inv('grizzywork:setPlugin'), setTool: inv('grizzywork:setTool'), export: inv('grizzywork:export'), deleteAll: inv('grizzywork:deleteAll'), setEgress: inv('grizzywork:setEgress'), setPolicy: inv('grizzywork:setPolicy') },
  dispatch: { list: inv('dispatch:list'), start: inv('dispatch:start'), stop: inv('dispatch:stop'), remove: inv('dispatch:delete') },
  onFeatures: on('features:update'),

  // --- Claude.app parity APIs (stubs that gracefully degrade) ---

  // Notifications (macOS-style via SwiftAddon group)
  notifications: {
    schedule: inv('notifications:schedule'),
    cancel: inv('notifications:cancel'),
    requestPermission: inv('notifications:permission'),
  },

  // Quick Access / dock integration
  quickAccess: {
    setBadge: inv('quickAccess:badge'),
    clearBadge: inv('quickAccess:clearBadge'),
    setRecentTasks: inv('quickAccess:recentTasks'),
  },




  // Memory pressure monitoring
  memoryPressure: {
    level: inv('memoryPressure:level'),
    onPressure: on('memoryPressure:event'),
  },


  // System tray usage / menu integration
  trayUsage: {
    getUsage: inv('trayUsage:getUsage'),
    setStatus: inv('trayUsage:setStatus'),
  },

  // Permissions: per-tool approval state (parity with Claude.app permissionFixer)
  permissions: {
    list: inv('permissions:list'),
    get: inv('permissions:get'),
    request: inv('permissions:request'),
    onUpdate: on('permissions:update'),
  },

  // File viewer / artifact inspector (Claude.app file_viewer window)
  artifacts: {
    list: inv('artifacts:list'),
    open: inv('artifacts:open'),
    export: inv('artifacts:export'),
    preview: inv('artifacts:preview'),
    saved: inv('artifacts:saved'),
    get: inv('artifacts:get'),
    create: inv('artifacts:create'),
    openSaved: inv('artifacts:open-saved'),
    rename: inv('artifacts:rename'),
    remove: inv('artifacts:remove'),
    versions: inv('artifacts:versions'),
    restore: inv('artifacts:restore'),
    templates: inv('artifacts:templates'),
    saveHtml: inv('artifacts:save-html'),
    openInBrowser: inv('artifacts:open-browser'),
    onUpdate: on('artifacts:update'),
  },

  // Buddy window integration (Claude.app buddy_window)
  buddy: {
    isVisible: inv('buddy:visible'),
    toggle: inv('buddy:toggle'),
    onMessage: on('buddy:message'),
  },



  // Telemetry event streaming
  events: {
    log: inv('events:log'),
    onEvent: on('events:stream'),
  },

  // Session / conversation search (Claude.app workspace search)
  search: {
    conversations: inv('search:conversations'),
    messages: inv('search:messages'),
    files: inv('search:files'),
  },


  // Theme / dark mode (macOS appearance)
  appearance: {
    getTheme: inv('appearance:theme'),
    setTheme: inv('appearance:setTheme'),
    getColorScheme: inv('appearance:colorScheme'),
    onChange: on('appearance:change'),
  },
});
