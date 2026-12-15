/** Claude Code hook handlers. They must be fast and must never block the user. */
import { loadAccounts, loadConfig, appendLog } from './store.mjs';
import { detectActive } from './accounts.mjs';
import { refreshUsage, snapshot, activeMaxAgeMs } from './collector.mjs';
import { autoSwitchIfNeeded, switchAtChatStart } from './switcher.mjs';
import { ensureDaemon } from './daemon.mjs';
import { fmtDur, fmtTime } from './util.mjs';
import { publishStatus } from './report.mjs';
import { recordHookEvent } from './telegram/sessions.mjs';

const out = (obj) => process.stdout.write(JSON.stringify(obj));

function drainStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let s = '';
    const t = setTimeout(() => resolve(s), 300);
    process.stdin.on('data', (d) => (s += d));
    process.stdin.on('end', () => { clearTimeout(t); resolve(s); });
    process.stdin.on('error', () => { clearTimeout(t); resolve(s); });
  });
}

/** Show accounts by email (falls back to the saved name). */
const label = (n) => (n ? loadAccounts().find((a) => a.name === n)?.email || n : '?');

function switchedMsg(r, event) {
  const head = `🔄 Claude account switched ${label(r.from)} → ${label(r.to)} (${r.reason}).`;
  if (event === 'session-start') return `${head} This new chat starts on ${label(r.to)}, so nothing is lost.`;
  return `${head} Claude Code keeps each chat on the account it started on, so chats that are still open (and their sub-agents) stop with "this session can't continue on your current sign-in". Chats that hit the limit or were cut off continue by themselves in a copy (a new tab, in about 2 minutes); for any other open chat choose Continue in a copy (or type /fork). New chats use ${label(r.to)} automatically.`;
}

export async function runHook(event) {
  if (process.env.CAM_INTERNAL) return; // our own priming runs
  const raw = await drainStdin();
  let input = null;
  try { input = raw ? JSON.parse(raw) : null; } catch {}
  recordHookEvent(event, input); // one local line for the Telegram remote (which chats are busy, replies, questions)
  if (event === 'notification') return; // only recorded: Claude is waiting for the user
  if (loadConfig().enabled === false) return; // master switch off: the hooks do nothing
  try {
    ensureDaemon();
    if (!loadAccounts().length) {
      if (event === 'session-start')
        out({ systemMessage: 'Account manager: no accounts yet. Run /accounts import <name>, then /accounts add <name> for each other login.' });
      return;
    }
    const { name: active } = await detectActive();
    if (active) await refreshUsage({ names: [active], maxAgeMs: activeMaxAgeMs(active), noRenew: true });
    const early = event === 'session-start' ? await switchAtChatStart() : null;
    const r = early?.switched ? early : await autoSwitchIfNeeded(event);
    publishStatus();
    if (r?.switched) return out({ systemMessage: switchedMsg(r, event) });
    if (r?.frozen && (event === 'session-start' || r.limited))
      return out({ systemMessage: `🧊 Frozen on ${r.email || r.name}${r.limited ? `: it is at its limit${r.resumeAt ? `, resets at ${fmtTime(r.resumeAt)}` : ''}` : ''}. Claude Code stays on it until you unfreeze (Agent Hub → Accounts).` });
    if (r?.allLimited)
      return out({ systemMessage: `⛔ All Claude accounts are limited. Next: ${label(r.next?.name)} at ${fmtTime(r.next?.at)}; the switch happens automatically.` });
    if (event === 'session-start') {
      const { cfg, st, views, now } = snapshot();
      const a = views.find((v) => v.name === st.active);
      if (a)
        out({
          systemMessage: `👤 Claude account ${a.email || a.name} · 5h ${a.five.util}%${a.five.resetsAt ? ` (↻${fmtDur(a.five.resetsAt - now)})` : ''} · weekly ${a.week.util}% · ${views.filter((v) => v.usable).length}/${views.length} accounts ready · priming ${cfg.ready && cfg.primeAll !== false ? 'on' : 'off'}`,
        });
    }
  } catch (e) {
    appendLog('hook-error', { event, error: String(e?.message || e) });
  }
}

export { loadConfig };
