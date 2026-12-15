/**
 * IDE windows: every Antigravity / VS Code window runs the Agent Hub extension, which reports its folders and
 * Claude tabs (heartbeat) and carries out commands for the bot (open a chat with a prompt, reveal a tab).
 * Keys and screenshots go through a small Windows helper (win.ps1).
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DATA } from '../paths.mjs';
import { bus } from '../hub/store.mjs';
import { sleep } from '../util.mjs';
import { promptArrived, readHookEvents, hookEventsEnd } from './sessions.mjs';

const WIN_PS1 = path.join(path.dirname(fileURLToPath(import.meta.url)), 'win.ps1');
const windows = new Map(); // windowId → { windowId, folders, claudeTabs, focused, app, seenAt }
const pending = new Map(); // command id → { resolve, timer }

const norm = (p) => String(p || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();

/** Heartbeat from an extension (every few seconds, and on tab changes). */
export function heartbeat(w) {
  if (!w?.windowId) return { ok: false };
  windows.set(w.windowId, { ...w, folders: (w.folders || []).slice(0, 20), claudeTabs: (w.claudeTabs || []).slice(0, 50), seenAt: Date.now() });
  return { ok: true };
}

export function listWindows() {
  const now = Date.now();
  for (const [id, w] of windows) if (now - w.seenAt > 60e3) windows.delete(id);
  return [...windows.values()].sort((a, b) => (a.folders[0] || '').localeCompare(b.folders[0] || ''));
}

/** The window whose folder contains this path (the deepest match wins). */
export function windowFor(cwd) {
  const c = norm(cwd);
  let best = null, depth = -1;
  for (const w of listWindows()) {
    for (const f of w.folders) {
      const nf = norm(f);
      if ((c === nf || c.startsWith(nf + '\\')) && nf.length > depth) { best = w; depth = nf.length; }
    }
  }
  return best;
}

/** Folder name the IDE shows in its window title. */
export const windowFolderName = (w) => path.basename(w?.folders?.[0] || '');

/** Send a command to one window's extension and wait for its answer. */
export function ideCommand(windowId, type, args = {}, timeoutMs = 15000) {
  const id = crypto.randomBytes(6).toString('hex');
  return new Promise((resolve) => {
    const timer = setTimeout(() => { pending.delete(id); resolve({ ok: false, error: 'The IDE window did not answer (is the Agent Hub extension up to date?).' }); }, timeoutMs);
    pending.set(id, { resolve, timer });
    bus.emit('ide', { id, windowId, type, ...args });
  });
}

/** Answer from an extension. */
export function ideResult(r) {
  const p = pending.get(r?.id);
  if (!p) return { ok: false };
  clearTimeout(p.timer);
  pending.delete(r.id);
  p.resolve(r);
  return { ok: true };
}

/** Run the Windows helper. */
export function win(action, { folder = '', keys = '', out = '' } = {}) {
  if (process.platform !== 'win32') return Promise.resolve({ ok: false, error: 'Keys and screenshots are available on Windows only.' });
  return new Promise((resolve) => {
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', WIN_PS1, '-Action', action];
    if (folder) args.push('-Folder', folder);
    if (keys) args.push('-Keys', keys);
    if (out) args.push('-Out', out);
    const p = spawn('powershell.exe', args, { windowsHide: true });
    let s = '';
    p.stdout.on('data', (d) => (s += d));
    const t = setTimeout(() => { try { p.kill(); } catch {} }, 30000);
    p.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(s.trim().split('\n').pop())); } catch { resolve({ ok: false, error: s.trim().slice(0, 300) || 'window helper failed' }); } });
    p.on('error', (e) => { clearTimeout(t); resolve({ ok: false, error: e.message }); });
  });
}

// One keyboard action at a time: two prompts must never interleave their keys.
let keyChain = Promise.resolve();
const serial = (fn) => { const run = keyChain.then(fn, fn); keyChain = run.catch(() => {}); return run; };

const flatTitle = (t) => String(t || '').replace(/s+/g, ' ').replace(/[.…]+$/, '').trim().toLowerCase();
/**
 * Is the tab in front exactly this chat? Checked by title; when several open Claude tabs share the title the
 * right one cannot be told apart, so the answer is no (nothing is typed). A new chat's tab is "Claude Code".
 */
