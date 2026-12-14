/**
 * Telegram remote for the Agent Hub. Runs inside the background service, so it keeps working through account
 * switches (unlike sessions bound to one Claude account).
 *
 *  • Only the paired Telegram user is answered; everyone else is ignored.
 *  • Every Claude chat (any tab, any window, any folder) can be listed, read, sent a prompt, screenshotted.
 *  • In a group with Topics, each chat gets its own topic; in a direct chat, replies are routed by reply-to.
 *  • A prompt goes into the chat's open tab (typed + Enter, delivery checked); otherwise, or if the chat belongs
 *    to another account than the active one, it runs in the background (continuing in a copy when needed) and
 *    the copy is opened in a tab of that folder's window afterwards.
 *  • After an account switch, chats that were cut off mid-reply continue in a copy automatically.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA } from '../paths.mjs';
import { readJson, writeJsonAtomic, sleep, fmtTime, fmtDur } from '../util.mjs';
import { loadConfig, loadState, loadAccounts, saveConfig, appendLog, hubEnabled } from '../store.mjs';
import { bus, getAgent, createAgent, patchAgent, listAgents } from '../hub/store.mjs';
import { call, sendFile, esc, chunks } from './tg.mjs';
import { listSessions, getSession, readChat, readHookEvents, hookEventsEnd, forkOrigin, forksOf, openDialog } from './sessions.mjs';
import { listWindows, windowFor, windowFolderName, typeIntoTab, pressKeys, screenshot, ideCommand } from './ide.mjs';

export const TG_FILE = path.join(DATA, 'telegram.json');
const CONTINUE_PROMPT = 'Your previous turn was cut off because the Claude account switched. Continue exactly where you stopped.';

const DEFAULTS = {
  enabled: true,
  mode: 'tab', // 'tab': type into the open tab when possible; 'background': always run in the background
  replies: true, // send each finished reply of every chat
  autoContinue: true, // after an account switch, continue cut-off chats in a copy
  permission: 'ask', // background runs: edits allowed, everything else asks in Telegram ('edit' | 'full' for no questions)
};

// ───────────── state ─────────────
let S = null;
function load() {
  if (!S) S = { ...DEFAULTS, topics: {}, threads: {}, msgMap: {}, agents: {}, alias: {}, latest: {}, lastSent: {}, ...(readJson(TG_FILE, {}) || {}) };
  return S;
}
function save() {
  const keys = Object.keys(S.msgMap);
  if (keys.length > 600) for (const k of keys.slice(0, keys.length - 500)) delete S.msgMap[k];
  writeJsonAtomic(TG_FILE, S);
  try { fs.chmodSync(TG_FILE, 0o600); } catch {}
}
const set = (patch) => { Object.assign(load(), patch); save(); bus.emit('telegram', status()); };

/** Dashboard / CLI view (never includes the token). */
export function status() {
  const s = load();
  return {
    configured: !!s.token, enabled: s.enabled !== false, bot: s.bot?.username || null, paired: !!s.userId, userName: s.userName || null,
    chat: s.chatId ? (s.forum ? `group "${s.chatTitle || ''}" (one topic per chat)` : s.chatId === s.userId ? 'direct chat' : `group "${s.chatTitle || ''}"`) : null,
    mode: s.mode, replies: s.replies, autoContinue: s.autoContinue, permission: s.permission, running: polling, lastError: s.lastError || null,
    waitingForPair: !!s.token && !s.userId,
  };
}

// ───────────── helpers ─────────────
const short = (sid) => String(sid || '').slice(0, 8);
/**
 * The original chat of a family. Copies made by the bot are remembered (alias); copies made in the IDE
 * (/fork, "Continue in a copy") are recognised from their chat file and remembered too.
 */
const notFork = new Set(); // chats known not to be copies (a chat never becomes a copy later)
function root(sid) {
  const s = load();
  let x = sid;
  for (let i = 0; i < 10 && x; i++) {
    if (s.alias[x]) { x = s.alias[x]; continue; }
    if (notFork.has(x)) break;
    const o = forkOrigin(x);
    if (!o) { if (getSession(x)) notFork.add(x); break; }
    if (!o) break;
    s.alias[x] = o;
    save();
    x = o;
  }
  return x;
}
/**
 * Where a prompt for this chat goes: the member of its family (the original and every copy) that was active
 * most recently. A fork opens in a new tab and the old tab stays as it was, so this is normally the newest copy.
 */
function cur(sid) {
  const s = load();
  const r = root(sid);
  const family = new Set([r, (s.latest || {})[r], ...Object.entries(s.alias).filter(([, v]) => v === r).map(([k]) => k)].filter(Boolean));
  for (const f of forksOf(family)) family.add(f.id);
  let best = r, bestAt = -1;
  for (const id of family) {
    const info = getSession(id);
    if (info && info.updatedAt > bestAt) { best = id; bestAt = info.updatedAt; }
  }
  return best;
}
const acctLabel = (name) => loadAccounts().find((a) => a.name === name)?.email || name || '?';
const ownerName = (uuid) => loadAccounts().find((a) => a.uuid === uuid)?.name || null;
function activeAccount() {
  const st = loadState();
  const a = loadAccounts().find((x) => x.name === st.active);
  return { name: st.active || null, uuid: a?.uuid || null, email: a?.email || null };
}
const ago = (t) => (t ? `${fmtDur(Date.now() - t)} ago` : '');
const sessionLabel = (s) => `${s.folder} · ${s.title}`;

async function api(method, params) {
  const s = load();
  return call(s.token, method, params);
}

