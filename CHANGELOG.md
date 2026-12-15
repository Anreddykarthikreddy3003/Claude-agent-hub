# Changelog

All notable changes to this project are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Fixed
- Security: desktop notifications put their text (which can include chat titles) into a PowerShell command, quoted with straight quotes only; curly quotes could break out of it. The text is now passed as environment variables and read as plain data.
- An account was not switched when a chat reached its limit while Anthropic's usage numbers lagged or the usage check was refused (HTTP 429). When a chat ends with "You've hit your 5-hour / weekly limit", the account is now marked used up at once and Claude Code switches.
- Chats stuck at a limit were not continued after a switch: background task notifications in the chat counted as "it went on"; only chats of the account just left were considered (a chat can be stuck on an account left earlier); "You've hit your monthly spend limit" was not recognised; and the 2-minute wait was lost when the service restarted. All four are fixed; the continuation is remembered across restarts and runs once per switch.
- When no Agent Hub window reports in for the chat's folder, the continued copy can't open in a tab by itself: a notification now says where to find it (Claude Code → Past sessions).
- Chats were not continued after a switch when the old tab was typed into ("continue") or another chat ran in the same folder; only a copy made by hand cancels it now. Chats stopped with "can't continue on your current sign-in" are continued too.

### Added
- Switch the Claude account from the IDE window: click the account in the status bar, or the 👤 button on a Claude chat tab. The list shows every account with its 5-hour and weekly usage. "Switch and continue this chat" carries the chat over: it goes on in a copy on the new account with the message you type (default "Continue where you stopped."), and the copy opens in a new tab. "Switch only" changes the account for new chats.
- Chats continue by themselves after an account switch, also without Telegram: chats that ended with the limit message ("You've hit your limit") on the old account, or were cut off mid-reply, continue in a copy on the new account about 2 minutes after the switch, in a new tab, with a desktop notification. On/off: Home → Automation → Continue chats after a switch. Needs the Agent Hub switched on.

