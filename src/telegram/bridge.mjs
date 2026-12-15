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
import { listSessions, getSession, readChat, readHookEvents, hookEventsEnd, forkOrigin, forksOf, openDialog, chatsToContinue } from './sessions.mjs';
import { notify } from '../notify.mjs';
import { listWindows, windowFor, windowFolderName, typeIntoTab, pressKeys, screenshot, ideCommand } from './ide.mjs';

export const TG_FILE = path.join(DATA, 'telegram.json');
const CONTINUE_PROMPT = 'Your previous turn was cut off because the Claude account switched. Continue exactly where you stopped.';
const LIMIT_CONTINUE_PROMPT = 'Your previous turn stopped because the Claude account reached its usage limit; Claude Code is now on another account. Continue exactly where you stopped.';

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
async function say(html, { sid = null, buttons = null, header = true, thread = undefined, keyboard = null } = {}) {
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
    else if (keyboard && i === parts.length - 1) params.reply_markup = keyboard; // bottom menu or a "type your message" prompt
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

/** Buttons under every message about a chat (its replies, questions, screenshots). */
const sessionButtons = (sid) => [
  [{ text: '✍️ Reply', callback_data: `w:${sid}` }, { text: '📖 Read', callback_data: `r:${sid}` }, { text: '📷 Screen', callback_data: `p:${sid}` }],
  [{ text: '⏎ Enter', callback_data: `k:${sid}:e` }, { text: '⎋ Esc', callback_data: `k:${sid}:x` }, { text: '⋯ More', callback_data: `s:${sid}` }],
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
    const res = await typeIntoTab({ sessionId: r, title: info.title, cwd: info.cwd, prompt: text, guard: () => dialogIn(r) });
    if (res.ok && res.shortened) { await say(`⚠️ Sent to the tab in <b>${esc(res.window)}</b>, but it arrived shortened:\n<i>${esc(res.shortened)}</i>\nSend the rest as a new message if needed.`, { sid: r, buttons: sessionButtons(r) }); return; }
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
  // an exact folder (from the New chat menu) or a name to look up (from /new <folder> <prompt>)
  const exact = path.isAbsolute(String(folderQuery || '')) && fs.existsSync(folderQuery) ? folderQuery : null;
  const q = (exact ? path.basename(exact) : String(folderQuery || '')).toLowerCase();
  let w = exact ? windowFor(exact) : wins.find((x) => x.folders.some((f) => path.basename(f).toLowerCase() === q)) || wins.find((x) => x.folders.some((f) => path.basename(f).toLowerCase().includes(q)));
  let cwd = exact || w?.folders.find((f) => path.basename(f).toLowerCase().includes(q)) || null;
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
    if (!opened) {
      // no Agent Hub window for that folder (not open, or not reloaded since the update): say where it is
      const info = getSession(newSid);
      const name = info?.title || 'the chat';
      opened = `\n\n🗂 Open it in Claude Code: Past sessions → "${esc(name)}" (no Agent Hub window reported in for ${esc(path.basename(t.cwd))}).`;
      notify(`"${name}" continued`, `Open it in Claude Code from Past sessions in ${path.basename(t.cwd)}. (Reload that window once to have copies open by themselves.)`);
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

const busyAtSwitch = new Map(); // switch time → chats that were replying then

/**
 * Every switch: announce it once, and 90 seconds later continue the chats it left stuck, once. Both are
 * remembered in telegram.json, so a restart of the service neither repeats nor loses them (switches older
 * than 30 minutes are not acted on any more).
 */
async function watchSwitch() {
  const sw = loadState().lastSwitch;
  if (!sw?.at) return;
  const s = load();
  const age = Date.now() - sw.at;
  if ((s.announcedSwitchAt || 0) < sw.at) {
    set({ announcedSwitchAt: sw.at });
    busyAtSwitch.set(sw.at, new Set([...busy.entries()].filter(([, x]) => Date.now() - x.since < 2 * 3600e3).map(([id]) => id)));
    if (age < 30 * 60e3) {
      let text = `🔄 Claude account switched: <b>${esc(acctLabel(sw.from))}</b> → <b>${esc(acctLabel(sw.to))}</b>\n${esc(sw.reason || '')}`;
      text += s.autoContinue !== false
        ? '\n\nChats that hit the limit or were cut off continue in a copy on the new account in about 2 minutes (a new tab opens).'
        : '\n\nContinuing cut-off chats is off: use 🔀 Continue in a copy on a chat.';
      await say(text);
    }
  }
  if ((s.continuedSwitchAt || 0) >= sw.at || age < 90e3) return;
  set({ continuedSwitchAt: sw.at });
  if (s.autoContinue === false || age > 30 * 60e3) return;
  const fromUuid = loadAccounts().find((x) => x.name === sw.from)?.uuid || null;
  await autoContinue({ switchAt: sw.at, fromUuid, busyIds: busyAtSwitch.get(sw.at) || new Set() }).catch((err) => appendLog('auto-continue-error', { error: err.message }));
}

/** After a switch: continue chats that hit the limit or were cut off, in a copy on the new account. */
async function autoContinue({ switchAt, fromUuid, busyIds }) {
  const act = activeAccount();
  const sessions = listSessions({ hours: 4, max: 60 });
  const pick = chatsToContinue({ sessions, events: readHookEvents(0).events, busyIds, switchAt, fromUuid, activeUuid: act.uuid, copiesOf: (id) => forksOf(new Set([id])) });
  for (const p of pick) {
    const info = getSession(p.id);
    if (!info) continue;
    const why = p.reason === 'limit' ? 'stopped at the usage limit' : 'was cut off by the account switch';
    appendLog('auto-continue', { chat: p.id.slice(0, 8), folder: info.folder, reason: p.reason });
    if (!hubEnabled()) { await say(`ℹ️ <b>${esc(sessionLabel(info))}</b> ${why}, but the Agent Hub is off, so it was not continued.`, { sid: p.id }); continue; }
    notify(`Continuing "${info.title}"`, `It ${why}. It continues in a copy on ${act.email || act.name}; the copy opens in a new tab.`);
    await say(`▶️ <b>${esc(sessionLabel(info))}</b> ${why}. Continuing it in a copy on <b>${esc(act.email || act.name)}</b>…`, { sid: p.id });
    try { await runBackground(p.id, info, p.reason === 'limit' ? LIMIT_CONTINUE_PROMPT : CONTINUE_PROMPT, { fork: true, openAfter: true }); }
    catch (e) { appendLog('auto-continue-error', { chat: p.id.slice(0, 8), error: e.message }); await say(`⚠️ ${esc(e.message)}`, { sid: p.id }); }
  }
}

// ───────────── menus ─────────────
// A bottom keyboard for the main sections, and tap-through screens that update in place (edited, not re-sent),
// so the chat stays tidy. Every action has a button; typed commands still work for those who like them.

const MENU = { chats: '💬 Chats', new: '➕ New chat', windows: '🪟 Windows', screen: '📷 Screen', accounts: '👤 Accounts', settings: '⚙️ Settings' };
const MAIN_KEYBOARD = {
  keyboard: [[{ text: MENU.chats }, { text: MENU.new }], [{ text: MENU.windows }, { text: MENU.screen }], [{ text: MENU.accounts }, { text: MENU.settings }]],
  resize_keyboard: true,
  is_persistent: true,
  input_field_placeholder: 'Choose from the menu, or type a message',
};
/** Telegram's "/" menu. */
const COMMANDS = [
  { command: 'menu', description: 'Main menu' },
  { command: 'chats', description: 'Your Claude chats' },
  { command: 'new', description: 'Start a new chat' },
  { command: 'windows', description: 'Open IDE windows' },
  { command: 'screen', description: 'Screenshot' },
  { command: 'accounts', description: 'Claude accounts and usage' },
  { command: 'settings', description: 'Settings' },
  { command: 'help', description: 'How it works' },
];
async function registerCommands() {
  try { await api('setMyCommands', { commands: COMMANDS }); } catch {}
}

const HELP = `<b>❓ How it works</b>

<b>Talk to a chat</b>
Open 💬 Chats, tap a chat, then ✍️ Send a message. Everything you type after that goes to that chat, until you pick another one. You can also reply (swipe left) to any message of a chat.

<b>What you get here</b>
Every finished reply, and every question Claude asks (answer it with ⏎ Enter or ⎋ Esc after a look with 📷 Screen).

<b>Buttons on a chat</b>
✍️ Reply · 📖 Read the last messages · 📷 Screenshot of its tab · ⏎ Enter · ⎋ Esc · ⋯ More (stop, continue in a copy).

<b>Good to know</b>
• Messages are typed into the chat's open tab. If that is not possible (screen locked, tab busy with a question), the bot tells you and can run it in the background instead.
• After an account switch, chats that were cut off continue by themselves in a copy.
• Only you can use this bot.

<i>Typed commands also work: /chats /new /windows /screen /accounts /settings /menu</i>`;

/** Show a screen: edit the menu message the button belongs to, or send a new one. */
async function view(q, html, buttons) {
  const s = load();
  const m = q?.message;
  if (m?.message_id && m.text !== undefined) {
    try {
      await api('editMessageText', { chat_id: m.chat?.id ?? s.chatId, message_id: m.message_id, text: html, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: { inline_keyboard: buttons || [] } });
      return;
    } catch (e) {
      if (/not modified/i.test(e.message)) return;
    }
  }
  return say(html, { buttons, thread: null, header: false });
}

// short keys for folders in buttons (callback data is limited to 64 bytes)
const folderKeys = new Map(); // key → folder path
function folderKey(cwd) {
  for (const [k, v] of folderKeys) if (v === cwd) return k;
  const k = crypto.randomBytes(3).toString('hex');
  folderKeys.set(k, cwd);
  if (folderKeys.size > 200) folderKeys.delete(folderKeys.keys().next().value);
  return k;
}

// What the next typed message is for (after ✍️ Send a message or ➕ New chat → folder).
let awaiting = null; // { kind: 'send', sid } | { kind: 'new', cwd }, at
const takeAwaiting = () => { const a = awaiting; awaiting = null; return a && Date.now() - a.at < 15 * 60e3 ? a : null; };

async function home() {
  const s = load();
  const act = activeAccount();
  const st = loadState();
  const talking = !s.forum && s.current ? getSession(cur(s.current)) : null;
  const lines = [
    '<b>🏠 Agent Hub</b>',
    `👤 ${esc(act.email || act.name || 'no saved account active')}${st.frozen ? ' · 🧊 frozen' : ''}`,
    `🪟 ${listWindows().length} window(s) · 💬 ${listSessions({ hours: 24, max: 50 }).length} chat(s) today`,
    `⚙️ Agent Hub ${hubEnabled() ? 'on' : '<b>off</b> (background runs need it on)'}`,
  ];
  if (talking) lines.push('', `✍️ Your messages go to: <b>${esc(sessionLabel(talking))}</b>`);
  lines.push('', 'Choose from the menu below.');
  return say(lines.join('\n'), { thread: null, keyboard: MAIN_KEYBOARD });
}

const stateIcon = (x) => (busy.has(x.id) ? '🔄' : x.apiError ? '⚠️' : '💬');

async function chatsMenu(q, page = 0) {
  const s = load();
  const keep = new Set([...Object.keys(s.alias), ...Object.keys(s.agents)]);
  const all = listSessions({ hours: 72, max: 40, keep });
  if (!all.length) return view(q, '<b>💬 Chats</b>\n\nNo Claude chats in the last 3 days. Start one with ➕ New chat.', [[{ text: '➕ New chat', callback_data: 'm:n' }]]);
  const per = 8;
  const pages = Math.ceil(all.length / per);
  page = Math.max(0, Math.min(page, pages - 1));
  const list = all.slice(page * per, page * per + per);
  const buttons = list.map((x) => [{ text: `${stateIcon(x)} ${x.folder} · ${x.title} · ${ago(x.updatedAt).replace(' ago', '')}`.slice(0, 62), callback_data: `s:${x.id}` }]);
  const nav = [];
  if (page > 0) nav.push({ text: '◀️ Newer', callback_data: `m:c:${page - 1}` });
  nav.push({ text: '🔄 Refresh', callback_data: `m:c:${page}` });
  if (page < pages - 1) nav.push({ text: 'Older ▶️', callback_data: `m:c:${page + 1}` });
  buttons.push(nav);
  return view(q, `<b>💬 Chats</b>${pages > 1 ? ` · page ${page + 1} of ${pages}` : ''}\nTap a chat to open it.\n🔄 replying now · ⚠️ ended with an error`, buttons);
}

async function chatCard(q, sid) {
  const info = getSession(cur(sid));
  if (!info) return view(q, '⚠️ That chat is not on this computer any more.', [[{ text: '⬅️ All chats', callback_data: 'm:c:0' }]]);
  const act = activeAccount();
  const w = windowFor(info.cwd);
  const other = info.owner && act.uuid && info.owner !== act.uuid;
  const dialog = dialogIn(info.id);
  const lines = [
    `<b>${esc(info.title)}</b>`,
    `📁 ${esc(info.folder)} · ${w ? '🪟 open in a window' : 'not open in a window'}`,
    `${busy.has(info.id) ? '🔄 replying now' : `🕑 last activity ${ago(info.updatedAt)}`}${other ? ' · 🔀 other account (a message continues it in a copy)' : ''}`,
  ];
  if (dialog) lines.push(`❓ Waiting for your answer: ${esc(dialog)}`);
  if (info.lastReply) lines.push('', `🤖 ${md(info.lastReply.slice(0, 700))}${info.lastReply.length > 700 ? '…' : ''}`);
  const id = info.id;
  return view(q, lines.join('\n'), [
    [{ text: '✍️ Send a message', callback_data: `w:${id}` }],
    [{ text: '📖 Read', callback_data: `r:${id}` }, { text: '📷 Screenshot', callback_data: `p:${id}` }],
    [{ text: '⏎ Enter', callback_data: `k:${id}:e` }, { text: '⎋ Esc', callback_data: `k:${id}:x` }, { text: '⏹ Stop', callback_data: `x:${id}` }],
    [{ text: '🔀 Continue in a copy', callback_data: `c:${id}` }],
    [{ text: '⬅️ All chats', callback_data: 'm:c:0' }],
  ]);
}

async function askMessage(sid) {
  const info = getSession(cur(sid));
  if (!info) return say('⚠️ That chat is not on this computer any more.');
  const s = load();
  awaiting = { kind: 'send', sid: info.id, at: Date.now() };
  if (!s.forum) set({ current: info.id });
  return say(`✍️ Type your message for <b>${esc(sessionLabel(info))}</b>.\nYour next messages go to this chat too, until you pick another one in 💬 Chats.`, {
    thread: null, header: false, keyboard: { force_reply: true, input_field_placeholder: `Message to ${info.title}`.slice(0, 64) },
  });
}

async function newMenu(q) {
  const seen = new Set();
  const rows = [];
  for (const w of listWindows()) for (const f of w.folders) if (!seen.has(f.toLowerCase())) { seen.add(f.toLowerCase()); rows.push([{ text: `🪟 ${path.basename(f)}`, callback_data: `n:${folderKey(f)}` }]); }
  for (const x of listSessions({ hours: 24 * 14, max: 60 })) {
    if (rows.length >= 10) break;
    if (x.cwd && !seen.has(x.cwd.toLowerCase()) && fs.existsSync(x.cwd)) { seen.add(x.cwd.toLowerCase()); rows.push([{ text: `📁 ${x.folder}`, callback_data: `n:${folderKey(x.cwd)}` }]); }
  }
  if (!rows.length) return view(q, '<b>➕ New chat</b>\n\nNo folder found. Open a folder in Antigravity first.', null);
  return view(q, '<b>➕ New chat</b>\nWhich folder?\n🪟 open in a window (the chat opens in a new tab) · 📁 recent folder (runs in the background)', rows);
}

async function askFirstMessage(cwd) {
  awaiting = { kind: 'new', cwd, at: Date.now() };
  return say(`➕ New chat in <b>${esc(path.basename(cwd))}</b>. Type the first message.`, { thread: null, header: false, keyboard: { force_reply: true, input_field_placeholder: `First message for ${path.basename(cwd)}`.slice(0, 64) } });
}

async function windowsMenu(q) {
  const ws = listWindows();
  if (!ws.length) return view(q, '<b>🪟 Windows</b>\n\nNo IDE window reports in. Open a folder in Antigravity (with the Agent Hub extension), or reload its window.', null);
  const text = ['<b>🪟 Windows</b>'];
  const rows = [];
  for (const w of ws) {
    const name = w.folders.map((f) => path.basename(f)).join(', ') || '(no folder)';
    text.push('', `<b>${esc(name)}</b>${w.focused ? ' · in front' : ''}`);
    text.push(w.claudeTabs.length ? w.claudeTabs.map((t) => `${t.active ? '▶️' : '•'} ${esc(t.label)}`).join('\n') : '<i>no Claude tabs</i>');
    if (w.folders[0]) rows.push([{ text: `📷 ${name}`.slice(0, 40), callback_data: `pw:${folderKey(w.folders[0])}` }, { text: '➕ New chat here', callback_data: `n:${folderKey(w.folders[0])}` }]);
  }
  rows.push([{ text: '🔄 Refresh', callback_data: 'm:w' }]);
  return view(q, text.join('\n'), rows);
}

async function screenMenu(q) {
  const rows = listWindows().filter((w) => w.folders[0]).map((w) => [{ text: `🪟 ${w.folders.map((f) => path.basename(f)).join(', ')}`.slice(0, 50), callback_data: `pw:${folderKey(w.folders[0])}` }]);
  rows.push([{ text: '🖥 The whole screen', callback_data: 'ps' }]);
  return view(q, '<b>📷 Screenshot</b>\nWhich one?', rows);
}

async function accountsMenu(q, note = '') {
  const { snapshot } = await import('../collector.mjs');
  const { st, views } = snapshot();
  const lines = ['<b>👤 Claude accounts</b>'];
  const rows = [];
  for (const v of views) {
    const active = v.name === st.active;
    const state = v.status === 'ok' ? '' : ` · ${v.status === 'session-limit' ? '5-hour limit' : v.status === 'weekly-limit' ? 'weekly limit' : v.status === 'needs-login' ? 'needs sign-in' : v.status}`;
    lines.push(`${active ? '🟢' : v.usable ? '⚪' : '🔴'} <b>${esc(v.email || v.name)}</b>${active ? ' (in use)' : ''}`);
    lines.push(`    5h ${v.five.util}% · week ${v.week.util}%${state}`);
    if (!active && v.usable && !st.frozen) rows.push([{ text: `🔄 Switch to ${v.email || v.name}`.slice(0, 60), callback_data: `sw:${v.name}` }]);
  }
  if (!views.length) lines.push('', 'No Claude account saved yet (Agent Hub → Accounts on the computer).');
  if (st.frozen) lines.push('', `🧊 Frozen on ${esc(acctLabel(st.frozen.name))}: no switching until you unfreeze.`);
  lines.push('', `⚙️ Agent Hub is ${hubEnabled() ? 'on' : '<b>off</b>'}`);
  if (note) lines.push('', note);
  rows.push([st.frozen ? { text: '🔓 Unfreeze', callback_data: 'uf' } : { text: '🧊 Freeze the account in use', callback_data: 'fz' }]);
  rows.push([hubEnabled() ? { text: '⏸ Turn the Agent Hub off', callback_data: 'hub:0' } : { text: '▶️ Turn the Agent Hub on', callback_data: 'hub:1' }, { text: '🔄 Refresh', callback_data: 'm:a' }]);
  return view(q, lines.join('\n'), rows);
}

async function settingsMenu(q) {
  const s = load();
  const box = (on) => (on ? '✅' : '⬜');
  const perm = { ask: 'ask before commands', edit: 'edits only, no questions', full: 'anything, no questions' }[s.permission] || s.permission;
  return view(q, [
    '<b>⚙️ Settings</b>',
    '',
    '<b>Send every reply</b>: each finished reply of every chat is posted here.',
    '<b>Type into the open tab</b>: messages appear in the chat\'s tab on the computer. Off: they run in the background.',
    '<b>Continue cut-off chats</b>: after an account switch, chats that were replying go on in a copy by themselves.',
    `<b>Background runs</b>: ${esc(perm)}.`,
  ].join('\n'), [
    [{ text: `${box(s.replies !== false)} Send every reply`, callback_data: 'set:replies' }],
    [{ text: `${box(s.mode !== 'background')} Type into the open tab`, callback_data: 'set:mode' }],
    [{ text: `${box(s.autoContinue !== false)} Continue cut-off chats`, callback_data: 'set:auto' }],
    [{ text: `🔐 Background runs: ${s.permission === 'edit' ? 'edits only' : s.permission === 'full' ? 'anything' : 'ask first'}`, callback_data: 'set:perm' }],
  ]);
}

// ───────────── chat actions ─────────────
function contextSid(msg) {
  const s = load();
  if (s.forum && msg.message_thread_id && s.threads[msg.message_thread_id]) return s.threads[msg.message_thread_id];
  const rep = msg.reply_to_message?.message_id;
  if (rep && s.msgMap[rep]) return s.msgMap[rep];
  return s.forum ? null : s.current || null;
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
  const r = await pressKeys({ sessionId: sid, title: info.title, cwd: info.cwd, keys });
  const name = { e: 'Enter', enter: 'Enter', x: 'Esc', esc: 'Esc' }[String(k).toLowerCase()] || k;
  return say(r.ok ? `⌨️ Pressed ${esc(name)} in the tab.` : `⚠️ ${esc(r.error)}`, { sid, buttons: sessionButtons(sid) });
}

async function stopChat(sid) {
  const s = load();
  const a = s.agents[root(sid)] ? getAgent(s.agents[root(sid)]) : null;
  if (a && a.status === 'working') { const { stop } = await import('../hub/runner.mjs'); stop(a.id); return say('⏹ Background run stopped.', { sid }); }
  return key(sid, 'esc');
}

async function continueCopy(sid, text) {
  const info = getSession(cur(sid));
  if (!info) return say('⚠️ Chat not found.');
  await say('🔀 Continuing in a copy…', { sid: info.id });
  return runBackground(info.id, info, text || 'Continue where you stopped.', { fork: true, openAfter: !!windowFor(info.cwd) });
}

// ───────────── typed commands (all of them also have buttons) ─────────────
async function command(msg, text) {
  const s = load();
  const [cmdRaw, ...rest] = text.trim().split(/\s+/);
  const cmd = cmdRaw.toLowerCase().replace(/@.*$/, '');
  const arg = rest.join(' ');
  const sid = contextSid(msg);
  const needSid = () => { if (!sid) { say(s.forum ? 'Use this inside a chat\'s topic.' : 'Pick a chat first in 💬 Chats.'); return false; } return true; };
  switch (cmd) {
    case '/start': case '/menu': return home();
    case '/help': return say(HELP, { thread: null });
    case '/chats': case '/sessions': return chatsMenu(null, 0);
    case '/windows': return windowsMenu(null);
    case '/accounts': case '/status': return accountsMenu(null);
    case '/settings': return settingsMenu(null);
    case '/screen': return arg ? command(msg, `/shot ${arg}`) : screenMenu(null);
    case '/new': {
      if (!rest.length) return newMenu(null);
      const [folder, ...p] = rest;
      if (!p.length) return say('Usage: /new &lt;folder&gt; &lt;message&gt;, or just /new for the menu.');
      return newChat(folder, p.join(' '));
    }
    case '/use': {
      const info = getSession(arg);
      if (!info) return say('Chat not found. Pick one in 💬 Chats.');
      set({ current: info.id });
      return chatCard(null, info.id);
    }
    case '/read': return needSid() && showChat(cur(sid), Math.min(Number(arg) || 6, 20));
    case '/shot': {
      if (arg) {
        const w = listWindows().find((x) => x.folders.some((f) => path.basename(f).toLowerCase().includes(arg.toLowerCase())));
        if (!w) return say(`No open window for "${esc(arg)}".`);
        return sendShot(null, w.folders[0], windowFolderName(w));
      }
      if (sid) { const info = getSession(cur(sid)); return sendShot(cur(sid), info?.cwd, info ? sessionLabel(info) : ''); }
      return screenMenu(null);
    }
    case '/key': return needSid() && key(cur(sid), arg || 'enter');
    case '/continue': return needSid() && continueCopy(sid, arg);
    case '/bg': return needSid() && (arg ? deliver(sid, arg, { forceBackground: true }) : say('Usage: /bg &lt;message&gt;'));
    case '/stop': return needSid() && stopChat(cur(sid));
    case '/switch': {
      const sw = await import('../switcher.mjs');
      if (!arg) { const r = await sw.autoSwitchIfNeeded('telegram'); return say(r?.switched ? `Switched to ${esc(acctLabel(r.to))}.` : 'No switch needed. Pick an account in 👤 Accounts.'); }
      const r = await sw.switchTo(arg, 'manual (Telegram)');
      return say(r.changed ? `🔄 Switched to ${esc(acctLabel(r.to))}.` : `Already on ${esc(acctLabel(r.to))}.`);
    }
    case '/freeze': { const r = await (await import('../switcher.mjs')).freezeActive(); return say(`🧊 Frozen on ${esc(acctLabel(r.frozen))}.`); }
    case '/unfreeze': { const r = await (await import('../switcher.mjs')).unfreeze(); return say(r.unfrozen ? `🔓 Unfrozen.${r.switched ? ` Switched to ${esc(acctLabel(r.to))}.` : ''}` : 'Nothing was frozen.'); }
    case '/on': case '/off': setHub(cmd === '/on'); return say(cmd === '/on' ? '▶️ Agent Hub on.' : '⏸ Agent Hub off: nothing runs on its own. Telegram keeps working.');
    case '/agents': {
      const list = listAgents().filter((a) => a.status !== 'removed').slice(-15);
      return say(list.length ? '<b>Helper agents</b>\n' + list.map((a) => `• ${esc(a.name)} (${a.platform}) · ${esc(a.status)}${a.lastReply ? `: ${esc(a.lastReply.slice(0, 80))}` : ''}`).join('\n') : 'No helper agents.');
    }
    case '/mode': if (!['tab', 'background'].includes(arg)) return settingsMenu(null); set({ mode: arg }); return say(`Mode: ${arg}.`);
    case '/replies': set({ replies: arg !== 'off' }); return say(`Send every reply: ${arg !== 'off' ? 'on' : 'off'}.`);
    case '/autocontinue': set({ autoContinue: arg !== 'off' }); return say(`Continue cut-off chats: ${arg !== 'off' ? 'on' : 'off'}.`);
    case '/here': {
      if (msg.chat.type === 'private') return say('Send /here inside the group you want to use.');
      set({ chatId: msg.chat.id, forum: !!msg.chat.is_forum, chatTitle: msg.chat.title || '', topics: {}, threads: {} });
      await say(msg.chat.is_forum ? '✅ This group is now the remote. Each chat gets its own topic (the bot needs to be an admin who can manage topics).' : '✅ This group is now the remote. Turn on Topics in the group settings to get one topic per chat.', { thread: null });
      return home();
    }
    case '/dm': set({ chatId: s.userId, forum: false, chatTitle: '' }); await say('✅ Using the direct chat again.'); return home();
    default: return say('I don\'t know that command. Use the menu below, or /help.', { thread: null, keyboard: MAIN_KEYBOARD });
  }
}

function setHub(on) {
  saveConfig({ enabled: on });
  appendLog('settings-changed', { enabled: on, via: 'telegram' });
  bus.emit('accountsChanged');
}

// ───────────── incoming updates ─────────────
async function onCallback(q) {
  const s = load();
  if (q.from?.id !== s.userId) return;
  const [kind, a, b] = String(q.data || '').split(':');
  await api('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  switch (kind) {
    case 'a': {
      const p = approvals.get(a);
      if (!p) return say('That question already expired.');
      approvals.delete(a);
      clearTimeout(p.timer);
      p.resolve(b === 'y');
      if (p.messageId) await api('editMessageReplyMarkup', { chat_id: s.chatId, message_id: p.messageId, reply_markup: { inline_keyboard: [[{ text: b === 'y' ? '✅ Allowed' : '⛔ Denied', callback_data: 'noop' }]] } }).catch(() => {});
      return;
    }
    case 'm': // menus
      if (a === 'c') return chatsMenu(q, Number(b) || 0);
      if (a === 'n') return newMenu(q);
      if (a === 'w') return windowsMenu(q);
      if (a === 'a') return accountsMenu(q);
      if (a === 's') return settingsMenu(q);
      return;
    case 's': if (!s.forum) set({ current: cur(a) }); return chatCard(q, a); // a chat's card
    case 'w': return askMessage(a);
    // Read, Screenshot, Enter and Esc act on exactly the chat the button was made for.
    case 'r': return showChat(a);
    case 'p': { const info = getSession(a); return sendShot(a, info?.cwd, info ? sessionLabel(info) : ''); }
    case 'k': return key(a, b);
    case 'x': return stopChat(a);
    case 'c': return continueCopy(a);
    case 'n': { const cwd = folderKeys.get(a); return cwd ? askFirstMessage(cwd) : newMenu(q); }
    case 'pw': { const cwd = folderKeys.get(a); return cwd ? sendShot(null, cwd, path.basename(cwd)) : screenMenu(q); }
    case 'ps': return sendShot(null, null, 'Screen');
    case 'sw': { // switching stops open chats: ask first
      return view(q, `🔄 Switch Claude Code to <b>${esc(acctLabel(a))}</b>?\n\nChats that are open on the current account stop and continue in a copy when you send them a message.`, [[{ text: '✅ Switch', callback_data: `swy:${a}` }, { text: '✖️ Cancel', callback_data: 'm:a' }]]);
    }
    case 'swy': {
      const r = await (await import('../switcher.mjs')).switchTo(a, 'manual (Telegram)').catch((e) => ({ error: e.message }));
      return accountsMenu(q, r.error ? `⚠️ ${esc(r.error)}` : r.changed ? `✅ Switched to ${esc(acctLabel(r.to))}.` : `Already on ${esc(acctLabel(r.to))}.`);
    }
    case 'fz': { const r = await (await import('../switcher.mjs')).freezeActive().catch((e) => ({ error: e.message })); return accountsMenu(q, r.error ? `⚠️ ${esc(r.error)}` : `🧊 Frozen on ${esc(acctLabel(r.frozen))}.`); }
    case 'uf': { await (await import('../switcher.mjs')).unfreeze().catch(() => {}); return accountsMenu(q, '🔓 Unfrozen.'); }
    case 'hub': setHub(a === '1'); return accountsMenu(q, a === '1' ? '▶️ Agent Hub on.' : '⏸ Agent Hub off: nothing runs on its own. Telegram keeps working.');
    case 'set': {
      if (a === 'replies') set({ replies: s.replies === false });
      if (a === 'mode') set({ mode: s.mode === 'background' ? 'tab' : 'background' });
      if (a === 'auto') set({ autoContinue: s.autoContinue === false });
      if (a === 'perm') settings({ permission: s.permission === 'edit' ? 'ask' : 'edit' }); // "anything" only on the computer
      return settingsMenu(q);
    }
    case 'q': { const t = pendingText.get(b); pendingText.delete(b); if (!t) return; if (!s.forum) set({ current: a }); return deliver(a, t); }
  }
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
    await call(s.token, 'sendMessage', { chat_id: msg.chat.id, text: `👋 Hi! To connect this bot to your computer, enter this code there:\n\n🔑 ${code}\n\nAgent Hub → Home → Telegram → Enter code (or run: cam telegram pair ${code}).\nThe code is valid for 10 minutes.` });
    appendLog('telegram-pair-code', { from: msg.from.id });
    return;
  }
  if (msg.from?.id !== s.userId) { appendLog('telegram-ignored', { from: msg.from?.id, chat: msg.chat?.id }); return; }
  if (msg.chat.id !== s.chatId && !(msg.chat.type !== 'private' && /^\/here\b/.test(text))) {
    if (msg.chat.type === 'private') return call(s.token, 'sendMessage', { chat_id: msg.chat.id, text: 'The remote uses your group now. Send /dm in the group to come back here.' });
    return;
  }
  if (!text.trim()) return say('Only text messages for now.');
  // main menu buttons
  const menu = Object.entries(MENU).find(([, label]) => label === text.trim())?.[0];
  if (menu) {
    awaiting = null;
    if (menu === 'chats') return chatsMenu(null, 0);
    if (menu === 'new') return newMenu(null);
    if (menu === 'windows') return windowsMenu(null);
    if (menu === 'screen') return screenMenu(null);
    if (menu === 'accounts') return accountsMenu(null);
    if (menu === 'settings') return settingsMenu(null);
  }
  if (text.startsWith('/')) { awaiting = null; return command(msg, text); }
  // the message the bot asked for (✍️ Send a message / ➕ New chat)
  const want = takeAwaiting();
  if (want?.kind === 'new') return newChat(want.cwd, text);
  if (want?.kind === 'send') return deliver(want.sid, text);
  const sid = contextSid(msg);
  if (sid) return deliver(sid, text);
  // no chat chosen yet: ask which one
  const k = crypto.randomBytes(3).toString('hex');
  pendingText.set(k, text);
  const l = listSessions({ hours: 72, max: 8 });
  if (!l.length) return say('There is no chat to send this to. Start one with ➕ New chat.', { thread: null, keyboard: MAIN_KEYBOARD });
  return say('Which chat should get this?', { buttons: l.map((x) => [{ text: `${stateIcon(x)} ${x.folder} · ${x.title}`.slice(0, 60), callback_data: `q:${x.id}:${k}` }]), thread: null });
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
      conflictSince = 0;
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
      if (e.code === 409) {
        // A webhook blocks reading: remove it (this bot is read by polling only).
        if (/webhook/i.test(e.message)) { await call(s.token, 'deleteWebhook', {}).catch(() => {}); continue; }
        // Right after a restart, Telegram keeps the old connection for up to a minute: only a lasting
        // conflict is a problem (the same bot on another computer, or Claude Code's own Telegram plugin).
        conflictSince ||= Date.now();
        if (Date.now() - conflictSince > 90e3) set({ lastError: 'Another program is reading this bot: the same bot token on another computer, or in Claude Code\'s own Telegram plugin. Use a separate bot for each computer.' });
        await sleep(5000);
        continue;
      }
      set({ lastError: e.code === 401 ? 'The bot token is not valid any more.' : e.message });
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
  // first start with this version: don't act on a switch from before it
  if (S.announcedSwitchAt === undefined) { const at = loadState().lastSwitch?.at || 0; S.announcedSwitchAt = at; S.continuedSwitchAt = at; save(); }
  bus.on('agent', (a) => { onAgent(a).catch((e) => appendLog('telegram-error', { error: e.message })); });
  watchLoop();
  if (S.token && S.enabled !== false) { pollLoop(); if (S.userId) registerCommands(); }
}

function restartPolling() {
  // Clear a pending stop first: after Disconnect + Set up, the old loop may still be waiting on Telegram;
  // it then simply goes on (with the new token) instead of ending and leaving nothing reading.
  stopRequested = false;
  if (polling) return;
  pollLoop();
}
let conflictSince = 0;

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
  await registerCommands();
  await say('✅ Paired. This bot now answers only you.', { thread: null });
  await home();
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
  await say(`👋 Agent Hub is connected. ${listWindows().length} IDE window(s) report in.`, { thread: null });
  await home();
  return { ok: true };
}

/**
 * "Switch and continue this chat" from the IDE: the chat goes on in a copy on the account now in use (Claude
 * Code keeps the old tab on the old account) with the user's next message; the copy opens in a new tab.
 */
export async function continueChat(sessionId, prompt) {
  const info = getSession(cur(sessionId));
  if (!info) throw new Error('That chat was not found on this computer.');
  const text = String(prompt || '').trim() || 'Continue where you stopped.';
  await say(`🔀 Continuing <b>${esc(sessionLabel(info))}</b> in a copy on the account now in use (asked from the IDE)…`, { sid: info.id });
  const r = await runBackground(info.id, info, text, { fork: true, openAfter: true });
  return { ok: true, chat: info.id, title: info.title, ...r };
}

/** Recent chats in a folder (for the IDE's account switcher). */
export function chatsIn(cwd) {
  const norm = (p) => String(p || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  const want = norm(cwd);
  return listSessions({ hours: 24 * 7, max: 60, keep: new Set([...Object.keys(load().alias), ...Object.keys(load().agents)]) })
    .filter((x) => { const c = norm(x.cwd); return want && (c === want || c.startsWith(want + '\\')); })
    .map((x) => ({ id: x.id, title: x.title, updatedAt: x.updatedAt, busy: busy.has(x.id) }));
}
