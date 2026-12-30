# Coming back after a lost connection

A client of a codeg server (a remote window of the desktop app, the iPhone app,
a browser) holds one WebSocket, `/ws/events`. This page describes how a client
that lost it gets current again without loading everything a second time, and
how the desktop app notices a lost line and replaces it.

Everything here is optional for a client. One that knows none of it gets a
snapshot on every attach and reloads its lists, as before.

## 1. Events every window gets

Lists, statuses and settings go to every socket as

```json
{ "channel": "conversation://changed", "payload": { }, "seq": 4711 }
```

`seq` counts up by one over a server run. The first frame on a socket names the
run and the last number sent:

```json
{ "channel": "__ready__",
  "payload": { "instance": "…", "seq": 4711, "resumed": false } }
```

A client that comes back offers one more subprotocol, next to `codeg-events`
and `codeg-token.…`:

```
codeg-resume.<instance>.<seq of the last event it got>
```

- `resumed: true`: the events it missed follow at once, oldest first, then the
  live ones. `seq` in the payload already counts them.
- `resumed: false`: the server was restarted, or it no longer has all of them.
  The client reloads its lists.

The server keeps the latest 2,000 events, up to 1 MB. An event over 128 KB is
not kept, and neither is anything before it.

## 2. The events of one session

A client subscribes with `attach`:

```json
{ "action": "attach", "subscription_id": "…", "connection_id": "…",
  "since_seq": 812, "catch_up": true, "head_first": true }
```

| Field | Meaning |
|---|---|
| `since_seq` | The last event of this session the client has applied. Left out: it has nothing yet. |
| `catch_up` | The client takes a `replay` of any length, also an empty one. |
| `head_first` | The client knows `snapshot_head`. |

What comes back:

| Situation (with `catch_up`) | Answer |
|---|---|
| Nothing was missed (`since_seq` is the latest, and not 0) | `replay` with no events |
| The missed events are still there and come to 256 KB at most | `replay` |
| Anything else | `snapshot`, after a `snapshot_head` if `head_first` was set and the snapshot is long |

In a `replay` with `catch_up`, neighbouring text deltas of the same kind and
author are joined into one, under the last one's `seq`. Numbers can therefore
skip: a client checks that they grow, not that they are consecutive.
`high_water_seq` is the last event covered.

Without `catch_up`, nothing missed and more than 32 missed events both bring a
snapshot.

A `snapshot_head` carries what waits for the user (a question, a permission, a
plan) and leaves the long parts empty. The client keeps what it has of those and
does not count `event_seq` as reached until the `snapshot` arrives.

The server keeps 3,000 events per session, up to 1 MB. An event over 64 KB
empties that store.

## 3. How the desktop app notices and replaces a lost line

The rules are in `commands/remote_proxy.rs`, with the reason next to each
constant.

- **Asking.** After 8 s without a byte the app pings, after 3 s while a reply
  streams on screen.
- **A second line.** A ping without an answer for twice the usual round trip
  (1.5 to 4 s) opens a second socket next to the first. Whichever speaks first
  stays. After packet loss an open connection can stay silent for a minute while
  a new one is answered at once, so this helps with a stuck line and costs a
  slow one nothing.
- **Giving up.** 5 s later without an answer on either, the windows are told.
- **Dialling.** While there is no socket, a new attempt starts every 1.5 s, also
  while others are still waiting (up to four), and the first to open wins. After
  a minute without success they start every 5 s, after five minutes every 15 s.
- **Not showing it.** A socket replaced within 1.2 s is not announced; the
  windows only catch up.
- **Calls.** After a lost line, HTTP calls go out on fresh connections, because
  the pooled ones were on the same line.

## 4. Testing

- `tests/ws_attach.rs` covers the attach answers, the tests in `web/ws.rs` and
  `web/event_bridge.rs` the numbered events, and those in
  `commands/remote_proxy.rs` the dials and the second line.
- A line that is only slow behaves differently from one that is stuck. To see
  the difference, put a TCP proxy with a delay in front of the server, and stop
  forwarding on open connections while new ones still pass.
