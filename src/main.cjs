const { Notification, app, BrowserWindow, WebContentsView, ipcMain, session, dialog, clipboard, shell, Menu, nativeImage, screen, systemPreferences } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { scriptFor } = require('./adapter.cjs');
const { isWhatsApp, browserLink, profilePhotoLink } = require('./policy.cjs');
const { WhatsAppRuntime, wppAction } = require('./wpp-runtime.cjs');
const { AgentService } = require('./agent-service.cjs');
const { parseTool } = require('./protocol.cjs');
const { startBridge } = require('./bridge.cjs');
const { profileDirectory, profilePathWarning, browserUserAgent } = require('./platform.cjs');
const { accountIds, accountLimit, accountId, accountSlot, readAccounts, visibleAccounts } = require('./accounts.cjs');
const smoke = process.argv.includes('--smoke-test');
const background = process.argv.includes('--background');
const appIcon = path.join(__dirname, '../assets/duet-orbit.png');
const runtime = new WhatsAppRuntime();
let service;
const profile = profileDirectory({ packaged: app.isPackaged, executable: app.getPath('exe'), sourceRoot: path.resolve(__dirname, '..'), appData: app.getPath('appData') });
// Tests get their own profile and single-instance lock, even while the real app is open.
const dataDir = smoke ? (process.env.DUET_SMOKE_DATA || path.join(profile, 'smoke')) : profile;
fs.mkdirSync(dataDir, { recursive: true });
app.setPath('userData', dataDir);
const pathWarning = smoke ? null : profilePathWarning(dataDir);
if (pathWarning) console.warn(pathWarning.message);
if (process.platform === 'win32') app.setAppUserModelId('local.whatsapp.duet');
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
const configPath = path.join(dataDir, 'settings.json');
const saved = readAccounts(dataDir);
const { accounts } = saved;
let { mode, selected, railCollapsed, nextAccountOrdinal } = saved;
let win, bridge = null, bridgeEnabled = false, panel = false, queue = Promise.resolve(), bridgeQueue = Promise.resolve();
let accountPage = 'https://web.whatsapp.com/';
const discovery = path.join(dataDir, 'agent-connection.json');
const account = id => { const a = accounts.find(a => a.id === id); if (!a) throw new Error('Account is not configured in Duet.'); return a; };
const evaluate = (a, action, args) => a.view.webContents.executeJavaScriptInIsolatedWorld(999, [{ code: scriptFor(action, args) }]);
const serial = fn => { const result = queue.then(fn); queue = result.catch(() => {}); return result; };
function state() {
  return { accounts: accounts.map(({ id, label, status, agentEnabled, currentChat, integrationError, profilePhoto }) => ({ id, label, status, agentEnabled, access: 'full', currentChat, integrationError, profilePhoto })), accountLimit, selected, mode, railCollapsed, panel, bridgeEnabled, drafts: service?.drafts || [], activity: service?.activity() || { watches: [], actions: [] }, dataDir, version: app.getVersion() };
}
function saveSettings() {
  const temporary = configPath + '.tmp';
  const records = accounts.map(({ id, label, agentEnabled }) => ({ id, label, agentEnabled }));
  // Preserve slot positions if an older build reads these settings after a rollback.
  const legacy = accountIds.map(id => records.find(a => a.id === id));
  while (legacy.length && !legacy.at(-1)) legacy.pop();
  const labels = legacy.map(a => a?.label ?? null);
  const agentEnabled = legacy.map(a => a?.agentEnabled === true);
  fs.writeFileSync(temporary, JSON.stringify({ accounts: records, nextAccountOrdinal, labels, agentEnabled, mode, selected, railCollapsed }, null, 2));
  fs.renameSync(temporary, configPath);
}
// A Windows notification for watch results; clicking it opens the activity drawer on that account.
function notifyUser({ title, body, account: accountId } = {}) {
  try {
    if (!Notification.isSupported()) return;
    const note = new Notification({ title: String(title || 'Duet').slice(0, 120), body: String(body || '').slice(0, 300), icon: appIcon, silent: false });
    note.on('click', () => {
      if (!win || win.isDestroyed() || !accounts.length) return;
      if (accounts.some(a => a.id === accountId)) selected = accountId;
      panel = true; win.setSkipTaskbar(false); if (win.isMinimized()) win.restore(); win.show(); win.focus(); layout(); broadcast();
    });
    note.show();
  } catch {}
}
function broadcast() { if (win && !win.isDestroyed()) win.webContents.send('duet:state', state()); }
function audit(event, details) { fs.appendFileSync(path.join(dataDir, 'agent-audit.jsonl'), JSON.stringify({ at: new Date().toISOString(), event, ...details }) + '\n'); }
function layout() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getContentSize(), left = railCollapsed ? 64 : 216, right = panel ? 360 : 0, available = Math.max(100, w - left - right);
  const visible = visibleAccounts(accounts, selected, mode);
  const width = visible.length === 2 ? Math.floor((available - 1) / 2) : available;
  for (const a of accounts) {
    if (!a.view) continue;
    const index = visible.indexOf(a);
    a.view.setVisible(index >= 0);
    a.view.setBounds({ x: left + Math.max(index, 0) * (width + 1), y: 0, width, height: h });
  }
}
async function configureBridge(enabled) {
  bridgeEnabled = enabled;
  if (enabled && !bridge) bridge = await startBridge(discovery, async (tool, args, gone) => {
    if (['list_accounts', 'wait_events', 'wait_watch'].includes(tool)) return dispatch(tool, args, gone);
    const parsed = parseTool(tool, args);
    if (service?.needsReadReady(tool, parsed)) {
      assertAgentAccess();
      const a = account(parsed.account);
      assertAgentAccess(a);
      await service.waitForReadReady(a, gone);
    }
    return serial(() => {
      if (gone?.()) throw new Error('The caller went away before this request ran; it was not run.');
      return dispatch(tool, args, gone);
    });
  });
  else if (!enabled && bridge) { const old = bridge; bridge = null;  await old.close(); }
  broadcast();
}
async function setAccountAgent(id, enabled) {
  const a = account(id);
  a.agentEnabled = enabled;
  saveSettings();
  if (!enabled) { service?.eventCursor.delete(a.id); a.view?.webContents.executeJavaScript("if(globalThis.__duetEvents){globalThis.__duetEvents.enabled=false;globalThis.__duetEvents.items=[];}").catch(() => {}); }
  broadcast();
  bridgeQueue = bridgeQueue.catch(() => {}).then(async () => {
    try { await configureBridge(accounts.some(a => a.agentEnabled)); }
    catch (error) { a.agentEnabled = false; bridgeEnabled = Boolean(bridge); broadcast(); throw error; }
  });
  return bridgeQueue;
}
function mcpConfig() {
  return { mcpServers: { 'whatsapp-duet': {
    command: process.execPath,
    args: [path.join(__dirname, 'mcp.mjs')],
    env: { DUET_DISCOVERY: discovery, ELECTRON_RUN_AS_NODE: '1', ...(app.isPackaged ? { DUET_APP: app.getPath('exe') } : {}) }
  } } };
}
function assertAgentAccess(a) {
  if (!bridgeEnabled) throw new Error('Agent access is disabled in the app.');
  if (a && !a.agentEnabled) throw new Error('Agent access is disabled for this account. Enable its MCP switch in the sidebar.');
}
async function dispatch(tool, args, gone) {
  args = parseTool(tool, args);
  if (tool === 'list_accounts') return state().accounts.map(({ currentChat, profilePhoto, ...metadata }) => metadata);
  assertAgentAccess();
  const a = account(args.account);
  assertAgentAccess(a);
  if (tool === 'read_current_chat') return evaluate(a, 'snapshot', { maxChars: Math.min(50000, Math.max(1000, Number(args.maxChars) || 20000)) });
  if (tool === 'screenshot') return { mimeType: 'image/png', data: (await a.view.webContents.capturePage(undefined, { stayHidden: true, stayAwake: true })).toPNG().toString('base64') };
  return service.dispatch(tool, args, gone);
}
async function localAction(name, args = {}) {
  if (name === 'select') { account(args.account); selected = args.account; saveSettings(); layout(); }
  else if (name === 'addAccount') await addAccount();
  else if (name === 'removeAccount') await confirmAccountRemoval(args.account);
  else if (name === 'mode') { if (!['split', 'single'].includes(args.mode)) throw new Error('Invalid layout'); mode = accounts.length > 1 ? args.mode : 'single'; saveSettings(); layout(); }
  else if (name === 'panel') { panel = accounts.length > 0 && Boolean(args.open); layout(); }
  else if (name === 'sidebar') { railCollapsed = Boolean(args.collapsed); saveSettings(); layout(); }
  else if (name === 'agentAccess') await setAccountAgent(args.account, Boolean(args.enabled));
  else if (name === 'rename') {
    const a = account(args.account), label = String(args.label || '').trim().slice(0, 28); if (!label) throw new Error('Enter a name.');
    a.label = label; saveSettings();
  }
  else if (name === 'reload') { const a = account(args.account); a.status = 'Loading'; a.view.webContents.reload(); }
  else if (name === 'sendDraft') {
    const draft = service.drafts.find(d => d.id === args.id);
    if (!draft || draft.status !== 'prepared') throw new Error('This reply is no longer available to send.');
    const a = account(draft.account);
    const result = await dialog.showMessageBox(win, { type: 'question', title: 'Send prepared reply', message: `Send this reply to “${draft.chat}”?`, detail: `Account: ${a.label}\nChat ID: ${draft.chatId}\n\n${draft.text}`, buttons: ['Cancel', 'Send reply'], defaultId: 0, cancelId: 0, noLink: true });
    if (result.response === 1) await serial(() => service.sendDraft(a, draft.id, true));
  }
  else if (name === 'copyConfig') clipboard.writeText(JSON.stringify(mcpConfig(), null, 2));
  else if (name === 'copyDraft') { const d = service.drafts.find(d => d.id === args.id); if (!d) throw new Error('Draft not found'); clipboard.writeText(d.text); }
  else if (name === 'openDraftChat') {
    const d = service.drafts.find(d => d.id === args.id);
    if (!d?.chatId) throw new Error('This reply has no chat to open.');
    const a = account(d.account);
    if (selected !== a.id) { selected = a.id; saveSettings(); layout(); }
    await runtime.call(a.view.webContents, 'open_chat', { chatId: d.chatId });
  }
  else if (name === 'openWatchChat') {
    const w = service.store.data.watches.find(w => w.id === args.id);
    if (!w) throw new Error('This watch no longer exists.');
    const a = account(w.account);
    if (selected !== a.id) { selected = a.id; saveSettings(); layout(); }
    await runtime.call(a.view.webContents, 'open_chat', { chatId: w.chatId });
  }
  else if (name === 'openChat') {
    const a = account(args.account);
    if (!/^[\w.:-]+@(c\.us|s\.whatsapp\.net|g\.us|lid|newsletter)$/.test(String(args.chatId || ''))) throw new Error('Not a chat ID.');
    if (selected !== a.id) { selected = a.id; saveSettings(); layout(); }
    await runtime.call(a.view.webContents, 'open_chat', { chatId: args.chatId });
  }
  else if (name === 'openWatchOwner') {
    const w = service.store.data.watches.find(w => w.id === args.id);
    const link = w && service.watchView(w).ownerLink;
    if (!link || !/^codex:\/\/threads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(link)) throw new Error('There is no link to that session.');
    await shell.openExternal(link);
  }
  else if (name === 'stopWatch') service.stopWatch(args.id);
  else if (name === 'hideActivity') service.hideActivity(args.kind, args.id);
  else if (name === 'dismissDraft') { service.store.data.drafts = service.drafts.filter(d => d.id !== args.id); service.saveDrafts(); }
  else throw new Error('Unknown action');
  broadcast(); return state();
}
function openBrowser(url) {
  shell.openExternal(url).catch(() => dialog.showErrorBox('Could not open link', 'Check your default web browser in system settings.'));
}

