/** Telegram remote: chat files, hook events, IDE window matching, message splitting. No network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const sb = fs.mkdtempSync(path.join(os.tmpdir(), 'cam-tg-'));
process.env.CAM_HOME = path.join(sb, 'data');
process.env.CAM_CLAUDE_PROJECTS = path.join(sb, 'projects');
const proj = path.join(sb, 'projects', 'd--work-CRM');
fs.mkdirSync(proj, { recursive: true });

const SID = '1a2b3c4d-0000-4000-8000-000000000001';
const T0 = Date.parse('2026-12-14T10:00:00Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const rec = [
  { type: 'session-owner', accountUuid: 'uuid-A', sessionId: SID },
  { type: 'user', cwd: 'd:\\work\\CRM', entrypoint: 'claude-vscode', timestamp: at(0), message: { role: 'user', content: 'Fix the login page' } },
  { type: 'assistant', cwd: 'd:\\work\\CRM', timestamp: at(5), message: { content: [{ type: 'tool_use', name: 'Read', input: {} }] } },
  { type: 'user', timestamp: at(6), toolUseResult: {}, message: { content: [{ type: 'tool_result', content: 'file text' }] } },
  { type: 'user', timestamp: at(6), isMeta: true, message: { content: '<system-reminder>x</system-reminder>' } },
  { type: 'assistant', timestamp: at(9), message: { content: [{ type: 'text', text: 'Fixed: the form now validates.' }] } },
  { type: 'ai-title', aiTitle: 'Login page fix', sessionId: SID },
  { type: 'user', timestamp: at(20), message: { content: [{ type: 'text', text: 'Now add tests' }] } },
  { type: 'assistant', timestamp: at(25), isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'API Error: 429' }] } },
];
fs.writeFileSync(path.join(proj, `${SID}.jsonl`), rec.map((r) => JSON.stringify(r)).join('\n') + '\n');
const HEADLESS = '9f9f9f9f-0000-4000-8000-000000000002';
fs.writeFileSync(path.join(proj, `${HEADLESS}.jsonl`), JSON.stringify({ type: 'user', cwd: 'd:\\work\\CRM', entrypoint: 'sdk-cli', timestamp: at(30), message: { content: 'helper turn' } }) + '\n');

const S = await import('../src/telegram/sessions.mjs');

test('chat summary: title, folder, owning account, last reply, API error', () => {
  const s = S.getSession(SID);
  assert.equal(s.title, 'Login page fix');
  assert.equal(s.folder, 'CRM');
  assert.equal(s.owner, 'uuid-A');
  assert.equal(s.lastPrompt, 'Now add tests');
  assert.equal(s.apiError, 'API Error: 429');
  assert.equal(S.getSession('1a2b3c4d').id, SID, 'short id works');
  assert.equal(S.getSession('../etc'), null, 'ids are validated');
});

test('readChat: prompts and replies only, tools summarised, newest last', () => {
  const m = S.readChat(SID, 10);
  assert.deepEqual(m.map((x) => x.role), ['you', 'claude', 'you', 'claude']);
  assert.deepEqual(m[1].tools, ['Read']);
  assert.equal(m[3].error, true);
  assert.equal(S.readChat(SID, 2).length, 2);
});

test('promptArrived: matches a prompt sent after the given time', () => {
  assert.equal(S.promptArrived(SID, 'Now add tests', T0 + 19000), true);
  assert.equal(S.promptArrived(SID, 'Now add tests', T0 + 60000), false, 'too old');
  assert.equal(S.promptArrived(SID, 'something else', T0), false);
});

test('listSessions hides headless runs unless the bot owns them', () => {
  const ids = S.listSessions({ hours: 24 * 3650 }).map((x) => x.id);
  assert.ok(ids.includes(SID));
  assert.ok(!ids.includes(HEADLESS));
  assert.ok(S.listSessions({ hours: 24 * 3650, keep: new Set([HEADLESS]) }).some((x) => x.id === HEADLESS));
});

test('hook events: recorded per chat, read incrementally', () => {
  const start = S.readHookEvents(Number.MAX_SAFE_INTEGER).offset;
  S.recordHookEvent('prompt', { session_id: SID, cwd: 'd:\\work\\CRM', prompt: 'hello' });
  S.recordHookEvent('notification', { session_id: SID, message: 'Claude needs your permission to use Bash' });
  S.recordHookEvent('stop', {}); // no session id: ignored
  const r = S.readHookEvents(start);
  assert.deepEqual(r.events.map((e) => e.ev), ['prompt', 'notification']);
  assert.equal(r.events[0].prompt, 'hello');
  assert.equal(S.readHookEvents(r.offset).events.length, 0);
});

test('IDE windows: a chat maps to the window whose folder contains it (deepest wins)', async () => {
  const ide = await import('../src/telegram/ide.mjs');
  ide.heartbeat({ windowId: 'w1', folders: ['d:\\work'], claudeTabs: [] });
  ide.heartbeat({ windowId: 'w2', folders: ['D:/work/CRM/'], claudeTabs: [{ label: 'Login page fix', active: true }] });
  assert.equal(ide.windowFor('d:\\work\\CRM').windowId, 'w2');
  assert.equal(ide.windowFor('d:\\work\\CRM\\src').windowId, 'w2');
  assert.equal(ide.windowFor('d:\\work\\SAAS').windowId, 'w1');
  assert.equal(ide.windowFor('e:\\other'), null);
  assert.equal(ide.windowFolderName(ide.windowFor('d:\\work\\CRM')), 'CRM');
});

test('Telegram text: escaping and splitting at line breaks', async () => {
  const { esc, chunks } = await import('../src/telegram/tg.mjs');
  assert.equal(esc('<b> & </b>'), '&lt;b&gt; &amp; &lt;/b&gt;');
  const long = Array.from({ length: 300 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n');
  const parts = chunks(long, 1000);
  assert.ok(parts.every((p) => p.length <= 1000));
  assert.equal(parts.join('\n'), long);
});

test('Claude helper runs from Telegram ask for permission through the approval tool', async () => {
  const { ADAPTERS } = await import('../src/hub/adapters.mjs');
  const a = ADAPTERS.claude.args({ sessionId: SID, fork: true, permission: 'ask', cwd: sb });
  assert.ok(a.includes('--fork-session'));
  assert.equal(a[a.indexOf('--permission-prompt-tool') + 1], 'mcp__agent-hub__telegram_approve');
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'acceptEdits');
  const cfg = JSON.parse(fs.readFileSync(a[a.indexOf('--mcp-config') + 1], 'utf8'));
  assert.deepEqual(Object.keys(cfg.mcpServers), ['agent-hub']);
  assert.equal(ADAPTERS.claude.env({}, { id: 'ag_1' }).CAM_AGENT_ID, 'ag_1');
});

test('forks: a copy names its original; copies of a chat are found in its folder', () => {
  const COPY = '1a2b3c4d-0000-4000-8000-0000000000c1';
  fs.writeFileSync(path.join(proj, `${COPY}.jsonl`), [
    { type: 'derived-from', v: 1, sessionId: COPY, sessions: [{ type: 'claude_code_session', id: SID, via: 'fork' }] },
    { type: 'user', cwd: 'd:\work\CRM', timestamp: at(40), message: { content: 'continue' } },
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const COMPACT = '1a2b3c4d-0000-4000-8000-0000000000c2';
  fs.writeFileSync(path.join(proj, `${COMPACT}.jsonl`), JSON.stringify({ type: 'derived-from', v: 1, sessionId: COMPACT, sessions: [{ id: SID, via: 'compact' }] }) + '\n');
  assert.equal(S.forkOrigin(COPY), SID);
  assert.equal(S.forkOrigin(SID), null, 'the original is not a copy');
  assert.equal(S.forkOrigin(COMPACT), null, 'compaction is not a fork');
  assert.deepEqual(S.forksOf(new Set([SID])).map((f) => f.id), [COPY]);
});

test('open dialog: read from the hook events at the moment of use', () => {
  const D = '1a2b3c4d-0000-4000-8000-0000000000d1';
  assert.equal(S.openDialog(D), null);
  S.recordHookEvent('prompt', { session_id: D, prompt: 'go' });
  S.recordHookEvent('notification', { session_id: D, message: 'Claude needs your permission to use Bash' });
  assert.equal(S.openDialog(D), 'Claude needs your permission to use Bash');
  S.recordHookEvent('stop', { session_id: D });
  assert.equal(S.openDialog(D), null, 'answered: the turn went on and ended');
  S.recordHookEvent('notification', { session_id: D, message: 'Claude is waiting for your input' });
  assert.equal(S.openDialog(D), null, 'idle reminder is not a dialog');
});

test('event file compaction keeps an open dialog known', () => {
  const D = '1a2b3c4d-0000-4000-8000-0000000000d2';
  S.recordHookEvent('notification', { session_id: D, message: 'Claude needs your permission to use Bash' });
  const filler = JSON.stringify({ t: Date.now(), ev: 'stop', sid: '1a2b3c4d-0000-4000-8000-0000000000ff', cwd: 'x'.repeat(200) }) + '\n';
  fs.appendFileSync(S.EVENTS_FILE, filler.repeat(Math.ceil((2.1 * 1024 * 1024) / filler.length)));
  const end = S.hookEventsEnd();
  const r = S.readHookEvents(end); // at the end of a file over 2 MB: compacts it
  assert.ok(S.hookEventsEnd() < 64 * 1024, 'file was compacted');
  assert.equal(r.offset, S.hookEventsEnd());
  assert.equal(S.openDialog(D), 'Claude needs your permission to use Bash', 'the open dialog survived');
});

test('typing goes only into exactly the right chat tab', async () => {
  const { rightTab } = await import('../src/telegram/ide.mjs');
  assert.equal(rightTab({ activeLabel: 'Login page fix', claudeLabels: ['Login page fix', 'Other'] }, 'Login page fix').ok, true);
  assert.equal(rightTab({ activeLabel: 'Other', claudeLabels: ['Login page fix', 'Other'] }, 'Login page fix').ok, false, 'another chat in front');
  assert.equal(rightTab({ activeLabel: 'PONG reply test', claudeLabels: ['PONG reply test', 'PONG reply test'] }, 'PONG reply test').ambiguous, true, 'same title twice: no typing');
  assert.equal(rightTab({ activeLabel: 'Claude multi-account MCP…', claudeLabels: ['Claude multi-account MCP…'] }, 'Claude multi-account MCP manager').ok, true, 'shortened tab title');
  assert.equal(rightTab({ activeLabel: null, claudeLabels: [] }, 'x').ok, false, 'no Claude tab in front');
  assert.equal(rightTab({ activeLabel: 'Claude Code', claudeLabels: ['Claude Code'] }, '').ok, false, 'no title to compare');
});

test('after a switch: chats that hit the limit or were cut off are continued, others are not', () => {
  const T = Date.parse('2026-12-15T07:15:00Z');
  const mk = (id, extra) => ({ id, cwd: 'd:\w\CRM', owner: 'old', updatedAt: T - 60e3, lastAt: T - 60e3, apiError: null, ...extra });
  const sessions = [
    mk('limit', { apiError: "You've hit your weekly limit · resets Dec 18" }),
    mk('cut'),
    mk('other-account', { owner: 'new', apiError: "You've hit your 5-hour limit" }),
    mk('old-limit', { apiError: 'usage limit reached', lastAt: T - 3 * 3600e3 }),
    mk('fine'),
    mk('went-on', { lastAt: T + 60e3, updatedAt: T + 60e3 }), // a normal reply after the switch
    mk('locked', { apiError: "This session can't continue on your current sign-in" }),
  ];
  // typing into the blocked old tab, or another chat in that folder, does not cancel it
  const events = [{ t: T + 10e3, ev: 'prompt', sid: 'limit', cwd: 'd:\\w\\CRM' }, { t: T + 12e3, ev: 'prompt', sid: 'x', cwd: 'd:\\w\\CRM' }];
  const pick = S.chatsToContinue({ sessions, events, busyIds: new Set(['cut']), switchAt: T, fromUuid: 'old', activeUuid: 'new', now: T + 120e3 });
  assert.deepEqual(pick, [{ id: 'limit', reason: 'limit' }, { id: 'cut', reason: 'cut-off' }, { id: 'locked', reason: 'locked' }]);
  // a copy made after the switch (Continue in a copy by hand): leave it alone
  const copied = S.chatsToContinue({ sessions, events: [], busyIds: new Set(), switchAt: T, fromUuid: 'old', activeUuid: 'new', now: T + 120e3, copiesOf: (id) => (id === 'limit' ? [{ id: 'c', updatedAt: T + 30e3 }] : []) });
  assert.ok(!copied.some((p) => p.id === 'limit'));
});

test('the limit message in a chat marks the account as used up at once', async () => {
  const { markLimitFromChat } = await import('../src/hooks.mjs');
  const { loadState } = await import('../src/store.mjs');
  const tp = path.join(sb, 'limit-chat.jsonl');
  const line = (o) => JSON.stringify(o) + '\n';
  fs.writeFileSync(tp, line({ type: 'user', timestamp: new Date().toISOString(), message: { content: 'go' } })
    + line({ type: 'assistant', isApiErrorMessage: true, timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: "You've hit your 5-hour limit · resets 4:20am (Asia/Kolkata)" }] } }));
  assert.equal(await markLimitFromChat('A', tp), true);
  assert.equal(loadState().usage.A.five.util, 100);
  fs.appendFileSync(tp, line({ type: 'assistant', timestamp: new Date().toISOString(), message: { content: [{ type: 'text', text: 'All done.' }] } }));
  assert.equal(await markLimitFromChat('B', tp), false, 'last reply is a normal one');
});

test('the stuck Videos chat from the report is continued', () => {
  // 07:32:01 the chat (account 6) hits its 5-hour limit; 07:32:58 switch 6→1; 07:42 "can't continue on your
  // current sign-in"; 08:01:26 monthly spend limit; 08:01:31 switch 1→3; background task notifications after it.
  const T = Date.parse('2026-12-15T08:01:31Z');
  const chat = { id: 'videos', cwd: 'c:/Users/me/Videos', owner: 'acct6', updatedAt: T + 180e3, lastAt: T - 5e3, apiError: "You've hit your monthly spend limit · raise it at https://claude.ai/settings/usage · your 5-hour limit resets 2pm" };
  const events = [1, 2, 3].map((k) => ({ t: T + k * 60e3, ev: 'prompt', sid: 'videos', cwd: chat.cwd, prompt: '<task-notification> status failed' }));
  const pick = S.chatsToContinue({ sessions: [chat], events, busyIds: new Set(), switchAt: T, fromUuid: 'acct1', activeUuid: 'acct3', now: T + 120e3 });
  assert.deepEqual(pick, [{ id: 'videos', reason: 'limit' }]);
  assert.ok(S.LIMIT_RE.test("You've hit your monthly spend limit"), 'monthly spend limit counts');
});
