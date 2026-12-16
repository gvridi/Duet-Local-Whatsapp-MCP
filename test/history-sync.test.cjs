const test = require('node:test');
const assert = require('node:assert/strict');
const { wppAction } = require('../src/wpp-runtime.cjs');

function makeMessage(id, t, body = 'msg') {
  return { id, from: '1@lid', to: '9@lid', fromMe: false, type: 'chat', body, t };
}

test('get_messages exposes historyStatus and sync_chat_history pulls older messages via PDO', async () => {
  const chatId = '1@lid';
  let localMsgs = [
    makeMessage('false_1@lid_20', 2000, 'newer-1'),
    makeMessage('false_1@lid_21', 2100, 'newer-2')
  ];
  const chatObj = { id: { _serialized: chatId }, endOfHistoryTransferType: 0 };
  const pdoCalls = [];

  globalThis.document = { visibilityState: 'visible' };
  globalThis.WPP = {
    isReady: true,
    on: () => {},
    conn: { isMainReady: () => true, isAuthenticated: () => true, getMyUserId: () => '9@lid' },
    chat: {
      get: async () => chatObj,
      getMessages: async (_id, opts = {}) => {
        if (opts.id && opts.direction === 'before') {
          const idx = localMsgs.findIndex(m => m.id === opts.id);
          return idx > 0 ? localMsgs.slice(0, idx) : [];
        }
        return [...localMsgs];
      }
    },
    whatsapp: {
      MsgStore: { get: id => localMsgs.find(m => m.id === id) || null }
    },
    webpack: {
      search: pred => {
        const candidates = [
          { HISTORY_SYNC_ON_DEMAND: 3, UPLOAD_STICKER: 0 },
          {
            sendPeerDataOperationRequest: async (opType, payload) => {
              pdoCalls.push({ opType, payload });
              setTimeout(() => {
                localMsgs = [
                  makeMessage('false_1@lid_10', 1000, 'older-1'),
                  makeMessage('false_1@lid_11', 1100, 'older-2'),
                  ...localMsgs
                ];
                chatObj.endOfHistoryTransferType = 2;
              }, 30);
              return 'req-123';
            }
          }
        ];
        return candidates.find(pred) || null;
      }
    }
  };

  try {
    // Run serialized copy to verify wppAction stays 100% self-contained in the page world.
    const serializedAction = eval(`(${wppAction.toString()})`);
    const page = await serializedAction('get_messages', { chatId, limit: 10 });
    assert.equal(page.historyStatus, 'more_on_phone');
    assert.equal(page.hasMoreOnPhone, true);
    assert.equal(page.endOfHistoryTransferType, 0);

    const status = await serializedAction('status', {});
    assert.equal(status.capabilities['chat.syncHistory'], true);

    const res = await serializedAction('sync_chat_history', { chatId, before: 'false_1@lid_20', waitSeconds: 2, _pollMs: 15 });
    assert.equal(pdoCalls.length, 1);
    assert.equal(pdoCalls[0].opType, 3);
    assert.equal(pdoCalls[0].payload.chatId._serialized, chatId);
    assert.equal(res.requested, true);
    assert.equal(res.synced, true);
    assert.equal(res.alreadyLocal, false);
    assert.equal(res.addedCount, 2);
    assert.equal(res.oldestBefore, 'false_1@lid_20');
    assert.equal(res.oldestMessageId, 'false_1@lid_10');
    assert.equal(res.oldestTimestamp, 1000);
    assert.equal(res.requestId, 'req-123');
    assert.equal(res.historyStatus, 'more_on_phone');

    // Calling again with the old anchor detects local messages without firing another PDO request.
    const cached = await serializedAction('sync_chat_history', { chatId, before: 'false_1@lid_20', waitSeconds: 1, _pollMs: 15 });
    assert.equal(pdoCalls.length, 1);
    assert.equal(cached.requested, false);
    assert.equal(cached.alreadyLocal, true);
    assert.equal(cached.addedCount, 2);
  } finally {
    delete globalThis.WPP;
    delete globalThis.document;
  }
});

