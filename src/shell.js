let current, toastTimer, draftKey = '', draftsSeeded = false;
const $ = id => document.getElementById(id);
const accountElements = new Map();
const seenDrafts = new Set();
const SVG_NS = 'http://www.w3.org/2000/svg';
// Static icon paths (24px grid). Chat data never reaches these.
const ICONS = {
  send: ['M20 4 9.5 14.5', 'M20 4l-6.5 16-4-5.5L4 10.5Z'],
  copy: ['M10.5 8.5h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2Z', 'M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2'],
  dismiss: ['m7 7 10 10m0-10L7 17'],
  open: ['M14 4.5h5.5V10', 'M19.5 4.5 11 13', 'M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4'],
  info: ['M12 11v5', 'M12 7.8v.2', 'M12 20.5a8.5 8.5 0 1 0 0-17 8.5 8.5 0 0 0 0 17Z'],
  alert: ['M12 8.5v4.5', 'M12 16v.2', 'M10.3 4.5 3.2 17a2 2 0 0 0 1.7 3h14.2a2 2 0 0 0 1.7-3L13.7 4.5a2 2 0 0 0-3.4 0Z']
};
const STATUS = {
  prepared: ['Ready', 'Waiting for your review'],
  attempted: ['Sending', 'Send in progress. Do not retry.'],
  submitted: ['Submitted', 'WhatsApp returned a message ID. Use message_status for delivery and read receipts.'],
  uncertain: ['Check chat', 'The result is uncertain. Inspect the conversation before doing anything else.']
};

function element(tag, text, className) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (className) e.className = className; return e; }
function svg(viewBox, className) { const s = document.createElementNS(SVG_NS, 'svg'); s.setAttribute('viewBox', viewBox); s.setAttribute('aria-hidden', 'true'); s.setAttribute('class', className); return s; }
function shape(parent, tag, attributes) { const e = document.createElementNS(SVG_NS, tag); for (const [k, v] of Object.entries(attributes)) e.setAttribute(k, v); parent.append(e); return e; }
function icon(name) { const s = svg('0 0 24 24', 'icon'); for (const d of ICONS[name]) shape(s, 'path', { d }); return s; }
function iconButton(label, name, className) { const b = element('button', undefined, className); b.append(icon(name), element('span', label)); return b; }
const clock = ms => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
const initial = label => (Array.from(String(label || '').trim())[0] || '?').toUpperCase();
// Two-character initials when accounts share the same first letter.
function monogram(a, accounts) {
  const first = initial(a.label);
  if (accounts.filter(b => initial(b.label) === first).length < 2) return first;
  const chars = Array.from(String(a.label).trim());
  return first + (chars.length > 1 ? chars[chars.length - 1].toUpperCase() : a.id.toUpperCase());
}
function statusTone(status) {
  if (/^(linked|test fixture)$/i.test(status)) return 'ok';
  if (/fail|error|needed/i.test(status)) return 'error';
  if (/link|qr/i.test(status)) return 'attention';
  return 'loading';
}

// Native WhatsApp views paint over the workspace, so notices live inside the rail or the drawer.
function placeToast() {
  if (!current) return;
  $('toast').dataset.host = current.panel ? 'drawer' : current.railCollapsed ? 'rail-compact' : 'rail';
}
function toast(text, tone = 'info') {
  const t = $('toast');
  t.replaceChildren(icon(tone === 'error' ? 'alert' : 'info'), element('span', text, 'toast-text'));
  t.dataset.tone = tone; t.title = text; placeToast();
  t.hidden = true; void t.offsetWidth; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, tone === 'error' ? 9000 : 5000);
}
$('toast').onclick = () => { $('toast').hidden = true; clearTimeout(toastTimer); };

async function action(name, args = {}) {
  try { render(await window.duet.action(name, args)); return true; }
  catch (error) { toast(error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''), 'error'); return false; }
}

