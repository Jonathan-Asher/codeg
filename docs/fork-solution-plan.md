# Fork solution plan — codeg pains (Jonathan's fork)

**Fork:** https://github.com/Jonathan-Asher/codeg (upstream `xintaofei/codeg`, Apache-2.0; forked at v0.30.9)
**Current base:** upstream **v0.52.0** (`08ad3e96f`), merged into `fork/solution-plan` in December 2026 by a real
merge (previous bases v0.47.0, `21c02cc8d`; v0.46.0, `b457eca0b`; v0.45.0, `4991406e6`; v0.32.2, `2774a7e02`). Fork
builds are stamped `0.52.1-fork.<run>` (patch + 1 over the base).
**Local clone:** `~/Work/codeg` · **Date:** 2026-09-17
**Priority order agreed:** ① Search index ② Session tree UI ③ Resume/deep-link fork bug ④ Battery.
Destructive-action safety nets: **not a priority**.

**Status 2026-09-17:** Pain 1b (cmd+F) implemented → upstream PR #764; first fork build produced
`target/release/bundle/macos/codeg.app` (DMG bundling step fails — cosmetic, needs Finder/hdiutil).

**Backlog (Jonathan, 2026-09-17 evening):**
- ⑤ **⌘⇧W closes the whole window** — with a remote-workspace window AND a local-workspace window
  open, it should close only the focused one. Investigate the keybinding scope in the frontend.
  **Status 2026-09-25 — fixed with ⑩:** ⌘⇧W is a registered "Close Window" shortcut that only the focused window receives.
- ⑥ **Stale transcript after MacBook wake** — prompt a Claude Code session, close the lid, reopen:
  streamed replies are missing until the remote workspace is closed and reopened. The client's
  WS/event stream dies on sleep and nothing re-syncs on wake. Fix direction: on window focus /
  network reconnect, re-fetch the session snapshot (codeg already has `acp_get_session_snapshot`
  and turn-window machinery) before trusting the local view.
  **Status 2026-09-23 — fixed.** Two gaps, both closed: (a) neither transport ever checked the
  socket was alive — a socket that died during sleep stays OPEN until the OS times it out, so no
  reconnect, no re-attach snapshot, no status flip (`web-transport.ts` heartbeat + wake probe via
  the connection guard; Rust `remote_proxy.rs` heartbeat + `remote_ws_probe`); (b) `useWakeResync`
  dropped its refetch while the client still believed a turn was streaming — after sleep that belief
  is stale, so the trigger is now deferred until the reconnect snapshot settles the status. Also:
  the desktop proxy no longer reports a session as expired after three *network* failures (Wi-Fi
  still coming up after wake); only auth rejections on the handshake count.
- **Updater (2026-09-24, Jonathan: "we are holding the fork").** Everything update-related now points
  at the fork: the desktop feed already did (`tauri.conf.json`), and now so do the server-side manifest
  (`src-tauri/crates/codeg-lib/src/update/version.rs`, which answers update checks for remote-workspace windows) and the
  two "view release" links. Before, a remote window advertised upstream 0.32.1 and linked to it — installing
  that DMG would have wiped every fork feature. Fork builds carry their own version, stamped by CI:
  `<upstream major.minor.(patch+1)>-fork.<run number>` (e.g. `0.30.11-fork.42`), which is what makes the
  in-app update button deliver fork builds at all (the updater installs only a strictly newer semver, and
  the feed used to repeat the upstream version). The scheme stays above whatever upstream version the
  branch is rebased onto. Upstream ships fast (0.30.10 → 0.32.1 in four days): rebase soon.
- ⑦ **Reorder pinned sessions by dragging** — sidebar pinned order currently derives from
  `pinned_at`; needs a per-folder sort order plus drag-and-drop in the sidebar.

**Backlog (Jonathan, 2026-09-24):**
- ⑧ **Sidebar folder view: recently-messaged session should float to the top of its folder.**
  With sessions grouped by work folder, sending a message to a session does not move it to the
  first position in that folder. Sort each folder's sessions by last activity (last message
  sent/received), pinned ones excepted.
  **Status 2026-09-25 — fixed:** the sidebar defaults to "Last updated" order; a send bumps the session (status change), so it rises at once. An explicit View-options choice is kept.
