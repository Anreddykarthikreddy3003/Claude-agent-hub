#!/usr/bin/env node
/**
 * Live end-to-end test of the Telegram remote on this computer (Windows + Antigravity).
 *
 * A fake Telegram Bot API runs on 127.0.0.1; the real background service is restarted against it; a new IDE
 * window opens on a test folder; the script then plays the Telegram user: pair, /windows, /new (typed into a new
 * tab), a reply typed into the existing tab, a screenshot, a background run, an Allow/Deny question.
 * Uses a few tiny real Claude prompts ("reply PONG"). Afterwards the service is restarted normally, the test
 * window closed and any earlier Telegram setup restored.
 *
 *   node scripts/e2e-telegram.mjs
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = path.join(os.homedir(), '.claude-accounts');
const TG_FILE = path.join(DATA, 'telegram.json');
// One fixed folder: Claude Code asks once whether to trust a new folder, and a prompt typed into that screen
// goes nowhere. (Its window restores old tabs; the bot knows which chat each tab shows, so that is fine.)
const FOLDER = path.resolve(ROOT, '..', 'agent-hub-e2e');
const FOLDER_NAME = path.basename(FOLDER);
const OUT = process.env.E2E_OUT || path.join(os.tmpdir(), 'agent-hub-e2e');
const USER = 4242;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ───────────── fake Telegram Bot API ─────────────
const sent = []; // messages the bot sent: { id, text, markup, photo }
const updates = [];
let updateId = 100, messageId = 1000;
let waiters = [];

function respond(res, result) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: true, result })); }

const fake = http.createServer(async (req, res) => {
  const chunksIn = [];
  for await (const c of req) chunksIn.push(c);
  const raw = Buffer.concat(chunksIn);
  const method = req.url.split('/').pop();
  let body = {};
  if ((req.headers['content-type'] || '').includes('json')) { try { body = JSON.parse(raw.toString('utf8') || '{}'); } catch {} }
  switch (method) {
    case 'getMe': return respond(res, { id: 1, is_bot: true, username: 'e2e_bot' });
    case 'getUpdates': {
      const from = body.offset || 0;
      const ready = () => updates.filter((u) => u.update_id >= from);
      if (!ready().length) await new Promise((r) => { const t = setTimeout(r, Math.min((body.timeout || 0) * 1000, 8000)); waiters.push(() => { clearTimeout(t); r(); }); });
      return respond(res, ready());
    }
    case 'sendMessage': {
      const m = { id: ++messageId, chat: body.chat_id, text: body.text, markup: body.reply_markup, thread: body.message_thread_id };
      sent.push(m);
      log('  bot →', JSON.stringify(m.text).slice(0, 160));
      return respond(res, { message_id: m.id, chat: { id: body.chat_id }, text: body.text });
    }
    case 'sendPhoto': {
      const png = raw.indexOf(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const end = raw.lastIndexOf(Buffer.from('\r\n--'));
      const m = { id: ++messageId, photo: png >= 0 ? raw.subarray(png, end > png ? end : raw.length) : null, text: '[photo]' };
      sent.push(m);
      log('  bot → [photo]', m.photo?.length || 0, 'bytes');
      return respond(res, { message_id: m.id });
    }
    case 'editMessageText': { // a menu updated in place: recorded like a new message with the same id
      const m = { id: body.message_id, chat: body.chat_id, text: body.text, markup: body.reply_markup, edited: true };
      sent.push(m);
      log('  bot ✎', JSON.stringify(m.text).slice(0, 140));
      return respond(res, { message_id: body.message_id, text: body.text });
    }
    case 'setMyCommands': commandsSet = body.commands || []; return respond(res, true);
    case 'answerCallbackQuery': case 'editMessageReplyMarkup': return respond(res, true);
    default: return respond(res, true);
  }
});

function push(u) { updates.push({ update_id: ++updateId, ...u }); const w = waiters; waiters = []; w.forEach((f) => f()); }
function userSay(text, replyTo) {
  log('user →', text);
  push({ message: { message_id: ++messageId, from: { id: USER, first_name: 'E2E' }, chat: { id: USER, type: 'private' }, date: Date.now() / 1000 | 0, text, ...(replyTo ? { reply_to_message: { message_id: replyTo } } : {}) } });
}
// a tap on a button of the bot's message `msgId` (menus are edited in place)
function userClick(data, msgId = 1) { log('user ⊙', data); push({ callback_query: { id: String(++messageId), from: { id: USER }, data, message: { message_id: msgId, chat: { id: USER }, text: '' } } }); }
let commandsSet = null;
const buttonsOf = (m) => (m?.markup?.inline_keyboard || []).flat();
const keyboardOf = (m) => (m?.markup?.keyboard || []).flat().map((b) => b.text);

async function waitSent(pred, timeoutMs, from = 0) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const m = sent.slice(from).find(pred);
    if (m) return m;
    await sleep(500);
  }
  return null;
}

// ───────────── helpers ─────────────
const hubInfo = () => JSON.parse(fs.readFileSync(path.join(DATA, 'hub.json'), 'utf8'));
async function hub(method, p, body) {
  const info = hubInfo();
  const r = await fetch(`http://127.0.0.1:${info.port}${p}`, { method, headers: { Authorization: `Bearer ${info.token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || r.status);
  return j;
}

function stopDaemon() {
  try {
    const { pid } = JSON.parse(fs.readFileSync(path.join(DATA, 'daemon.pid'), 'utf8'));
    spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore' });
  } catch {}
}
async function startDaemon(env = {}) {
  const before = fs.existsSync(path.join(DATA, 'hub.json')) ? hubInfo().pid : null;
  spawn(process.execPath, [path.join(ROOT, 'bin', 'cam.mjs'), 'daemon'], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } }).unref();
  for (let i = 0; i < 40; i++) { await sleep(500); try { const h = hubInfo(); if (h.pid !== before) { await hub('GET', '/api/health'); return h.pid; } } catch {} }
  throw new Error('the service did not start');
}

// E2E_ONLY=<regex>: run only matching steps (plus the setup every step needs), to spend fewer Claude prompts.
const ONLY = process.env.E2E_ONLY ? new RegExp(process.env.E2E_ONLY, 'i') : null;
const ALWAYS = /service restarts|window on the test folder|setup with a bot token|pairing|\/new types a prompt/;
async function step(name, fn) {
  if (ONLY && !ONLY.test(name) && !ALWAYS.test(name)) return false;
  log(`▶ ${name}`);
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail });
    log(`✔ ${name}${detail ? ` (${detail})` : ''}`);
    return true;
  } catch (e) {
    results.push({ name, ok: false, detail: e.message });
    // what the test window showed when the step failed
    const shot = path.join(OUT, `failed-${results.length}.png`);
    spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'src', 'telegram', 'win.ps1'), '-Action', 'shot', '-Folder', FOLDER_NAME, '-Out', shot], { stdio: 'ignore' });
    if (fs.existsSync(shot)) log(`  screenshot: ${shot}`);
    log(`✖ ${name}: ${e.message}`);
    return false;
  }
}
const must = (v, msg) => { if (!v) throw new Error(msg); return v; };
// Only messages about the test chat count: the bot also forwards replies of every other open chat.
const testChat = (m) => (m?.text || '').includes(`📁 ${FOLDER_NAME} ·`);
// Which chat really received a prompt: Claude Code's own prompt hook (recorded per chat by the plugin).
const EVENTS = path.join(DATA, 'session-events.jsonl');
const eventsEnd = () => { try { return fs.statSync(EVENTS).size; } catch { return 0; } };
async function promptedChat(marker, from, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const fd = fs.openSync(EVENTS, 'r');
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.max(0, size - from));
      fs.readSync(fd, buf, 0, buf.length, from);
      fs.closeSync(fd);
      for (const l of buf.toString('utf8').split('\n')) {
        if (!l.includes(marker)) continue;
        try { const e = JSON.parse(l); if (e.ev === 'prompt' && String(e.prompt || '').includes(marker)) return e.sid; } catch {}
      }
    } catch {}
    await sleep(500);
  }
  return null;
}
/** The chat a copy was made from (its file starts with a derived-from … via "fork" record). */
function forkOriginOf(id) {
  const dir = path.join(os.homedir(), '.claude', 'projects');
  for (const d of fs.readdirSync(dir)) {
    const f = path.join(dir, d, `${id}.jsonl`);
    if (!fs.existsSync(f)) continue;
    for (const l of fs.readFileSync(f, 'utf8').split('\n').slice(0, 40)) {
      if (!l.includes('"derived-from"')) continue;
      try { const s = JSON.parse(l).sessions?.find((x) => x.via === 'fork'); if (s) return s.id; } catch {}
    }
  }
  return null;
}
async function sendAndCheck(text, replyTo, marker) {
  const n = sent.length;
  const mark = eventsEnd();
  userSay(text, replyTo);
  const ack = must(await waitSent((x) => /Sent to the tab|Running|Could not type|⚠️/.test(x.text || ''), 90000, n), 'no acknowledgement');
  must(/Sent to the tab/.test(ack.text), `not typed into the tab: ${ack.text.slice(0, 200)}`);
  const got = must(await promptedChat(marker, mark), 'the prompt did not reach any chat');
  must(await waitSent((x) => testChat(x) && x.text.includes(marker) && /🤖/.test(x.text), 240000, n), `no reply with ${marker}`);
  return got;
}
const sidOf = (m) => (m?.markup?.inline_keyboard || []).flat().map((b) => /^r:([0-9a-f-]{36})$/.exec(b.callback_data)?.[1]).find(Boolean);