function setSettingsOpen(group, open) {
  group.querySelector('.account-settings').hidden = !open;
  group.querySelector('.account-menu-toggle').setAttribute('aria-expanded', String(open));
}
function createAccount(a) {
  const group = $('account-template').content.firstElementChild.cloneNode(true);
  group.dataset.account = a.id;
  const find = selector => group.querySelector(selector);
  const settings = find('.account-settings'); settings.id = `settings-${a.id}`;
  const menu = find('.account-menu-toggle'); menu.setAttribute('aria-controls', settings.id);
  menu.onclick = () => setSettingsOpen(group, settings.hidden);
  settings.addEventListener('keydown', e => { if (e.key === 'Escape') { setSettingsOpen(group, false); menu.focus(); } });
  find('.account-card').onclick = () => action('select', { account: a.id });
  find('.avatar-photo').onerror = event => { event.currentTarget.hidden = true; };
  find('.agent-toggle').id = `mcp-${a.id}`;
  find('.agent-label').htmlFor = `mcp-${a.id}`;
  find('.agent-toggle').onchange = async e => { const input = e.target; input.disabled = true; await action('agentAccess', { account: a.id, enabled: input.checked }); input.disabled = false; render(current); };
  find('.copy-config').onclick = async () => { if (await action('copyConfig')) toast('MCP configuration copied. Only accounts with MCP access on can be reached.'); };
  const nameInput = find('.name-input'), save = find('.save-name');
  nameInput.id = `name-${a.id}`; find('.name-label').htmlFor = nameInput.id;
  nameInput.oninput = () => { nameInput.dataset.dirty = 'true'; save.disabled = !nameInput.value.trim() || nameInput.value.trim() === currentLabel(a.id); };
  save.onclick = async () => { if (await action('rename', { account: a.id, label: nameInput.value })) { delete nameInput.dataset.dirty; render(current); toast('Account name saved.'); } };
  nameInput.onkeydown = e => {
    if (e.key === 'Enter' && !save.disabled) save.click();
    if (e.key === 'Escape') { delete nameInput.dataset.dirty; nameInput.value = currentLabel(a.id); save.disabled = true; e.stopPropagation(); }
  };
  find('.reload').onclick = () => action('reload', { account: a.id });
  const remove = find('.delete-account');
  remove.onclick = async () => {
    remove.disabled = true;
    try {
      if (await action('removeAccount', { account: a.id }) && !accountElements.has(a.id)) {
        const target = accountElements.get(current.selected)?.querySelector('.account-card') || $('add-account');
        target.focus();
        toast('Account deleted from Duet.');
      }
    } finally {
      remove.disabled = false;
    }
  };
  $('account-nav').append(group); accountElements.set(a.id, group); return group;
}
const currentLabel = id => current.accounts.find(a => a.id === id).label;

function renderAccount(s, a) {
  const group = accountElements.get(a.id) || createAccount(a), find = selector => group.querySelector(selector);
  const prepared = needsCount(s, a.id);
  const isSelected = s.selected === a.id;
  group.classList.toggle('selected', isSelected);
  group.classList.toggle('agent-enabled', a.agentEnabled);
  group.dataset.status = statusTone(a.status);
  find('.avatar-initials').textContent = monogram(a, s.accounts);
  const photo = find('.avatar-photo');
  if (a.profilePhoto && photo.getAttribute('src') !== a.profilePhoto) {
    photo.src = a.profilePhoto;
    photo.hidden = false;
  } else if (!a.profilePhoto) {
    photo.hidden = true;
    photo.removeAttribute('src');
  }
  const card = find('.account-card');
  card.title = [a.label, a.status, a.agentEnabled ? 'MCP on' : '', prepared ? `${prepared} ${prepared === 1 ? 'thing needs' : 'things need'} you` : ''].filter(Boolean).join(' · ');
  card.setAttribute('aria-label', `Select ${a.label}`);
  card.setAttribute('aria-pressed', String(isSelected));
  find('.account-menu-toggle').setAttribute('aria-label', `Settings for ${a.label}`);
  find('.account-menu-toggle').title = `Settings for ${a.label}`;
  find('.account-label').textContent = a.label;
  find('.account-state').textContent = a.status;
  find('.agent-toggle').checked = a.agentEnabled;
  find('.agent-toggle').setAttribute('aria-label', `Enable MCP access for ${a.label}`);
  find('.access-note').textContent = a.agentEnabled ? 'Full access is on. Agents can read and act across chats until you turn this off.' : 'Agents cannot access this account. The switch stays off until you turn it on.';

  const chat = find('.current-chat');
  chat.classList.toggle('is-empty', !a.currentChat);
  chat.title = a.currentChat || '';
  find('.current-chat-name').textContent = a.currentChat || 'No conversation open';
  const nameInput = find('.name-input');
  if (document.activeElement !== nameInput && !nameInput.dataset.dirty) { nameInput.value = a.label; find('.save-name').disabled = true; }
  find('.account-draft-count').textContent = prepared;
  find('.account-draft-count').hidden = prepared === 0;
}

