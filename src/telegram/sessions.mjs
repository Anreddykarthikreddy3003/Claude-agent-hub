/**
 * Claude Code chats on this computer, from Claude's own files (~/.claude/projects/<folder>/<session>.jsonl):
 * every tab, every window and every folder. Also the live hook events our plugin records for each chat
 * (prompt sent, reply finished, Claude needs input), so the bot knows which chats are busy.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DATA } from '../paths.mjs';

export const PROJECTS = process.env.CAM_CLAUDE_PROJECTS || path.join(os.homedir(), '.claude', 'projects');
export const EVENTS_FILE = path.join(DATA, 'session-events.jsonl');

function readSlice(file, start, len) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** Head and tail of a (possibly very large) chat file, as parsed records. */
function records(file, size, { head = 64 * 1024, tail = 768 * 1024 } = {}) {
  const parse = (txt, dropFirst) => {
    const lines = txt.split('\n');
    if (dropFirst) lines.shift(); // cut mid-line
    const out = [];
    for (const l of lines) { if (!l.trim()) continue; try { out.push(JSON.parse(l)); } catch {} }
    return out;
  };
  if (size <= head + tail) return { head: parse(readSlice(file, 0, size), false), tail: null };
  return { head: parse(readSlice(file, 0, head), false), tail: parse(readSlice(file, size - tail, tail), true) };
}

const textOf = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.filter((x) => x?.type === 'text').map((x) => x.text).join('\n') : '');
/** A real typed prompt (not a tool result, command wrapper or system reminder). */
const isHumanPrompt = (r) => r.type === 'user' && !r.isMeta && !r.isSidechain && !r.toolUseResult && (() => { const t = textOf(r.message?.content).trim(); return t && !t.startsWith('<') && !/^\[Request interrupted/.test(t); })();

/** One chat's summary. */
export function sessionInfo(file) {
  let st;
  try { st = fs.statSync(file); } catch { return null; }
  const id = path.basename(file, '.jsonl');
  const { head, tail } = records(file, st.size);
  const all = tail ? [...head, ...tail] : head;
  let title = '', cwd = '', owner = null, entry = '', firstPrompt = '', lastPrompt = '', lastReply = '', lastAt = 0, apiError = null, forkedFrom = null;
  for (const r of all) {
    if (r.type === 'ai-title' && r.aiTitle) title = r.aiTitle;
    if (r.type === 'custom-title' && r.customTitle) title = r.customTitle;
    if (r.type === 'session-owner' && r.accountUuid) owner = r.accountUuid;
    if (r.type === 'derived-from' && (r.sessionId || r.parentSessionId)) forkedFrom = r.parentSessionId || r.fromSessionId || null;
    if (r.cwd && !cwd) cwd = r.cwd;
    if (r.entrypoint) entry = r.entrypoint;
    if (isHumanPrompt(r)) { const t = textOf(r.message.content).trim(); if (!firstPrompt) firstPrompt = t; lastPrompt = t; }
    if (r.type === 'assistant' && !r.isSidechain) {
      const t = textOf(r.message?.content).trim();
      if (t) { lastReply = t; apiError = r.isApiErrorMessage ? t : null; }
    }
    const ts = Date.parse(r.timestamp || '');
    if (ts > lastAt) lastAt = ts;
  }
  return {
    id, file, cwd, folder: cwd ? path.basename(cwd) : '?', title: title || (firstPrompt || '(untitled chat)').replace(/\s+/g, ' ').slice(0, 80),
    owner, entry, lastPrompt: lastPrompt.slice(0, 600), lastReply: lastReply.slice(0, 4000), apiError, forkedFrom,
    updatedAt: st.mtimeMs, lastAt: lastAt || st.mtimeMs, sizeKb: Math.round(st.size / 1024),
  };
}

/** Recent chats, newest first. */
export function listSessions({ hours = 72, max = 40, keep = new Set() } = {}) {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch { return out; }
  const cutoff = Date.now() - hours * 3600e3;
  const files = [];
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(PROJECTS, d)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const f of names) {
      const full = path.join(PROJECTS, d, f);
      try { const m = fs.statSync(full).mtimeMs; if (m >= cutoff) files.push([full, m]); } catch {}
    }
  }
  files.sort((a, b) => b[1] - a[1]);
  // Headless runs (helper agents, priming) are left out, except chats the bot itself continued.
  for (const [f] of files.slice(0, max * 2)) {
    if (out.length >= max) break;
    const s = sessionInfo(f);
    if (s && (s.entry !== 'sdk-cli' || keep.has(s.id))) out.push(s);
  }
  return out;
}

