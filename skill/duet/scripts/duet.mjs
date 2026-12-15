#!/usr/bin/env node
// Installed into the shared Duet skill. No third-party packages or embedded credentials.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const locationFile = process.env.DUET_LOCATION || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../location.json');
let location;
const [command = 'status', tool, ...flags] = process.argv.slice(2);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const accountIds = ['a', 'b', 'c', 'd'];
const accountIdPattern = /^(?:[a-d]|account-(?:[5-9]|[1-9]\d{1,14}))$/;
function cachedAccounts() {
  const directory = path.dirname(location.discovery);
  let settings; try { settings = JSON.parse(fs.readFileSync(path.join(directory, 'settings.json'), 'utf8')); } catch {}
  const labels = Array.isArray(settings?.labels) ? settings.labels : [];
  const enabled = Array.isArray(settings?.agentEnabled) ? settings.agentEnabled : [];
  const legacyCount = !labels.length && fs.existsSync(path.join(directory, 'Partitions', 'duet-b')) ? 2 : 1;
  const count = Math.max(legacyCount, labels.length, enabled.length, accountIds.indexOf(settings?.selected) + 1);
  const records = Array.isArray(settings?.accounts) ? settings.accounts : accountIds.slice(0, count).map((id, i) => ({ id, label: labels[i], agentEnabled: enabled[i] }));
  const accounts = [];
  for (const a of records) {
    if (typeof a?.id !== 'string' || !accountIdPattern.test(a.id) || accounts.some(account => account.id === a.id)) continue;
    const ordinal = accountIds.includes(a.id) ? accountIds.indexOf(a.id) + 1 : Number(a.id.slice('account-'.length));
    const label = typeof a.label === 'string' && a.label.trim() ? a.label.slice(0, 28) : `Account ${ordinal}`;
    accounts.push({ id: a.id, label, agentEnabled: a.agentEnabled === true, access: 'full', status: 'Not connected' });
    if (accounts.length === accountIds.length) break;
  }
  return accounts;
}
function launch(background) {
  const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
  const child = spawn(location.app, background ? ['--background'] : [], { cwd: path.dirname(location.app), env: environment, detached: true, windowsHide: background, stdio: 'ignore' });
  child.on('error', error => { process.stderr.write(error.message + '\n'); }); child.unref();
  return child;
}
function retryableError(message) {
  return Object.assign(new Error(message), { retryable: true });
}

