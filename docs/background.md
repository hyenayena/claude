# Background chats

Chats that keep working after yena closes, and who may work at the same time. Back to the [README](../README.md).

## Keep working after exit

A setting of the chat module's `Chat` tab (`keepRunning` in `<YENA_DATA>/chat/prefs.json`), Off by default. It is read when a chat opens; changing it switches the open chat at once.

- **Off:** the chat runs in the yena process, and leaving interrupts it.
- **On:** the chat opens in a detached runner process (`src/runner/main.ts`, started by `src/runner/spawn.ts`), and yena shows it through a `RemoteChatSession`.
  - Leaving yena (exit, closed terminal) detaches. The runner finishes the current turn, sends the queued messages only after an ok turn, and exits when done.
  - The next `chat` or `resume` reattaches with a notice and replays the transcript plus new events. Text streamed while you were away is not shown.

**When a runner stays or goes**

| State | What happens |
|---|---|
| Detached and idle | It exits |
| Attached and idle | It stays as the window's bridge, without a Claude Code process and without a lock |
| A turn that did not end ok, with a queue | It lingers up to 30 minutes (`LINGER_MS`, exit reason `abandoned`) so you can reattach |
| Nobody attached within 10 s of start | It exits |
| `./yena down`, `restart` or `rebuild` | Its work is killed |

**While detached**

- Permission prompts and questions are never auto-approved: the runner waits as long as it takes. The service's chats likewise keep a question until a window answers it.
- Console tools (`list_commands`, `run_command`, `read_output`) return `yena is closed`, because the console lives in yena.

The runner registers no signal, `uncaughtException` or `unhandledRejection` listeners. It ends by itself, through the control socket, or by a signal from `chat stop`.

## Who may work at once

A session is **active** only while it works: a turn, a pending permission, or background tasks it started. An idle chat blocks nobody.

- **One process per data directory works at a time** (`src/sessions/turn-lock.ts`), across terminals, background runners and other yenas.
- **Inside one process**, yena's service, several chats work side by side, as many as the user wants: only a limit set in the Chat settings (`Chats at once`) refuses one more.

| You do | While | Result |
|---|---|---|
| Send in one more chat | as many as the user's limit are working | Refused, `… chats are working right now…`; the text stays in the input |
| Send | another process works | Refused, `Another session is working right now…`; the text stays in the input |
| `chat`, `new`, `resume`, `fork`, `rewind` | another session works | They wait, Esc cancels; a working background chat is attached instead |
| `ask` | another session works | Refused; an idle chat does not block it |

- **The lock** is taken by the hub with the control socket when the first of its chats starts a turn (`ChatSession.send`), and given back once none works. The control socket's status sums the working chats and its stop interrupts them all.
- **In background mode** the window checks the lock before sending. A lock held by its own runner, busy with its own background agents, does not block your message. A late refusal by the runner ends the turn with that message.
- **While an idle attached runner owns `runner.sock`** a second background chat is not started: the chat runs in that yena instead, with the usual fallback warning.
- **Live settings** (the Chat tab) reach every open chat, a host call (`hostCall`) names its chat, and `claude tier` changes the chat opened last.

## Files

In `/tmp/yena-claude-<uid>/session/` (0700, owner-checked):

| File | What it is |
|---|---|
| `session.lock` | Exists only while a turn or an ask runs. JSON `{v, pid, procStart, kind: chat\|ask, where: local\|runner, sessionId?, startedAt, socket?}`, at most 4 KiB, created exclusively |
| `runner.sock` | The chat protocol |
| `control.sock` | Status and stop |

- A lock whose pid is dead or whose start time differs is stale and removed. An unparseable one younger than 5 s counts as held. A symlinked one falls back to the in-process busy flag only.
- Leftover sockets are removed by the next owner.

## Protocol

`src/runner/protocol.ts`: NDJSON frames, version 1, validated on both sides. A frame is at most 1 MiB; only `send` and `steer`, which carry pictures, may take 4 MiB.

**Optional additions that keep version 1:**

- UI event `context`: `{used, limit?}`, also in the snapshot.
- UI event `plan`: `{items}`, at most 50 with `content`, `activeForm?`, `id?` (at most 32 characters) and `status` `pending|in_progress|completed`; also in the snapshot. The reader caps each text at 400 UTF-16 units, the sender clips to 200 code points.
- `turn-end.summary`, capped in chat's `readTurnSummary`: 200 files, paths of 1024 characters, counts up to 10^9.
- The snapshot's `images`: the runner takes pictures.
- The router's `route-start` and `route` events and the `setTier` frame.

**Unknown or invalid frames:** a client drops an `event` whose UI kind it does not know or which fails validation (logged as `frame dropped`). Any other invalid frame ends the connection. An older client fails on the `context` kind, so a newer runner needs a newer client.

**Who validates:** the event, permission, plan and route readers are chat's (`src/contract/validate.ts`; a `ContractError` becomes a `ProtocolError` in `validateFrame`). This file keeps the frame layer.

**Console commands** are confirmed by the runner's chat with the same logic as a chat without the runner; it then sends `bridgeRun` with `approved: true` and the client runs the line without a second prompt. A `bridgeRun` without `approved` that needs confirmation still prompts in the client, and approval stays tied to the id. The client still answers `bridgeAsk` from an older runner.

## Code

| File | Role |
|---|---|
| `src/chat/engine.ts` | The engine shared by both modes |
| `src/chat/handle.ts` | `ClaudeChatHandle`, what `ChatView` uses |
| `src/chat/remote-session.ts` | The chat as seen from yena |
| `src/runner/server.ts` | The runner's server |
| `src/sessions/{lock,control,stop,proc}.ts` | Lock, control socket, stop, process identity |
| `src/clock-time.ts` | |

## Known limits

- The runner trusts anything that can open its 0600 socket in the 0700 directory; there is no peer uid check. The client trusts the runner for console commands as it does for Edit, Bash and the mode. A compromised runner of the same uid runs as root next to the client and needs no console command to do harm.
- `chat stop` verifies identity by argv tail, pid, process start and the lock.
- A client that dies before writing a state update loses it, and `state.json` may be written concurrently while detached.
- A hung runner keeps the lock until `chat stop`.
- Runners started before 0.21.0 keep the old code, with account switching and stored logins, until they stop: end them with `chat stop` or `./yena kill`.