- ⑨ **Sidebar session timestamps: show last-message time, not creation time.** The row next to a
  session shows how long ago it was created; Jonathan wants the time since the last message
  (confirm whether creation time should go entirely or sit second). Pairs with ⑧ — both hang off a
  per-conversation "last activity" that the row and the sort share.
  **Status 2026-09-25 — fixed with ⑧:** in "Last updated" order the row shows time since last activity.
- ⑩ **⌘⇧W does not close the window** (2026-09-24 report; ⑤ above is the older report that it closed
  the *wrong* window). Trace the shortcut from the keybinding registry to the Tauri window close and
  fix whichever half is broken; scope it to the focused window.
  **Status 2026-09-25 — fixed:** new `close_window` shortcut (default mod+shift+w, shared with close-all-file-tabs like ⌘W is shared): file pane → close file tabs, elsewhere → close the focused window via its own close path.
- ⑪ **OS notifications don't say which session they are about** (2026-09-24). Root cause, in
  `acp-connections-context.tsx`: every banner (turn finished, permission, question, error, background
  task) is titled `<folder> - Codeg`, where `<folder>` is the window's ACTIVE folder — not the folder of
  the session that raised it — and the body only names the agent ("Claude Code has finished
  responding"). With several sessions across folders the banner is unattributable, and can even name
  the wrong folder. Clicking it doesn't open the session either (the native notification carries no
  action). Fix: title = the session's own title (fallback: its folder), body = folder + agent + event;
  keep the "hide notification contents" redaction honoured, since a session title is user-authored
  text. Stretch: click → focus that session.
  **Status 2026-09-24 — done** (with ⑫): banners are titled with the session's own title, the body
  leads with the session's real folder, and "hide notification contents" swaps the title back to
  `<folder> - Codeg` (`src/lib/notification-session.ts`). Click-to-open is still open.
  **Status 2026-09-24 — fixed:** notifications are titled with the session and name its own folder (upstream PR xintaofei/codeg#834).
- ⑫ **Sidebar "waiting on you" indicator** (Jonathan, 2026-09-24: "if a session is stuck on a
  permission or asking a question I have no idea which session it is"). **Done:** the central
  `emit_with_state` hook diffs each session's `AttentionKind` (permission > question > plan approval;
  none once disconnected) around every event and broadcasts changes on `conversation://attention` —
  its own channel, because older clients would misread a new `conversation://changed` kind as a
  status and blank the row. `list_conversation_attention` is the snapshot (start, reconnect, and
  250 ms after live events), and maps a blocked delegation sub-agent to its visible root row. UI: a
  pulsing rose dot on the row's agent glyph, a rose icon badge with a tooltip (shield / question
  bubble / clipboard), and a rose bell count on folder and group headers so collapsed folders still
  signal.
- ⑬ **Arrange the tab strip** (Jonathan, 2026-09-24). **Done:** an "Arrange tabs" button beside the
  new-tab button — manual order (draggable, as before), group by work folder (a colored label per
  folder plus a color stripe on each tab; uncolored folders get a stable auto color), or sort by
  status (needs you → awaiting your reply → running → other, each band labeled). Display-only:
  the manual order and its persistence are untouched, and dragging is off while a derived layout is
  shown. Per-device preference (`workspace:tab-arrange-mode`); applies to split strips too.

---

## Pain 1 — Search doesn't find chat content

**Root cause (confirmed):** `src-tauri/crates/codeg-lib/src/commands/conversations.rs:264` — the search is a
lowercased `contains()` over conversation **metadata only** (title, path, branch, model, folder).
Message bodies never enter the DB; they live in per-agent session files.

**Key asset already in the codebase:** `src-tauri/crates/codeg-lib/src/parsers/pi.rs` (2,507 lines) fully
reconstructs pi session stores into `UnifiedMessage`s — including walking only the *active*
branch of the tree (`active_branch()`, leaf → root via `parentId`). Equivalent parsers exist for
claude, codex, opencode, gemini, grok, cline, etc. So message text is already derivable — it's
just never indexed.

**Plan (upstreamable — no fork needed, but we can carry it in the fork):**
1. New module `src-tauri/crates/codeg-lib/src/search/`: incremental indexer over the parser outputs.
   - SQLite **FTS5** virtual table `(conversation_id, agent_type, turn_idx, body, updated_at)`.
   - Trigger: watch session-file `mtime` per conversation (parsers already know the paths);
     re-parse and upsert on change. Full backfill on first run (~10 MB here — seconds).
   - Run on a debounce in the background task pool; never on the UI hot path.