function emptyGlyph() {
  const s = svg('0 0 96 68', 'empty-glyph');
  shape(s, 'path', { class: 'bubble-a', d: 'M16 6h34a10 10 0 0 1 10 10v12a10 10 0 0 1-10 10H26l-10 8v-8a10 10 0 0 1-10-10V16A10 10 0 0 1 16 6Z' });
  shape(s, 'path', { class: 'bubble-b', d: 'M46 24h34a10 10 0 0 1 10 10v12a10 10 0 0 1-10 10v8l-10-8H46a10 10 0 0 1-10-10V34a10 10 0 0 1 10-10Z' });
  for (const [i, cx] of [52, 63, 74].entries()) shape(s, 'circle', { class: `typing typing-${i + 1}`, cx, cy: 40, r: 2.2 });
  return s;
}
function emptyState(account, compact) {
  const box = element('div', undefined, `empty-drafts${compact ? ' compact' : ''}`);
  if (!compact) box.append(emptyGlyph());
  box.append(element('div', compact ? 'Nothing needs you' : 'Nothing going on', 'empty-title'));
  if (!compact) box.append(element('p', `When an agent prepares a reply or watches a chat for ${account.label}, it shows up here: what it is doing, for whom and until when.`));
  if (!account.agentEnabled && !compact) {
    const hint = element('div', undefined, 'empty-hint');
    const open = element('button', 'Turn it on in account settings', 'text-button');
    open.onclick = openSelectedSettings;
    hint.append(element('span', `MCP access is off for ${account.label}.`), open);
    box.append(hint);
  }
  return box;
}