/** Find a chat file by full or short (prefix) session id. */
export function findSessionFile(idOrPrefix) {
  const want = String(idOrPrefix || '').toLowerCase();
  if (!/^[0-9a-f-]{4,36}$/.test(want)) return null;
  let dirs = [];
  try { dirs = fs.readdirSync(PROJECTS); } catch { return null; }
  let best = null;
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(PROJECTS, d)); } catch { continue; }
    for (const f of names) {
      if (!f.endsWith('.jsonl') || !f.toLowerCase().startsWith(want)) continue;
      const full = path.join(PROJECTS, d, f);
      const m = fs.statSync(full).mtimeMs;
      if (!best || m > best[1]) best = [full, m];
    }
  }
  return best?.[0] || null;
}

export const getSession = (id) => { const f = findSessionFile(id); return f ? sessionInfo(f) : null; };

/** The last n messages of a chat (prompts and replies; tool calls summarised). */
export function readChat(id, n = 8) {
  const f = findSessionFile(id);
  if (!f) return [];
  const st = fs.statSync(f);
  const { head, tail } = records(f, st.size, { head: 0, tail: 2 * 1024 * 1024 });
  const all = tail || head;
  const msgs = [];
  let tools = [];
  for (const r of all) {
    if (r.isSidechain) continue;
    if (isHumanPrompt(r)) { tools = []; msgs.push({ role: 'you', text: textOf(r.message.content).trim(), at: Date.parse(r.timestamp || '') }); continue; }
    if (r.type !== 'assistant') continue;
    for (const b of r.message?.content || []) {
      if (b.type === 'tool_use') tools.push(b.name);
      if (b.type === 'text' && b.text?.trim()) {
        msgs.push({ role: 'claude', text: b.text.trim(), tools: tools.length ? [...new Set(tools)] : undefined, error: !!r.isApiErrorMessage, at: Date.parse(r.timestamp || '') });
        tools = [];
      }
    }
  }
  return msgs.slice(-n);
}

/** Has a human prompt containing this text been recorded since `since`? (delivery check for typed prompts) */
export function promptArrived(id, text, since) {
  const f = findSessionFile(id);
  if (!f) return false;
  const st = fs.statSync(f);
  if (st.mtimeMs < since - 2000) return false;
  const { head, tail } = records(f, st.size, { head: 0, tail: 256 * 1024 });
  const want = String(text).trim().slice(0, 60);
  return (tail || head).some((r) => isHumanPrompt(r) && Date.parse(r.timestamp || '') >= since - 5000 && textOf(r.message.content).trim().startsWith(want));
}

// ── hook events (written by the plugin hooks in every chat; read by the bot) ──

/** Called from the hooks: one short line per event. Must be fast and must never throw. */
export function recordHookEvent(event, input) {
  try {
    if (!input?.session_id) return;
    const e = { t: Date.now(), ev: event, sid: input.session_id, cwd: input.cwd || '' };
    if (input.transcript_path) e.tp = input.transcript_path;
    if (event === 'prompt' && input.prompt) e.prompt = String(input.prompt).slice(0, 300);
    if (event === 'notification' && input.message) e.msg = String(input.message).slice(0, 300);
    if (input.permission_mode) e.mode = input.permission_mode;
    fs.mkdirSync(DATA, { recursive: true });
    fs.appendFileSync(EVENTS_FILE, JSON.stringify(e) + '\n');
  } catch {}
}

/**
 * Shrink the event file without losing state: keep the newest event of each chat (so an open dialog stays
 * known), drop the rest. Returns the new size.
 */
function compactHookEvents() {
  try {
    const last = new Map();
    for (const l of fs.readFileSync(EVENTS_FILE, 'utf8').split('\n')) {
      if (!l.trim()) continue;
      try { const e = JSON.parse(l); if (e.sid) last.set(e.sid, l); } catch {}
    }
    const keep = [...last.values()].join('\n') + (last.size ? '\n' : '');
    const tmp = `${EVENTS_FILE}.tmp`;
    fs.writeFileSync(tmp, keep);
    fs.renameSync(tmp, EVENTS_FILE);
    return Buffer.byteLength(keep);
  } catch { return 0; }
}

/** Read new hook events after byte offset `from`. Returns { events, offset }. Rotates the file when large. */
export function readHookEvents(from = 0) {
  let size = 0;
  try { size = fs.statSync(EVENTS_FILE).size; } catch { return { events: [], offset: 0 }; }
  if (from > size) from = 0; // rotated
  if (size === from) {
    if (size > 2 * 1024 * 1024) return { events: [], offset: compactHookEvents() };
    return { events: [], offset: size };
  }
  const txt = readSlice(EVENTS_FILE, from, size - from);
  const end = txt.lastIndexOf('\n') + 1; // only whole lines
  const events = [];
  for (const l of txt.slice(0, end).split('\n')) { if (!l.trim()) continue; try { events.push(JSON.parse(l)); } catch {} }
  return { events, offset: from + Buffer.byteLength(txt.slice(0, end)) };
}

/** Current end of the hook event file (start reading from here to see only new events). */
export function hookEventsEnd() {
  try { return fs.statSync(EVENTS_FILE).size; } catch { return 0; }
}