2. Extend the search dialog (`src/contexts/search-dialog-context.tsx`) to a second results
   section "Messages" hitting a new `search_messages` command (`FTS5 MATCH`).
3. Open result → open conversation → scroll to `turn_idx`.

**Estimate:** parser integration is the only risky part; everything else is additive.

### 1b. cmd+F — find within the open chat (user requirement, 2026-09-17)

Separate, simpler feature than the global index: find-in-conversation over the already-parsed
turns of the open session. Client-side only (works from the remote-workspace Mac with no server
change); highlight matches, next/prev navigation, optional case sensitivity. Ships before the
FTS indexer; the indexer complements it for cross-conversation reach.

**Upstream status (deep search 2026-09-17): no PRs for any of our pains; issue landscape:**
- **Resume (Pain 3) is a known upstream bug class:** #528 open (Claude historical sessions
  spawn + never connect; #529 closed dup explicitly asks for auto-connect on open) and #697
  open (Gemini sessions lost). Our fix = PR with proven demand; link both.
- **Tree UI (Pain 2) has demand:** #328 open FR asks for a double-esc rewind button ("really
  important") — same user need as the branch switcher; reference it in the PR.
- **Search / cmd+F / battery:** unclaimed. Only neighbor: #596 perf PR (bound transcript and
  live-tool resource usage) — rebase battery work on it if merged; #427 (closed) was a
  Linux/EGL 100%-CPU startup bug, unrelated to our macOS webview drain.

---

## Pain 2 — Can't go back in sessions / can't edit or delete past messages

**Root cause (confirmed):** pi sessions are trees (`id`/`parentId`, branches in place), and pi
abandoned branches stay in the file. `parsers/pi.rs` deliberately projects **only the active
branch** to a linear thread; codeg's UI renders exactly that projection. "Edit" in pi semantics
= fork at a point; codeg has fork machinery (`src-tauri/crates/codeg-lib/src/acp/fork.rs`) but exposes no
per-message UI.

**Plan:**
1. **History navigation first (read-only, low risk):** parser change — instead of projecting one
   active branch, return the tree (entries + parent links + which leaf is active). Frontend:
   a branch switcher on messages that have multiple children ("view earlier branch / fork point"),
   rendering the selected path. No ACP involvement, works for closed sessions.
2. **Edit/delete = fork-at-point (uses existing machinery):** on "edit message", call the
   existing fork flow (`acp/fork.rs`) with the target parent entry id; pi branches in place and
   codeg already handles the row-repointing dance (see the long comment in
   `src/components/conversations/conversation-detail-panel.tsx:502` — the fork chain handling
   is battle-tested). UI shows the fork point inline.
3. Keep `parsers/pi.rs`'s active-branch default for anything that needs linear text (export,
   indexing in Pain 1 indexes the active branch only, matching what pi itself shows in terminal).

**Depends on:** nothing — independent of Pain 1. Hardest part is frontend state, not the backend.

---

## Pain 3 — Resume/deep-link fork bug (new chat instead of resuming)

**Live reproduction (this morning, 2026-09-17 09:12):** clicking `codeg://session/31` — which
should *focus* existing conversation 31 ("btw", pi session `01a0aa57`) — instead spawned a fresh
connection. Log (`~/.codeg/logs/codeg.2026-09-17.log:158`):

```
[ACP] Agent capabilities: load_session=true, fork=false, resume=false
  span: agent_type=Pi, session_id=None
```

