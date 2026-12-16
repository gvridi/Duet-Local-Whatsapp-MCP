const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startBridge } = require('../src/bridge.cjs');
test('bridge rejects missing auth and browser origins, and removes discovery on shutdown', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-test-')), file = path.join(dir, 'connection.json');
  const bridge = await startBridge(file, async (tool, args) => ({ tool, args }));
  try {
    const { port, token } = JSON.parse(fs.readFileSync(file));
    const url = `http://127.0.0.1:${port}/tool`;
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tool: 'read_current_chat', args: { account: 'b' } }) };
    assert.equal((await fetch(url, init)).status, 403);
    const auth = { ...init, headers: { ...init.headers, Authorization: `Bearer ${token}` } };
    assert.equal((await fetch(url, { ...auth, headers: { ...auth.headers, Origin: 'https://evil.test' } })).status, 403);
    const response = await fetch(url, auth);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).result.args.account, 'b');
  } finally { await bridge.close(); assert.equal(fs.existsSync(file), false); fs.rmSync(dir, { recursive: true }); }
});
test('MCP SDK client negotiates tools and forwards explicit account through the bridge', async () => {
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-mcp-')), file = path.join(dir, 'connection.json');
  const bridge = await startBridge(file, async (tool, args) => tool === 'list_accounts' ? ['a', 'b', 'c', 'd'].map(id => ({ id })) : { account: args.account });
  const client = new Client({ name: 'duet-test', version: '1.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.resolve(__dirname, '../src/mcp.mjs')], env: { ...process.env, DUET_DISCOVERY: file } }));
    const listed = await client.listTools();
    assert.equal(listed.tools.length, 40);
    assert.match(client.getInstructions(), /FULL ACCESS kill switch/);
    assert.match(client.getInstructions(), /match the user's writing style in that specific chat/);
    assert.equal(listed.tools.some(t => /eval|javascript|authorize/.test(t.name)), false);
    // Exercise the real SDK listing. Every tool must appear exactly once.
    const expected = new Map();
    function expectHints(names, readOnlyHint, destructiveHint, idempotentHint) {
      for (const name of names) {
        assert.ok(!expected.has(name), name);
        expected.set(name, { readOnlyHint, destructiveHint, idempotentHint, openWorldHint: true });
      }
    }
    expectHints(['list_accounts', 'account_status', 'list_chats', 'search_chats', 'resolve_contact', 'list_contacts',
      'get_messages', 'search_messages', 'read_current_chat', 'screenshot', 'chat_info', 'message_status', 'list_drafts',
      'group_info', 'get_operation', 'get_events', 'wait_events', 'list_tasks', 'list_watches'], true, false, true);
    expectHints(['sync_chat_history'], true, false, false);
    expectHints(['send_text', 'send_file', 'send_draft', 'forward_message'], false, false, true);
    expectHints(['download_media', 'create_task'], false, false, false);
    // Opening can clear unread state, drafts evict older entries, and watches can replace or take over.
    expectHints(['open_chat', 'prepare_draft', 'changed_chats', 'watch_replies', 'wait_watch'], false, true, false);
    expectHints(['save_contact', 'react_message', 'edit_message', 'delete_message', 'chat_action', 'group_action',
      'update_task', 'cancel_watch', 'end_watch'], false, true, true);
    assert.deepEqual(listed.tools.map(t => t.name).sort(), [...expected.keys()].sort());
    for (const t of listed.tools) assert.deepEqual(t.annotations, expected.get(t.name), t.name);
    for (const name of ['watch_replies', 'wait_watch']) {
      const owner = listed.tools.find(t => t.name === name).inputSchema.properties.owner;
      assert.deepEqual(owner.properties.app.enum, ['claude', 'codex', 'antigravity', 'other']);
    }
    const contact = { account: 'a', phone: '123456789', firstName: 'Test' };
    const preview = await client.callTool({ name: 'save_contact', arguments: { ...contact, dryRun: true } });
    assert.ok(!preview.isError);
    const typo = await client.callTool({ name: 'save_contact', arguments: { ...contact, dryrun: true, idempotencyKey: 'example' } });
    assert.equal(typo.isError, true);
    assert.match(typo.content[0].text, /dryrun/);
    const result = await client.callTool({ name: 'read_current_chat', arguments: { account: 'b' } });
    assert.equal(JSON.parse(result.content[0].text).account, 'b');
    const fourth = await client.callTool({ name: 'read_current_chat', arguments: { account: 'd' } });
    assert.equal(JSON.parse(fourth.content[0].text).account, 'd');
    const replacement = await client.callTool({ name: 'read_current_chat', arguments: { account: 'account-5' } });
    assert.equal(JSON.parse(replacement.content[0].text).account, 'account-5');
    const bad = await client.callTool({ name: 'read_current_chat', arguments: { account: 'e' } });
    assert.equal(bad.isError, true);
  } finally { await client.close(); await bridge.close(); fs.rmSync(dir, { recursive: true }); }
});

test('protocol accepts Antigravity owners without inventing a deep link', () => {
  const { parseTool } = require('../src/protocol.cjs');
  const { ownerText, ownerLink } = require('../src/agent-service.cjs');
  const parsed = parseTool('watch_replies', {
    account: 'a', chatId: '12345@lid', label: 'check', instruction: 'brief',
    owner: { app: 'antigravity', sessionName: 'Audit', sessionId: 'session' }
  });
  assert.equal(ownerText(parsed.owner), 'Antigravity · "Audit"');
  assert.equal(ownerLink(parsed.owner), null);
});

const cli = path.resolve(__dirname, '../scripts/duet-cli.mjs');
const watchId = '11111111-1111-4111-8111-111111111111';
test('skill CLI matches the standalone helper', () => {
  const source = file => fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  assert.equal(source(path.resolve(__dirname, '../skill/duet/scripts/duet.mjs')), source(cli));
});

function watchFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-cli-test-'));
  const discovery = path.join(dir, 'connection.json');
  const loc = path.join(dir, 'location.json');
  fs.writeFileSync(loc, JSON.stringify({ app: path.join(dir, 'missing-app'), discovery }));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  async function wait(code, ...flags) {
    const env = { ...process.env, DUET_LOCATION: loc };
    delete env.CLAUDE_CODE_HOST_SESSION_ID;
    delete env.CODEX_THREAD_ID;
    const run = require('node:util').promisify(require('node:child_process').execFile);
    const result = await run(process.execPath, [cli, 'wait-watch', 'a', watchId, ...flags],
      { env, encoding: 'utf8', timeout: 8000 }).catch(error => error);
    assert.equal(result.code ?? (result.killed ? null : 0), code, result.stderr);
    const body = JSON.parse(result.stdout);
    if (code === 1) assert.equal(body.status, 'error');
    return body;
  }
  return { dir, discovery, wait };
}

test('wait-watch stops before launch for disabled, missing or misconfigured accounts', async t => {
  const { dir, discovery, wait } = watchFixture(t);
  const settings = accounts => fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ accounts }));
  assert.match((await wait(1)).error, /disabled/);
  settings([{ id: 'a', agentEnabled: false }, { id: 'b', agentEnabled: true }]);
  assert.match((await wait(1)).error, /disabled/);
  settings([{ id: 'b', agentEnabled: true }]);
  assert.match((await wait(1)).error, /not configured/);
  settings([{ id: 'a', agentEnabled: true }]);
  assert.match((await wait(1)).error, /executable missing/);
  for (const bad of ['{"token":"private-fragment",', 'null', '{"port":0}']) {
    fs.writeFileSync(discovery, bad);
    assert.equal((await wait(1)).error, 'Invalid Duet connection descriptor.');
  }
});