function secureView(a) {
  const ses = session.fromPartition(`persist:${smoke ? 'smoke-' : ''}duet-${a.id}`);
  // Keep the normal Chromium identity consistent for navigation, subresources and navigator.userAgent.
  const userAgent = browserUserAgent(process.versions.chrome);
  ses.setUserAgent(userAgent);
  ses.setPermissionRequestHandler(async (wc, permission, callback, details) => {
    if (!isWhatsApp(details.requestingUrl || wc.getURL())) return callback(false);
    if (permission === 'notifications') return callback(true);
    if (permission !== 'media') return callback(false);
    try {
      const result = await dialog.showMessageBox(win, { type: 'question', message: `Allow camera/microphone for ${a.label}?`, detail: (details.mediaTypes || []).join(', '), buttons: ['Deny', 'Allow'], defaultId: 0, cancelId: 0 });
      if (result.response !== 1) return callback(false);
      if (process.platform === 'darwin') {
        const requested = details.mediaTypes?.length ? details.mediaTypes : ['audio', 'video'];
        for (const type of requested) {
          const medium = type === 'audio' ? 'microphone' : type === 'video' ? 'camera' : null;
          if (!medium || !await systemPreferences.askForMediaAccess(medium)) return callback(false);
        }
      }
      callback(true);
    } catch { callback(false); }
  });
  ses.on('will-download', (_event, item) => { item.setSaveDialogOptions({ title: `Save attachment — ${a.label}` }); });
  const view = new WebContentsView({ webPreferences: { session: ses, nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: false } });
  a.view = view;
  // Keep the account's page active without foregrounding the app or exposing a debugging port.
  // WhatsApp defers synchronization in background/hidden pages even with timer throttling off.
  try { view.webContents.debugger.attach('1.3'); view.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {}); } catch {}
  view.setBackgroundColor('#111b21');
  view.webContents.setUserAgent(userAgent);
  view.webContents.setWindowOpenHandler(({ url, postBody }) => {
    const link = browserLink(url);
    if (link && !postBody) openBrowser(link);
    return { action: 'deny' };
  });
  view.webContents.on('will-navigate', (event, url) => {
    if (isWhatsApp(url)) return;
    event.preventDefault();
    const link = browserLink(url);
    if (link) openBrowser(link);
  });
  view.webContents.on('will-redirect', (event, url) => { if (!isWhatsApp(url)) event.preventDefault(); });
  view.webContents.on('context-menu', (_event, params) => {
    const template = [{ role: 'copy' }, { role: 'paste' }];
    const link = browserLink(params.linkURL);
    if (link) template.push({ label: 'Open link in browser', click: () => openBrowser(link) });
    Menu.buildFromTemplate(template).popup({ window: win });
  });
  view.webContents.on('did-finish-load', () => { a.status = smoke ? 'Test fixture' : 'Ready to link'; broadcast(); });
  view.webContents.on('did-fail-load', (_e, code, desc, _url, main) => { if (main && code !== -3) { a.status = `Load failed (${code})`; broadcast(); } });
  view.webContents.on('render-process-gone', () => { a.status = 'Reload needed'; broadcast(); });
  win.contentView.addChildView(view);
  return view;
}
function loadAccount(a) { return a.view.webContents.loadURL(accountPage).catch(() => {}); }

