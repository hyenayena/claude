# Model router

Picks the model and effort of a chat and its agents by how hard the task is. Off by default. Back to the [README](../README.md).

## Settings

| Setting (tab `Claude`) | Default | |
|---|---|---|
| Model router | Off | Off: nothing below happens and `claude tier` is refused |
| Task classifier | On | Works only with the router on. Off: tiers change only with `claude tier` |
| Model tiers | below | A model and an effort per tier, one row each: `light  → [haiku] [medium]` |

| Tier | Default model | Default effort |
|---|---|---|
| `light` | haiku | medium |
| `standard` | sonnet | medium |
| `strong` | opus | medium |
| `max` | opus | high |

- Choosing a tier's default stores nothing, so the tier keeps following its default.
- The Chat model and Effort settings apply when the router is off or the chat is not routed.

## How a message is rated

The classifier (`src/chat/classifier.ts`) is a one-shot SDK call on the light tier's model: no tools or hooks, low effort, 1 turn, a timeout.

- **It decides** whether the message continues the current task (the rating is kept, or only raised) or starts a new one (a new rating).
- **It sees**, capped, the current rating, up to two earlier messages of the task and the tail of the last answer. The message is data, not instructions.
- **It costs** about 1–3 s per routed message.
- **On failure** the chat keeps its tier (`kept`, `failed`).
- **`max` is rare:** only very complex long-horizon planning gets it. Otherwise you or the model escalate.

## The main chat

- **Up at once, down only when it is cheap:** when the prompt cache is cold (no turn for over an hour), the session is not yet known, or the context is under about 20k tokens. Otherwise it stays on the stronger tier (`held`).
- **Applied live** (`setModel`, effort), without a respawn. A switch is recorded only once applied, so a failed, timed-out or interrupted one is retried at the next message.

### Pinning a tier

`claude tier light|standard|strong|max` pins the open chat until `claude tier auto` or a new chat; without an argument it shows the state.

- A pin set during rating wins. With the classifier off, pins and agent ranges still work.
- The command always asks when the model runs it, even in auto mode or with a saved "always" (`alwaysAsk` in `console-tools.ts`). The chat hint tells the model it may ask for `claude tier max` when a task is stuck.

### What you see

- `Routing…` like a running tool, only while the classifier runs. Then `Routing(<tier>) · <detail>`: `chat standard -> strong`, `new task`, `kept`, `held (chat strong)`, `pinned`, `failed, model unchanged`.
- The status bar shows the task rating, and `chat: X` when the chat's tier differs. A route cut short by an interrupt keeps the rating in the bar.

## Agents

Subagents always follow the rating. Tiers are written in the agent file's `model:` (a `tier:` key is skipped as unknown).

| `model:` | Meaning |
|---|---|
| `strong` | Always that tier; a single `MAX` in caps is the same |
| `standard/strong` | A range: the rating or pin is clamped into it |
| `standard/STRONG` | The same, with the default marked in CAPS |
| a concrete model, `inherit`, none | Unchanged |
| `opus/max` or any other invalid form | Treated as a concrete model (debug log `agent tier invalid`) |

- **A range** has strictly ascending tiers from first to last, at most 4 entries, at most one fully in CAPS. Mixed case (`Strong`) never marks a default.
- **The default** is used without a rating (router off, or classifier off and nothing pinned). Without CAPS it is the lower entry of 2, the second of 3 or 4.
- **With the router off** tier-syntax agents are still translated, because Claude Code reads `model:` itself and does not know tiers. Plain Claude Code without yena does not understand the syntax.

### How it is applied

1. **The `PreToolUse` hook** rewrites the Agent call's `model` and `effort` with `updatedInput` (`agent-route.ts`). It reads name and model leniently, so a file the strict reader skips is still routed. (Claude Code ignores `updatedInput` from `canUseTool` for this tool, so the bridge does not rewrite.)
2. **A programmatic `AgentDefinition`** at the default tier (`agent-defs.ts`), built at open and rebuilt on every send, only when the frontmatter maps faithfully.

Keys that map: name, description, tools, disallowedTools, model, effort, color, maxTurns, autoCompactWindow (20000–1000000: the agent compacts at that size), omitClaudeMd (true/false), skills, memory, background.

Any other key, multi-line YAML, an unparsable value or a file over 64 KiB means no definition, and the hook covers it. A project agent skipped by the strict reader still shadows a hub agent of the same name.

## Known limits

- That the programmatic definition wins over a same-named file is unverified live; the hook rewrites the model anyway.
- The classifier is a second Claude Code process on the same login.
- Per-message effort for the main chat is not done.
