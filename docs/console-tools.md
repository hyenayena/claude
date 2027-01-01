# Console tools

How the model lists and runs yena console commands from the chat. Code: the connector's `console.ts`, the same for every model; `src/chat/console-tools.ts` adds the SDK server and the deferred questions. Back to the [README](../README.md).

When core provides a command bridge (`ctx.commandBridge`), the chat registers an in-process MCP server named `yena`:

| Tool | What it does |
|---|---|
| `list_commands` | Without an argument the top level; `{command}` expands one branch. Read-only |
| `run_command({command})` | Runs one line |
| `run_command({commands, stopOnError})` | Runs up to 8 lines in order; `stopOnError` is true by default |
| `read_output({id, from?, lines?, grep?})` | A line range or the grep matches of a kept output. Read-only |
| `resolve_deferred` | Puts deferred requests to the user, see [permissions.md](permissions.md#deferred-decisions) |

Both forms of `run_command` take an optional `description`, a few words the chat shows as the summary of the call.

## What may run

Each command's `agent` policy decides.

| Policy | In the chat |
|---|---|
| `safe` | Runs |
| `confirm` | The user is asked `Run console command: <line>?` |
| `deny` | Refused in every mode |

- **One prompt, not two.** The question comes from inside the tool handler. `canUseTool` allows the `mcp__yena__*` tools without a prompt.
- **"Always".** `Yes, always for "<command> <subcommand>"` saves `cmd:<command> <subcommand>` (canonical names; `cmd:<command>` without one). Later lines of that command run without a prompt whatever their arguments, in auto mode also when the classifier flagged them.
  - Not offered, and saved rules not used, in plan mode and for every `claude auth …` line (`neverAlways`).
  - `<subcommand>` can be a nested path (`stage make`). A key saved for the parent (`cmd:project stage`) does not cover the nested paths.
- **Auto mode.** The classifier reviews every `run_command` call first. One it approves runs `confirm` commands without asking. One it is unsure about reaches `canUseTool`, which flags the line (`createConsoleFlags`), and the handler asks.
- **Batches** have no batch prompt and no batch "always": each line that needs approval asks on its own.

## Output

- **Cleaned:** it goes through `formatRunResult` (or `formatBatchResult`), then the chat's sanitiser and credential redaction, also before a long output is stored.
- **Long output:** over 4096 characters or 80 lines it is kept in the engine's output store (20 entries, 4 MiB, memory only, cleared when the engine closes). The result shows its head, its tail and the id; `read_output` pages the rest. Core captures up to 192 KiB and 4000 lines for this caller (`yena`).
- **An unknown or evicted id** is an explicit error: run the command again.
- **Errors:** any line that is not ok makes the call a tool error. A failed line stops the rest with `stopOnError`; skipped lines say so.

## Timeouts

| Limit | Value |
|---|---|
| A whole `run_command` call | 10 minutes, without the time the user takes to answer; each line gets the time left (`timeoutMs`, at most 600000) |
| The MCP server's own tool timeout | 610000 ms, so the bridge times out first |

- While a command runs the chat's 5-minute silence timer is paused (it shares a hold counter with permission prompts). Esc interrupts.
- The command keeps the bridge busy until it settles; a timed-out command keeps running if it ignores `ctx.signal`.

## Also

- The server stays when `MCP servers` is Off: that setting only controls servers from the Claude Code config. A user's MCP server also named `yena` is shadowed by this one.
- In a background chat with no yena attached the tools return `yena is closed`, see [background.md](background.md).
- Logs carry only the tool, counts, status and duration.

## Known limits

- A confirmed command runs with the console's rights. The question shows the line as the model typed it, and a command can still do more than its name suggests.
- The list of commands and their output go to the Anthropic API.
- The full 600 s round trip has not been run.