/** Where a chat's messages go: its topic (group with Topics) or the main chat. */
async function threadFor(sid) {
  const s = load();
  if (!s.forum || !sid) return null;
  const r = root(sid);
  if (s.topics[r]) return s.topics[r];
  const info = getSession(r) || getSession(sid);
  try {
    const t = await api('createForumTopic', { chat_id: s.chatId, name: (info ? sessionLabel(info) : `Chat ${short(r)}`).slice(0, 120) });
    s.topics[r] = t.message_thread_id;
    s.threads[t.message_thread_id] = r;
    save();
    return t.message_thread_id;
  } catch (e) {
    appendLog('telegram-topic-failed', { error: e.message });
    return null; // e.g. the bot is not an admin: fall back to the main thread
  }
}

/** Send text (HTML) to the main chat or to a chat's topic. Long text is split. Returns the last message. */
async function say(html, { sid = null, buttons = null, header = true, thread = undefined } = {}) {
  const s = load();
  if (!s.chatId || !s.token || s.enabled === false) return null; // off: nothing leaves the computer
  const th = thread !== undefined ? thread : await threadFor(sid);
  let head = '';
  if (sid && header && !th) {
    const info = getSession(root(sid));
    head = `<b>📁 ${esc(info ? sessionLabel(info) : 'Chat')}</b> <code>#${short(root(sid))}</code>\n`;
  }
  const parts = chunks(html, 3700);
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    const body = (i === 0 ? head : '') + parts[i];
    const params = { chat_id: s.chatId, text: body, parse_mode: 'HTML', disable_web_page_preview: true };
    if (th) params.message_thread_id = th;
    if (buttons && i === parts.length - 1) params.reply_markup = { inline_keyboard: buttons };
    try {
      last = await api('sendMessage', params);
    } catch (e) {
      // broken HTML from a reply: send it as plain text instead
      if (/parse entities|can't parse/i.test(e.message)) { delete params.parse_mode; params.text = body.replace(/<[^>]+>/g, ''); last = await api('sendMessage', params); }
      else throw e;
    }
    if (sid && last) s.msgMap[last.message_id] = root(sid);
  }
  if (sid) save();
  return last;
}

/** Plain text of a Claude reply for Telegram: code blocks kept, the rest escaped. */
function md(text) {
  const out = [];
  const re = /```[\w-]*\n?([\s\S]*?)```/g;
  let i = 0, m;
  while ((m = re.exec(text))) { out.push(esc(text.slice(i, m.index))); out.push(`<pre>${esc(m[1])}</pre>`); i = re.lastIndex; }
  out.push(esc(text.slice(i)));
  return out.join('').replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/`([^`\n]+)`/g, '<code>$1</code>');
}

const sessionButtons = (sid) => [
  [{ text: '📖 Read', callback_data: `r:${sid}` }, { text: '📷 Screenshot', callback_data: `p:${sid}` }],
  [{ text: '⏎ Enter', callback_data: `k:${sid}:e` }, { text: '⎋ Esc', callback_data: `k:${sid}:x` }, { text: '🔀 Continue in a copy', callback_data: `c:${sid}` }],
];

// ───────────── sending prompts ─────────────

/** Permission for background runs, from the current setting. */
function permissionNow() {
  const p = load().permission;
  return p === 'full' ? 'full' : p === 'edit' ? 'edit' : 'ask';
}

/** Run a turn in the background on a chat (a hub helper agent bound to that session). */
async function runBackground(sid, info, text, { fork = false, openAfter = false } = {}) {
  if (!hubEnabled()) throw new Error('The Agent Hub is off, so nothing can run in the background. Send /on first.');
  const s = load();
  const r = root(sid);
  let a = s.agents[r] ? getAgent(s.agents[r]) : null;
  const permission = permissionNow();
  if (!a || a.status === 'removed') {
    const base = `tg-${info.folder.replace(/[^\w.-]/g, '').slice(0, 24) || 'chat'}-${short(r).slice(0, 6)}`;
    let name = base;
    for (let k = 2; listAgents().some((x) => x.status !== 'removed' && x.name.toLowerCase() === name.toLowerCase()); k++) name = `${base}-${k}`;
    a = createAgent({ name, platform: 'claude', cwd: info.cwd, permission, createdBy: 'telegram' });
    s.agents[r] = a.id;
    save();
  } else if (a.permission !== permission) {
    a = patchAgent(a.id, { permission }); // the current setting always applies, also to an agent made earlier
  }
  // Bind the agent to this chat. "owner:…" ≠ the active account, so the runner continues in a copy.
  const act = activeAccount();
  const sessionAccount = fork ? `owner:${info.owner || 'unknown'}` : act.name;
  const busyNow = a.status === 'working' || a.status === 'waiting';
  // A busy run keeps its session: the queued prompt continues where that run ends.
  if (!busyNow && (a.sessionId !== sid || fork)) patchAgent(a.id, { sessionId: sid, sessionAccount });
  const t = tracked.get(a.id);
  if (t) { t.pending = (t.pending || 1) + 1; t.openAfter = t.openAfter || openAfter; }
  else tracked.set(a.id, { sid: r, openAfter, cwd: info.cwd, startedSid: sid, pending: 1 });
  const { send } = await import('../hub/runner.mjs');
  return send(a.id, text, { from: 'user' });
}

/** Deliver a prompt to a chat: its tab if possible, else the background. */
async function deliver(sid, text, { forceBackground = false } = {}) {
  const r = cur(sid); // the newest copy of this chat
  const info = getSession(r);
  if (!info) return say('⚠️ That chat was not found on this computer.', {});
  const s = load();
  const act = activeAccount();
  const otherAccount = info.owner && act.uuid && info.owner !== act.uuid;
  const w = windowFor(info.cwd);
  if (otherAccount) {
    await say(`🔀 This chat started on <b>${esc(acctLabel(ownerName(info.owner)) || 'another account')}</b>; Claude Code is now on <b>${esc(act.email || act.name)}</b>. Continuing it in a copy (full history)${w ? `; the copy opens in a new tab in <b>${esc(windowFolderName(w))}</b> when done` : ''}.`, { sid: r });
    await runBackground(r, info, text, { fork: true, openAfter: !!w });
    return;
  }
  const dialog = dialogIn(r); // the hook events now, and the saved state
  if (!forceBackground && dialog) {
    await say(`✋ This chat is waiting for an answer in its tab ("${esc(dialog)}"). A typed message could answer that dialog, so it was not sent.
