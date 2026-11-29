# Draft sync

What the user types in a conversation's message box follows them between the
clients of one codeg server: the local window, a remote window, a browser and
the iPhone app (Codeg Plus). Each server keeps the drafts of its own
conversations; a client takes part unless its **Sync drafts across devices**
setting is off (on by default, per client: desktop/web in Settings → General,
localStorage `settings:draft-sync:enabled`; iPhone in Settings → General).

Code: `src-tauri/crates/codeg-lib/src/db/service/conversation_draft_service.rs`
(rules), `commands/conversation_drafts.rs` (desktop commands + `_core`),
`web/handlers/conversation_drafts.rs` (routes), `src/lib/draft-sync.ts`
(client logic), `src/hooks/use-conversation-draft-sync.ts` (composer binding).

## Storage

Table `conversation_draft` (migration `m20261129_000001_conversation_draft`),
one row per conversation: `text`, `doc` (the desktop composer's Tiptap JSON,
opaque to the server), `rev` (grows by one per save, never resets), who saved
it (`client_id`, `device_id`, `device_name`, `device_kind`) and `updated_at`.
Deleted with its conversation. Text is capped at 100,000 characters and the
document at 1 MB; a longer draft stays on its device.

## API

Both are `POST /api/<name>` (and Tauri commands of the same name), camelCase
JSON.

`get_conversation_draft` `{conversationId}` → the draft, or `null` when none
was ever saved.

`set_conversation_draft`:

```json
{ "conversationId": 7, "text": "fix the build", "doc": null,
  "baseRev": 3, "force": false,
  "clientId": "…", "deviceId": "…", "deviceName": "iPhone", "deviceKind": "ios" }
```

→ `{ "status": "saved" | "unchanged" | "conflict", "draft": { … } }`

- `saved`: stored as `rev + 1` and broadcast.
- `unchanged`: the draft already says this; nothing written. The same text
  from a client that sends no document (the iPhone) counts as the same, so it
  never wipes a desktop's badges or conflicts over nothing.
- `conflict`: `baseRev` is not the current revision (another device saved
  meanwhile); nothing written, `draft` is the newer one.
- `force: true` saves whatever the revision. Clients use it only to clear the
  draft after a send.

A draft (in answers and events):

```json
{ "conversationId": 7, "text": "fix the build", "doc": null, "rev": 4,
  "updatedAt": "2026-11-29T10:00:00Z", "clientId": "…", "deviceId": "…",
  "deviceName": "iPhone", "deviceKind": "ios" }
```

`deviceKind` is `desktop`, `web` or `ios`. `deviceName` is the computer's name
for the desktop app (its own `get_instance_identity`, also in a remote
window), the device's name on iOS, and absent for a browser.

## Event

Every `saved` write goes out on the event channel (Tauri events and the
`/ws/events` firehose) as `conversation-draft://changed` with the whole draft
as payload. The iPhone forwards it from its event sockets
(`EventStream.forwardedChannels`); a session on screen keeps one open (its
presence socket).

## Client rules

- **Save**: ~600 ms after typing pauses, against the last revision seen. One
  save at a time per composer; typing during a save saves again after it.
- **Own echo**: an event with this composer's `clientId` is ignored.
- **Another device's draft** (event, refused save, or the read on open):
  applied live when the composer is empty or still holds exactly the text of
  the last revision it was in sync with. Otherwise nothing is overwritten:
  "Draft changed on <device>" (or "Draft cleared on <device>") with **Use it**
  (take it) / **Keep mine** (save this composer's text against that revision).
  Nothing is saved while the question is open.
- **On open** with no shared history yet: same text → in sync; empty composer
  → take the server's; server empty, or its draft saved from this same device
  (`deviceId`) → this composer's wins; otherwise ask.
- **Send**: sending, queueing while busy, delivering into a held turn, a
  mid-turn insert and a `/btw` side question all clear the draft everywhere
  (`text: ""`, `force: true`).
- **Paused**: while the desktop composer shows a queued message being edited,
  nothing is saved or applied; what came meanwhile is looked at after.
- **Reconnect**: read the draft again and settle as above (a save or an event
  may have been missed).

Out of scope: attachments (images, files, pasted bytes) stay on the device
they were added on, and drafts of a new session that has no conversation yet
(`draft:<tab>` keys) are not shared. Talk mode never touches the composer, so
its frames are never drafts.