// ── forks ("Continue in a copy", /fork, --fork-session): a copy is a new chat (new id, new tab) whose file
// starts with {"type":"derived-from", sessions:[{ id: <original>, via: "fork" }]}. Copies of copies name the
// original too. The old tab stays as it was, so prompts must go to the newest member of the family.

/** The chat this one was forked from (null if it is not a fork). */
export function forkOrigin(id) {
  const f = findSessionFile(id);
  if (!f) return null;
  let head = '';
  try { head = readSlice(f, 0, Math.min(fs.statSync(f).size, 32 * 1024)); } catch { return null; }
  if (!head.includes('"via":"fork"')) return null;
  for (const l of head.split('\n')) {
    if (!l.includes('"derived-from"')) continue;
    try {
      const j = JSON.parse(l);
      const s = (j.sessions || []).find((x) => x.via === 'fork' && x.id && x.id !== id);
      if (s) return s.id;
    } catch {}
  }
  return null;
}

/** Copies of any chat in `ids`, from the same folder: [{ id, updatedAt }]. */
export function forksOf(ids) {
  const want = [...ids].filter(Boolean);
  if (!want.length) return [];
  const f = findSessionFile(want[0]);
  if (!f) return [];
  const dir = path.dirname(f);
  const out = [];
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl')); } catch { return out; }
  for (const n of names) {
    const full = path.join(dir, n);
    const id = n.slice(0, -6);
    if (want.includes(id)) continue;
    let st;
    try { st = fs.statSync(full); } catch { continue; }
    let head = '';
    try { head = readSlice(full, 0, Math.min(st.size, 32 * 1024)); } catch { continue; }
    if (head.includes('"via":"fork"') && want.some((w) => head.includes(`"id":"${w}"`))) out.push({ id, updatedAt: st.mtimeMs });
  }
  return out;
}

/**
 * Is this chat showing a permission or question dialog right now? Read from the hook event file at the moment
 * of use (not from memory): the last relevant event of the chat is a Notification other than "waiting for your
 * input", with no prompt / reply / new start after it. Returns the dialog text, or null.
 */
export function openDialog(sid) {
  let txt;
  try { txt = fs.readFileSync(EVENTS_FILE, 'utf8'); } // the whole file (kept under 2 MB)
  catch (e) { return e.code === 'ENOENT' ? null : 'The state of this chat could not be read'; } // unknown: type nothing
  const lines = txt.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].includes(sid)) continue;
    let e;
    try { e = JSON.parse(lines[i]); } catch { continue; }
    if (e.sid !== sid) continue;
    if (e.ev === 'notification') return /waiting for your input/i.test(e.msg || '') ? null : e.msg || 'Claude is asking something';
    if (e.ev === 'prompt' || e.ev === 'stop' || e.ev === 'session-start') return null;
  }
  return null;
}

// ── continuing chats after an account switch ──

/** What Claude Code writes into a chat when the account's limit is reached. */
/** Claude Code refusing to continue a chat of another account. */
export const SIGNIN_RE = /can.?t continue on your current sign-?in|another account'?s? session/i;

export const LIMIT_RE = /hit your [\w -]{0,30}limit|usage limit|limit (reached|resets)|out of (usage )?credits|rate.?limit|\b429\b/i;

/**
 * Chats to continue in a copy after Claude Code switched away from an account (pure, for tests):
 *  • chats that ended with the limit message shortly before or after the switch, and
 *  • chats that were replying at the switch and have not moved since (cut off).
 * Left out: chats of the account now in use, chats that went on after the switch (a reply, a new prompt),
 * chats whose folder saw new activity after the switch (continued by hand), and chats that already have a
 * newer copy. (Typing into the blocked old tab, or other chats in that folder, do not count as going on.)
 */
export function chatsToContinue({ sessions, events, busyIds = new Set(), switchAt, fromUuid = null, activeUuid = null, now = Date.now(), copiesOf = () => [] }) {
  const out = [];
  for (const s of sessions) {
    if (activeUuid && s.owner === activeUuid) continue;
    // any chat of an account other than the one in use, not only of the account just left: a chat can be
    // stuck on an account that was switched away from earlier
    const recent = s.lastAt >= switchAt - 30 * 60e3;
    const limited = !!s.apiError && LIMIT_RE.test(s.apiError) && recent;
    // stopped because it belongs to the old account ("can't continue on your current sign-in")
    const locked = !!s.apiError && SIGNIN_RE.test(s.apiError) && recent;
    const cut = busyIds.has(s.id) && now - s.updatedAt > 60e3;
    if (!limited && !locked && !cut) continue;
    // it went on by itself after the switch (a normal reply, not an error)
    if (s.lastAt > switchAt + 5e3 && !s.apiError) continue;
    if (copiesOf(s.id).some((c) => c.updatedAt > switchAt)) continue;
    out.push({ id: s.id, reason: limited ? 'limit' : locked ? 'locked' : 'cut-off' });
  }
  return out;
}