Look with 📷 Screenshot and answer with ⏎ Enter or ⎋ Esc, then send your message again. /bg sends it in the background instead.`, { sid: r, buttons: sessionButtons(r) });
    return;
  }
  if (!forceBackground && s.mode === 'tab' && w) {
    const res = await typeIntoTab({ sessionId: r, cwd: info.cwd, prompt: text, guard: () => dialogIn(r) });
    if (res.ok) { await say(`✅ Sent to the tab in <b>${esc(res.window)}</b>. The reply follows when it is done.`, { sid: r }); return; }
    if (res.dialog) { await say(`✋ A dialog appeared in the tab ("${esc(res.dialog)}") just before sending, so nothing was typed. Look with 📷 Screenshot and answer with ⏎ Enter or ⎋ Esc first.`, { sid: r, buttons: sessionButtons(r) }); return; }
    if (res.typed) { await say(`⚠️ The prompt was typed into the tab, but it did not show up in the chat. Check with 📷 Screenshot before sending it again.`, { sid: r, buttons: sessionButtons(r) }); return; }
    await say(`ℹ️ Could not type into the tab (${esc(res.error)}). Running it in the background in a copy instead; the copy opens in a new tab when done.`, { sid: r });
    await runBackground(r, info, text, { fork: true, openAfter: true });
    return;
  }
  // No window for this folder (or background mode): continue the chat itself in the background.
  await say(w ? '⏳ Running in the background (in a copy, because the chat is open in a tab)…' : '⏳ Running in the background…', { sid: r });
  await runBackground(r, info, text, { fork: !!w, openAfter: !!w });
}

/** Start a new chat in a folder. */
async function newChat(folderQuery, prompt) {
  const wins = listWindows();
  const q = String(folderQuery || '').toLowerCase();
  let w = wins.find((x) => x.folders.some((f) => path.basename(f).toLowerCase() === q)) || wins.find((x) => x.folders.some((f) => path.basename(f).toLowerCase().includes(q)));
  let cwd = w?.folders.find((f) => path.basename(f).toLowerCase().includes(q)) || null;
  if (!cwd) {
    const known = listSessions({ hours: 24 * 14, max: 80 }).find((x) => x.folder.toLowerCase() === q || x.folder.toLowerCase().includes(q));
    cwd = known?.cwd || null;
  }
  if (!cwd) return say(`⚠️ No open window or recent chat for a folder matching "${esc(folderQuery)}". Send /windows to see the folders.`);
  const s = load();
  if (s.mode === 'tab' && w) {
    const res = await typeIntoTab({ sessionId: null, cwd, prompt });
    if (res.ok) {
      if (res.sessionId && !s.forum) set({ current: res.sessionId }); // plain messages now go to the new chat
      return say(`✅ New chat started in <b>${esc(res.window)}</b>. Its replies will appear here.`, { sid: res.sessionId || null });
    }
    if (res.typed) return say(`⚠️ The prompt was typed into a new tab in <b>${esc(path.basename(cwd))}</b>, but it did not show up as sent. Check with /shot ${esc(path.basename(cwd))}.`);
    await say(`ℹ️ Could not open a new tab (${esc(res.error)}). Starting it in the background instead.`);
  }
  if (!hubEnabled()) return say('⚠️ The Agent Hub is off. Send /on first.');
  const name = `tg-${path.basename(cwd).replace(/[^\w.-]/g, '').slice(0, 24)}-${crypto.randomBytes(2).toString('hex')}`;
  const a = createAgent({ name, platform: 'claude', cwd, permission: s.permission === 'full' ? 'full' : s.permission === 'edit' ? 'edit' : 'ask', createdBy: 'telegram' });
  tracked.set(a.id, { sid: null, openAfter: !!w, cwd, isNew: true });
  const { send } = await import('../hub/runner.mjs');
  send(a.id, prompt, { from: 'user' });
  return say(`⏳ New chat running in the background in <b>${esc(path.basename(cwd))}</b>.`);
}
const pendingNew = []; // new tab chats waiting for their session id (from the hook events)

// ───────────── background run results → Telegram ─────────────
const tracked = new Map(); // agentId → { sid, openAfter, cwd, startedSid, isNew }
const DONE = new Set(['done', 'error', 'needs-login', 'waiting', 'stopped']);

async function onAgent(a) {
  const t = tracked.get(a.id);
  if (!t) return;
  if (a.status === 'working') { t.armed = true; return; } // the run started: the next end state belongs to it
  if (!t.armed || !DONE.has(a.status)) return;
  if (a.status === 'waiting') { // a limit: it resumes on its own; report once and keep watching
    if (!t.waitSaid) { t.waitSaid = true; await say(`⏸ ${esc(String(a.statusDetail || 'Waiting').slice(0, 600))}`, { sid: t.sid || null }); }
    t.armed = false;
    return;
  }
  // Prompts sent while a run was busy are queued on the same agent: report every one of them.
  t.pending = (t.pending || 1) - 1;
  if (t.pending > 0) t.armed = false; else tracked.delete(a.id);
  const s = load();
  const newSid = a.sessionId;
  let sid = t.sid;
  if (newSid && sid && newSid !== t.startedSid && newSid !== sid) { s.alias[newSid] = sid; (s.latest ||= {})[sid] = newSid; s.agents[sid] = a.id; save(); } // a copy: same topic
  if (newSid && !sid) { sid = newSid; s.agents[sid] = a.id; save(); }
  let opened = '';
  if (t.openAfter && newSid && a.status === 'done') {
    const w = windowFor(t.cwd);
    if (w) {
      const r = await ideCommand(w.windowId, 'reveal', { sessionId: newSid });
      if (r.ok) opened = `\n\n🗂 Opened in a tab in <b>${esc(windowFolderName(w))}</b>.`;
    }
  }
  if (a.status === 'done') {
    const reply = a.lastReply || '(no text reply)';
    await say(`🤖 ${md(reply)}${opened}`, { sid, buttons: sessionButtons(newSid || sid) }); // the copy's own id
  } else {
    await say(`⚠️ ${esc(String(a.statusDetail || a.status).slice(0, 1500))}`, { sid, buttons: sessionButtons(newSid || sid) });
  }
}

// ───────────── permission questions from background runs ─────────────
const approvals = new Map(); // id → { resolve, timer, messageId }

/** Called by the hub API for the MCP approval tool. Resolves to Claude's permission answer. */
export async function approve({ agentId, tool_name, input }) {
  const s = load();
  if (!s.chatId || s.enabled === false) return { behavior: 'deny', message: 'Telegram remote is not connected, so nobody can approve this.' };
  const sid = Object.entries(s.agents).find(([, id]) => id === agentId)?.[0] || null;
  const id = crypto.randomBytes(4).toString('hex');
  const buttons = [[{ text: '✅ Allow', callback_data: `a:${id}:y` }, { text: '⛔ Deny', callback_data: `a:${id}:n` }]];
  // Show exactly what would be allowed: every field of the request, never a shortened version.
  const full = JSON.stringify(input ?? {}, null, 2);
  let msg = null;
  if (full.length <= 3000) {
    msg = await say(`🔐 Claude wants to use <b>${esc(tool_name)}</b> with:\n<pre>${esc(full)}</pre>`, { sid, buttons }).catch(() => null);
  } else {
    // Too long for one message: the complete request goes as a file, the buttons come with it.
    const file = path.join(DATA, 'telegram', `approval-${id}.json`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, full);
      const th = await threadFor(sid);
      msg = await sendFile(s.token, { chatId: s.chatId, threadId: th, file, asPhoto: false, caption: `🔐 Claude wants to use <b>${esc(tool_name)}</b>. The complete request (${full.length} characters) is in this file; read it before you allow.`, replyMarkup: { inline_keyboard: buttons } });
    } catch { msg = null; } finally { try { fs.unlinkSync(file); } catch {} }
  }
  if (!msg) return { behavior: 'deny', message: 'The request could not be shown in Telegram, so it was denied.' };
  return new Promise((resolve) => {
    const timer = setTimeout(() => { approvals.delete(id); resolve({ behavior: 'deny', message: 'No answer from Telegram within 10 minutes.' }); }, 10 * 60e3);
    approvals.set(id, { resolve: (yes) => resolve(yes ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: 'Denied from Telegram.' }), timer, messageId: msg?.message_id, tool_name });
  });
}

// ───────────── hook events (tab chats) → Telegram ─────────────
const busy = new Map(); // sid → { since, prompt, cwd }
// Chats showing a permission or question dialog are never typed into (Enter could answer it). Two sources, and
// either one blocks: openDialog() reads the hook event file at the moment of use; `dialogs` (saved in
// telegram.json) is kept from the events the bot has processed.
function dialogIn(sid) {
  return openDialog(sid) || load().dialogs?.[sid]?.msg || null;
}

async function onHookEvent(e) {
  const s = load();
  if (e.ev === 'notification' && e.msg && !/waiting for your input/i.test(e.msg)) { (s.dialogs ||= {})[e.sid] = { msg: e.msg, at: e.t }; save(); }
  else if ((e.ev === 'prompt' || e.ev === 'stop' || e.ev === 'session-start') && s.dialogs?.[e.sid]) { delete s.dialogs[e.sid]; save(); }
  if (e.ev === 'prompt') {
    busy.set(e.sid, { since: e.t, prompt: e.prompt || '', cwd: e.cwd });
    // a new tab chat started from Telegram: remember it
    const i = pendingNew.findIndex((p) => e.cwd && path.resolve(p.cwd).toLowerCase() === path.resolve(e.cwd).toLowerCase() && e.t - p.at < 60e3);
    if (i >= 0) { pendingNew.splice(i, 1); await threadFor(e.sid); }
    return;
  }
  if (e.ev === 'stop') {
    const b = busy.get(e.sid);
    busy.delete(e.sid);
    if (!s.replies) return;
    const msgs = readChat(e.sid, 4);
    const reply = [...msgs].reverse().find((m) => m.role === 'claude');
    if (!reply) return;
    const key = crypto.createHash('sha1').update(reply.text).digest('hex').slice(0, 12);
    if (s.lastSent[e.sid] === key) return;
    s.lastSent[e.sid] = key;
    const prompt = b?.prompt ? `🧑 <i>${esc(b.prompt.slice(0, 300))}</i>\n\n` : '';
    await say(`${prompt}${reply.error ? '⚠️' : '🤖'} ${md(reply.text)}`, { sid: e.sid, buttons: sessionButtons(e.sid) });
    return;
  }
  if (e.ev === 'notification' && e.msg) {
    await say(`❓ ${esc(e.msg)}\nAnswer with ⏎ Enter / ⎋ Esc, or look first with 📷 Screenshot.`, { sid: e.sid, buttons: sessionButtons(e.sid) });
  }
}

// ───────────── account switches ─────────────
let lastSwitchSeen = 0;

async function watchSwitch() {
  const st = loadState();
  const sw = st.lastSwitch;
  if (!sw?.at || sw.at <= lastSwitchSeen) return;
  const first = lastSwitchSeen === 0;
  lastSwitchSeen = sw.at;
  if (first) return; // service just started: don't replay an old switch
  const s = load();
  const cut = [...busy.entries()].filter(([, b]) => Date.now() - b.since < 2 * 3600e3);
  let text = `🔄 Claude account switched: <b>${esc(acctLabel(sw.from))}</b> → <b>${esc(acctLabel(sw.to))}</b>\n${esc(sw.reason || '')}`;
  if (cut.length) text += `\n\n${cut.length} chat(s) were replying. ${s.autoContinue ? 'If they were cut off, they continue in a copy in about 2 minutes.' : 'Use 🔀 Continue in a copy in their topic.'}`;
  text += '\nChats that are open on the old account continue in a copy automatically when you send them a message from here.';
  await say(text);
  if (!s.autoContinue) return;
  const at = sw.at;
  setTimeout(() => autoContinue(cut.map(([sid, b]) => ({ sid, ...b })), at).catch((e) => appendLog('telegram-error', { error: e.message })), 120e3).unref?.();
}

async function autoContinue(list, switchAt) {
  const act = activeAccount();
  const recent = readHookEvents(0).events.filter((e) => e.t > switchAt);
  for (const b of list) {
    if (recent.some((e) => e.sid === b.sid)) continue; // the chat went on (finished or got a new prompt)
    const info = getSession(b.sid);
    if (!info || (act.uuid && info.owner === act.uuid)) continue;
    // someone already continued it by hand in this folder (a new chat or a copy after the switch)
    if (recent.some((e) => e.cwd && path.resolve(e.cwd).toLowerCase() === path.resolve(info.cwd).toLowerCase())) continue;
    const cutOff = (info.apiError && info.lastAt > switchAt) || Date.now() - info.updatedAt > 90e3;
    if (!cutOff) continue;
    await say(`▶️ <b>${esc(sessionLabel(info))}</b> was cut off by the account switch. Continuing it in a copy on <b>${esc(act.email || act.name)}</b>…`, { sid: b.sid });
    try { await runBackground(b.sid, info, CONTINUE_PROMPT, { fork: true, openAfter: true }); }
    catch (e) { await say(`⚠️ ${esc(e.message)}`, { sid: b.sid }); }
  }
}

// ───────────── commands ─────────────
const HELP = `<b>Agent Hub remote</b>
Reply inside a chat's topic (or to one of its messages) to send it a prompt.