async function downloadProfilePhoto(contents) {
  const url = profilePhotoLink(await runtime.call(contents, 'own_profile_photo'));
  if (!url) return null;
  const options = { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(10000) };
  const response = await contents.session.fetch(url, options);
  if (!response.ok || !/^image\/(jpeg|png)\b/i.test(response.headers.get('content-type') || '') || !response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 512 * 1024) return null;
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const image = nativeImage.createFromBuffer(Buffer.concat(chunks, size));
  return image.isEmpty() ? null : image.resize({ width: 80, height: 80 }).toDataURL();
}

async function refreshProfilePhoto(a) {
  if (a.status !== 'Linked' || Date.now() < (a.profilePhotoCheckAt || 0)) return;
  const nextCheck = Date.now() + 10 * 60 * 1000;
  a.profilePhotoCheckAt = nextCheck;
  try {
    const photo = await downloadProfilePhoto(a.view.webContents);
    if (a.profilePhotoCheckAt !== nextCheck || a.status !== 'Linked' || !accounts.includes(a)) return;
    if (a.profilePhoto !== photo) { a.profilePhoto = photo; broadcast(); }
  } catch {
    if (a.profilePhotoCheckAt === nextCheck) a.profilePhotoCheckAt = Date.now() + 30000;
  }
}