test('sync_chat_history skips request when endOfHistoryTransferType is complete (1)', async () => {
  const chatId = '2@lid';
  let pdoCalled = false;
  globalThis.document = { visibilityState: 'visible' };
  globalThis.WPP = {
    isReady: true,
    on: () => {},
    conn: { isMainReady: () => true },
    chat: {
      get: async () => ({ id: { _serialized: chatId }, endOfHistoryTransferType: 1 }),
      getMessages: async (_id, opts = {}) => opts.id ? [] : [makeMessage('false_2@lid_1', 500)]
    },
    webpack: {
      search: pred => {
        const mod = { sendPeerDataOperationRequest: async () => { pdoCalled = true; } };
        return pred(mod) ? mod : null;
      }
    }
  };
  try {
    const res = await wppAction('sync_chat_history', { chatId, waitSeconds: 1, _pollMs: 15 });
    assert.equal(pdoCalled, false);
    assert.equal(res.requested, false);
    assert.equal(res.synced, false);
    assert.equal(res.historyStatus, 'complete');
    assert.equal(res.hasMoreOnPhone, false);
    assert.equal(res.oldestMessageId, 'false_2@lid_1');
  } finally {
    delete globalThis.WPP;
    delete globalThis.document;
  }
});

test('sync_chat_history works when endOfHistoryTransferType is null and reports missing capability cleanly', async () => {
  const chatId = '3@lid';
  const chatObj = { id: { _serialized: chatId }, endOfHistoryTransferType: null };
  let calls = 0;
  globalThis.document = { visibilityState: 'visible' };
  globalThis.WPP = {
    isReady: true,
    on: () => {},
    conn: { isMainReady: () => true },
    chat: {
      get: async () => chatObj,
      getMessages: async () => []
    },
    webpack: { search: () => null }
  };
  try {
    await assert.rejects(() => wppAction('sync_chat_history', { chatId, waitSeconds: 1 }), /WhatsApp capability unavailable: chat\.syncHistory/);
    globalThis.WPP.webpack.search = pred => {
      const mod = {
        sendPeerDataOperationRequest: async () => {
          calls++;
          setTimeout(() => { chatObj.endOfHistoryTransferType = 1; }, 20);
        }
      };
      return pred(mod) ? mod : null;
    };
    const res = await wppAction('sync_chat_history', { chatId, waitSeconds: 1, _pollMs: 15 });
    assert.equal(calls, 1);
    assert.equal(res.requested, true);
    assert.equal(res.synced, false);
    assert.equal(res.historyStatus, 'complete');
  } finally {
    delete globalThis.WPP;
    delete globalThis.document;
  }
});

test('sync_chat_history still calls PDO when getMessages(before) returns newer messages at local edge', async () => {
  const chatId = '4@lid';
  const anchor = makeMessage('false_4@lid_10', 1000, 'edge');
  const newer = makeMessage('false_4@lid_20', 2000, 'newer');
  let syncedMsgs = [];
  let pdoCalls = 0;
  globalThis.WPP = {
    isReady: true,
    on: () => {},
    conn: { isMainReady: () => true },
    whatsapp: { MsgStore: { get: id => id === anchor.id ? anchor : null } },
    chat: {
      get: async () => ({ id: { _serialized: chatId }, endOfHistoryTransferType: 0 }),
      // Simulate WhatsApp Web returning newer messages at the local edge before PDO arrives.
      getMessages: async () => [...syncedMsgs, newer]
    },
    webpack: {
      search: pred => {
        const mod = {
          sendPeerDataOperationRequest: async () => {
            pdoCalls++;
            setTimeout(() => { syncedMsgs = [makeMessage('false_4@lid_5', 500, 'older-from-phone')]; }, 20);
          }
        };
        return pred(mod) ? mod : null;
      }
    }
  };
  try {
    const res = await wppAction('sync_chat_history', { chatId, before: anchor.id, waitSeconds: 2, _pollMs: 15 });
    assert.equal(pdoCalls, 1);
    assert.equal(res.requested, true);
    assert.equal(res.synced, true);
    assert.equal(res.alreadyLocal, false);
    assert.equal(res.addedCount, 1);
    assert.equal(res.oldestMessageId, 'false_4@lid_5');
    assert.equal(res.oldestTimestamp, 500);
  } finally {
    delete globalThis.WPP;
  }
});