<b>Chats</b>
/sessions recent chats in every folder
/windows open IDE windows and their Claude tabs
/use &lt;id&gt; pick the chat for plain messages (direct chat)
/read [n] last messages of the chat
/shot screenshot of the chat's tab · /shot &lt;folder&gt; a window · /screen everything
/new &lt;folder&gt; &lt;prompt&gt; start a new chat
/key enter|esc|up|down|1-9 press a key in the chat's tab
/continue [prompt] continue the chat in a copy
/bg &lt;prompt&gt; run this prompt in the background
/stop stop a background run (or Esc in the tab)

<b>Accounts</b>
/status · /switch [name] · /freeze · /unfreeze
/on · /off (the whole Agent Hub) · /agents (helper agents)

<b>Settings</b>
/mode tab|background · /replies on|off · /autocontinue on|off
/here (in a group: use this group) · /dm (back to the direct chat)`;

function contextSid(msg) {
  const s = load();
  if (s.forum && msg.message_thread_id && s.threads[msg.message_thread_id]) return s.threads[msg.message_thread_id];
  const rep = msg.reply_to_message?.message_id;
  if (rep && s.msgMap[rep]) return s.msgMap[rep];
  return s.forum ? null : s.current || null;
}

function sessionsList() {
  const s = load();
  const keep = new Set([...Object.keys(s.alias), ...Object.keys(s.agents)]);
  const list = listSessions({ hours: 72, max: 16, keep });
  if (!list.length) return { text: 'No Claude chats in the last 3 days.', buttons: null };
  const act = activeAccount();
  const byFolder = {};
  for (const x of list) (byFolder[x.folder] ||= []).push(x);
  let text = '<b>Recent chats</b>\n';
  const buttons = [];
  for (const [folder, xs] of Object.entries(byFolder)) {
    const w = windowFor(xs[0].cwd);
    text += `\n📁 <b>${esc(folder)}</b>${w ? ' · window open' : ''}\n`;
    for (const x of xs) {
      const state = busy.has(x.id) ? '🔄' : x.apiError ? '⚠️' : '💬';
      const other = x.owner && act.uuid && x.owner !== act.uuid ? ' · other account' : '';
      text += `${state} ${esc(x.title)} <code>#${short(x.id)}</code> · ${ago(x.updatedAt)}${other}\n`;
      buttons.push([{ text: `${state} ${folder} · ${x.title}`.slice(0, 60), callback_data: `s:${x.id}` }]);
    }
  }
  return { text, buttons };
}

