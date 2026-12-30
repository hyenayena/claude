# How a chat runs

The engine behind `chat`: tools, subagents, turns, limits, sessions and what they cost. Views, keys and rendering are in the `chat` module. Back to the [README](../README.md).

The `chat` command asks this module's provider `claude` (label `Claude Code`) to open the session: `src/provider.ts`, `src/session-hub.ts`, `src/chat/open.ts`. This module owns the engine, the runner, the session routes and the prompts that run before the view opens; it loads no chat UI.

## Turns

- **One streaming query per chat.** A turn ends at the SDK `result`. After an interrupt the same query is reused; if no result arrives within 8 s it is recycled and the next message respawns it with `resume`.
- **Timeout counts silence:** 5 minutes without any SDK message, subagents included, ends the turn (`Request timed out: no activity for 300 seconds`).
- **Idle process:** Claude Code ends 15 s after the turn (`IDLE_CLOSE_MS`, time for the transcript and the generated title). The next message resumes the session from the transcript.
- **Session id** is saved after a successful turn, and after a failed one (limit, context, timeout, cancel) once the session has started. `chat continue` and `chat ask` then continue the same session. The failed message is not put back in the draft, because it is already part of the session.
- **Exit:** a normal exit, timeout or cancel stops the `claude` child process.

### What goes with a message

| Extra | How it is sent | An older background runner |
|---|---|---|
| Time line (`Current time: …` in the configured zone) | The first text block. `ask` has none | before 0.40.0 drops it |
| Output of `!` shell lines | A text block before the message | before 0.39.0 drops it |
| Pictures | `image` blocks before the text; steered messages and ones waiting for the router keep theirs | is not sent any, unless its snapshot says `images` |

`TZ` of the Claude Code process and the runner is the configured zone, and the image carries `tzdata`, so `date` and other tools in the container follow it. History, titles and the prompt list show the text of a picture message with its marks.

## Tools and subagents

**The chat's tools:** Read, Glob, Grep, Bash, Edit, Write, AskUserQuestion, `Agent`, `SendMessage`, `Skill`, `TodoWrite`, `TaskCreate`, `TaskUpdate`, `WebSearch`, `WebFetch`, `ToolSearch`, the [console tools](console-tools.md), and MCP tools from the Claude Code config. What each may do is in [permissions.md](permissions.md).

- **Subagents** come from `config/agents`, in the foreground or the background (`run_in_background`). Only `isolation` (worktree, remote) is denied (`src/chat/agent-policy.ts`). Starting one does not ask; each tool call it makes goes through the same prompts, mode and path policy. `chat ask` has no agents.
- **Plan tools** (`TodoWrite`, `TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`): a successful call prints no row, a failed one its reason in red. The plan is in the chat's header.
- **Ctrl+B** moves running Bash commands and subagents to the background (`Query.backgroundTasks`). The status bar counts subagents (`2 agents`, `✦ 2` when narrow) and background work (`1 in background`). A settled task prints `⚙ Background task completed: …`.
- **After a background task** Claude Code starts a turn by itself to read its notification. The chat shows it like any other turn: from `session_state_changed` (`CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`), or the first main-agent output while idle, since the event does not always come. So the idle close never ends it midway, and a detached runner waits for it (`TASK_SETTLE_MS`).

## Limits and errors

`src/chat/limits.ts`. The chat stays open after each of these; the next send or `chat compact` reaches the same session.

| What happened | What is printed |
|---|---|
| Usage limit | `Usage limit reached (5-hour limit), resets at 14:30 UTC (in 1h 20m). The chat is saved; send a message after the reset to continue.` Without a reset time the CLI's own text, at most 200 characters |
| Temporary 429 | `Rate limited by the API. Wait a moment, then send again` |
| `billing_error` | `The account cannot be billed (billing_error). Check the plan or credits…` |
| Context full (`prompt_too_long`, `blocking_limit`, `rapid_refill_breaker`) | `The conversation no longer fits in the model's context. Run "chat compact" in the console to summarise it and continue, or "chat" to start a new chat` |