// ───────────── run ─────────────
fs.mkdirSync(FOLDER, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(FOLDER, 'README.md'), '# Agent Hub end-to-end test folder\n');
const backup = fs.existsSync(TG_FILE) ? fs.readFileSync(TG_FILE) : null;
const CFG = path.join(DATA, 'config.json');
const cfgBefore = JSON.parse(fs.readFileSync(CFG, 'utf8'));
const hubWasOff = cfgBefore.enabled === false;
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const API = `http://127.0.0.1:${fake.address().port}`;
log('fake Telegram API on', API);

let sid = null, chatMsg = null;
try {
  await step('service restarts against the fake Telegram API', async () => {
    stopDaemon();
    await sleep(1500);
    if (fs.existsSync(TG_FILE)) fs.unlinkSync(TG_FILE);
    const pid = await startDaemon({ CAM_TG_API: API });
    if (hubWasOff) await hub('POST', '/api/settings', { enabled: true }); // background runs need it; restored afterwards
    return `pid ${pid}${hubWasOff ? '; Agent Hub turned on for the test' : ''}`;
  });

  await step('a new IDE window on the test folder reports in', async () => {
    // what binntigravity-ide.cmd does, without cmd.exe (which breaks on the space in the path)
    const dir = path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity IDE');
    spawn(path.join(dir, 'Antigravity IDE.exe'), [path.join(dir, 'resources', 'app', 'out', 'cli.js'), '--new-window', FOLDER], { detached: true, stdio: 'ignore', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).unref();
    for (let i = 0; i < 120; i++) {
      await sleep(1000);
      const ws = await hub('GET', '/api/ide/windows').catch(() => []);
      const w = ws.find((x) => x.folders.some((f) => path.basename(f) === FOLDER_NAME));
      if (w) { await sleep(8000); return `${ws.length} windows reporting`; } // let Claude Code finish loading
    }
    throw new Error('the window did not report in within 2 minutes');
  });

  await step('setup with a bot token', async () => {
    const st = await hub('POST', '/api/telegram/setup', { token: `123456789:${'A'.repeat(35)}` });
    must(st.bot === 'e2e_bot', 'getMe not used');
    return `@${st.bot}`;
  });

  await step('pairing: code from the bot, entered on the computer', async () => {
    const n = sent.length;
    userSay('hello');
    const m = must(await waitSent((x) => /🔑 (\w+)/.test(x.text || ''), 20000, n), 'no pairing code');
    const code = /🔑 (\w+)/.exec(m.text)[1];
    const st = await hub('POST', '/api/telegram/pair', { code });
    must(st.paired, 'not paired');
    must(await waitSent((x) => /Paired/.test(x.text || ''), 10000, n), 'no "Paired" message');
    return `code ${code}`;
  });

  await step('a stranger is ignored', async () => {
    const n = sent.length;
    push({ message: { message_id: ++messageId, from: { id: 999 }, chat: { id: 999, type: 'private' }, date: 0, text: '/windows' } });
    await sleep(4000);
    // other chats' replies may be forwarded to the paired user meanwhile; nothing may go to the stranger
    must(!sent.slice(n).some((m) => String(m.chat) === '999'), 'the bot answered a stranger');
  });

  await step('/windows lists the test window', async () => {
    const n = sent.length;
    userSay('/windows');
    const m = must(await waitSent((x) => /🪟 Windows/.test(x.text || ''), 15000, n), 'no answer');
    must(m.text.includes(FOLDER_NAME), 'test folder missing');
    must(buttonsOf(m).some((b) => b.text.includes(FOLDER_NAME)), 'no buttons for the window');
  });

  await step('menu: after pairing, the main menu and the "/" command list are there', async () => {
    const n = sent.length;
    userSay('/start');
    const m = must(await waitSent((x) => keyboardOf(x).length, 15000, n), 'no main menu keyboard');
    for (const label of ['💬 Chats', '➕ New chat', '🪟 Windows', '📷 Screen', '👤 Accounts', '⚙️ Settings']) must(keyboardOf(m).includes(label), `menu lacks ${label}`);
    must(commandsSet?.some((c) => c.command === 'chats'), 'the "/" command list was not set');
    return keyboardOf(m).join(' · ');
  });

  await step('/new types a prompt into a new tab and the reply arrives', async () => {
    const n = sent.length;
    userSay(`/new ${FOLDER_NAME} Reply with exactly the word PONG and nothing else.`);
    const ack = must(await waitSent((x) => /New chat (started|running)/.test(x.text || ''), 60000, n), 'no acknowledgement');
    must(/started/.test(ack.text), `not typed into a tab: ${ack.text.slice(0, 200)}`);
    chatMsg = must(await waitSent((x) => testChat(x) && /PONG/.test(x.text || '') && /🤖/.test(x.text || ''), 240000, n), 'no reply with PONG');
    sid = must(sidOf(chatMsg), 'reply has no chat buttons');
    return `${/started/.test(ack.text) ? 'typed into a tab' : 'background'}; chat ${sid.slice(0, 8)}`;
  });

  await step('a reply to that chat is typed into its open tab', async () => {
    must(sid, 'no chat from the previous step');
    const n = sent.length;
    userSay('Reply with exactly the word PONG2 and nothing else.', chatMsg.id);
    const ack = must(await waitSent((x) => /Sent to the tab|Running|Could not type/.test(x.text || ''), 90000, n), 'no acknowledgement');
    must(/Sent to the tab/.test(ack.text), `not typed into the tab: ${ack.text.slice(0, 200)}`);
    must(await waitSent((x) => testChat(x) && /PONG2/.test(x.text || '') && /🤖/.test(x.text || ''), 240000, n), 'no reply with PONG2');
  });

  await step('an older chat gets the prompt while another chat tab is in front', async () => {
    must(sid, 'no chat');
    const n = sent.length;
    userSay(`/new ${FOLDER_NAME} Reply with exactly the word PONGB and nothing else.`);
    must(await waitSent((x) => testChat(x) && /PONGB/.test(x.text || '') && /🤖/.test(x.text || ''), 240000, n), 'second chat did not answer');
    const got = await sendAndCheck('Reply with exactly the word PONGA2 and nothing else.', chatMsg.id, 'PONGA2');
    must(got === sid, `went to ${got?.slice(0, 8)} instead of ${sid.slice(0, 8)}`);
    return `delivered to ${sid.slice(0, 8)}, not to the newer chat in front`;
  });

  await step('a chat waiting for a permission answer is never typed into', async () => {
    // What the plugin's Notification hook records when Claude shows a permission dialog in that tab.
    const rec = (ev, extra = {}) => fs.appendFileSync(EVENTS, JSON.stringify({ t: Date.now(), ev, sid, cwd: FOLDER, ...extra }) + '\n');
    rec('notification', { msg: 'Claude needs your permission to use Bash' });
    await sleep(4000); // the bot reads hook events every 3 s
    let n = sent.length;
    const mark = eventsEnd();
    userSay('Reply with exactly the word BLOCKED and nothing else.', chatMsg.id);
    must(await waitSent((x) => testChat(x) && /waiting for an answer/.test(x.text || ''), 20000, n), 'the bot did not refuse');
    must(!(await promptedChat('BLOCKED', mark, 6000)), 'the prompt was typed into the asking chat');
    rec('stop'); // the dialog was answered and the turn ended
    await sleep(4000);
    const got = await sendAndCheck('Reply with exactly the word UNBLOCKED and nothing else.', chatMsg.id, 'UNBLOCKED');
    must(got === sid, 'not delivered after the dialog ended');
    return 'refused while asking, delivered afterwards';
  });

  await step('screenshot of the chat tab', async () => {
    must(sid, 'no chat');
    const n = sent.length;
    userClick(`p:${sid}`);
    const m = must(await waitSent((x) => x.photo || /Screenshot failed/.test(x.text || ''), 30000, n), 'no screenshot');
    must(m.photo?.length > 5000, m.text);
    const f = path.join(OUT, 'tab-screenshot.png');
    fs.writeFileSync(f, m.photo);
    return f;
  });

  await step('/read shows the conversation', async () => {
    const n = sent.length;
    userSay('/read 4', chatMsg.id);
    const m = must(await waitSent((x) => testChat(x) && /UNBLOCKED/.test(x.text || '') && /🧑/.test(x.text || ''), 15000, n), 'no chat text');
    return `${m.text.split('\n\n').length} messages`;
  });

  await step('menu: 💬 Chats → tap the chat → ✍️ Send a message → typed into its tab', async () => {
    let n = sent.length;
    userSay('💬 Chats');
    const list = must(await waitSent((x) => /💬 Chats/.test(x.text || ''), 15000, n), 'no chat list');
    must(buttonsOf(list).some((b) => b.callback_data === `s:${sid}`), 'the test chat is not in the list');
    n = sent.length;
    userClick(`s:${sid}`, list.id);
    const card = must(await waitSent((x) => buttonsOf(x).some((b) => b.callback_data === `w:${sid}`), 15000, n), 'no chat card');
    must(card.edited && card.id === list.id, 'the card did not replace the list in place');
    must(buttonsOf(card).some((b) => b.callback_data === 'm:c:0'), 'no way back to the list');
    n = sent.length;
    userClick(`w:${sid}`, card.id);
    const ask = must(await waitSent((x) => /Type your message/.test(x.text || ''), 15000, n), 'no "type your message"');
    must(ask.markup?.force_reply, 'the reply box did not open');
    const mark = eventsEnd();
    n = sent.length;
    userSay('Reply with exactly the word MENUSEND and nothing else.'); // plain message, no reply-to
    const got = must(await promptedChat('MENUSEND', mark), 'the message did not reach a chat');
    must(got === sid, `went to ${got.slice(0, 8)} instead of ${sid.slice(0, 8)}`);
    must(await waitSent((x) => testChat(x) && /MENUSEND/.test(x.text || '') && /🤖/.test(x.text || ''), 240000, n), 'no reply');
    return 'list → card (edited in place) → message delivered';
  });

  await step('menu: ⚙️ Settings toggles change in place', async () => {
    let n = sent.length;
    userSay('⚙️ Settings');
    const m = must(await waitSent((x) => /⚙️ Settings/.test(x.text || ''), 15000, n), 'no settings');
    const b = must(buttonsOf(m).find((x) => x.callback_data === 'set:replies'), 'no replies toggle');
    must(b.text.startsWith('✅'), 'replies should start on');
    n = sent.length;
    userClick('set:replies', m.id);
    const off = must(await waitSent((x) => x.edited && x.id === m.id, 15000, n), 'not updated in place');
    must(buttonsOf(off).find((x) => x.callback_data === 'set:replies').text.startsWith('⬜'), 'toggle did not turn off');
    n = sent.length;
    userClick('set:replies', m.id);
    const on = must(await waitSent((x) => x.edited && x.id === m.id, 15000, n), 'not updated back');
    must(buttonsOf(on).find((x) => x.callback_data === 'set:replies').text.startsWith('✅'), 'toggle did not turn back on');
    return 'off and on again, same message';
  });

  await step('menu: 📷 Screen → pick the window → screenshot', async () => {
    let n = sent.length;
    userSay('📷 Screen');
    const m = must(await waitSent((x) => /Screenshot/.test(x.text || '') && buttonsOf(x).length, 15000, n), 'no screen menu');
    const b = must(buttonsOf(m).find((x) => x.text.includes(FOLDER_NAME)), 'test window missing');
    n = sent.length;
    userClick(b.callback_data, m.id);
    const shot = must(await waitSent((x) => x.photo || /Screenshot failed/.test(x.text || ''), 30000, n), 'no screenshot');
    must(shot.photo?.length > 5000, shot.text);
  });

  await step('menu: ➕ New chat → pick the folder → first message', async () => {
    let n = sent.length;
    userSay('➕ New chat');
    const m = must(await waitSent((x) => /New chat/.test(x.text || '') && buttonsOf(x).length, 15000, n), 'no folder list');
    const b = must(buttonsOf(m).find((x) => x.text.includes(FOLDER_NAME)), 'test folder missing');
    n = sent.length;
    userClick(b.callback_data, m.id);
    must(await waitSent((x) => /Type the first message/.test(x.text || '') && x.markup?.force_reply, 15000, n), 'no "type the first message"');
    n = sent.length;
    userSay('Reply with exactly the word MENUNEW and nothing else.');
    must(await waitSent((x) => /New chat started/.test(x.text || ''), 60000, n), 'not started in a tab');
    must(await waitSent((x) => testChat(x) && /MENUNEW/.test(x.text || '') && /🤖/.test(x.text || ''), 240000, n), 'no reply');
  });

  await step('/bg runs in the background (as a copy) and reports back', async () => {
    const n = sent.length;
    userSay('/bg Reply with exactly the word PONG3 and nothing else.', chatMsg.id);
    must(await waitSent((x) => testChat(x) && /Running in the background/.test(x.text || ''), 20000, n), 'no acknowledgement');
    const m = must(await waitSent((x) => testChat(x) && (/PONG3/.test(x.text || '') || /⚠️/.test(x.text || '')), 240000, n), 'no reply');
    must(/PONG3/.test(m.text), m.text.slice(0, 300));
    return /Opened in a tab/.test(m.text) ? 'copy opened in a tab' : 'reply received';
  });

  await step('after a copy opens in a new tab, the next prompt goes to the copy (not the old tab)', async () => {
    const got = await sendAndCheck('Reply with exactly the word PONG4 and nothing else.', chatMsg.id, 'PONG4');
    must(got !== sid, 'went to the old tab');
    must(forkOriginOf(got) === sid, `went to ${got.slice(0, 8)}, which is not a copy of this chat`);
    return `copy ${got.slice(0, 8)}`;
  });

  await step('background run asks before a command (Allow from Telegram)', async () => {
    const n = sent.length;
    // echo is run without asking (Claude Code treats it as harmless); node needs a permission
    userSay(`/bg Use the Bash tool to run exactly: node -e "console.log('agent-hub-e2e-ok')"   Then reply with its output only.`, chatMsg.id);
    const q = must(await waitSent((x) => testChat(x) && (/wants to use/.test(x.text || '') || /⚠️/.test(x.text || '')), 240000, n), 'no question');
    must(/wants to use/.test(q.text), q.text.slice(0, 300));
    must(/"command": "node -e/.test(q.text), 'the complete request is not shown');
    const allow = q.markup.inline_keyboard.flat().find((b) => /^a:\w+:y$/.test(b.callback_data));
    userClick(allow.callback_data);
    const m = must(await waitSent((x) => testChat(x) && /agent-hub-e2e-ok/.test(x.text || '') && /🤖/.test(x.text || ''), 240000, n), 'no reply after Allow');
    return q.text.split('\n')[0].replace(/<[^>]+>/g, '');
  });

  await step('a copy made in the IDE (like /fork) is followed too', async () => {
    // Make a copy of the original chat the way the IDE does (--fork-session), and open it in a new tab.
    const { resolveClaude } = await import('../src/claude.mjs');
    const r = spawnSync(resolveClaude(), ['-p', '--resume', sid, '--fork-session', '--output-format', 'json'], { cwd: FOLDER, input: 'Reply with exactly the word PONG5 and nothing else.', encoding: 'utf8', timeout: 180000, env: { ...process.env, CAM_INTERNAL: '1' } });
    const fork = must(JSON.parse(r.stdout || '{}').session_id, `fork failed: ${(r.stderr || r.stdout || '').slice(0, 200)}`);
    const w = (await hub('GET', '/api/ide/windows')).find((x) => x.folders.some((f) => path.basename(f) === FOLDER_NAME));
    must((await hub('POST', '/api/ide/command', { windowId: w.windowId, type: 'reveal', args: { sessionId: fork } })).ok, 'copy did not open in a tab');
    await sleep(2000);
    const got = await sendAndCheck('Reply with exactly the word PONG6 and nothing else.', chatMsg.id, 'PONG6');
    must(got === fork, `went to ${got.slice(0, 8)} instead of the IDE copy ${fork.slice(0, 8)}`);
    return `IDE copy ${fork.slice(0, 8)}`;
  });

  await step('/sessions lists the chat', async () => {
    const n = sent.length;
    userSay('/sessions');
    const m = must(await waitSent((x) => /💬 Chats/.test(x.text || ''), 15000, n), 'no list');
    must(buttonsOf(m).some((b) => b.text.includes(FOLDER_NAME)), 'test folder missing');
  });

  await step('menu: 👤 Accounts shows the accounts with buttons', async () => {
    const n = sent.length;
    userSay('👤 Accounts');
    const m = must(await waitSent((x) => /Claude accounts/.test(x.text || ''), 30000, n), 'no accounts screen');
    must(buttonsOf(m).some((b) => /Freeze|Unfreeze/.test(b.text)), 'no Freeze button');
    must(buttonsOf(m).some((b) => /Agent Hub/.test(b.text)), 'no Agent Hub on/off button');
    return `${(m.text.match(/5h \d+%/g) || []).length} accounts`;
  });

  await step('/status answers', async () => {
    const n = sent.length;
    userSay('/status');
    must(await waitSent((x) => /Claude accounts/.test(x.text || ''), 30000, n), 'no status');
  });
} finally {
  log('cleanup');
  try {
    for (const a of await hub('GET', '/api/agents')) if (a.createdBy === 'telegram') await hub('DELETE', `/api/agents/${a.id}`).catch(() => {});
  } catch {}
  if (hubWasOff) await hub('POST', '/api/settings', { enabled: false }).catch(() => {});
  stopDaemon();
  await sleep(1500);
  if (backup) fs.writeFileSync(TG_FILE, backup); else if (fs.existsSync(TG_FILE)) fs.unlinkSync(TG_FILE);
  await startDaemon().catch((e) => log('restart failed:', e.message));
  // close the test window
  spawnSync('powershell.exe', ['-NoProfile', '-Command', `Add-Type -Name W -Namespace U -MemberDefinition '[DllImport("user32.dll")] public static extern bool PostMessage(System.IntPtr h, uint m, System.IntPtr w, System.IntPtr l);'; Get-Process | Where-Object { $_.ProcessName -like 'Antigravity*' } | Out-Null; $sh = New-Object -ComObject Shell.Application; ` +
    `$out = & powershell -NoProfile -ExecutionPolicy Bypass -File '${path.join(ROOT, 'src', 'telegram', 'win.ps1')}' -Action list | ConvertFrom-Json; foreach ($w in $out.windows) { if (($w.Title -split ' - ') -contains '${FOLDER_NAME}') { [U.W]::PostMessage([IntPtr]$w.Hwnd, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null } }`], { stdio: 'ignore' });
  fake.close();
  const ok = results.filter((r) => r.ok).length;
  console.log(`\n${ok}/${results.length} passed`);
  for (const r of results) console.log(`${r.ok ? '✔' : '✖'} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  process.exit(ok === results.length ? 0 : 1);
}