async function sessionCard(sid) {
  const info = getSession(sid);
  if (!info) return say('⚠️ Chat not found.');
  const act = activeAccount();
  const w = windowFor(info.cwd);
  const owner = info.owner ? acctLabel(ownerName(info.owner)) || 'an account not saved here' : 'unknown';
  const lines = [
    `<b>${esc(sessionLabel(info))}</b> <code>#${short(info.id)}</code>`,
    `Folder: <code>${esc(info.cwd)}</code>`,
    `Account: ${esc(owner)}${info.owner && act.uuid && info.owner !== act.uuid ? ' (not the active one: a message continues it in a copy)' : ''}`,
    `Window: ${w ? esc(windowFolderName(w)) + ' (open)' : 'not open'} · ${busy.has(info.id) ? 'replying now' : 'last activity ' + ago(info.updatedAt)}`,
  ];
  if (info.lastReply) lines.push('', `🤖 ${md(info.lastReply.slice(0, 1200))}`);
  return say(lines.join('\n'), { sid: info.id, buttons: sessionButtons(info.id), header: false });
}

async function showChat(sid, n = 6) {
  const msgs = readChat(sid, n);
  if (!msgs.length) return say('No messages yet.', { sid });
  const text = msgs.map((m) => (m.role === 'you' ? `🧑 <i>${esc(m.text.slice(0, 800))}</i>` : `${m.error ? '⚠️' : '🤖'} ${md(m.text.slice(0, 2500))}${m.tools ? `\n<i>(${esc(m.tools.join(', '))})</i>` : ''}`)).join('\n\n');
  return say(text, { sid, buttons: sessionButtons(sid) });
}