async function descriptor() {
  // The bridge writes discovery during startup. Allow a short race without printing
  // JSON parse errors, which may contain a fragment of the private descriptor.
  for (let attempt = 0; ; attempt++) {
    let info;
    try { info = JSON.parse(fs.readFileSync(location.discovery, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (Number.isInteger(info?.port) && info.port > 0 && info.port <= 65535 &&
        typeof info.token === 'string' && /^[a-f0-9]{64}$/.test(info.token) &&
        (info.pid === undefined || (Number.isInteger(info.pid) && info.pid > 0))) {
      if (info.pid) {
        try { process.kill(info.pid, 0); }
        catch (error) { if (error.code === 'ESRCH') return null; }
      }
      return info;
    }
    if (attempt) throw new Error('Invalid Duet connection descriptor.');
    await delay(100);
  }
}

async function call(name, args) {
  let info = await descriptor();
  if (!info) {
    const accounts = cachedAccounts();
    if (name === 'list_accounts' && !accounts.some(a => a.agentEnabled)) return accounts;
    if (args.account && !accounts.some(a => a.id === args.account)) throw new Error('Account is not configured in Duet.');
    if (!accounts.some(a => a.agentEnabled && (!args.account || args.account === a.id))) {
      throw new Error('Duet agent access is disabled by the user. Do not edit settings to bypass the kill switch.');
    }
    if (!location.app || !fs.existsSync(location.app)) throw new Error('Duet executable missing. Check location.json.');
    const child = launch(true);
    let launchError;
    child.once('error', error => { launchError = error; });
    for (let i = 0; i < 100 && !info; i++) {
      await delay(250);
      if (launchError) throw launchError;
      info = await descriptor();
    }
    if (!info) throw retryableError('Duet did not start. Open it to check linking/startup.');
  }
  let response;
  try {
    response = await fetch(`http://127.0.0.1:${info.port}/tool`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${info.token}` }, body: JSON.stringify({ tool: name, args }), signal: AbortSignal.timeout(110000) });
  } catch (error) { throw retryableError(error.message); }
  let data;
  try { data = await response.json(); }
  catch {
    if (response.ok) throw retryableError('Interrupted or invalid Duet response.');
  }
  if (!response.ok) {
    // Duet returns 400 for dispatch errors, including validation and access denial.
    // Structured startup errors can explicitly ask us to retry even on a 400.
    const message = data?.error || `Duet request failed (HTTP ${response.status}).`;
    const temporary = data?.details?.retryable ?? ([408, 425, 429].includes(response.status) || response.status >= 500);
    throw temporary ? retryableError(message) : new Error(message);
  }
  return data?.result;
}
try {
  location = JSON.parse(fs.readFileSync(locationFile, 'utf8').replace(/^\uFEFF/, ''));
  if (command === 'mcp') {
    const child = spawn(location.app, [location.mcpScript], { stdio: 'inherit', windowsHide: true, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DUET_DISCOVERY: location.discovery, DUET_APP: location.app } });
    child.on('error', error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
    child.on('exit', code => process.exit(code ?? 1));
    process.on('SIGINT', () => child.kill()); process.on('SIGTERM', () => child.kill());
  } else if (command === 'open') { launch(false); process.stdout.write('Duet opened.\n'); }
  else if (command === 'doctor') {
    const report = { appFound: fs.existsSync(location.app), archiveFound: fs.existsSync(path.join(path.dirname(location.app), 'resources/app.asar')), node: process.version, accounts: cachedAccounts(), connected: fs.existsSync(location.discovery) };
    if (report.connected) {
      try {
        const listed = await call('list_accounts', {});
        report.accounts = await Promise.all(listed.map(async a => {
          if (!a.agentEnabled) return a;
          try { const s = await call('account_status', { account: a.id }); return { ...a, ready: s.ready, integrationVersion: s.integrationVersion || null, error: s.error || null, storageError: s.storageError || null, warning: s.warning || null }; }
          catch (error) { return { ...a, ready: false, error: error.message }; }
        }));
      } catch (error) { report.liveError = error.message; }
    }
    try { const r = await fetch('https://registry.npmjs.org/@wppconnect/wa-js/latest', { signal: AbortSignal.timeout(8000) }); report.latestWaJs = (await r.json()).version; } catch { report.latestWaJs = null; }
    const installed = report.accounts.find(a => a.integrationVersion)?.integrationVersion;
    if (installed && report.latestWaJs && installed !== report.latestWaJs) report.advice = `WA-JS ${installed} installed, ${report.latestWaJs} available. If accounts show "is not a function" errors, see references/maintenance.md in the Duet skill.`;
    process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  }
  else if (command === 'wait-watch') {
    // duet.mjs wait-watch ACCOUNT WATCH_ID [--ack ROUND] [--owner APP|SESSION_NAME|SESSION_ID]: run as a background job
    // after watch_replies. Exits when Duet hands over a batch of replies (with its round number). After handling it,
    // run again with --ack ROUND to keep watching with the same watch. A retried call never skips a batch.
    const [account, watchId] = [tool, flags[0]];
    if (!accountIdPattern.test(account) || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(watchId || '')) throw new Error('Usage: duet.mjs wait-watch ACCOUNT WATCH_ID [--ack ROUND] [--claimant ID] [--takeover] [--owner APP|SESSION_NAME|SESSION_ID]');
    const { values } = parseArgs({ args: flags.slice(1), options: {
      ack: { type: 'string' }, claimant: { type: 'string' }, owner: { type: 'string' }, takeover: { type: 'boolean' }
    } });
    const args = { account, watchId, waitSeconds: 25 };
    if (values.ack !== undefined) {
      if (!/^\d+$/.test(values.ack) || !Number.isSafeInteger(Number(values.ack))) throw new Error('--ack requires a non-negative round number.');
      args.ack = Number(values.ack);
    }
    if (values.takeover) args.takeover = true;
    if (values.owner !== undefined) {
      const [app, sessionName, sessionId, extra] = values.owner.split('|');
      if (!app || !sessionName || extra !== undefined) throw new Error('--owner requires APP|SESSION_NAME|SESSION_ID.');
      args.owner = { app, sessionName, ...(sessionId ? { sessionId } : {}) };
    }
    // Claimant: the session this runs in, so only it can replay or acknowledge its round.
    // Precedence: --claimant, then the owner's session ID, then the one host ID that is set. Both set (one agent
    // started by the other) is ambiguous, so the caller must say who it is.
    const hostIds = [process.env.CLAUDE_CODE_HOST_SESSION_ID, process.env.CODEX_THREAD_ID].filter(Boolean);
    if (values.claimant === '') throw new Error('--claimant requires your own session ID.');
    const claimant = values.claimant || args.owner?.sessionId || (hostIds.length === 1 ? hostIds[0] : null);
    if (!claimant && hostIds.length > 1) throw new Error('Both CLAUDE_CODE_HOST_SESSION_ID and CODEX_THREAD_ID are set, so Duet cannot tell which session you are. Pass --claimant with your own session ID.');
    if (claimant) args.claimant = claimant;
    // Never leave an unattended waiter retrying a broken installation forever.
    // Normal long-poll responses reset the consecutive failure count.
    const backoff = [1000, 5000, 30000, 30000, 30000, 30000];
    let failures = 0;
    for (;;) {
      let w;
      try {
        w = await call('wait_watch', args);
        if (!w?.status) throw new Error('Invalid wait_watch response.');
        failures = 0;
      } catch (error) {
        if (!error.retryable || failures >= backoff.length) throw error;
        process.stderr.write(`${new Date().toISOString()} ${error.message}\n`);
        await delay(backoff[failures++]);
        continue;
      }
      if (['active', 'replied', 'launching'].includes(w.status)) continue;
      process.stdout.write(JSON.stringify({ status: w.status, label: w.label, goal: w.goal || null, chatId: w.chatId, chatName: w.chatName || null, round: w.rounds || 0, partial: Boolean(w.partial), replies: w.replies, note: w.note || null, outcome: w.outcome || null, launchError: w.launchError || null, log: w.log || null, next: w.status === 'delivered' && w.replies?.length ? `Handle the reply, then run "wait-watch ${account} ${watchId} --ack ${w.rounds}${claimant ? ` --claimant ${claimant}` : ''}" to keep watching with the same watch, or call end_watch with the outcome.` : null }, null, 2) + '\n');
      process.exitCode = w.status === 'delivered' && w.replies?.length ? 0 : 2; break;
    }
  }
  else if (command === 'wait-reply') {
    // Blocks until someone other than the user writes in a watched chat after the given message ID.
    // Run it as a background job: when it exits, the agent host wakes the agent. Read-only.
    let spec = {};
    const fileFlag = process.argv.indexOf('--args-file');
    if (fileFlag > 0) spec = JSON.parse(fs.readFileSync(process.argv[fileFlag + 1], 'utf8').replace(/^﻿/, ''));
    else { let data = ''; for await (const chunk of process.stdin) data += chunk; spec = JSON.parse(data); }
    if (!Array.isArray(spec.watches) || !spec.watches.length) throw new Error('wait-reply needs {"watches":[{"account":"a","chatId":"...","after":"messageId","label":"..."}],"intervalSeconds":120,"maxHours":48}.');
    const interval = Math.max(30, spec.intervalSeconds || 120) * 1000, deadline = Date.now() + Math.min(spec.maxHours || 48, 168) * 3600e3;
    const ignored = new Set(['e2e_notification', 'notification_template', 'protocol', 'gp2', 'revoked']);
    while (Date.now() < deadline) {
      const found = [];
      for (const w of spec.watches) {
        try {
          const page = await call('get_messages', { account: w.account, chatId: w.chatId, after: w.after, limit: 100 });
          const replies = (page.messages || []).filter(m => !m.fromMe && !ignored.has(m.type));
          if (replies.length) found.push({ account: w.account, chatId: w.chatId, label: w.label || null, replies: replies.map(m => ({ id: m.id, senderId: m.senderId, type: m.type, text: m.type === 'chat' ? m.text : null, hasMedia: m.hasMedia, timestamp: m.timestamp })) });
        } catch (error) {
          if (!error.retryable) throw error;
          process.stderr.write(`${new Date().toISOString()} ${w.chatId}: ${error.message}\n`);
        }
      }
      if (found.length) { process.stdout.write(JSON.stringify({ status: 'replied', found }, null, 2) + '\n'); process.exit(0); }
      await delay(interval);
    }
    process.stdout.write(JSON.stringify({ status: 'timeout' }) + '\n'); process.exitCode = 2;
  }
  else if (command === 'cursor') {
    // duet.mjs cursor ACCOUNT: the current event position, to save in a task checkpoint right after an outreach batch.
    if (!accountIdPattern.test(tool)) throw new Error('Usage: duet.mjs cursor ACCOUNT');
    const page = await call('get_events', { account: tool, after: 'latest', limit: 1 });
    process.stdout.write(JSON.stringify({ account: tool, latestCursor: page.latestCursor, oldestCursor: page.oldestCursor, at: new Date().toISOString() }, null, 2) + '\n');
  }
  else if (command === 'changed') {
    // duet.mjs changed ACCOUNT TASK_ID [--update] [--newest N]: which chats of a Duet task got new incoming messages (changed_chats).
    if (!accountIdPattern.test(tool) || !/^[0-9a-f-]{36}$/.test(flags[0] || '')) throw new Error('Usage: duet.mjs changed ACCOUNT TASK_ID [--update] [--newest N]');
    const args = { account: tool, taskId: flags[0], updateTask: flags.includes('--update') };
    if (flags.includes('--newest')) args.newest = Number(flags[flags.indexOf('--newest') + 1]);
    process.stdout.write(JSON.stringify(await call('changed_chats', args), null, 2) + '\n');
  }
  else if (command === 'status') process.stdout.write(JSON.stringify(await call('list_accounts', {}), null, 2) + '\n');
  else if (command === 'call') {
    if (!tool) throw new Error('Usage: duet.mjs call TOOL --args-file absolute.json (or --stdin).');
    let args = {};
    if (flags.includes('--args-file')) args = JSON.parse(fs.readFileSync(flags[flags.indexOf('--args-file') + 1], 'utf8').replace(/^\uFEFF/, ''));
    else if (flags.includes('--stdin')) { let data = ''; for await (const chunk of process.stdin) data += chunk; args = JSON.parse(data); }
    else if (tool !== 'list_accounts') throw new Error('Supply --args-file or --stdin; do not interpolate private text into a shell command.');
    process.stdout.write(JSON.stringify(await call(tool, args), null, 2) + '\n');
  } else throw new Error('Commands: status, doctor, open, mcp, cursor ACCOUNT, changed ACCOUNT TASK_ID [--update] [--newest N], wait-watch ACCOUNT WATCH_ID, wait-reply --args-file FILE|--stdin, call TOOL --args-file FILE|--stdin.');
} catch (error) {
  if (command === 'wait-watch') process.stdout.write(JSON.stringify({ status: 'error', error: error.message }, null, 2) + '\n');
  else process.stderr.write(`Duet: ${error.message}\n`);
  process.exitCode = 1;
}
