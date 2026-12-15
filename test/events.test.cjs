const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AgentService, checkpointChats } = require('../src/agent-service.cjs');
const { PersistentState } = require('../src/persistent-state.cjs');
const { parseTool } = require('../src/protocol.cjs');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'duet-events-'));
const nowSec = () => Math.floor(Date.now() / 1000);

// A fake WhatsApp page: chats with history; chat_activity reports each chat's last message and time like WA-JS chat.get.
function service(chats = {}) {
  const directory = tmp();
  const calls = [];
  const accounts = [{ id: 'a', agentEnabled: true, status: 'Linked', view: { webContents: {} } }, { id: 'b', agentEnabled: true, status: 'Linked', view: { webContents: {} } }];
  const runtime = { call: async (_wc, action, args) => {
    calls.push({ action, args });
    if (action === 'chat_activity') return { chats: args.chatIds.map(id => {
      const list = chats[id];
      if (!list) return { requestedId: id, missing: true };
      const last = list.at(-1);
      return { requestedId: id, id, timestamp: last?.timestamp || 0, lastMessage: last?.id || null, unreadCount: 0 };
    }) };
    if (action === 'get_messages') {
      let list = chats[args.chatId] || [];
      if (args.after) list = list.slice(list.findIndex(m => m.id === args.after) + 1);
      return { messages: list.slice(-(args.limit || 50)) };
    }
    if (action === 'save_contact') return { contactId: args.contactId, phoneId: '5215500000000@c.us', capability: true, ready: true, wouldSave: { firstName: args.firstName, lastName: args.lastName, syncToPhone: args.syncToPhone }, dryRun: args.dryRun || undefined };
    return { events: [], boot: 'x', oldestSequence: 1 };
  } };
  const s = new AgentService({ directory, accounts, runtime, dom: async () => ({}), assertAccess: () => {}, changed: () => {} });
  return { s, calls, directory };
}
const msg = (chatId, n, fromMe, timestamp, text = `m${n}`) => ({ id: `${fromMe}_${chatId}_${n}`, chatId, from: fromMe ? 'me@lid' : chatId, to: fromMe ? chatId : 'me@lid', senderId: fromMe ? 'me@lid' : chatId, fromMe, type: 'chat', text, timestamp, hasMedia: false });

test('event pages carry latestCursor and hasMore; "latest" needs no paging; a cursor past the end is rejected', () => {
  const dir = tmp();
  try {
    const state = new PersistentState(dir);
    for (let i = 0; i < 5; i++) state.event('a', 'message', { i });
    state.event('b', 'message', { i: 'b' });
    let page = state.events('a', 0, 2);
    assert.deepEqual(page.events.map(e => e.cursor), [1, 2]);
    assert.equal(page.latestCursor, 6); assert.equal(page.hasMore, true); assert.equal(page.nextCursor, 2);
    page = state.events('a', 4, 2);
    assert.equal(page.hasMore, false); assert.equal(page.nextCursor, 5);
    page = state.events('a', 5, 100);
    assert.equal(page.events.length, 0); assert.equal(page.nextCursor, 6, 'nothing for this account up to the latest cursor');
    page = state.events('a', 'latest');
    assert.equal(page.events.length, 0); assert.equal(page.nextCursor, 6); assert.equal(page.latestCursor, 6);
    assert.equal(state.events('a', 6).events.length, 0);
    assert.throws(() => state.events('a', 999999999), err => err.code === 'cursor_ahead' && err.latestCursor === 6 && /beyond the latest event cursor 6/.test(err.message));
  } finally { fs.rmSync(dir, { recursive: true }); }
});

test('get_events/wait_events accept after:"latest" and reject past-end cursors', async () => {
  const { s } = service();
  s.store.event('a', 'message', { id: 'x' });
  const now = await s.dispatch('get_events', parseTool('get_events', { account: 'a', after: 'latest' }));
  assert.equal(now.events.length, 0); assert.equal(now.latestCursor, 1); assert.equal(now.nextCursor, 1);
  await assert.rejects(() => s.dispatch('get_events', parseTool('get_events', { account: 'a', after: 999999999 })), /beyond the latest event cursor 1/);
  await assert.rejects(() => s.dispatch('wait_events', parseTool('wait_events', { account: 'a', after: 5, waitSeconds: 1 })), /beyond the latest/);
  setTimeout(() => s.store.event('a', 'message', { id: 'y' }), 200);
  const waited = await s.dispatch('wait_events', parseTool('wait_events', { account: 'a', after: 'latest', waitSeconds: 3 }));
  assert.deepEqual(waited.events.map(e => e.payload.id), ['y']);
  assert.throws(() => parseTool('get_events', { account: 'a', after: 'newest' }));
});