async function sendShot(sid, cwd, label) {
  const r = await screenshot({ sessionId: sid, cwd });
  const s = load();
  if (!r.ok) return say(`⚠️ Screenshot failed: ${esc(r.error)}`, { sid });
  const th = await threadFor(sid);
  return sendFile(s.token, { chatId: s.chatId, threadId: th, file: r.file, caption: `📷 ${esc(label || r.title || 'Screen')}`, replyMarkup: sid ? { inline_keyboard: sessionButtons(sid) } : undefined });
}

const KEYS = { enter: '{ENTER}', e: '{ENTER}', esc: '{ESC}', x: '{ESC}', up: '{UP}', down: '{DOWN}', tab: '{TAB}', left: '{LEFT}', right: '{RIGHT}' };

async function key(sid, k) {
  const info = getSession(sid);
  if (!info) return say('⚠️ Chat not found.');
  const keys = KEYS[String(k).toLowerCase()] || (/^[1-9]$/.test(k) ? k : null);
  if (!keys) return say('Keys: enter, esc, up, down, left, right, tab, 1-9.');
  const r = await pressKeys({ sessionId: sid, cwd: info.cwd, keys });
  return say(r.ok ? `⌨️ Pressed ${esc(k)} in the tab.` : `⚠️ ${esc(r.error)}`, { sid, buttons: sessionButtons(sid) });
}

async function command(msg, text) {
  const s = load();
  const [cmdRaw, ...rest] = text.trim().split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@.*$/, '');
  const arg = rest.join(' ');
  const sid = contextSid(msg);
  const needSid = () => { if (!sid) { say(s.forum ? 'Use this inside a chat\'s topic.' : 'Pick a chat first: /sessions'); return false; } return true; };
  switch (cmd) {
    case '/start': case '/help': return say(HELP);
    case '/sessions': { const l = sessionsList(); return say(l.text, { buttons: l.buttons, thread: null }); }
    case '/windows': {
      const ws = listWindows();
      if (!ws.length) return say('No IDE window reports in (open a folder in Antigravity; the Agent Hub extension must be installed).');
      return say('<b>Open windows</b>\n' + ws.map((w) => `\n🪟 <b>${esc(w.folders.map((f) => path.basename(f)).join(', ') || '(no folder)')}</b>${w.focused ? ' · in front' : ''}\n` + (w.claudeTabs.length ? w.claudeTabs.map((t) => `   ${t.active ? '▶️' : '•'} ${esc(t.label)}`).join('\n') : '   no Claude tabs')).join('\n'), { thread: null });
    }
    case '/use': {
      const info = getSession(arg);
      if (!info) return say('Chat not found. Use the id from /sessions (the first 8 characters are enough).');
      set({ current: info.id });
      return sessionCard(info.id);
    }
    case '/read': return needSid() && showChat(cur(sid), Math.min(Number(arg) || 6, 20));
    case '/shot': {
      if (arg) {
        const w = listWindows().find((x) => x.folders.some((f) => path.basename(f).toLowerCase().includes(arg.toLowerCase())));
        if (!w) return say(`No open window for "${esc(arg)}".`);
        return sendShot(null, w.folders[0], windowFolderName(w));
      }
      if (sid) { const info = getSession(cur(sid)); return sendShot(cur(sid), info?.cwd, info ? sessionLabel(info) : ''); }
      return sendShot(null, null, 'Screen');
    }
    case '/screen': return sendShot(null, null, 'Screen');
    case '/new': {
      const [folder, ...p] = rest;
      if (!folder || !p.length) return say('Usage: /new &lt;folder&gt; &lt;prompt&gt;');
      return newChat(folder, p.join(' '));
    }
    case '/key': return needSid() && key(cur(sid), arg || 'enter');
    case '/continue': {
      if (!needSid()) return;
      const info = getSession(cur(sid));
      if (!info) return say('⚠️ Chat not found.');
      await say('🔀 Continuing in a copy…', { sid });
      return runBackground(info.id, info, arg || 'Continue where you stopped.', { fork: true, openAfter: !!windowFor(info.cwd) });
    }
    case '/bg': return needSid() && (arg ? deliver(sid, arg, { forceBackground: true }) : say('Usage: /bg &lt;prompt&gt;'));
    case '/stop': {
      if (!needSid()) return;
      const a = s.agents[root(sid)] ? getAgent(s.agents[root(sid)]) : null;
      if (a && a.status === 'working') { const { stop } = await import('../hub/runner.mjs'); stop(a.id); return say('⏹ Background run stopped.', { sid }); }
      return key(cur(sid), 'esc');
    }
    case '/status': { const { statusText } = await import('../report.mjs'); return say(`<pre>${esc(statusText())}</pre>`, { thread: null }); }
    case '/switch': {
      const sw = await import('../switcher.mjs');
      if (!arg) { const r = await sw.autoSwitchIfNeeded('telegram'); return say(r?.switched ? `Switched to ${esc(acctLabel(r.to))}.` : 'No switch needed (or no better account). Use /switch &lt;name&gt;.'); }
      const r = await sw.switchTo(arg, 'manual (Telegram)');
      return say(r.changed ? `🔄 Switched to ${esc(acctLabel(r.to))}.` : `Already on ${esc(acctLabel(r.to))}.`);
    }
    case '/freeze': { const r = await (await import('../switcher.mjs')).freezeActive(); return say(`🧊 Frozen on ${esc(acctLabel(r.frozen))}.`); }
    case '/unfreeze': { const r = await (await import('../switcher.mjs')).unfreeze(); return say(r.unfrozen ? `Unfrozen.${r.switched ? ` Switched to ${esc(acctLabel(r.to))}.` : ''}` : 'Nothing was frozen.'); }
    case '/on': case '/off': saveConfig({ enabled: cmd === '/on' }); appendLog('settings-changed', { enabled: cmd === '/on', via: 'telegram' }); bus.emit('accountsChanged'); return say(cmd === '/on' ? '▶️ Agent Hub on.' : '⏸ Agent Hub off: nothing runs on its own. Telegram keeps working.');
    case '/agents': {
      const list = listAgents().filter((a) => a.status !== 'removed').slice(-15);
      return say(list.length ? '<b>Helper agents</b>\n' + list.map((a) => `• ${esc(a.name)} (${a.platform}) · ${esc(a.status)}${a.lastReply ? `: ${esc(a.lastReply.slice(0, 80))}` : ''}`).join('\n') : 'No helper agents.');
    }
    case '/mode': if (!['tab', 'background'].includes(arg)) return say(`Mode: <b>${s.mode}</b>. Use /mode tab or /mode background.`); set({ mode: arg }); return say(`Mode: ${arg}.`);
    case '/replies': set({ replies: arg !== 'off' }); return say(`Replies from every chat: ${arg !== 'off' ? 'on' : 'off'}.`);
    case '/autocontinue': set({ autoContinue: arg !== 'off' }); return say(`Continue cut-off chats after a switch: ${arg !== 'off' ? 'on' : 'off'}.`);
    case '/here': {
      if (msg.chat.type === 'private') return say('Send /here inside the group you want to use.');
      set({ chatId: msg.chat.id, forum: !!msg.chat.is_forum, chatTitle: msg.chat.title || '', topics: {}, threads: {} });
      return say(msg.chat.is_forum ? '✅ This group is now the remote. Each chat gets its own topic (the bot needs to be an admin who can manage topics).' : '✅ This group is now the remote. Turn on Topics in the group settings to get one topic per chat.', { thread: null });
    }
    case '/dm': set({ chatId: s.userId, forum: false, chatTitle: '' }); return say('✅ Using the direct chat again.');
    default: return say('Unknown command. /help');
  }
}