function draftCard(d, account) {
  const card = element('article', undefined, 'draft');
  card.dataset.status = d.status;
  if (!seenDrafts.has(d.id)) { seenDrafts.add(d.id); if (draftsSeeded) card.classList.add('is-new'); }
  const [statusLabel, statusTitle] = STATUS[d.status] || [d.status, ''];
  const pill = element('span', statusLabel, 'draft-status'); pill.title = statusTitle;
  const head = element('header', undefined, 'draft-head');
  let title = element('div', d.chat, 'draft-title');
  if (d.chatId) {
    // The contact name opens that chat in WhatsApp on the draft's account.
    title = element('button', undefined, 'draft-title open-chat');
    title.append(element('span', d.chat), icon('open'));
    title.title = `Open the chat with ${d.chat}`;
    title.onclick = async () => { title.disabled = true; await action('openDraftChat', { id: d.id }); title.disabled = false; };
  }
  head.append(title, pill);
  const body = element('div', d.text, 'draft-body');
  card.append(head, element('div', `${account.label} · ${clock(d.created)}`, 'draft-meta'), body);
  if (d.text.length > 420 || d.text.split('\n').length > 8) {
    body.classList.add('clamped');
    const more = element('button', 'Show full reply', 'text-button more');
    more.setAttribute('aria-expanded', 'false');
    more.onclick = () => { const open = body.classList.toggle('clamped') === false; more.textContent = open ? 'Show less' : 'Show full reply'; more.setAttribute('aria-expanded', String(open)); };
    card.append(more);
  }
  const buttons = element('div', undefined, 'draft-actions');
  if (d.status === 'prepared') {
    const send = iconButton('Send reply', 'send', 'primary');
    send.title = 'You will confirm the exact text and contact before it is sent';
    send.onclick = async () => { send.disabled = true; card.classList.add('busy'); await action('sendDraft', { id: d.id }); send.disabled = false; card.classList.remove('busy'); };
    buttons.append(send);
  }
  const copy = iconButton('Copy', 'copy', 'ghost-button copy');
  copy.onclick = async () => { if (await action('copyDraft', { id: d.id })) toast('Reply copied to the clipboard.'); };
  const dismiss = iconButton('Dismiss', 'dismiss', 'ghost-button dismiss');
  dismiss.title = 'Remove this reply from the list';
  dismiss.onclick = () => action('dismissDraft', { id: d.id });
  buttons.append(copy, dismiss); card.append(buttons);
  return card;
}
// Agent activity: everything below comes from Duet's own records (watches, drafts, the action journal).
let earlierOpen = false;
const TOOL_LABEL = { send_text: 'Sent', send_file: 'Sent a file', react_message: 'Reacted', edit_message: 'Edited a message', delete_message: 'Deleted a message', forward_message: 'Forwarded', chat_action: 'Changed the chat', group_action: 'Changed the group', save_contact: 'Saved a contact' };
const ms = iso => iso ? Date.parse(iso) : 0;
function left(iso) {
  const m = Math.max(0, Math.round((ms(iso) - Date.now()) / 60000));
  if (m < 60) return `${m} min left`;
  const h = Math.floor(m / 60), r = m % 60;
  return h < 24 ? `${h} h${r ? ` ${r} min` : ''} left` : `${Math.round(h / 24)} days left`;
}
const until = iso => { const d = new Date(ms(iso)); return d.toDateString() === new Date().toDateString() ? clock(ms(iso)) : d.toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }); };
function accountActivity(s, accountId) {
  const act = s.activity || { watches: [], actions: [] };
  return { watches: act.watches.filter(w => w.account === accountId), actions: act.actions.filter(o => o.account === accountId) };
}
function needsCount(s, accountId) {
  const { watches, actions } = accountActivity(s, accountId);
  return s.drafts.filter(d => d.account === accountId && ['prepared', 'attempted', 'uncertain'].includes(d.status)).length + watches.filter(w => w.needsYou).length + actions.filter(o => ['uncertain', 'attempting'].includes(o.status)).length;
}
function chatButton(name, onclick, className = 'draft-title open-chat') {
  const b = element('button', undefined, className);
  b.append(element('span', name), icon('open'));
  b.title = `Open the chat with ${name}`;
  b.onclick = async () => { b.disabled = true; await onclick(); b.disabled = false; };
  return b;
}
function ownerChip(w) {
  if (!w.ownerLink) {
    const chip = element('span', w.owner ? w.ownerText : 'An agent', 'owner');
    if (w.owner) chip.title = `Find "${w.owner.sessionName}" in ${w.owner.app === 'claude' ? 'Claude' : w.owner.app === 'codex' ? 'Codex' : w.owner.app === 'antigravity' ? 'Antigravity' : 'your agent app'}`;
    return chip;
  }
  const b = element('button', undefined, 'owner owner-link');
  b.append(element('span', w.ownerText), icon('open'));
  b.title = 'Open the session that is watching';
  b.onclick = () => action('openWatchOwner', { id: w.id });
  return b;
}
function watchState(w) {
  const who = w.chatName;
  if (w.launchError) return [`${who} replied, but no agent is waiting and none could be started. Open the chat to answer, or ask an agent.`, 'Needs you'];
  if (w.status === 'replied' && w.onReply === 'wake_only' && !w.waiting) return [`${who} replied. No session is listening.`, 'Needs you'];
  if (w.status === 'active' && w.incoming) return [`${who} is writing (${w.incoming} new). The agent gets all of it once they stop.`, 'Writing'];
  if (w.status === 'active' && w.checkError) return [`Duet could not check this chat just now (${w.checkError}). It keeps trying.`, 'Watching'];
  if (w.status === 'active') return [w.waiting ? 'Waiting for a reply. The session is listening.' : w.onReply === 'wake_only' ? 'Waiting for a reply. No session is listening; you will be notified.' : 'Waiting for a reply. No session is listening; Duet will start an agent.', 'Watching'];
  if (w.status === 'replied') return ['Reply in. Waking the agent.', 'Reply in'];
  if (w.status === 'delivered' && w.idle) return [`Handed to the agent at ${clock(ms(w.deliveredAt))}, but it has not come back. Open the chat to check, or stop the watch.`, 'Needs you'];
  if (w.status === 'launching') return ['Starting a new agent for this reply.', 'Agent on it'];
  if (w.status === 'delivered') return [`Handed to the agent at ${clock(ms(w.deliveredAt))}${w.rounds > 1 ? ` (round ${w.rounds})` : ''}. It is on it.`, 'Agent on it'];
  if (w.status === 'launched') return [`No session was waiting, so Duet started a new agent at ${clock(ms(w.launchedAt))}.`, 'Agent on it'];
  return ['', w.status];
}
function watchCard(w) {
  const card = element('article', undefined, 'draft watch');
  card.dataset.state = w.needsYou ? 'needs' : w.status;
  const [sentence, label] = watchState(w);
  const head = element('header', undefined, 'draft-head');
  head.append(chatButton(w.chatName, () => action('openWatchChat', { id: w.id })), element('span', label, 'draft-status'));
  const meta = element('div', undefined, 'draft-meta watch-meta');
  meta.append(ownerChip(w), element('span', `until ${until(w.expiresAt)} · ${left(w.expiresAt)}`));
  const goal = element('div', w.goal, 'draft-body watch-goal');
  const state = element('div', sentence, 'watch-state');
  const buttons = element('div', undefined, 'draft-actions');
  const stop = iconButton('Stop watching', 'dismiss', 'ghost-button dismiss');
  stop.title = 'Stop this watch. The agent is not told; it sees the watch as cancelled next time it checks.';
  stop.onclick = () => action('stopWatch', { id: w.id });
  buttons.append(stop);
  card.append(head, meta, goal, state, buttons);
  return card;
}
function uncertainRow(o) {
  const card = element('article', undefined, 'draft watch');
  card.dataset.state = 'needs';
  const head = element('header', undefined, 'draft-head');
  const name = o.summary?.chatName || o.summary?.chatId || 'A chat';
  head.append(o.summary?.chatId ? chatButton(name, () => action('openChat', { account: o.account, chatId: o.summary.chatId })) : element('div', name, 'draft-title'), element('span', o.status === 'attempting' ? 'Sending' : 'Check chat', 'draft-status'));
  card.append(head, element('div', o.status === 'attempting' ? `${TOOL_LABEL[o.tool] || o.tool} in progress since ${clock(ms(o.at))}. Do not retry it.` : `${TOOL_LABEL[o.tool] || o.tool} at ${clock(ms(o.at))}, but Duet could not confirm it went through. Look at the chat before anyone tries again.`, 'watch-state'));
  if (o.summary?.text) card.append(element('div', o.summary.text, 'draft-body watch-goal'));
  return card;
}
// One compact line per finished thing, newest first.
function earlierRow({ title, chat, detail, meta, tone, hide }) {
  const row = element('div', undefined, 'activity-row');
  row.dataset.tone = tone || 'done';
  const text = element('div', undefined, 'activity-text');
  // Name on its own line, then what happened, then who/when, so nothing truncates the name.
  text.append(chat || element('div', title, 'activity-title'));
  if (detail) text.append(element('div', detail, 'activity-detail'));
  if (meta) text.append(element('div', meta, 'activity-meta'));
  row.append(element('span', '', 'activity-dot'), text);
  if (hide) { const x = element('button', undefined, 'icon-button activity-hide'); x.append(icon('dismiss')); x.title = 'Remove from the list'; x.setAttribute('aria-label', 'Remove from the list'); x.onclick = hide; row.append(x); }
  return row;
}
const WATCH_END = { ended: ['done', 'Done'], expired: ['quiet', 'Ended, no more time'], cancelled: ['quiet', 'Stopped'] };
function renderDrafts(s, selected) {
  const drafts = s.drafts.filter(d => d.account === s.selected);
  const { watches, actions } = accountActivity(s, s.selected);
  const pending = drafts.filter(d => ['prepared', 'attempted', 'uncertain'].includes(d.status)).reverse();
  const needsWatches = watches.filter(w => w.needsYou), uncertain = actions.filter(o => ['uncertain', 'attempting'].includes(o.status));
  const live = watches.filter(w => w.live && !w.needsYou);
  const needs = pending.length + needsWatches.length + uncertain.length;
  $('draft-count').textContent = needs;
  $('draft-count').classList.toggle('has-items', needs > 0);
  const minute = Math.floor(Date.now() / 60000);
  const nextKey = JSON.stringify([drafts, watches, actions, s.selected, selected.label, selected.agentEnabled, earlierOpen, minute]);
  if (nextKey === draftKey) return;
  draftKey = nextKey;
  const list = $('drafts');
  list.replaceChildren();
  const section = (label, count) => { const h = element('div', undefined, 'eyebrow drafts-divider section-head'); h.append(element('span', label), element('span', String(count), 'section-count')); list.append(h); };
  if (needs) {
    section('Needs you', needs);
    for (const w of needsWatches) list.append(watchCard(w));
    for (const o of uncertain) list.append(uncertainRow(o));
    for (const d of pending) list.append(draftCard(d, selected));
  }
  if (live.length) { section('Watching', live.length); for (const w of live) list.append(watchCard(w)); }
  // Finished items, collapsed by default so the drawer stays tidy.
  const earlier = [
    ...drafts.filter(d => !['prepared', 'attempted', 'uncertain'].includes(d.status) && Date.now() - (d.handledAt || d.created) < 24 * 3600e3).map(d => ({ at: d.handledAt || d.created, row: () => earlierRow({ chat: d.chatId ? chatButton(d.chat, () => action('openDraftChat', { id: d.id }), 'activity-title open-chat') : null, title: d.chat, detail: `Your reply: ${d.text}`, meta: `${(STATUS[d.status] || [d.status])[0]} · ${clock(ms(d.created))}`, tone: d.status === 'uncertain' ? 'warn' : 'done', hide: () => action('dismissDraft', { id: d.id }) }) })),
    ...watches.filter(w => !w.live).map(w => ({ at: ms(w.endedAt || w.expiresAt), row: () => earlierRow({ chat: chatButton(w.chatName, () => action('openWatchChat', { id: w.id }), 'activity-title open-chat'), detail: w.outcome ? `${WATCH_END[w.status]?.[1] || w.status}: ${w.outcome}` : w.goal, meta: `${w.ownerText} · ${clock(ms(w.endedAt || w.expiresAt))}`, tone: WATCH_END[w.status]?.[0], hide: () => action('hideActivity', { kind: 'watch', id: w.id }) }) })),
    ...actions.filter(o => !['uncertain', 'attempting'].includes(o.status)).map(o => ({ at: ms(o.at), row: () => earlierRow({ chat: o.summary?.chatId ? chatButton(o.summary.chatName || o.summary.chatId, () => action('openChat', { account: o.account, chatId: o.summary.chatId }), 'activity-title open-chat') : null, title: o.summary ? TOOL_LABEL[o.tool] || o.tool : `${TOOL_LABEL[o.tool] || o.tool} (details not recorded)`, detail: o.summary ? [TOOL_LABEL[o.tool] || o.tool, o.summary.text ? `“${o.summary.text}”` : o.summary.file || o.summary.emoji || ''].filter(Boolean).join(': ') : null, meta: `Agent · ${clock(ms(o.at))}`, tone: o.status === 'completed' ? 'done' : 'warn', hide: () => action('hideActivity', { kind: 'action', id: o.id }) }) }))
  ].sort((x, y) => y.at - x.at).slice(0, 25);
  if (!needs && !live.length) list.append(emptyState(selected, earlier.length > 0));
  if (earlier.length) {
    const toggle = element('button', undefined, 'eyebrow drafts-divider section-head earlier-toggle');
    toggle.append(element('span', 'Last 24 hours'), element('span', String(earlier.length), 'section-count'), element('span', earlierOpen ? 'Hide' : 'Show', 'earlier-action'));
    toggle.setAttribute('aria-expanded', String(earlierOpen));
    toggle.onclick = () => { earlierOpen = !earlierOpen; draftKey = ''; renderDrafts(current, selected); };
    list.append(toggle);
    if (earlierOpen) { const box = element('div', undefined, 'activity-list'); for (const e of earlier) box.append(e.row()); list.append(box); }
  }
  draftsSeeded = true;
}
// Keep "time left" honest without a state change.
setInterval(() => { if (current) { const selected = current.accounts.find(a => a.id === current.selected); if (selected) renderDrafts(current, selected); } }, 30000);