export function rightTab(state, title) {
  const want = flatTitle(title);
  if (!want) return { ok: false, error: 'The chat has no title yet, so its tab cannot be told apart from others.' };
  const same = (l) => { const x = flatTitle(l); return !!x && (x === want || (x.length >= 16 && (want.startsWith(x) || x.startsWith(want)))); };
  if (!same(state?.activeLabel)) return { ok: false, wrongTab: true, error: `The tab in front is "${state?.activeLabel || 'not a Claude chat'}", not this chat.` };
  if ((state.claudeLabels || []).filter(same).length > 1) return { ok: false, ambiguous: true, error: 'Several open tabs have the title of this chat, so the right one cannot be told apart.' };
  return { ok: true };
}

/**
 * Type a prompt into a chat's tab and send it:
 * the extension opens the chat (or a new one) with the prompt in the input box, the helper brings that window
 * to the front, the extension confirms its Claude input has the focus, then Enter. Delivery is confirmed from
 * the chat file. Anything unclear → { ok: false } and the caller runs the turn in the background instead.
 */
export function typeIntoTab({ sessionId = null, title = null, cwd, prompt, guard = null }) {
  return serial(async () => {
    const w = windowFor(cwd);
    if (!w) return { ok: false, error: 'no-window' };
    const folder = windowFolderName(w);
    // A new chat takes the prompt from Claude Code's own "open" command. An open chat does not (its input box
    // stays empty), so for it the prompt is pasted from the clipboard, which is restored afterwards.
    const opened = await ideCommand(w.windowId, sessionId ? 'reveal' : 'open', { sessionId, prompt });
    if (!opened.ok) return { ok: false, error: opened.error || 'The chat could not be opened.' };
    // The right chat must be in front before anything is typed (a just-started window may not show it yet).
    // Known tab: compare the chat id exactly. Unknown tab: only a unique, matching title will do.
    const isRight = (st) => {
      if (!sessionId) return st?.activeSid ? { ok: false, wrongTab: true, error: 'Another chat is in front.' } : flatTitle(st?.activeLabel) === 'claude code' ? { ok: true } : { ok: false, wrongTab: true, error: 'The new chat tab is not in front.' };
      if (st?.activeSid) return st.activeSid === sessionId ? { ok: true } : { ok: false, wrongTab: true, error: 'Another chat is in front.' };
      return rightTab(st, title);
    };
    let rt = isRight(opened);
    if (!rt.ok && !rt.ambiguous && sessionId) { await sleep(1500); rt = isRight(await ideCommand(w.windowId, 'reveal', { sessionId })); }
    if (!rt.ok) return { ok: false, error: rt.error, wrongTab: true };
    const since = Date.now();
    const mark = hookEventsEnd();
    // Someone working on the computer can take the focus at any moment: try up to 3 times. Every key press is
    // made only while this window is in front with its Claude input focused, so nothing lands anywhere else.
    let lastErr = null, done = false;
    for (let attempt = 0; attempt < 3 && !done; attempt++) {
      if (attempt) await sleep(1500);
      const front = await win('front', { folder });
      if (!front.ok) { lastErr = front.error; continue; }
      const ready = await ideCommand(w.windowId, 'focus-input', {});
      if (!ready.ok || !ready.focused || !ready.claudeActive) { lastErr = ready.error || 'The Claude input did not get the focus.'; continue; }
      const r1 = isRight(ready);
      if (!r1.ok) { lastErr = r1.error; continue; }
      const dialog = guard?.(); // a permission / question dialog appeared meanwhile: type nothing
      if (dialog) { if (sessionId) ideCommand(w.windowId, 'clipboard-restore', {}); return { ok: false, dialog }; }
      if (sessionId) {
        const clip = await ideCommand(w.windowId, 'clipboard-set', { text: prompt });
        if (!clip.ok) { lastErr = clip.error || 'The clipboard could not be set.'; continue; }
        const pasted = await win('key', { folder, keys: '^a^v' }); // replace whatever is in the input box
        if (!pasted.ok) { lastErr = pasted.error; continue; }
        await sleep(1000); // let the pasted text land fully in the input box (Enter too early sends it cut short)
      }
      const chk = isRight(await ideCommand(w.windowId, 'check', {})); // still the right chat, right before Enter
      if (!chk.ok) { lastErr = chk.error; continue; }
      const late = guard?.();
      if (late) { if (sessionId) ideCommand(w.windowId, 'clipboard-restore', {}); return { ok: false, dialog: late }; }
      const sent = await win('key', { folder, keys: '{ENTER}' });
      if (!sent.ok) { lastErr = sent.error; continue; }
      done = true;
    }
    if (sessionId) ideCommand(w.windowId, 'clipboard-restore', {});
    if (!done) return { ok: false, error: lastErr || 'The prompt could not be typed.' };
    // Delivered = Claude Code's prompt hook fired for this folder with this text (or it is in the chat file).
    // Compare loosely (spacing, the first 40 characters); a shorter arrival is reported, never hidden.
    const flat = (t) => String(t || '').replace(/\s+/g, ' ').trim();
    const sentText = flat(prompt);
    const want = sentText.slice(0, 40);
    const c = norm(cwd);
    for (let i = 0; i < 20; i++) {
      await sleep(1000);
      const hit = readHookEvents(mark).events.find((e) => e.ev === 'prompt' && (sessionId ? e.sid === sessionId : norm(e.cwd) === c) && flat(e.prompt).startsWith(want));
      if (hit) {
        // the hook keeps the first 300 characters: compare what both sides have
        const got = flat(hit.prompt);
        const shortened = got.length < Math.min(sentText.length, 300);
        ideCommand(w.windowId, 'learn', { sessionId: hit.sid }); // that tab shows this chat
        return { ok: true, window: folder, sessionId: hit.sid, ...(shortened ? { shortened: got } : {}) };
      }
      if (sessionId && promptArrived(sessionId, prompt, since)) return { ok: true, window: folder, sessionId };
    }
    return { ok: false, error: 'The prompt did not arrive in the chat.', typed: true };
  });
}