// ───────────── incoming updates ─────────────
async function onCallback(q) {
  const s = load();
  if (q.from?.id !== s.userId) return;
  const [kind, a, b] = String(q.data || '').split(':');
  await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  if (kind === 'a') {
    const p = approvals.get(a);
    if (!p) return say('That question already expired.');
    approvals.delete(a);
    clearTimeout(p.timer);
    p.resolve(b === 'y');
    if (p.messageId) await api('editMessageReplyMarkup', { chat_id: s.chatId, message_id: p.messageId, reply_markup: { inline_keyboard: [[{ text: b === 'y' ? '✅ Allowed' : '⛔ Denied', callback_data: 'noop' }]] } }).catch(() => {});
    return;
  }
  if (kind === 's') { if (!s.forum) set({ current: a }); return sessionCard(cur(a)); }
  // Read, Screenshot, Enter and Esc all act on exactly the chat the button was made for.
  if (kind === 'r') return showChat(a);
  if (kind === 'p') { const info = getSession(a); return sendShot(a, info?.cwd, info ? sessionLabel(info) : ''); }
  if (kind === 'k') return key(a, b); // exactly the chat the button belongs to (e.g. the one that asked)
  if (kind === 'c') { const info = getSession(cur(a)); if (!info) return; await say('🔀 Continuing in a copy…', { sid: a }); return runBackground(info.id, info, 'Continue where you stopped.', { fork: true, openAfter: !!windowFor(info.cwd) }); }
  if (kind === 'q') { const t = pendingText.get(b); pendingText.delete(b); if (!t) return; set({ current: a }); return deliver(a, t); }
}
const pendingText = new Map();

async function onMessage(msg) {
  const s = load();
  const text = msg.text || msg.caption || '';
  // pairing: the first person to message an unpaired bot gets a code to enter on the computer
  if (!s.userId) {
    if (msg.chat.type !== 'private') return;
    const code = crypto.randomBytes(3).toString('hex').toUpperCase();
    set({ pair: { code, userId: msg.from.id, name: [msg.from.first_name, msg.from.username && `@${msg.from.username}`].filter(Boolean).join(' '), at: Date.now() } });
    await call(s.token, 'sendMessage', { chat_id: msg.chat.id, text: `Pairing code: ${code}\n\nEnter it on your computer: Agent Hub → Home → Telegram → Pair, or run: cam telegram pair ${code}\nThe code is valid for 10 minutes.` });
    appendLog('telegram-pair-code', { from: msg.from.id });
    return;
  }
  if (msg.from?.id !== s.userId) { appendLog('telegram-ignored', { from: msg.from?.id, chat: msg.chat?.id }); return; }
  if (msg.chat.id !== s.chatId && !(msg.chat.type !== 'private' && /^\/here\b/.test(text))) {
    if (msg.chat.type === 'private') return call(s.token, 'sendMessage', { chat_id: msg.chat.id, text: 'The remote uses your group now. Send /dm in the group to come back here.' });
    return;
  }
  if (!text.trim()) return say('Only text messages for now.');
  if (text.startsWith('/')) return command(msg, text);
  const sid = contextSid(msg);
  if (sid) return deliver(sid, text);
  // no chat chosen yet: ask which one
  const key = crypto.randomBytes(3).toString('hex');
  pendingText.set(key, text);
  const l = listSessions({ hours: 72, max: 8 });
  return say('Which chat should get this?', { buttons: l.map((x) => [{ text: `${x.folder} · ${x.title}`.slice(0, 60), callback_data: `q:${x.id}:${key}` }]), thread: null });
}

