const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentService } = require('../src/agent-service.cjs');
const { WhatsAppRuntime } = require('../src/wpp-runtime.cjs');
const { startBridge } = require('../src/bridge.cjs');
const { parseTool } = require('../src/protocol.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-ready-'));

function makeService({ accounts, runtime, assertAccess, readyTimeoutMs = 250, readyPollMs = 15 }) {
  const directory = tmp();
  const svc = new AgentService({
    directory,
    accounts,
    runtime,
    dom: async () => ({}),
    assertAccess: assertAccess || (a => { if (!a.agentEnabled) throw new Error('Agent access is disabled for this account. Enable its MCP switch in the sidebar.'); }),
    changed: () => {},
    readyTimeoutMs,
    readyPollMs
  });
  return { svc, directory };
}

test('WhatsAppRuntime.readiness reports loading phases, deduplicates injection, detects QR and ready states', async () => {
  const runtime = new WhatsAppRuntime();
  let url = 'about:blank';
  let loadingMain = true;
  let destroyed = false;
  let injected = 0;
  let wpp = null;
  let loginVisible = false;

  const contents = {
    id: 42,
    getURL: () => url,
    isLoadingMainFrame: () => loadingMain,
    isDestroyed: () => destroyed,
    executeJavaScript: async code => {
      if (code === 'Boolean(globalThis.WPP)') return Boolean(wpp);
      if (code.includes(';void 0;')) {
        injected++;
        await new Promise(r => setTimeout(r, 20));
        wpp = { isReady: false, conn: { isAuthenticated: () => false, isMainReady: () => false, getHistorySyncProgress: () => 25 } };
        return undefined;
      }
      // Readiness probe script
      if (!wpp) return { ready: false, terminal: false, phase: 'injecting' };
      if (!wpp.isReady) return { ready: false, terminal: false, phase: 'initializing' };
      if (!wpp.conn.isAuthenticated()) return { ready: false, terminal: loginVisible, phase: loginVisible ? 'link_required' : 'authenticating' };
      if (!wpp.conn.isMainReady()) return { ready: false, terminal: false, phase: 'syncing', historySync: wpp.conn.getHistorySyncProgress() };
      return { ready: true, terminal: false, phase: 'ready' };
    }
  };

  assert.equal((await runtime.readiness(contents)).phase, 'page_loading');
  url = 'https://web.whatsapp.com/';
  assert.equal((await runtime.readiness(contents)).phase, 'page_loading');
  loadingMain = false;

  // Concurrent readiness checks only inject the WA-JS bundle once.
  const [p1, p2] = await Promise.all([runtime.readiness(contents), runtime.readiness(contents)]);
  assert.equal(injected, 1);
  assert.equal(p1.phase, 'initializing');
  assert.equal(p2.phase, 'initializing');

  wpp.isReady = true;
  assert.deepEqual(await runtime.readiness(contents), { ready: false, terminal: false, phase: 'authenticating' });

  loginVisible = true;
  assert.deepEqual(await runtime.readiness(contents), { ready: false, terminal: true, phase: 'link_required' });

  loginVisible = false;
  wpp.conn.isAuthenticated = () => true;
  assert.deepEqual(await runtime.readiness(contents), { ready: false, terminal: false, phase: 'syncing', historySync: 25 });

  wpp.conn.isMainReady = () => true;
  assert.deepEqual(await runtime.readiness(contents), { ready: true, terminal: false, phase: 'ready' });

  destroyed = true;
  const closed = await runtime.readiness(contents);
  assert.equal(closed.terminal, true);
  assert.equal(closed.phase, 'closed');
});