- **`ask`** uses the same texts without the chat wording; for a full context it suggests `chat` then `chat compact`, or `chat ask --new <text>`.
- **Queued messages** go back into the draft when a turn fails.
- **Retries:** Claude Code itself auto-compacts and retries 429 and 529; this module only adds guidance.
- **Reset times** are in the configured time zone (core's Time tab; the system zone when unset).
- **Early warning:** with a subscription the CLI sends `rate_limit_event`. When it says `allowed_warning` or `rejected` the status bar shows e.g. `5h limit 91%, resets 14:30` or `weekly limit reached, resets Oct 24, 09:00` until the reset. API keys produce no such events.

## What is shown is cleaned

All text shown (model output, tool arguments and results, errors, your own input) loses terminal escapes and bidi or control characters, then is redacted:

- the Claude credentials, the stored accounts' values, `ANTHROPIC_API_KEY`, and what the host's redactor knows;
- common secret shapes: `sk-ant-…`, `sk-…`, GitHub tokens, AWS `AKIA…`, PEM private keys.

`ask` output gets the same. **This is display hygiene only:** what the model itself reads from a tool is not masked.

## Context costs

- **One-hour prompt cache.** Claude Code caches a subscription chat for an hour but an API-key chat for 5 minutes. The main chat on an API key therefore sets `promptCacheTtl: "1h"` (`mainCacheTtl` in `src/config.ts`): cache writes cost 2x the input price instead of 1.25x, reads stay 0.1x. `CLAUDE_CODE_PROMPT_CACHE_TTL` still wins. Profile chats keep Claude Code's default.
- **Idle compaction.** A chat whose last main call held 100k tokens or more stays up after a turn and sends `/compact` itself 50 minutes later, while the cache is warm, then closes. Not for profile chats, nor with `CLAUDE_CODE_PROMPT_CACHE_TTL` set to `5m`.
- **Cold resume notice.** Resuming a chat that was last written more than an hour ago and held at least 100k tokens says that the next message rewrites the whole history to the cache, and that `chat new` is cheaper; `chat new --carry` takes a summary along (`src/chat/cold-resume.ts`).
- **Compact at** (a setting) is the context size at which the chat and its agents compact their history.
- **Tool search.** `ToolSearch` keeps the schemas of MCP tools and less used built-in tools out of every call and loads them on demand (tool schemas went from 3.2k tokens to about 1k, measured on CLI 2.1.310 without MCP). The `mcp__yena__*` tools are `alwaysLoad`, since the system prompt names them.
- **Bash output** is capped by `bashOutputMaxChars`: 15000, or `BASH_MAX_OUTPUT_LENGTH` clamped to 4000–128000. The rest is saved to `config/projects/<project>/<session>/tool-results/`, which Read may open.
- **Read** is capped by `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS` (12000).
- **Sandbox instructions** (about 1.3k tokens) are re-sent by Claude Code whenever the sandbox changes. The session's `prepare` step narrows it right after the spawn and holds the first messages until then: at most 3 s (`PREPARE_MS`); a failure only logs `session prepare skipped`.

## Segments

The model can divide a long chat by topic and fold or delete parts with the tool `segments`; what it does and when a change takes effect is in [connector's docs](../../connector/docs/segments.md). Here (`src/chat/segments.ts`, `src/chat/transcript-view.ts`) a change is written into the transcript between two Claude Code processes:

- **Without a question.** The tool never asks the user, deleting included; a subagent may not call it (`src/chat/permission-bridge.ts`).
- **A folded segment** stays in the file. The parent link of the message after it passes it, with one line in its place; the old link is kept as `yenaParent`.
- **A deleted segment** is taken out of the file, with the chats of the subagents it started and Claude Code's notes on it. Nothing brings it back. Files saved by tools (`tool-results/`) and file checkpoints stay.
- **Thinking after the changed place** gets the type `yena-thinking`, which Claude Code passes over: the API would refuse it there.
- **After `/compact`** the division starts anew, and what was folded before cannot be unfolded.
- **A transcript that cannot be read** is left as it is.

## Sessions and folders

- **Chats across yena roots.** Claude Code files a chat under its cwd, the yena root, which moves between the image (`/app`), the host's overlay (`/data/host`) and a working copy in dev mode. `adoptTranscripts` (`src/chat/adopt.ts`) moves the other roots' transcripts under the current one when chats are listed, read or resumed.
- **`chat` and `ask`:** opening a chat closes the open one first. How many chats may work at once is in [background.md](background.md#who-may-work-at-once).
- **`./yena kill` report.** A chat engine keeps one line in `$YENA_STATUS_DIR/<pid>` (the yena script sets it), which `./yena kill` prints for the processes it stops: `chat <id8>: idle`, `chat <id8>: working` or `chat <id8>: working, N subagents` (`new` before the session has an id). It is rewritten when the line changes (0600 in a 0700 folder, atomically) and removed when the chat closes; without the variable nothing is written (`src/chat/process-status.ts`).

## Phantom comments

With the optional `phantom` module (`src/deps/phantom.ts`), `src/chat/phantom-hook.ts` adds hooks beside the policy hook. Only in a chat with tools: not in `ask`, not in a chat profile.

- **Read** shows the notes of the lines it returns, each on its own row over its line. The rows are separated by a bare `\r`, so the line numbers stay those of the file.
- **Edit and Write** lose the rows marked with 👻 before anything is asked or written; the notes are saved after the file was written. The hook returns `updatedInput` and never a `permissionDecision`: an `allow` there would skip the prompt.
- **An edit with only a note in it** is not run, since Claude Code refuses an edit that changes nothing. The note is saved and the answer says so.
- **An `old_string` with a phantom row** fails in Claude Code before any hook; `PostToolBatch` then tells the model to leave the row out.
- **Bash** writes to the disk directly, so a command with the mark gets a hint.
- **Files under `.claude`** take none.

## Module chats

The provider sets `profiles: true`: a module (clan) opens the user's chat with a chat profile (`src/chat/profile-guard.ts`, `src/chat/engine.ts`, `buildChatOptions` in `src/config.ts`).

- **Local only.** It never attaches to or starts the background runner (`attach: false`, `keep: false`; any other route is refused). It writes no `lastSessionId`, so `chat continue` returns to the last ordinary chat. The idle close is the profile's `keepAliveMs`, at most 30 minutes, so personas stay reachable by `SendMessage`.
- **Prompt and tools.** The system prompt appends the profile's text only, no chat hint and no SOUL. When `loadInstructions` is false, `settingSources` and `additionalDirectories` are `[]` and the auto memory is off, so neither the main model nor the agents get the hub's `YENA.md` or the memory. Tools are `CHAT_TOOLS` narrowed to `mainTools`, never widened. No MCP servers (`strictMcpConfig`), so no console tools. The model is the tier `mainTier`, without router or classifier.
- **Agents** are the profile's only: subagents without tools (`tools: []`, `disallowedTools: ['mcp__*']`, `maxTurns: 3`), model by tier, default light.

**The guard** (the `PreToolUse` hook and the permission bridge):

- a subagent's tool call is denied, and so is a main tool outside `mainTools`;
- `Agent`/`Task` only for profile agents, rewritten to run in the foreground under the agent's name (`model`, `effort`, `mode`, `isolation` removed);
- `Agent`/`Task`/`SendMessage` calls are capped per user message (`turnAgentCalls`, default 3; the count resets only when a user message is sent).

**What a persona hears** (`agentInput: 'turn'`; `observe`, `inputFor`; chat's `createTableLog`): the `prompt` of `Agent`/`Task` and the `message` of `SendMessage` become the user's last message, then what the other personas said since. Before that comes what it missed since it was last called; one started anew gets the whole talk. A subchat's report is told as a report, not as the user's words.

- Those lines are labelled, one row each (line breaks become ` / `), at most 8, capped. The tracker is chat's `trackEvent`.
- The hook composes both; the bridge composes an allowed `SendMessage` again as a second layer.
- Denied: a call before any user message (`Wait for the user's message`), and a second call to a persona that already answered this one.

## Known limits

- Output escaping relies on core's sanitizer (`sanitizeBlock`) and this module's redaction, because Ink passes OSC, SGR and bidi sequences through.
- After SIGTERM or SIGKILL of yena the `claude` child lingers until its stdin closes: a few seconds, or until a running generation ends. There are no signal handlers on purpose, so the host's signal behaviour is unchanged.
- The SDK shapes of subagent messages (`parent_tool_use_id`, `task_started`, `task_updated`) are not recorded in a fixture; the panel is verified with synthetic events.
- Live Bash output depends on Claude Code's undocumented tasks directory: a CLI update can silently disable it (Bash itself is unaffected). Another process of your uid could plant a file in the short window before a call is bound; it would change only the panel text, which is scrubbed.
- Limit handling rests on reading the Claude Code 2.1.302 binary, not on a recorded session. A usage limit is told from a temporary 429 only by a rejected event or the text `hit your limit|usage limit`, so changed CLI wording degrades to the rate-limit message.
- A new chat view shows the early warning only after its first `rate_limit_event`.