→ pi-acp **advertises `resume=false`**, so codeg started the agent with `session/new`; pi
allocated a new session (`01a0aea3`), which landed in a **new** conversation row (#33) rather
than #31. Old history stays orphaned behind the old live connection.

**Root cause chain:** (a) pi-acp 0.0.33 doesn't implement ACP session resume — same vendor
library as the `/btw` slash-command gap; (b) codeg degrades to a brand-new conversation row
silently, so the user's mental model ("I opened my old chat") breaks.

**Plan, two layers:**
1. **pi-acp (the real fix):** implement resume — on `session/load`/connect-with-session-id,
   relaunch `pi --resume <session-id>` (the CLI already supports it; pi sessions are resumable
   from disk). Same patch-and-PR path as the `includeExtensionCommands` fix we already carry
   locally (`/opt/homebrew/lib/node_modules/pi-acp/dist/index.js`, backup `.bak`). Check
   upstream pi-acp for a newer version first.
2. **codeg (defense in depth):** when a target conversation exists but the agent can't resume,
   *focus the existing row* and render reconstructed history from the parser (Pain 2 machinery),
   with a visible banner "agent cannot resume this session — new turns start a fresh branch",
   instead of silently creating a sibling conversation.
3. Verify the deep-link resolve path (`deep_link.rs::resolve_deep_link` →
   `find_live_by_session_ref`) actually fired here — the log suggests the link resolved but the
   connect went out without `session_id`; add a log line when `sessionId=undefined` on a
   persisted conversation (the frontend guards this at
   `conversation-detail-panel.tsx:561` `awaitingHistoricalSessionId`, so find which path bypassed it).

**Note:** today's incident may be the deep-link-open → new-conversation path rather than a
failed resume mid-chat; the fix in (2) covers both. Confirm with a local debug build before
filing upstream.

---

## Pain 4 — Battery drain

**Verified numbers:** codeg main process ~6% CPU at idle-ish, +2.4% for a live claude-agent-acp
child. Backend timers are cheap and not the drain: automation engine ticks at 30 s
(`automation/engine.rs:51-57`: reconcile 30 s, scheduler 30 s, prune 6 h); token-usage sync is
on-demand with a guard, not a poll.

**Prime suspect:** the webview layer — Next.js UI repainting on `ws/events` traffic, plus
Tauri webview treatment when hidden (pets/animations, canvas, live event cards). macOS
WKWebView repaints even occluded windows unless `occlusion` is respected.

**Plan (profile before touching anything):**
1. `sample` the codeg process over 60 s idle vs. active; look for `WKWebView`, `CA::Transaction`,
   timer churn in the profile.
2. Attach Safari Web Inspector to the Tauri webview: check for rAF loops, re-renders on
   `ws/events` while the window is hidden (React devtools profile).
3. Cheap candidate fixes, in order: pause `ws/events` re-renders when the tab/window isn't
   visible (document.visibilityState / Tauri focus events); gate pet animations on occlusion;
   backstop: reduce event emit frequency for token-usage progress.

---

## Fork builds: Developer ID signing (2026-09-28)

**Why.** macOS ties privacy grants (Accessibility, Screen Recording, keychain "Always Allow") to the app's
designated requirement. Fork builds used to be ad-hoc signed, and an ad-hoc requirement is the build's
cdhash, which is new on every build. So every update silently dropped the grants of the agents running in
codeg. A Developer ID signature makes the requirement `identifier "app.codeg"` + Apple Developer ID + team
`3L92BZK46V`, which stays the same from build to build.

**What signs.** The build job on the Mac runner (`m4-build`) runs `scripts/ci-devid-sign.sh` after
`pnpm tauri build --bundles app`. The script:
- re-signs every Mach-O in the bundle, deepest first (`Contents/MacOS/codeg-mcp`, `codeg-tts` and
  `codeg-talk`, `whisper.framework`, any other dylibs or nested bundles, then the app itself), with "Developer ID
  Application: Jonathan Ashurov (3L92BZK46V)", SHA-1 `A4DFC81686CC4636EB1CCCF1E7829EF7346C21E8`. The bundle has no
  `codeg-server`: that binary needs the `server` feature, which desktop builds leave off;
- verifies the result (`codesign --verify --deep --strict`), and fails the build unless the designated
  requirement names `app.codeg` and the team and every Mach-O carries the team;
- rebuilds `codeg.app.tar.gz` from the signed bundle, with the same layout tauri uses.

The workflow then signs the archive again with the updater key (`pnpm tauri signer sign`), so `latest.json`
and the release carry the signed app. There's no hardened runtime (it changes what the app may spawn and
load, and only notarization needs it), no secure timestamp (that needs Apple's server) and no notarization.
`tauri.conf.json` has no signing config on purpose: tauri builds ad-hoc and never touches a keychain. The
certificate is valid until 2031-09-11.

**Where the key is.** Only on the Mac, never in GitHub:
- keychain: `~/actions-runner/_signing/codeg-signing.keychain-db`
- its password: `~/actions-runner/_signing/pw` (file mode 600, folder mode 700)

The keychain has no idle lock. The script unlocks it by path and locks it again when it's done. The
keychain is on no search list, neither Jonathan's nor the runners'. codesign builds the certificate chain
only from a search list, so during signing the script sets a throwaway `HOME` whose search list holds just
this keychain. Jonathan's search list, default keychain and login keychain are never read or changed.

Any job on the self-hosted runners could use this keychain, because they run as the same macOS user. So
keep the rule that fork PRs from outside contributors need approval before they run
(`all_external_contributors`).

**Rotate or re-create** (new certificate, or the keychain was lost). On the Mac, export the new identity as
a `.p12`, then:

```bash
S=~/actions-runner/_signing; KC=$S/codeg-signing.keychain-db
rm -rf "$S"; mkdir -p "$S/.h"; chmod 700 "$S"; (umask 077; openssl rand -hex 32 > "$S/pw")
# Every `security` call runs with a scratch HOME, so nothing lands in your own keychain search list.
HOME=$S/.h security create-keychain -p "$(cat "$S/pw")" "$KC"
HOME=$S/.h security set-keychain-settings "$KC"
HOME=$S/.h security unlock-keychain -p "$(cat "$S/pw")" "$KC"
HOME=$S/.h security import /path/to/new.p12 -k "$KC" -f pkcs12 -P "$(cat /path/to/p12-password.txt)" -T /usr/bin/codesign
HOME=$S/.h security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$(cat "$S/pw")" "$KC" >/dev/null
rm -rf "$S/.h"; security lock-keychain "$KC"
security find-identity -v -p codesigning "$KC"   # prints the new SHA-1
```

If the SHA-1 changed, update `CODEG_SIGN_IDENTITY` in `scripts/ci-devid-sign.sh`. A new certificate from the
same team keeps the designated requirement, so the grants survive. A different team resets them once (also
update `CODEG_SIGN_TEAM`). Never add the keychain to a search list (`security list-keychains -s`), and never
make it the default keychain.

**Hosted builds don't publish.** CI falls back to GitHub's `macos-14` when the Mac is unreachable or on
battery, or when `codeg-runners off` is set. A hosted build can only be ad-hoc signed. It still runs and
uploads its `release` artifact, but `publish` requires the build job's `devid_signed == true` output, so
`fork-latest` stays on the last signed build. The run summary then says "Not published to fork-latest". An
ad-hoc build in the feed would reset the grants of every installed app. Updates therefore wait until the Mac
builds again. Only `fork/solution-plan` publishes at all: a `workflow_dispatch` from any other branch builds
and uploads, and that's it.

**First signed install.** Once, after the first Developer ID build is installed, open System Settings ›
Privacy & Security. In both Accessibility and Screen Recording, remove the old codeg entries and add
`/Applications/codeg.app` again. From then on, updates keep the grants.

---

## Upstream v0.45.0 merge (2026-11-16)

A real merge of `upstream/main` 4991406e6 (v0.45.0) into `fork/solution-plan` (branch `merge/upstream-0.45`);
1,068 upstream commits over the v0.32.2 base. What it changed for the fork:

- **Layout.** Upstream still uses `src-tauri/src`; every upstream file landed in the fork layout (`crates/codeg-lib`,
  thin `src-tauri` app crate, `crates/codeg-mcp` + `crates/codeg-mcp-protocol`). New upstream binaries
  `codeg-cli` (feature `cli-bin`) and `codeg-computer-helper` (feature `computer-helper`) live in codeg-lib and are
  built by `prepare-sidecars` (`buildLibSidecars`); the helper ships as `Contents/Helpers/codeg-computer-helper.app`.
  codeg-lib got a small build script for the helper's source fingerprint. Computer use's wire types, the assistant
  roster and the work-task attachment fields moved into `codeg-mcp-protocol` so the companion still builds without the
  library. The server keeps the fork's `server` feature name (upstream: `server-bin`).
- **Release builds.** `build-app.yml` pins computer use's trust anchors (team 3L92BZK46V) before `tauri build` and signs
  the updater archive with `--app-version`, which `requireSignedVersion` now demands.
- **Reply rendering** follows upstream's activity timeline; the fork's Pi run/job cards, provider-stopped sub-agents,
  paused badge, Stop-hook stretches and images under folded work moved onto its rows. The composer's model/effort chips
  gave way to upstream's single settings picker.
- **Workspace windows.** Upstream reopens the windows open at the last quit; the fork's "When codeg starts, open"
  preference now leads that restore with its remote workspace (main hidden behind it), a windowless launch restores
  nothing, and a Dock click with no workspace window rebuilds main.
- **Menu.** Upstream's ⌘W menu item (routed to the focused surface) plus the fork's ⇧⌘W on Window › Close Window.
- **Prompt suggestions.** Upstream added its own for Claude Code and Codex (codex-acp 2.5+ `thread/sample`); the fork's
  setting (now "Prompt suggestions") switches both off, and both reach one `{id, text}` ghost text.
- **Adapters.** codex-acp 2.6.0 (upstream). claude-agent-acp stays pinned at 0.81.1 and pi-acp at 0.0.33: the machines
  run the fork's own builds from the PATH, and a newer pin would offer an upgrade that replaces them.
- **Database.** Upstream's thirteen new migrations are listed in name order between the fork's; nothing applied was
  renamed or removed.
- **Version.** Base 0.45.0; CI stamps `0.45.1-fork.<run>`.
- **Moving sessions.** Only the fork's "Move to project…" (files, idle guard, tab follows) is offered; upstream's
  record-only "Move to ▸" submenu and the bulk move in Manage conversations were removed (Jonathan, 2026-11-17). The
  server's `move_conversations` endpoint stays.
- **Widths.** Upstream's draggable chat width and the fork's Session width coexist: picking a Session width drops a
  dragged one.

## Upstream v0.46.0 merge (2026-11-19)

A real merge of v0.46.0 (b457eca0b, 34 upstream commits over v0.45.0) into `fork/solution-plan` (branch
`merge/upstream-0.46`). What it changed for the fork:

- **Layout.** Upstream's new `harness/`, `skills/` and `srn/` modules moved into `crates/codeg-lib`. Upstream made the
  retained `AppHandle` the only payload of `EventEmitter::Tauri`; the fork's own emitters are built with
  `EventEmitter::from_app`.
- **SRN sign-in: off.** The desktop account is on only with `CODEG_SRN_SIGN_IN=on`: off, nothing reads the keychain
  for a sign-in or asks SpaceRing at startup or on focus, and every `srn_*` command refuses. The frontend's twin is the
  build variable `NEXT_PUBLIC_CODEG_SRN_SIGN_IN=on`; off, the status bar's leading entry is the quick-actions menu
  alone. Codeg Web's own SRN sign-in stays off until its operator configures it, as upstream ships it.
- **Harness catalog: off.** Upstream offers SpaceRing's catalog (Discover, the update check, catalog images) unless
  `CODEG_HARNESS=off`; the fork turns it on only with `CODEG_HARNESS=on`. The Harness page's MCP and Skills sections,
  which replaced the old settings pages, work from local files either way.
- **Suggested reply.** Upstream's button beside Send shows exactly while the fork's ghost text does and accepts like
  Tab, so the "Prompt suggestions" switch (off) keeps it hidden; a prediction an adapter sends while the switch is off
  is dropped.
- **Quick actions.** Upstream folded the quick-actions dropdown into the status bar's SRN menu; the menu keeps the
  fork's "Local workspace" row.
- **Session model.** Upstream's memory fix projects the session details before subscribing; the fork's order for the
  session's model (newest reply, then the live selector, then the listed row) applies on top of it.
- **Adapters.** codex-acp 2.7.0 (upstream: hook-stop notices). 2.6.0 still runs: an npx launch needs only the command,
  and Settings offers the upgrade. claude-agent-acp stays pinned at 0.81.1 and pi-acp at 0.0.33; upstream's
  0.107.3/0.108.0 measurements are kept in the registry notes.
- **Lint.** eslint-config-next 16.4 (react-hooks 7.1.1): the fork's latest-value refs sync in layout effects; render-time
  caches and fetch-on-mount effects carry a reasoned disable.
- **Database.** One new migration, `m20261116_000001_srn_web`, listed in name order between the fork's (79 in all).

## Upstream v0.52.0 merge (2026-12-06)

A real merge of v0.52.0 (08ad3e96f, 530 upstream commits over v0.47.0) into the fork (branch `merge/upstream-0.52`).
What it changed for the fork:

- **Layout.** Upstream's new `personal_agent/`, `harness/plugins/`, `process_tree.rs`, `text_generation.rs` and
  `work_task/{engine,pr_text}/` moved into `crates/codeg-lib`; the harness fixtures into `crates/codeg-lib/tests/`.
  `genui/` stays at `src-tauri/genui`. Upstream's `clippy.toml` (no direct `kill_tree` calls) applies to the fork's
  code too.
- **Selector state.** Both sides had added `conversation.selector_state` with the same JSON. Upstream's persister
  (`acp::selection`) is now the one writer and `resolve_connect_selection` the one reader; the fork's rules live on in
  it (a value the agent stops offering is kept, environment-pinned options and an unpicked Grok permission mode are left
  out, the row's model follows the selector). Upstream's `m20261123_000001_conversation_selector_state` does nothing
  when the column exists. A pick in an existing conversation no longer becomes the default for new chats.
- **Editing a sent message.** The fork's Edit (a fork at the reply before the message, the old branch kept) stays the
  only Edit in the UI. Upstream's rewind (`_session/rewind`) is in the backend and API and its parsers hide rewound
  Claude branches, but it needs claude-agent-acp 0.112+ / codex-acp 2.12+ and has no button. A Codex user turn's
  `agent_message_id` is now upstream's rewind point; a steered message is a user turn without one.
  Since `feat/rewind-edit`: where the session offers rewind, Edit rewrites the conversation in place (the fork's own
  editor, `lib/rewind-edit`), and "Save as a fork" beside it is the fork-based edit with the original kept in the
  sidebar; the first message and agents without rewind keep the fork-based Edit.
- **Ask about a selection.** Upstream's linked ask conversation (drawer, nested in the sidebar) replaces the fork's
  inline ask box. `lib/ask-selection-handoff.ts` stays for editing the first message and Continue in another agent.
- **Attention.** The fork's needs-you marks stay everywhere; upstream's "waiting on you" badges are not drawn. The tray
  and Dock show the waiting-session count first, the personal assistants' unread count when nothing waits.
- **Sidebar.** Upstream's Recent time groups (with a flat toggle) sit on the fork's recency order; a running turn
  (`turn_state`) goes to the top group.
- **Delegation.** Target parsing moved into `codeg-mcp-protocol::delegation_target` so the companion and codeg share
  it; `features::PERSONAL_AGENT` joins the companion's tool groups. The tool list stays inside Antigravity's 56 KB budget.
- **Adapters.** Upstream's bumps are taken (codex-acp 2.13.0, Grok 1.0.104, OpenCode 2.4.5, Kimi Code 2.9.0, and
  others). claude-agent-acp stays pinned at 0.81.1 and pi-acp at 0.0.33 (upstream: 0.115.0 and 0.0.35); the machines
  run the fork's own builds from the PATH.
- **Database.** Eight new upstream migrations (personal agent, model provider protocols, selector state no-op), listed
  in name order between the fork's (92 in all). Nothing applied was renamed or removed.

## Working agreements for the fork

- Branch per pain: `fork/search-index`, `fork/tree-ui`, `fork/resume-fix`, `fork/battery`.
- Anything generally useful (search indexer, tree UI, resume fallback) → PR upstream to
  `xintaofei/codeg`; keep only pi-acp patches as local carryovers.
- Rebase often: upstream ships ~1 release every few days (0.30.5 → 0.30.9 within a week).
- Fork-only, never upstream: the natural read-aloud voice (`native/`, `src-tauri/crates/codeg-lib/src/tts/`, the
  `codeg-tts` sidecar). It links espeak-ng (GPL-3.0-or-later); see `docs/natural-tts.md`.
- Local build: `pnpm i && pnpm tauri dev` (desktop), tests via `pnpm test` /
  `cargo test --features test-utils`.

**Delivered 2026-09-24/25 (Jonathan's asks):** launch straight into a remote workspace (Settings › System
"When codeg starts, open"), a Reconnect path for remote windows (connection dialog, full-window screen with
Reconnect / Edit connection / Close window, Retry on the open toast), edit a past message (fork at the reply
before it, then send; Claude Code / Codex / DeepSeek), ⌘K opens with the cursor in the box, message search that
finds partial words and Chinese/Japanese text.

**Upstream PRs (xintaofei/codeg):** #764 find in conversation (refreshed), #833 ⌘K focus, #834 session-named
notifications, #835 arrange tabs, #836 pinned drag reorder, #840 sleep/wake recovery, #841 message search.
The sidebar "needs you" indicator stays fork-only (upstream #782 covers it); Retry and Pi fork points too.