### Fixed
- Telegram remote could type a prompt into the wrong chat when a window had several tabs with the same title (a copy has its original's title) or had just opened. The extension now knows which chat each tab shows (learned when it opens a chat and when a typed prompt arrives); keys are pressed only when the tab in front is exactly that chat, otherwise the prompt runs as a background copy.

### Added
- Telegram remote: a menu. A keyboard at the bottom of the chat (💬 Chats, ➕ New chat, 🪟 Windows, 📷 Screen, 👤 Accounts, ⚙️ Settings) and Telegram's "/" command list; screens that update in place instead of piling up messages.
  - 💬 Chats: recent chats with their state, page by page; tap one for its card (folder, window, last reply, a waiting question) with ✍️ Send a message, 📖 Read, 📷 Screenshot, ⏎ Enter, ⎋ Esc, ⏹ Stop, 🔀 Continue in a copy and ⬅️ All chats.
  - ✍️ Send a message opens the reply box for that chat; later messages keep going to it until another chat is picked.
  - ➕ New chat: pick a folder (open windows first, then recent folders), then type the first message.
  - 👤 Accounts: usage of every account, Switch (with a confirmation, since a switch stops open chats), Freeze / Unfreeze, Agent Hub on / off.
  - ⚙️ Settings: on/off buttons for sending every reply, typing into the open tab and continuing cut-off chats; background runs "ask first" or "edits only" ("anything" stays a computer-only setting).
  - Every reply, question and screenshot carries ✍️ Reply, 📖 Read, 📷 Screen, ⏎ Enter, ⎋ Esc and ⋯ More.
### Fixed
- Telegram remote: "Another program is reading this bot" showed right after every restart of the service (Telegram keeps the old connection for up to a minute). Only a conflict that lasts over 90 seconds is shown now, with the real causes: the same bot on another computer, or in Claude Code's own Telegram plugin. A webhook on the bot (which also blocks reading) is removed automatically.
- Telegram remote: after Disconnect followed by Set up, the bot could stop reading messages until the service restarted.

## [1.1.0] - 2026-12-14

### Added
- Telegram remote (Home → Telegram, or `cam telegram`). One bot, paired to your Telegram account only, for every Claude chat on the computer: every tab in every Antigravity / VS Code window and folder.
  - `/sessions` and `/windows` list the chats by folder and the open windows with their Claude tabs. In a group with Topics each chat gets its own topic; in a direct chat, reply to a chat's message or pick one with `/use`.
  - Every finished reply is posted (with the prompt that started it), and so is "Claude needs your permission / is waiting". Buttons: Read, Screenshot (of the chat's tab), Enter, Esc, Continue in a copy.
  - A message is typed into the chat's open tab and sent; delivery is confirmed in the chat file. Otherwise, or when the chat belongs to another account than the active one, it runs in the background, continuing in a copy (`--fork-session`), and the copy opens in a new tab of that folder's window.
  - After an account switch, chats that were cut off mid-reply continue in a copy on the new account by themselves.
  - A chat and all its copies (made by the bot, by Claude Code after a switch, or with /fork in the IDE) count as one chat: prompts go to the copy that was active last, normally the newest one in its new tab, and replies of every copy land in the same Telegram topic.
  - Prompts reach any chat, also an older one whose tab is not in front. Keys are only pressed while that window is in front and its Claude input has the focus (up to 3 tries); otherwise the prompt runs in the background instead.
  - Background runs may edit files; other tools ask in Telegram (Allow / Deny) through a new approval tool. The question shows the complete request (as an attached file when it is long); if it cannot be shown, it is denied.
  - A chat that shows a permission or question dialog in its tab is never typed into (Enter could answer the dialog); the bot says so and offers Screenshot, Enter and Esc. Enter / Esc buttons act on exactly the chat they belong to.
  - Turning the remote off stops it at once: nothing more is run or sent. A changed permission setting also applies to helper agents made earlier.
  - `/new <folder> <prompt>`, `/screen`, `/key`, `/stop`, `/continue`, `/bg`, and the account commands `/status`, `/switch`, `/freeze`, `/unfreeze`, `/on`, `/off`, `/agents`.
- `scripts/e2e-telegram.mjs`: live end-to-end test of the Telegram remote on Windows (fake Telegram API, a real IDE window, real chats and copies; restores everything afterwards).
- The plugin also listens to Claude Code's Notification hook (Claude is waiting for you) and records, per chat, when a prompt was sent and a reply finished, for the Telegram remote. Nothing leaves the computer unless the remote is set up.

## [1.0.12] - 2026-12-14

### Changed
- Claude Code now keeps every chat, and its sub-agents, on the account it started on: after a switch, open chats stop with "this session can't continue on your current sign-in". Automatic switching therefore happens only when an account is used up (100% of its 5-hour or weekly limit, previously 95% / 98%), and the early switch when a new chat starts (`newChatSwitchAt`) is off by default. Both can be set again in config.json.
- The switch notice and notification say how to go on in an open chat: Continue in a copy (`/fork`).

### Fixed
- Claude helper agents in the Agent Hub stopped after an account switch, because the hub resumed their session on the new account. They now continue in a copy of the session (`--fork-session`, full history) on the account that is active; if that is refused too, they start a new session with a context recap.

## [1.0.11] - 2026-11-24

### Fixed
- After signing in to an account again, its old "Sign in again" error stayed until the next regular check (up to 30 minutes) or until Test was pressed. The service now notices that the saved sign-in changed and checks that account within a minute, skipping waits and back-offs.
- A failed Test result ("Not working … sign in") kept showing after signing in again. It no longer counts once a later usage check succeeds.

## [1.0.10] - 2026-11-23

### Added
- Master switch at the top right of the dashboard (also `cam on` / `cam off`). Off: nothing runs on its own (no usage checks, switching, priming, sign-in renewals or notifications), the chat hooks stay silent, and no agent can start, from the chat or the dashboard. Manual actions (switch, sign in, Test) still work, and Claude Code itself is unaffected. While off, every page shows a banner with a Turn on button, and the status bar shows "Agent Hub off". Agents waiting for a limit continue once it is on again.

## [1.0.9] - 2026-11-23

### Fixed
- Saved Claude logins being revoked by Anthropic ("OAuth access token has been revoked"). Claude Code renews its own login every few hours and Anthropic retires the old refresh token each time; the saved copy of the active account still held that retired token, and if the service could not yet verify the renewed login (for example a network hiccup on the profile check) it renewed the saved copy with the retired token. Anthropic treats a reused refresh token as stolen and revokes the whole login. The service now never renews, primes or tests the saved copy of the account Claude Code is on, and touches no saved copy while Claude Code's login is unverified.
- A sign-in that cannot be renewed is reported as signed out ("Sign in again") after two attempts 30 minutes apart, instead of "could not refresh it yet" forever, and is no longer chosen for switching.
- Plugin hook errors at the start of a chat ("Busy: another account operation is running"): hooks no longer renew sign-ins and give up quietly after 15 seconds instead of running into Claude Code's hook time limit.
- The "% of weekly unused" notification repeated every 30 minutes (the reset time from Anthropic jitters by seconds); it now fires once per weekly window.
- Status and the start-of-chat message said "auto-priming ON" and listed a next "hi" while priming was switched off.

## [1.0.8] - 2026-11-17

### Fixed
- Idle accounts showed "sign-in token expired and Claude Code could not refresh it yet" about 8 hours after their last use whenever session priming was off. `claude auth status`, which the service used to renew sign-ins, no longer renews an expired token in current Claude Code versions; the priming "hi" had been renewing them as a side effect. The service now starts Claude Code with a slash command that does not exist: Claude Code renews the sign-in on start and answers "Unknown skill" locally, with no model call, no tokens and no 5-hour window started. A log entry is written if a renewal ever does reach the model.

## [1.0.7] - 2026-11-16

### Added
- `cam diagnose`: one troubleshooting report (versions, doctor, account state, a connection test of every variant, Windows network and Defender settings, proxy settings, extensions, recent log). Emails are shortened and no tokens are printed; it is also saved to ~/.claude-accounts/diagnose.txt.
- cam doctor tests the connection to Anthropic by type (IPv4, IPv6, normal and small handshake) and says which one fails.

### Fixed
- Computers whose connection to Anthropic is reset part of the time while the same network works elsewhere: after a failed request the service now also tries IPv4 and a small classic handshake, and keeps using whichever works.
- "Save this account" on a login that is already saved under another name no longer creates a duplicate: it updates that account's saved sign-in. Without an identity verified by Anthropic it refuses instead of guessing.

## [1.0.6] - 2026-11-16

### Fixed
- The status bar said only "Agent Hub" when Claude Code was signed in to an account that is not saved here. It now shows that login ("name · not saved"), or "Claude: not signed in". A frozen account shows a lock icon.

## [1.0.5] - 2026-11-16

### Fixed
- A usage check that failed for a temporary reason (network, outage, rate limit) is retried as soon as its back-off ends (5 minutes), instead of at the next regular check (30 minutes for idle accounts).

## [1.0.4] - 2026-11-16

### Fixed
- Usage checks failing with a bare "fetch failed" on some computers while Claude Code itself works. When Node's fetch cannot connect, the request is retried trusting the Windows certificate store (antivirus HTTPS scanning, company networks) and through HTTPS_PROXY / HTTP_PROXY if set. If that also fails, the error names the real cause (certificate, DNS, blocked connection) instead of "fetch failed".
- cam doctor checks the connection to api.anthropic.com and says which path works.

## [1.0.3] - 2026-11-16

### Fixed
- Computers where Claude Code came only with the VS Code / Antigravity extension: the service now finds the CLI bundled with the extension (newest version), and the standalone install in ~/.local/bin, instead of relying on PATH. Without it, sign-in tokens could not be refreshed, Test and priming failed, and the version showed as "unknown". The CLI is looked up again every minute, so installing Claude Code later needs no restart.
- A failed usage check no longer looks like an unused account: each Claude account card shows when usage was last checked, or why the check failed, or that it has not been checked yet.
- Home no longer says "No account managed yet" when accounts are saved but Claude Code is signed in to a different login (it offers to save that login, or to switch) or is not signed in (it offers to switch).
- cam doctor shows where the Claude CLI was found and the last usage check of every account.

## [1.0.2] - 2026-11-16

### Added
- **Freeze** on the active Claude account (Accounts tab, or `cam freeze` / `cam unfreeze`). Claude Code stays on that account, even past its limits, until you unfreeze it: no automatic switch of any kind, and switches to other accounts are refused. Unfreezing hands control back to automatic switching right away.
- The Accounts tab (Claude Code) has the same Automation switches as Home (background monitoring, automatic switching, session priming), always in sync.

### Fixed
- Priming could postpone an account for hours: each re-plan pushed the account whose weekly limit resets last to the end of the queue, and a new account with no weekly window yet never got a "hi". Idle accounts are now served first come, first served, and the k-th in the queue waits at most k + 1 slots (5h / N) after its window ended.
- After a "hi", the usage numbers can take a minute to show the new window; with idle accounts checked every 30 minutes, the same account could get a second "hi" 10 minutes later. The window is now re-checked before any repeat.
- After a long sleep, "hi"s go out at least 15 minutes apart instead of all at once.

### Changed
- The dashboard is called "Agent Hub" again in the editor tab, header and Extensions view.

## [1.0.1] - 2026-11-13

### Added
- Switching at chat boundaries: when a new chat starts and the active account is already past 90% of its 5-hour session (`newChatSwitchAt`), it moves to a clearly better account right away. A new chat has no history to reread on the other account, so this avoids a costlier switch in the middle of the next chat.
- The switch notice now explains what a mid-chat switch means: the chat keeps its full history, but Claude's earlier private reasoning and the prompt cache stay with the old account, so the next reply rereads the chat once. It suggests `/compact` or a new chat in long sessions.

### Fixed
- A Cloudflare challenge or outage page from Anthropic no longer marks an account as signed out, so an outage can't trigger needless account switches. Usage checks back off for 15 minutes instead.
- The active account's saved login now stays current. Claude Code rotates the refresh token on every refresh; previously the saved copy could go stale and need a new sign-in.
- A manual switch to an account already past 95% of its session (or 98% weekly) is now held until 100%, instead of being switched straight back.
- No automatic switch within 2 minutes of the previous one, unless the account is used up or signed out.

### Changed
- Far fewer requests to Anthropic. The active account is checked every 3 minutes (every minute once past 85%), idle accounts every 30 minutes and at their reset times. No account is checked more than once per 30 seconds, and `Retry-After` on 429 responses is honored. Previously, heavy use could cause a check after every prompt and reply.

## [1.0.0] - 2026-11-12

First public release.

### Added
- Claude as the master agent: start, message, stop and retry Codex, Kimi, Hermes, OpenCode and Claude helper agents in any arrangement (`/duo`, `agent_*` MCP tools).
- Dashboard for VS Code and Antigravity with Home, Accounts, Agents, Agent Map, Platforms & Models, Logs and Help tabs, plus a status bar summary.
- Usage tracking for Claude (5-hour and weekly), Codex and Antigravity accounts, with reset times and a weekly plan.
- Automatic Claude Code account switching, with manual switch, hold and pause.
- Limit and restart recovery: queued turns, automatic resume, context recap, stall watchdog.
- Per-agent models with a model list when a requested model doesn't exist.
- One-command install and uninstall for Windows (`cam install`).
- Optional session priming, off by default (`cam ready on`).

[Unreleased]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.1.0...HEAD
[1.1.0]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.12...v1.1.0
[1.0.12]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.11...v1.0.12
[1.0.11]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.10...v1.0.11
[1.0.10]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.9...v1.0.10
[1.0.9]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.8...v1.0.9
[1.0.8]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.7...v1.0.8
[1.0.7]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.6...v1.0.7
[1.0.6]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.5...v1.0.6
[1.0.5]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.4...v1.0.5
[1.0.4]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.3...v1.0.4
[1.0.3]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.2...v1.0.3
[1.0.2]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/Anreddykarthikreddy3003/Claude-agent-hub/releases/tag/v1.0.0