/** Press keys in a chat's tab (Enter / Esc / arrows / digits), e.g. to answer a question on screen. */
export function pressKeys({ sessionId, title = null, cwd, keys }) {
  return serial(async () => {
    const w = windowFor(cwd);
    if (!w) return { ok: false, error: 'No IDE window is open for this folder.' };
    const folder = windowFolderName(w);
    if (sessionId) { const o = await ideCommand(w.windowId, 'reveal', { sessionId }); if (!o.ok) return o; }
    const front = await win('front', { folder });
    if (!front.ok) return front;
    const ready = await ideCommand(w.windowId, 'check', {});
    if (!ready.focused || !ready.claudeActive) return { ok: false, error: 'The Claude tab is not in front.' };
    if (sessionId) { const r = ready.activeSid ? (ready.activeSid === sessionId ? { ok: true } : { ok: false, error: 'Another chat is in front.' }) : rightTab(ready, title); if (!r.ok) return { ok: false, error: r.error }; } // keys only into exactly this chat
    return win('key', { folder, keys });
  });
}

/** Screenshot of a chat's tab (revealed first), of a folder's window, or of the whole screen. */
export async function screenshot({ sessionId = null, cwd = null } = {}) {
  const out = path.join(DATA, 'telegram', `shot-${Date.now()}.png`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  let r;
  if (cwd) {
    const w = windowFor(cwd);
    if (!w) return { ok: false, error: 'No IDE window is open for this folder.' };
    if (sessionId) { await ideCommand(w.windowId, 'reveal', { sessionId }); await sleep(900); }
    r = await win('shot', { folder: windowFolderName(w), out });
  } else {
    r = await win('screen', { out });
  }
  if (!r.ok) return r;
  // keep only the last few screenshots
  try {
    const dir = path.dirname(out);
    const old = fs.readdirSync(dir).filter((f) => f.startsWith('shot-')).sort().slice(0, -5);
    for (const f of old) fs.unlinkSync(path.join(dir, f));
  } catch {}
  return { ok: true, file: out, title: r.title };
}