test('read tools wait while an account finishes loading and then succeed', async () => {
  const states = [
    { ready: false, terminal: false, phase: 'page_loading' },
    { ready: false, terminal: false, phase: 'initializing' },
    { ready: false, terminal: false, phase: 'syncing', historySync: 80 },
    { ready: true, terminal: false, phase: 'ready' }
  ];
  let probes = 0, calls = 0;
  const accounts = [{ id: 'b', agentEnabled: true, status: 'Loading', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => states[Math.min(probes++, states.length - 1)],
    call: async (_wc, action, args) => {
      calls++;
      if (action === 'search_chats') return { chats: [{ id: '100@c.us', title: 'Synthetic Contact' }], total: 1, nextOffset: null };
      if (action === 'save_contact' && args.dryRun) return { contactId: args.contactId, capability: true, ready: true };
      return { ok: true };
    }
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 500, readyPollMs: 10 });
  try {
    const res = await svc.dispatch('search_chats', parseTool('search_chats', { account: 'b', query: 'Synthetic' }));
    assert.equal(res.chats.length, 1);
    assert.equal(probes, 4);
    assert.equal(calls, 1);

    // Dry-run save_contact also waits when still starting.
    probes = 2;
    const dry = await svc.dispatch('save_contact', parseTool('save_contact', { account: 'b', contactId: '100@c.us', firstName: 'Test', dryRun: true }));
    assert.equal(dry.dryRun, true);
    assert.equal(probes, 4);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('read tools return a clear structured error after timing out while still starting', async () => {
  const accounts = [{ id: 'b', agentEnabled: true, status: 'Loading', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => ({ ready: false, terminal: false, phase: 'page_loading' }),
    call: async () => { throw new Error('Should not execute tool before ready'); }
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 80, readyPollMs: 15 });
  try {
    await assert.rejects(
      () => svc.dispatch('search_chats', parseTool('search_chats', { account: 'b', query: 'Alice' })),
      err => {
        assert.equal(err.code, 'account_starting');
        const parsed = JSON.parse(err.message);
        assert.equal(parsed.error, 'account_starting');
        assert.equal(parsed.account, 'b');
        assert.equal(parsed.status, 'Loading');
        assert.equal(parsed.phase, 'page_loading');
        assert.equal(parsed.retryable, true);
        assert.ok(parsed.waitedMs >= 60);
        assert.match(parsed.message, /still starting/i);
        assert.match(parsed.message, /retry shortly/i);
        return true;
      }
    );
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('terminal states fail immediately without waiting out the timeout', async () => {
  let probes = 0;
  const accounts = [{ id: 'a', agentEnabled: true, status: 'Scan QR to link', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => { probes++; return { ready: false, terminal: false, phase: 'authenticating' }; },
    call: async () => ({})
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 5000, readyPollMs: 100 });
  try {
    const start = Date.now();
    await assert.rejects(
      () => svc.dispatch('list_chats', parseTool('list_chats', { account: 'a' })),
      err => err.code === 'account_link_required' && JSON.parse(err.message).retryable === false
    );
    assert.ok(Date.now() - start < 200);
    assert.equal(probes, 0);

    // Page-detected QR link_required also stops immediately.
    accounts[0].status = 'Loading WhatsApp';
    runtime.readiness = async () => { probes++; return { ready: false, terminal: true, phase: 'link_required' }; };
    const start2 = Date.now();
    await assert.rejects(
      () => svc.dispatch('list_chats', parseTool('list_chats', { account: 'a' })),
      err => err.code === 'account_link_required' && JSON.parse(err.message).retryable === false
    );
    assert.ok(Date.now() - start2 < 200);
    assert.equal(probes, 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('a WhatsApp storage error is reported as unavailable, not as a QR link, and names the path cause', async () => {
  let probes = 0;
  const accounts = [{ id: 'a', agentEnabled: true, status: 'WhatsApp storage error', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => { probes++; return { ready: false, terminal: true, phase: 'storage_error', reason: 'WhatsApp Web reported a database error.' }; },
    call: async () => ({ ready: false })
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 5000, readyPollMs: 100 });
  try {
    await assert.rejects(
      () => svc.dispatch('list_chats', parseTool('list_chats', { account: 'a' })),
      err => {
        const details = JSON.parse(err.message);
        return err.code === 'account_unavailable' && details.phase === 'storage_error' && details.retryable === false && /QR code will not fix this/.test(details.message);
      }
    );
    assert.equal(probes, 0, 'The sidebar status alone stops the wait');

    // Detected by the page probe before the sidebar status catches up; the path warning is attached.
    accounts[0].status = 'Loading WhatsApp';
    svc.pathWarning = { code: 'profile_path_too_long', message: 'Profile path too long for WhatsApp storage.' };
    await assert.rejects(
      () => svc.dispatch('list_chats', parseTool('list_chats', { account: 'a' })),
      err => err.code === 'account_unavailable' && /database error[\s\S]*Profile path too long/.test(JSON.parse(err.message).message)
    );
    assert.equal(probes, 1);

    accounts[0].status = 'WhatsApp storage error';
    const status = await svc.dispatch('account_status', parseTool('account_status', { account: 'a' }));
    assert.equal(status.warning.code, 'profile_path_too_long');
    assert.match(status.storageError, /Profile path too long/);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('account_status carries no storage notes when the profile path is fine', async () => {
  const accounts = [{ id: 'a', agentEnabled: true, status: 'Linked', view: { webContents: {} } }];
  const runtime = { readiness: async () => ({ ready: true, terminal: false, phase: 'ready' }), call: async () => ({ ready: true }) };
  const { svc, directory } = makeService({ accounts, runtime });
  try {
    const status = await svc.dispatch('account_status', parseTool('account_status', { account: 'a' }));
    assert.equal('warning' in status, false);
    assert.equal('storageError' in status, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('kill switches refuse immediately and abort an in-progress wait when toggled off', async () => {
  let probes = 0;
  const accounts = [{ id: 'b', agentEnabled: false, status: 'Loading', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => { probes++; return { ready: false, terminal: false, phase: 'page_loading' }; },
    call: async () => ({})
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 5000, readyPollMs: 15 });
  try {
    await assert.rejects(() => svc.dispatch('search_chats', parseTool('search_chats', { account: 'b', query: 'test' })), /disabled for this account/);
    assert.equal(probes, 0);

    // Enabled at start, then switched off during the wait.
    accounts[0].agentEnabled = true;
    setTimeout(() => { accounts[0].agentEnabled = false; }, 35);
    const start = Date.now();
    await assert.rejects(() => svc.dispatch('search_chats', parseTool('search_chats', { account: 'b', query: 'test' })), /disabled for this account/);
    assert.ok(Date.now() - start < 500);
    assert.ok(probes >= 1);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('caller disconnect aborts readiness wait without running the read', async () => {
  let called = false;
  let disconnected = false;
  const accounts = [{ id: 'a', agentEnabled: true, status: 'Loading', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => ({ ready: false, terminal: false, phase: 'page_loading' }),
    call: async () => { called = true; return {}; }
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 5000, readyPollMs: 15 });
  try {
    setTimeout(() => { disconnected = true; }, 35);
    await assert.rejects(
      () => svc.dispatch('list_chats', parseTool('list_chats', { account: 'a' }), () => disconnected),
      /caller went away/
    );
    assert.equal(called, false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('write tools and account_status never wait on readiness', async () => {
  let readinessCalls = 0, sendAttempts = 0;
  const accounts = [{ id: 'a', agentEnabled: true, status: 'Loading', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => { readinessCalls++; return { ready: false, terminal: false, phase: 'page_loading' }; },
    call: async (_wc, action) => {
      if (action === 'send_text') { sendAttempts++; throw new Error('WhatsApp page is not loaded.'); }
      if (action === 'status') throw new Error('WhatsApp page is not loaded.');
      return {};
    }
  };
  const { svc, directory } = makeService({ accounts, runtime, readyTimeoutMs: 5000, readyPollMs: 15 });
  try {
    const start = Date.now();
    const status = await svc.dispatch('account_status', parseTool('account_status', { account: 'a' }));
    assert.equal(status.ready, false);
    assert.equal(readinessCalls, 0);

    const write = await svc.dispatch('send_text', parseTool('send_text', { account: 'a', chatId: '100@c.us', text: 'Hello', idempotencyKey: 'ready-write-1' }));
    assert.equal(write.status, 'uncertain');
    assert.equal(sendAttempts, 1);
    assert.equal(readinessCalls, 0);
    assert.ok(Date.now() - start < 300);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('bridge and callDuet preserve structured account_starting error details end to end', async () => {
  const { callDuet } = await import('../src/connection.mjs');
  const dir = tmp();
  const discovery = path.join(dir, 'agent-connection.json');
  const accounts = [{ id: 'b', agentEnabled: true, status: 'Loading', view: { webContents: {} } }];
  const runtime = {
    readiness: async () => ({ ready: false, terminal: false, phase: 'syncing', historySync: 40 }),
    call: async () => ({})
  };
  const { svc, directory: svcDir } = makeService({ accounts, runtime, readyTimeoutMs: 60, readyPollMs: 15 });
  const bridge = await startBridge(discovery, (tool, args, gone) => svc.dispatch(tool, parseTool(tool, args), gone));
  try {
    await assert.rejects(
      () => callDuet(discovery, null, 'search_chats', { account: 'b', query: 'Test' }),
      err => {
        const parsed = JSON.parse(err.message);
        assert.equal(parsed.error, 'account_starting');
        assert.equal(parsed.phase, 'syncing');
        assert.equal(parsed.historySync, 40);
        assert.equal(parsed.retryable, true);
        assert.match(parsed.message, /retry shortly/i);
        return true;
      }
    );
  } finally {
    await bridge.close();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(svcDir, { recursive: true, force: true });
  }
});