function render(s) {
  current = s;
  document.body.classList.toggle('panel-open', s.panel);
  document.body.classList.toggle('rail-collapsed', s.railCollapsed);
  const collapseLabel = s.railCollapsed ? 'Expand sidebar' : 'Collapse sidebar';
  $('collapse-sidebar').setAttribute('aria-label', collapseLabel);
  $('collapse-sidebar').title = collapseLabel;
  $('agent-panel').hidden = !s.panel;
  $('agent-panel').dataset.account = s.selected || '';
  $('open-panel').setAttribute('aria-expanded', String(s.panel));
  $('add-account').hidden = s.accounts.length >= s.accountLimit;
  document.querySelector('.view-controls').hidden = s.accounts.length < 2;
  $('split-mode').classList.toggle('active', s.mode === 'split');
  $('single-mode').classList.toggle('active', s.mode === 'single');
  $('split-mode').setAttribute('aria-pressed', String(s.mode === 'split'));
  $('single-mode').setAttribute('aria-pressed', String(s.mode === 'single'));
  const enabled = s.accounts.filter(a => a.agentEnabled).length;
  $('agent-status').textContent = enabled ? `MCP on · ${enabled} of ${s.accounts.length}` : 'MCP access off';
  $('agent-indicator').classList.toggle('on', enabled > 0);
  $('agent-indicator').parentElement.title = enabled ? `MCP access on for ${enabled} of ${s.accounts.length} accounts` : 'MCP access is off for all accounts';
  const total = s.accounts.reduce((n, a) => n + needsCount(s, a.id), 0);
  $('total-count').textContent = total;
  $('total-count').classList.toggle('has-items', total > 0);
  $('open-panel').title = total ? `Agent activity · ${total} ${total === 1 ? 'needs' : 'need'} you` : 'Agent activity';
  $('version').textContent = `v${s.version}`;
  for (const [id, group] of accountElements) {
    if (!s.accounts.some(a => a.id === id)) { group.remove(); accountElements.delete(id); }
  }
  for (const a of s.accounts) renderAccount(s, a);
  const selected = s.accounts.find(a => a.id === s.selected);
  $('no-accounts').hidden = Boolean(selected);
  $('selected-settings').disabled = !selected;
  $('open-panel').disabled = !selected;
  placeToast();
  if (!selected) return;
  $('selected-settings').title = `Settings for ${selected.label}`;
  $('selected-settings').setAttribute('aria-label', `Settings for ${selected.label}`);
  $('reply-account').textContent = selected.label;
  renderDrafts(s, selected);
}

async function openSelectedSettings() {
  if (!await action('sidebar', { collapsed: false })) return;
  const group = accountElements.get(current.selected);
  if (!group) return;
  setSettingsOpen(group, true);
  group.querySelector('.account-settings').scrollIntoView({ block: 'nearest' });
  group.querySelector('.agent-toggle').focus();
}
$('split-mode').onclick = () => action('mode', { mode: 'split' });
$('single-mode').onclick = () => action('mode', { mode: 'single' });
$('add-account').onclick = async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    if (await action('addAccount')) accountElements.get(current.selected)?.querySelector('.account-card').focus();
  } finally {
    button.disabled = false;
  }
};
$('open-panel').onclick = () => action('panel', { open: !current.panel });
$('close-panel').onclick = () => action('panel', { open: false });
$('collapse-sidebar').onclick = () => action('sidebar', { collapsed: !current.railCollapsed });
$('selected-settings').onclick = openSelectedSettings;
window.duet.onState(render);
window.duet.state().then(render).catch(e => toast(e.message, 'error'));