async function addAccount() {
  if (accounts.length >= accountLimit) throw new Error(`Duet supports up to ${accountLimit} accounts.`);
  const id = accountId(nextAccountOrdinal);
  const a = accountSlot(id);
  const previous = { selected, mode, nextAccountOrdinal };
  secureView(a);
  accounts.push(a);
  nextAccountOrdinal += 1;
  selected = id;
  mode = 'single';
  try {
    saveSettings();
  } catch (error) {
    accounts.pop();
    ({ selected, mode, nextAccountOrdinal } = previous);
    win.contentView.removeChildView(a.view);
    a.view.webContents.close();
    throw error;
  }
  layout();
  broadcast();
  await loadAccount(a);
}

async function confirmAccountRemoval(id) {
  const a = account(id);
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning', title: 'Delete account', message: `Delete “${a.label}” from Duet?`,
    detail: 'This clears the saved sign-in on this computer. Your WhatsApp account and messages stay in WhatsApp.',
    buttons: ['Cancel', 'Delete account'], cancelId: 0, defaultId: 0, noLink: true
  });
  if (response !== 1) return;

  let accountSession;
  await serial(() => {
    const index = accounts.indexOf(a);
    if (index < 0) return;
    const previous = { selected, mode, panel };
    const wasEnabled = a.agentEnabled;
    a.agentEnabled = false;
    accounts.splice(index, 1);
    if (selected === id) selected = accounts[Math.min(index, accounts.length - 1)]?.id ?? null;
    if (accounts.length < 2) mode = 'single';
    if (!accounts.length) panel = false;
    try {
      saveSettings();
    } catch (error) {
      accounts.splice(index, 0, a);
      a.agentEnabled = wasEnabled;
      ({ selected, mode, panel } = previous);
      throw error;
    }

    accountSession = a.view.webContents.session;
    if (win && !win.isDestroyed()) win.contentView.removeChildView(a.view);
    a.view.webContents.close();
    service.eventCursor.delete(id);
    layout();
    broadcast();
  });
  if (!accountSession) return;
  bridgeQueue = bridgeQueue.catch(() => {}).then(() => configureBridge(accounts.some(a => a.agentEnabled)));
  const results = await Promise.allSettled([bridgeQueue, accountSession.clearStorageData(), accountSession.clearCache()]);
  for (const watch of service.store.data.watches.filter(w => w.account === id)) service.stopWatch(watch.id);
  if (results.slice(1).some(result => result.status === 'rejected')) throw new Error('Account removed, but Duet could not clear all of its saved sign-in data.');
  if (results[0].status === 'rejected') throw results[0].reason;
}