test('checkpoint chat IDs are read from contacts maps, ID lists and object lists', () => {
  const chats = checkpointChats({ contacts: { vega: '1@lid', bad: 'not-an-id' }, chatIds: ['2@c.us', '1@lid'], chats: [{ chatId: '3@lid', label: 'Gaba' }] });
  assert.deepEqual([...chats], [['1@lid', 'vega'], ['2@c.us', null], ['3@lid', 'Gaba']]);
});

test('changed_chats finds replies from events and from the chat index, skips quiet chats, and saves the checkpoint', async () => {
  const t0 = nowSec() - 3600;
  const chats = {
    '1@lid': [msg('1@lid', 1, true, t0)],
    '2@lid': [msg('2@lid', 1, true, t0)],
    '3@lid': [msg('3@lid', 1, true, t0)],
    '4@lid': [msg('4@lid', 1, true, t0)]
  };
  const { s, calls } = service(chats);
  s.store.event('a', 'message', msg('1@lid', 0, false, t0 - 10)); // before the cursor: not new
  const task = s.store.createTask('a', { title: 'Outreach', instruction: 'Ask for quotes', checkpoint: { contacts: { uno: '1@lid', dos: '2@lid', tres: '3@lid', cuatro: '4@lid' }, eventCursor: s.store.latestCursor(), note: 'keep me' } });
  // After the cursor: a reply in chat 1 arrives through events; chat 3 replies while Duet was closed (no event, only the chat index knows).
  const r1 = msg('1@lid', 2, false, nowSec(), '6000 pesos');
  chats['1@lid'].push(r1); s.store.event('a', 'message', r1);
  s.store.event('a', 'message', msg('1@lid', 3, true, nowSec(), 'gracias')); // our own message is not a reply
  s.store.event('a', 'message', msg('9@lid', 1, false, nowSec(), 'unrelated chat'));
  s.store.event('b', 'message', msg('2@lid', 2, false, nowSec(), 'other account'));
  chats['3@lid'].push(msg('3@lid', 2, false, nowSec(), 'Le cotizo mañana'));
  chats['4@lid'].push(msg('4@lid', 2, true, nowSec(), 'follow-up from us')); // activity, but only ours

  const result = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', taskId: task.id, updateTask: true }));
  assert.equal(result.complete, true);
  assert.deepEqual(result.changed.map(c => [c.chatId, c.label, c.newIncoming, c.source]), [['1@lid', 'uno', 1, 'events'], ['3@lid', 'tres', 1, 'history']]);
  assert.equal(result.changed[0].newest[0].text, '6000 pesos');
  assert.equal(result.changed[1].newest[0].text, 'Le cotizo mañana');
  assert.equal(result.unchangedCount, 2);
  assert.deepEqual(result.otherChats, [{ chatId: '9@lid', newIncoming: 1 }]);
  assert.match(result.coverage, /^4 chats checked \(events after cursor 1 \+ chat index, history read in 2\): 2 changed\.$/);
  assert.equal(result.latestCursor, s.store.latestCursor()); assert.equal(result.nextCursor, result.latestCursor);
  // Chat 2 was quiet: it was checked through the index but its history was not read.
  assert.equal(calls.filter(c => c.action === 'get_messages').map(c => c.args.chatId).sort().join(), '3@lid,4@lid');
  const saved = s.store.data.tasks[0];
  assert.equal(result.checkpoint.updated, true); assert.equal(saved.version, 2);
  assert.equal(saved.checkpoint.eventCursor, result.latestCursor);
  assert.equal(saved.checkpoint.note, 'keep me');
  assert.equal(saved.checkpoint.lastSeen['3@lid'], chats['3@lid'].at(-1).id);
  assert.ok(saved.checkpoint.eventCursorAt);

  // Next check with nothing new: no history reads, nothing changed.
  calls.length = 0;
  const again = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', taskId: task.id, expectedVersion: 2 }));
  assert.deepEqual(again.changed, []); assert.equal(again.complete, true);
  assert.equal(calls.filter(c => c.action === 'get_messages').length, 0);

  // A later reply after the saved lastSeen is found even without an event.
  chats['2@lid'].push(msg('2@lid', 3, false, nowSec(), 'sí puedo'));
  const later = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', taskId: task.id }));
  assert.deepEqual(later.changed.map(c => [c.chatId, c.newIncoming, c.previousLastSeen]), [['2@lid', 1, chats['2@lid'].at(-2).id]]);
  await assert.rejects(() => s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', taskId: task.id, expectedVersion: 1 })), /Task changed/);
});

test('changed_chats flags unusable cursors and restarts instead of trusting events', async () => {
  const t0 = nowSec() - 3600;
  const chats = { '1@lid': [msg('1@lid', 1, true, t0), msg('1@lid', 2, false, t0 + 5, 'old answer')], '2@lid': [msg('2@lid', 1, true, t0)] };
  const { s } = service(chats);
  s.store.event('a', 'message', { id: 'filler' });
  const task = s.store.createTask('a', { title: 'Outreach', instruction: 'x', checkpoint: { chatIds: ['1@lid', '2@lid', '5@lid'] } });

  // No cursor and no time: a chat whose latest message is theirs cannot be judged; a chat missing from the index is reported.
  let r = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', taskId: task.id, updateTask: true }));
  assert.equal(r.complete, false); assert.equal(r.fromCursor, null);
  assert.deepEqual(r.unverified.map(u => u.chatId).sort(), ['1@lid', '5@lid']);
  assert.equal(r.unverified.find(u => u.chatId === '1@lid').newest[0].text, 'old answer');
  assert.equal(r.checkpoint.updated, false);
  assert.equal(s.store.data.tasks[0].version, 1);

  // A cursor past the end is flagged; with a since time the chat index still decides.
  r = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', chatIds: ['1@lid', '2@lid'], after: 999999999, since: new Date((t0 - 60) * 1000).toISOString() }));
  assert.equal(r.cursorAhead, true); assert.equal(r.fromCursor, null);
  assert.deepEqual(r.changed.map(c => c.chatId), ['1@lid']); assert.equal(r.complete, true);

  // A Duet restart after the cursor is reported as a hole; the chat index covers it for listed chats.
  const cursor = s.store.latestCursor();
  s.store.event('a', 'capture.started', {});
  chats['2@lid'].push(msg('2@lid', 2, false, nowSec(), 'answered while Duet was closed'));
  r = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', chatIds: ['1@lid', '2@lid'], after: cursor }));
  assert.equal(r.eventsComplete, false); assert.equal(r.holes[0].type, 'capture.started');
  assert.deepEqual(r.changed.map(c => c.chatId), ['2@lid']); assert.equal(r.complete, true);

  // Without a chat list the result relies on events only, so a hole makes it incomplete.
  r = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', after: cursor }));
  assert.equal(r.complete, false); assert.match(r.coverage, /incomplete/);
  await assert.rejects(() => s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', updateTask: true })), /updateTask needs taskId/);
});

test('changed_chats does not report the message at the cursor itself when a later reply of ours makes the chat look active', async () => {
  const t = nowSec(); // inside the 60 s margin, so only the event log can tell it is old
  const theirs = msg('1@lid', 1, false, t, 'already seen'), ours = msg('1@lid', 2, true, nowSec(), 'our answer');
  const chats = { '1@lid': [theirs, ours] };
  const { s } = service(chats);
  s.store.event('a', 'message', theirs); // this event is the saved cursor
  const cursor = s.store.latestCursor();
  s.store.event('a', 'message', ours);
  const r = await s.dispatch('changed_chats', parseTool('changed_chats', { account: 'a', chatIds: ['1@lid'], after: cursor }));
  assert.deepEqual(r.changed, []); assert.equal(r.complete, true);
});

test('save_contact: dry runs never use the journal; real saves need and honour an idempotency key', async () => {
  const { s, calls } = service();
  const dry = await s.dispatch('save_contact', parseTool('save_contact', { account: 'a', contactId: '1@lid', firstName: 'Juan', lastName: 'Vega · Eléctrica', dryRun: true }));
  assert.equal(dry.dryRun, true); assert.equal(calls[0].args.dryRun, true); assert.equal(calls[0].args.syncToPhone, true);
  assert.deepEqual(s.store.data.operations, {});
  await assert.rejects(() => s.dispatch('save_contact', parseTool('save_contact', { account: 'a', contactId: '1@lid', firstName: 'Juan' })), /idempotencyKey/);
  const args = { account: 'a', contactId: '1@lid', firstName: 'Juan', lastName: 'Vega', syncToPhone: false, idempotencyKey: 'contacts:1@lid:v1' };
  const saved = await s.dispatch('save_contact', parseTool('save_contact', args));
  assert.equal(saved.status, 'completed'); assert.equal(calls.at(-1).args.syncToPhone, false); assert.equal(calls.at(-1).args.idempotencyKey, undefined);
  assert.equal((await s.dispatch('save_contact', parseTool('save_contact', args))).replayed, true);
  assert.equal(calls.filter(c => c.action === 'save_contact').length, 2, 'one dry run plus one real save');
  await assert.rejects(() => s.dispatch('save_contact', parseTool('save_contact', { ...args, firstName: 'Pedro' })), /different action/);
  await assert.rejects(() => s.dispatch('save_contact', parseTool('save_contact', { account: 'a', firstName: 'Juan', dryRun: true })), /contactId/);
});

test('changed_chats pages large checkpoints and never advances past omitted index entries', async t => {
  const ids = Array.from({ length: 501 }, (_, i) => `${i + 1}@lid`);
  const { s, directory, calls } = service(Object.fromEntries(ids.map(id => [id, []])));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const task = s.store.createTask('a', { title: 'Large task', instruction: 'Check all', checkpoint: { chatIds: ids, eventCursor: 0 } });
  const args = { account: 'a', taskId: task.id, updateTask: true };
  const full = await s.dispatch('changed_chats', args);
  assert.deepEqual(calls.filter(c => c.action === 'chat_activity').map(c => c.args.chatIds.length), [500, 1]);
  assert.equal(full.complete, true);
  assert.equal(full.checkpoint.updated, true);
  const version = task.version;
  const call = s.runtime.call;
  s.runtime.call = async (...params) => {
    const result = await call(...params);
    if (params[1] === 'chat_activity') result.chats = result.chats.filter(c => c.requestedId !== ids.at(-1));
    return result;
  };
  const partial = await s.dispatch('changed_chats', args);
  assert.equal(partial.complete, false);
  assert.equal(partial.checkpoint.updated, false);
  assert.equal(task.version, version);
  assert.deepEqual(partial.unverified.map(c => c.chatId), [ids.at(-1)]);
});

test('changed_chats preserves a checkpoint on index failure or a mid-check kill switch', async t => {
  const { s, directory } = service();
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const task = s.store.createTask('a', { title: 'Outreach', instruction: 'Check replies', checkpoint: { chatIds: ['1@lid'], eventCursor: 0 } });
  const args = { account: 'a', taskId: task.id, updateTask: true };
  s.store.event('a', 'message', msg('1@lid', 1, false, nowSec()));
  s.runtime.call = async () => ({ chats: [{ requestedId: '1@lid', error: 'Index unavailable' }] });
  const result = await s.dispatch('changed_chats', args);
  assert.equal(result.changed.length, 1);
  assert.equal(result.unchangedCount, 0);
  assert.equal(result.complete, false);
  assert.equal(result.checkpoint.updated, false);
  s.assertAccess = a => { if (!a.agentEnabled) throw new Error('Access disabled'); };
  s.runtime.call = async () => {
    s.accounts[0].agentEnabled = false;
    return { chats: [{ requestedId: '1@lid', lastMessage: 'new' }] };
  };
  await assert.rejects(s.dispatch('changed_chats', args), /Access disabled/);
  assert.equal(task.version, 1);
  assert.equal(task.checkpoint.eventCursor, 0);
});