test('wait-watch stops on access denial, missing watch, invalid arguments and forbidden bridge', async t => {
  const { discovery, wait } = watchFixture(t);
  let message = 'Watch not found in this account.';
  const bridge = await startBridge(discovery, async (tool, args) => {
    require('../src/protocol.cjs').parseTool(tool, args);
    throw new Error(message);
  });
  try {
    assert.equal((await wait(1)).error, message);
    message = 'Agent access is disabled for this account.';
    assert.equal((await wait(1)).error, message);
    assert.match((await wait(1, '--owner', 'codex|' + 'x'.repeat(81))).error, /too_big/);
    assert.match((await wait(1, '--ack', 'bad')).error, /--ack/);
    const info = JSON.parse(fs.readFileSync(discovery));
    fs.writeFileSync(discovery, JSON.stringify({ ...info, token: '0'.repeat(64) }));
    assert.equal((await wait(1)).error, 'Forbidden');
  } finally { await bridge.close(); }
});

test('wait-watch retries structured startup errors, preserves claims and distinguishes held rounds', async t => {
  const { discovery, wait } = watchFixture(t);
  const calls = [];
  const bridge = await startBridge(discovery, async (tool, args) => {
    calls.push(args);
    if (calls.length === 1) throw Object.assign(new Error('Restarting after kill switch change'), { details: { retryable: true } });
    if (calls.length === 2) return { status: 'active' };
    return { status: 'delivered', rounds: 2, replies: args.claimant === 'holder' ? [{ id: 'reply' }] : [] };
  });
  try {
    const delivered = await wait(0, '--owner', 'antigravity|Review|holder', '--ack', '1');
    assert.equal(delivered.round, 2);
    assert.equal(calls.length, 3);
    for (const args of calls) {
      assert.equal(args.claimant, 'holder');
      assert.equal(args.ack, 1);
      assert.equal(args.owner.app, 'antigravity');
    }
    assert.deepEqual((await wait(2, '--claimant', 'other')).replies, []);
  } finally { await bridge.close(); }
});

test('wait-watch reconnects to a replaced bridge after a transport interruption', async t => {
  const { discovery, wait } = watchFixture(t);
  const http = require('node:http');
  let replacement;
  const server = http.createServer((req, res) => {
    replacement = startBridge(discovery, async () => ({ status: 'expired', rounds: 0 }));
    res.destroy();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  fs.writeFileSync(discovery, JSON.stringify({ port: server.address().port, pid: process.pid, token: '0'.repeat(64) }));
  try {
    assert.equal((await wait(2)).status, 'expired');
  } finally {
    server.close();
    if (replacement) await (await replacement).close();
  }
});