async function createWindow() {
  const workArea = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({ title: 'Duet · WhatsApp workspace', icon: appIcon, width: Math.min(1580, workArea.width), height: Math.min(980, workArea.height), minWidth: 1120, minHeight: 680, backgroundColor: '#101718', autoHideMenuBar: true, show: !smoke && !background, skipTaskbar: background, webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } });
  // macOS relies on the Edit menu for native Command-C/V/A shortcuts.
  Menu.setApplicationMenu(process.platform === 'darwin' ? Menu.buildFromTemplate([
    { role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }
  ]) : null);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  ipcMain.handle('duet:state', event => { if (event.sender !== win.webContents) throw new Error('Forbidden'); return state(); });
  ipcMain.handle('duet:action', (event, name, args) => { if (event.sender !== win.webContents) throw new Error('Forbidden'); return localAction(name, args); });
  await win.loadFile(path.join(__dirname, 'shell.html'));
  accounts.forEach(secureView);
  service = new AgentService({ directory: dataDir, accounts, runtime, dom: evaluate, assertAccess: assertAgentAccess, changed: broadcast, notify: notifyUser, pathWarning });
  layout(); broadcast();
  if (pathWarning) {
    void dialog.showMessageBox(win, { type: 'warning', title: 'Duet folder path is too long', message: 'WhatsApp may not be able to save its data in this folder.', detail: pathWarning.message });
  }
  win.on('resize', layout);
  win.on('closed', () => { accounts.forEach(a => { if (!a.view.webContents.isDestroyed()) a.view.webContents.close(); }); win = null; app.quit(); });
  if (smoke) return runSmoke();
  if (accounts.some(a => a.agentEnabled)) await configureBridge(true);
  accounts.forEach(loadAccount);
  const timer = setInterval(async () => {
    for (const a of accounts) {
      try {
        const result = await evaluate(a, 'snapshot', { maxChars: 1000 });
        a.currentChat = result.currentChat;
        a.status = ({ linked: 'Linked', 'link-required': 'Scan QR to link', 'unsupported-browser': 'Browser compatibility error', 'storage-error': 'WhatsApp storage error', loading: 'Loading WhatsApp' })[result.status] || 'Loading WhatsApp';
        if (result.status === 'link-required') { a.profilePhoto = null; a.profilePhotoCheckAt = 0; }
        void refreshProfilePhoto(a);
        if (result.status === 'unsupported-browser' && !a.retriedCompatibility) { a.retriedCompatibility = true; a.view.webContents.reloadIgnoringCache(); }
      } catch {}
    }
    broadcast();
  }, 5000);
  timer.unref();
  const agentTimer = setInterval(() => service.poll().catch(() => {}), 2000);
  agentTimer.unref();
}
async function runSmoke() {
  let fixtureServer;
  try {
    const fixture = fs.readFileSync(path.join(__dirname, '../test/fixture.html'), 'utf8');
    fixtureServer = require('node:http').createServer((_req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(fixture); });
    await new Promise(resolve => fixtureServer.listen(0, '127.0.0.1', resolve));
    accountPage = `http://127.0.0.1:${fixtureServer.address().port}/`;
    await Promise.all(accounts.map(loadAccount));
    runtime.call = (wc, action, args = {}) => wc.executeJavaScript(`(${wppAction.toString()})(${JSON.stringify(action)},${JSON.stringify(args)})`);
    runtime.readiness = undefined;
    const assert = require('node:assert/strict'), a = accounts[0];
    assert.deepEqual(state().accounts.map(a => a.id), ['a']);
    assert.equal(nativeImage.createFromPath(appIcon).isEmpty(), false);
    assert.equal(await win.webContents.executeJavaScript(`(async () => {
      const logo = document.querySelector('.brand img');
      await logo.decode();
      return logo.naturalWidth > 0 && logo.src.endsWith('/assets/duet-orbit.svg');
    })()`), true);
    const originalOpenExternal = shell.openExternal;
    const opened = [];
    shell.openExternal = async url => { opened.push(url); };
    try {
      for (const [target, url] of [['_blank', 'https://example.test/new'], ['_self', 'http://example.test/same']]) {
        const wc = a.view.webContents;
        await wc.executeJavaScript(`(() => {
          const link = document.createElement('a');
          link.target = ${JSON.stringify(target)};
          link.href = ${JSON.stringify(url)};
          document.body.append(link);
          link.click();
          link.remove();
        })()`, true);
        for (let attempt = 0; attempt < 100 && !opened.includes(url); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
        assert.equal(opened.at(-1), url);
        assert.equal(wc.getURL(), accountPage);
      }
      assert.deepEqual(opened, ['https://example.test/new', 'http://example.test/same']);
    } finally {
      shell.openExternal = originalOpenExternal;
    }
    await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const button = document.querySelector('#add-account');
      const observer = new MutationObserver(() => {
        if (button.disabled || !document.querySelector('[data-account="b"].selected')) return;
        clearTimeout(timeout);
        observer.disconnect();
        resolve(true);
      });
      const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('The sidebar did not add account b.')); }, 5000);
      observer.observe(document.body, { attributes: true, childList: true, subtree: true });
      button.click();
    })`);
    assert.deepEqual(state().accounts.map(a => a.id), ['a', 'b']);
    assert.equal(selected, 'b');
    assert.equal(mode, 'single');
    accounts.forEach(a => { a.agentEnabled = false; a.status = 'Linked'; });
    const png = await a.view.webContents.executeJavaScript(`(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 24;
      const context = canvas.getContext('2d');
      context.fillStyle = '#358b65';
      context.fillRect(0, 0, 24, 24);
      return canvas.toDataURL().split(',')[1];
    })()`);
    const photoSession = a.view.webContents.session;
    const originalFetch = photoSession.fetch;
    photoSession.fetch = async (url, options) => {
      assert.equal(url, 'https://pps.whatsapp.net/synthetic-avatar.png');
      assert.equal(options.credentials, 'omit');
      return new Response(Buffer.from(png, 'base64'), { headers: { 'content-type': 'image/png' } });
    };
    try {
      await refreshProfilePhoto(a);
      assert.match(a.profilePhoto, /^data:image\/png;base64,/);
      assert.equal(await win.webContents.executeJavaScript(`(async () => {
        const photo = document.querySelector('[data-account="a"] .avatar-photo');
        await photo.decode();
        return !photo.hidden && photo.naturalWidth === 80 && document.querySelector('[data-account="b"] .avatar-photo').hidden;
      })()`), true);
      assert.equal((await dispatch('list_accounts', {})).some(metadata => 'profilePhoto' in metadata), false);
    } finally {
      photoSession.fetch = originalFetch;
    }
    mode = 'split'; railCollapsed = false; layout();
    await setAccountAgent('a', true);
    assert.equal(JSON.parse(fs.readFileSync(configPath)).agentEnabled[0], true);
    await assert.rejects(() => dispatch('get_messages', { account: 'b', chatId: '100@c.us' }), /disabled for this account/);
    assert.equal((await dispatch('list_chats', { account: 'a' })).chats[0].id, '100@c.us');
    const key = `smoke-${Date.now()}`;
    const sendArgs = { account: 'a', chatId: '100@c.us', text: 'Fixture only', idempotencyKey: key };
    const sent = await dispatch('send_text', sendArgs);
    assert.equal(sent.status, 'completed');
    assert.equal(sent.result.ack, 1);
    assert.equal((await dispatch('send_text', sendArgs)).replayed, true);
    assert.equal(await a.view.webContents.executeJavaScript('window.sentMessages.length'), 1);
    assert.equal(await accounts[1].view.webContents.executeJavaScript('window.sentMessages.length'), 0);
    await assert.rejects(() => dispatch('send_text', { ...sendArgs, text: 'Different' }), /different action/);
    const draft = await dispatch('prepare_draft', { account: 'a', chatId: '100@c.us', text: 'Review this fixture reply' });
    assert.equal((await dispatch('send_draft', { account: 'a', draftId: draft.draftId })).status, 'completed');
    await dispatch('send_draft', { account: 'a', draftId: draft.draftId });
    assert.equal(await a.view.webContents.executeJavaScript('window.sentMessages.length'), 2);
    assert.equal((await dispatch('get_messages', { account: 'a', chatId: '100@c.us', limit: 1 })).messages.length, 1);
    await a.view.webContents.executeJavaScript('delete window.WPP.whatsapp.msgFindSearch');
    let search = await dispatch('search_messages', { account: 'a', chatId: '100@c.us', query: 'fixture', limit: 1 });
    assert.equal(search.engine, 'history-scan');
    const found = new Set(search.messages.map(m => m.id));
    for (let i = 0; search.nextCursor && i < 8; i++) {
      search = await dispatch('search_messages', { account: 'a', chatId: '100@c.us', query: 'fixture', limit: 1, cursor: search.nextCursor });
      for (const message of search.messages) { assert.equal(found.has(message.id), false); found.add(message.id); }
    }
    assert.equal(search.eof, true); assert.equal(found.size, 3);
    const upload = path.join(dataDir, 'fixture-upload.txt'); fs.writeFileSync(upload, 'Fixture upload');
    assert.equal((await dispatch('send_file', { account: 'a', chatId: '100@c.us', filePath: upload, idempotencyKey: `${key}-file` })).status, 'completed');
    const downloaded = await dispatch('download_media', { account: 'a', messageId: 'fixture-media' });
    assert.equal(fs.readFileSync(downloaded.filePath, 'utf8'), 'fixture-media');
    const task = await dispatch('create_task', { account: 'a', title: 'Fixture follow-up', instruction: 'Read only', nextRunAt: new Date(Date.now() - 1000).toISOString() });
    await dispatch('update_task', { account: 'a', taskId: task.id, expectedVersion: task.version, updates: { checkpoint: { messageId: 'fixture-1' } } });
    await service.poll();
    assert.equal((await dispatch('get_events', { account: 'a', after: 0 })).events.some(e => e.type === 'task.due'), true);
    const cursor = service.store.data.nextEvent - 1;
    await a.view.webContents.executeJavaScript('window.fixtureReceive()');
    await service.poll();
    assert.equal((await dispatch('get_events', { account: 'a', after: cursor })).events.some(e => e.type === 'message' && e.payload.id === 'false_100@c.us_newfixture'), true);
    const latestPage = await dispatch('get_events', { account: 'a', after: 'latest' });
    assert.equal(latestPage.events.length, 0); assert.equal(latestPage.latestCursor, service.store.data.nextEvent - 1);
    await assert.rejects(() => dispatch('get_events', { account: 'a', after: latestPage.latestCursor + 1000 }), /beyond the latest/);
    const changed = await dispatch('changed_chats', { account: 'a', chatIds: ['100@c.us', '200@g.us'], after: cursor });
    assert.deepEqual(changed.changed.map(c => c.chatId), ['100@c.us']); assert.equal(changed.complete, true);
    assert.equal((await dispatch('save_contact', { account: 'a', contactId: '100@c.us', firstName: 'Fixture', dryRun: true })).capability, false);
    await a.view.webContents.executeJavaScript('window.WPP.conn.isMainReady = () => false; void 0');
    await assert.rejects(() => dispatch('list_chats', { account: 'a' }), /still downloading/);
    await a.view.webContents.executeJavaScript('window.WPP.conn.isMainReady = () => true; void 0');
    assert.equal(a.view.getBounds().height, win.getContentSize()[1]);
    const expanded = a.view.getBounds().width;
    await localAction('sidebar', { collapsed: true });
    assert.equal(a.view.getBounds().x, 64);
    assert.equal(a.view.getBounds().width, expanded + 76);
    await localAction('sidebar', { collapsed: false });
    await localAction('panel', { open: true });
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('.topbar,.statusbar,.rail-note') === null"), true);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#agent-panel input,#agent-panel select') === null"), true);
    const manualDraft = await dispatch('prepare_draft', { account:'a', chatId:'100@c.us', text:'Human-confirmed fixture reply' });
    await setAccountAgent('a', false);
    await assert.rejects(() => dispatch('send_text', { ...sendArgs, idempotencyKey: 'off' }), /disabled/);
    assert.equal(JSON.parse(fs.readFileSync(configPath)).agentEnabled[0], false);
    assert.equal((await service.sendDraft(a, manualDraft.draftId, true)).status, 'completed');
    await localAction('addAccount');
    await localAction('addAccount');
    assert.deepEqual(state().accounts.map(a => [a.id, a.agentEnabled]), [['a', false], ['b', false], ['c', false], ['d', false]]);
    assert.equal(new Set(accounts.map(a => a.view.webContents.session)).size, 4);
    assert.equal(readAccounts(dataDir).selected, 'd');
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('#add-account').hidden"), true);
    await assert.rejects(() => localAction('addAccount'), /up to 4/);
    await localAction('mode', { mode: 'split' });
    assert.deepEqual(accounts.filter(a => a.view.getVisible()).map(a => a.id), ['c', 'd']);
    const removedSession = account('b').view.webContents.session;
    const keptSession = account('c').view.webContents.session;
    const cookie = { url: accountPage, name: 'duet-smoke-login', value: 'fixture' };
    await Promise.all([removedSession.cookies.set(cookie), keptSession.cookies.set(cookie)]);
    await setAccountAgent('b', true);
    await setAccountAgent('c', true);
    await localAction('select', { account: 'b' });
    const originalShowMessageBox = dialog.showMessageBox;
    try {
      dialog.showMessageBox = async (_window, options) => {
        assert.equal(options.defaultId, 0);
        assert.equal(options.buttons[1], 'Delete account');
        return { response: 0 };
      };
      await localAction('removeAccount', { account: 'b' });
      assert.equal(account('b').agentEnabled, true);
      assert.equal((await removedSession.cookies.get({ name: cookie.name })).length, 1);
      dialog.showMessageBox = async () => ({ response: 1 });
      await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const item = document.querySelector('[data-account="b"]');
        item.querySelector('.account-menu-toggle').click();
        const button = item.querySelector('.delete-account');
        if (!button || button.closest('.account-settings').hidden) return reject(new Error('The delete button is unavailable.'));
        const observer = new MutationObserver(() => {
          if (item.isConnected || button.disabled) return;
          clearTimeout(timeout);
          observer.disconnect();
          resolve(true);
        });
        observer.observe(button, { attributes: true });
        const timeout = setTimeout(() => { observer.disconnect(); reject(new Error('The dropdown did not delete account b.')); }, 5000);
        button.click();
      })`);
      assert.equal(selected, 'c');
      assert.equal(accounts.includes(a), true);
      assert.equal((await removedSession.cookies.get({ name: cookie.name })).length, 0);
      assert.equal((await keptSession.cookies.get({ name: cookie.name })).length, 1);
      assert.deepEqual(readAccounts(dataDir).accounts.map(a => [a.id, a.agentEnabled]), [['a', false], ['c', true], ['d', false]]);
      await localAction('addAccount');
      assert.equal(selected, 'account-5');
      assert.equal(account(selected).agentEnabled, false);
      assert.notEqual(account(selected).view.webContents.session, removedSession);
      for (const { id } of [...accounts]) await localAction('removeAccount', { account: id });
      assert.deepEqual(readAccounts(dataDir).accounts, []);
      assert.equal(readAccounts(dataDir).selected, null);
      assert.equal(await win.webContents.executeJavaScript("!document.querySelector('#no-accounts').hidden && !document.querySelector('#add-account').hidden"), true);
      await localAction('addAccount');
      assert.deepEqual(readAccounts(dataDir).accounts.map(a => a.id), ['account-6']);
    } finally {
      dialog.showMessageBox = originalShowMessageBox;
    }
    fs.writeFileSync(path.join(dataDir, 'smoke-result.json'), JSON.stringify({ passed: true, checks: ['one initial account', 'open web links externally', 'sidebar profile photo and initials fallback', 'sidebar supports four isolated sessions', 'persistent slots and selection', 'split layout with four accounts', 'confirm and delete one isolated sign-in', 'never reuse a deleted account ID', 'add after deleting all accounts', 'persistent kill switch', 'unrestricted authorized fixture send', 'durable idempotency', 'draft send once', 'persistent task checkpoints', 'due events', 'latest cursor and changed_chats', 'save_contact dry run', 'full-height/collapsible layout', 'reply-only drawer', 'kill switch blocks reads and writes'] }, null, 2));
    fixtureServer.close(); app.exit(0);
  } catch (error) {
    fixtureServer?.close();
    fs.writeFileSync(path.join(dataDir, 'smoke-result.json'), JSON.stringify({ passed: false, error: error.stack }, null, 2));
    app.exit(1);
  }
}
app.on('second-instance', (_event, argv) => { if (win && !argv.includes('--background')) { if (process.platform !== 'darwin') win.setSkipTaskbar(false); if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.on('activate', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
app.on('before-quit', () => { bridgeEnabled = false; fs.rmSync(discovery, { force: true }); });
app.whenReady().then(createWindow).catch(error => { console.error(error); app.exit(1); });