// ───────────── loops ─────────────
let polling = false;
let stopRequested = false;

async function pollLoop() {
  polling = true;
  let backoff = 2000;
  while (!stopRequested) {
    const s = load();
    if (!s.token || s.enabled === false) break;
    try {
      const updates = await call(s.token, 'getUpdates', { offset: (s.offset || 0) + 1, timeout: 45, allowed_updates: ['message', 'callback_query'] }, { timeoutMs: 60000 });
      backoff = 2000;
      if (s.lastError) set({ lastError: null });
      for (const u of updates) {
        s.offset = u.update_id;
        save();
        // turned off or disconnected while waiting: drop the rest, run nothing
        if (stopRequested || load().enabled === false || !load().token) continue;
        try {
          if (u.message) await onMessage(u.message);
          else if (u.callback_query) await onCallback(u.callback_query);
        } catch (e) {
          appendLog('telegram-error', { error: String(e?.message || e).slice(0, 300) });
          await say(`⚠️ ${esc(String(e?.message || e).slice(0, 500))}`).catch(() => {});
        }
      }
    } catch (e) {
      if (e.code === 'ETIMEDOUT') continue;
      set({ lastError: e.code === 401 ? 'The bot token is not valid any more.' : e.code === 409 ? 'Another program is reading this bot (only one Agent Hub per bot).' : e.message });
      if (e.code === 401) break;
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60000);
    }
  }
  polling = false;
}

let eventsOffset = null;
async function watchLoop() {
  // start at the end of the event file: don't replay old events
  eventsOffset = hookEventsEnd();
  for (;;) {
    await sleep(3000);
    const s = load();
    if (!s.token || !s.chatId || s.enabled === false) continue;
    try {
      const { events, offset } = readHookEvents(eventsOffset);
      eventsOffset = offset;
      for (const e of events) await onHookEvent(e);
      await watchSwitch();
    } catch (e) {
      appendLog('telegram-error', { error: String(e?.message || e).slice(0, 300) });
    }
  }
}

let started = false;
/** Called once by the background service. */
export function startBridge() {
  if (started) return;
  started = true;
  load();
  lastSwitchSeen = loadState().lastSwitch?.at || 0;
  bus.on('agent', (a) => { onAgent(a).catch((e) => appendLog('telegram-error', { error: e.message })); });
  watchLoop();
  if (S.token && S.enabled !== false) pollLoop();
}

function restartPolling() {
  if (polling) return;
  stopRequested = false;
  pollLoop();
}

// ───────────── setup (dashboard / CLI via the hub API) ─────────────
export async function setup(token) {
  token = String(token || '').trim();
  if (!/^\d{5,}:[\w-]{30,}$/.test(token)) throw new Error('That does not look like a bot token (it looks like 123456789:AAH…). Copy it from @BotFather.');
  const me = await call(token, 'getMe');
  S = { ...DEFAULTS, topics: {}, threads: {}, msgMap: {}, agents: {}, alias: {}, latest: {}, lastSent: {}, token, bot: { id: me.id, username: me.username } };
  save();
  appendLog('telegram-setup', { bot: me.username });
  restartPolling();
  return status();
}

export async function pair(code) {
  const s = load();
  const p = s.pair;
  if (!p || Date.now() - p.at > 10 * 60e3) throw new Error('No valid pairing code. Send any message to the bot on Telegram to get one.');
  if (String(code || '').trim().toUpperCase() !== p.code) throw new Error('Wrong code.');
  set({ userId: p.userId, userName: p.name, chatId: p.userId, forum: false, pair: null });
  appendLog('telegram-paired', { user: p.userId });
  await say(`✅ Paired. This bot now answers only you.\n\n${HELP}`);
  return status();
}

export function settings(b) {
  const patch = {};
  if (typeof b.enabled === 'boolean') patch.enabled = b.enabled;
  if (typeof b.replies === 'boolean') patch.replies = b.replies;
  if (typeof b.autoContinue === 'boolean') patch.autoContinue = b.autoContinue;
  if (['tab', 'background'].includes(b.mode)) patch.mode = b.mode;
  if (['ask', 'edit', 'full'].includes(b.permission)) patch.permission = b.permission;
  set(patch);
  if (patch.permission) {
    // queued and resumed turns of existing agents use the new value too
    for (const a of listAgents()) if (a.createdBy === 'telegram' && a.status !== 'removed' && a.permission !== permissionNow()) patchAgent(a.id, { permission: permissionNow() });
  }
  if (patch.enabled === true) restartPolling();
  if (patch.enabled === false) stopRequested = true;
  return status();
}

export function disconnect() {
  stopRequested = true;
  S = { ...DEFAULTS, topics: {}, threads: {}, msgMap: {}, agents: {}, alias: {}, latest: {}, lastSent: {} };
  save();
  appendLog('telegram-disconnected', {});
  bus.emit('telegram', status());
  return status();
}

export async function test() {
  const s = load();
  if (!s.chatId) throw new Error('Not paired yet.');
  await say(`👋 Agent Hub is connected. ${listWindows().length} IDE window(s) report in. /help`);
  return { ok: true };
}
