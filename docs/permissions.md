# Permissions

What the model may read, write and run in the chat and in `ask`. Back to the [README](../README.md).

## The layers

1. **Rules and path policy** hold in every mode: some paths are closed, whatever anyone approves.
2. **The permission mode** decides what asks and what runs.
3. **Saved "always" answers** skip a question you have answered before. They never skip layer 1.
4. **The [Bash sandbox](sandbox.md)**, on by default, enforces the closed paths for shell commands.

## Permission modes

`Permission mode` in the chat's `Chat` tab (`permissionMode` in `<YENA_DATA>/chat/prefs.json`) is the mode new chats start in, and switches the open chat at once. Shift+Tab cycles default → accept-edits → sandbox → plan → auto for the open chat only; switching to accept-edits, sandbox or auto asks for confirmation with Enter.

| Mode | What happens |
|---|---|
| `default` | Every Edit, Write and Bash call asks (the md hub and the chat's scratch folder do not) |
| `accept-edits` | Edit and Write inside the project are accepted without asking; the bridge decides, the SDK stays in `default` |
| `sandbox` | As accept-edits, and Bash commands in the [sandbox](sandbox.md) run without asking too, see [Sandbox mode](#sandbox-mode). Only Shift+Tab turns it on |
| `plan` | The model researches and proposes a plan without changing anything |
| `auto` | Claude Code's classifier approves or denies each call; what it cannot decide goes to you, see [Auto mode](#auto-mode) |

**Plan mode** (SDK `permissionMode: 'plan'`). When the model calls `ExitPlanMode` you are asked to start: Yes goes to default mode, "Yes, and accept edits" to accept-edits, No with a reason keeps it planning. The plan is written to `config/plans/`, the one part of the config dir the model may write.

### Sandbox mode

For work without a question at every new command. What still asks:

- `git push`, publishing a package or an image, `gh` and `glab` (`src/chat/outward.ts`);
- a new network address: the prompt names the host, "always" keeps it. In the other modes the approved command may reach any host;
- a command that names `CLAUDE.md` or `.claude`, and any path a rules file asks about;
- what Claude Code itself marks as needing you.

Denials hold as in every mode. `git push` is recognised by the command's text, so a script that pushes by itself is not caught. The mode turns the Bash sandbox on by itself, also with the `Bash sandbox` setting off: the next message starts Claude Code again with it (the conversation goes on), and leaving the mode turns it off the same way. While a command or agent runs in the background the switch waits, and Bash asks. Where the sandbox cannot start, the chat says so and goes to the default mode.

### Auto mode

- **Switching:** a running query with `Query.setPermissionMode`, a new one gets it in its options. If the SDK rejects it (account, model or version without auto mode) the chat falls back to `default` and prints `This mode is unavailable: <reason>`.
- **What the classifier knows:** the `autoMode` block (`src/chat/auto-mode.ts`) gives it yena's environment and allow rules at every spawn. The rules still apply under it.
- **What skips the classifier:** a Bash command that can only read, and only files `Read` may read without asking (`onlyReads` of the rules module, from 0.2.3; the policy hook answers `allow`). Every other check of the hook comes first. Anything not fully understood goes to the classifier.
- **What it does not limit:** Bash commands inside the container that the classifier approves.

#### Deferred decisions

`src/chat/deferred.ts`. In auto mode, what would ask the user is not asked at once: a call that needs approval (ask rules included), `AskUserQuestion`, a console command's confirmation.

1. The model gets a refusal `Deferred as #N` and goes on with what does not depend on it. Up to 16 requests pile up for the chat.
2. `mcp__yena__resolve_deferred` puts the batch to the user, one after another, waits for them without end, and reports each.
3. An approved call goes through once when the model makes it again (`always` is remembered as usual). A denied one is not retried. A question comes back answered. What the user leaves stays deferred.

Deny rules still refuse. The other modes ask as before.

## Tools

| Tool | Asks? |
|---|---|
| Read, Glob, Grep | No, inside the allowed folders |
| Edit, Write, Bash | By mode, see above |
| `Skill`, `TodoWrite`, `TaskCreate`, `TaskUpdate`, `WebSearch`, `ToolSearch` | No. The task tools touch only the CLI's own task store |
| `Agent` | No; each call the agent makes follows the same rules |
| `WebFetch` | For every host in default mode, until "Yes, always for <host>". The prompt shows the URL and warns that it leaves the container. In auto mode the classifier decides |
| MCP tools | Always, unless allowed by "always"; in auto mode the classifier decides first. The prompt shows the tool and its JSON arguments |
| Console tools | See [console-tools.md](console-tools.md#what-may-run) |

**When a yena check refuses a call** the model finishes the task another way, and hands you only what needs you: a rules change, a restart, a login.

## Paths

A `PreToolUse` hook (`src/chat/policy-hook.ts`, passed as the SDK `hooks` option, which `disableAllHooks` does not cover) checks every call in every mode, even when the classifier approved it. The settings' deny rules apply too. Symlinks are resolved first.

| Place | Read | Edit and Write |
|---|---|---|
| The project (the yena root) | yes | By mode |
| On a read-only image | yes | No (`deny-image`); use `/workplace/yenapi` and `project isolate yenapi` |
| The md hub, `YENA.md` and `SOUL.md` included | yes | Yes, never asks, in any mode |
| `CLAUDE.md` in the hub, an alias of `YENA.md` | Opens `YENA.md` | Refused, names `YENA.md` ([Instructions](../README.md#instructions)) |
| The chat's own scratch folder | yes | Yes, never asks |
| `/workplace`, `/stage`, the hub's `projects/` | yes | Only inside an isolated project, see [Projects](#projects) |
| `<YENA_DATA>/claude` | `config/` and `md/`, without logins and transcripts | No (`deny-locked`), except `config/plans/` |
| `CLAUDE.md`, `CLAUDE.local.md`, `.claude/` in a project | yes | No |
| `.yena` at the root of a project or stage | no | No |
| Secret files, see below | no | No |
| `.yenarules` files | yes | No |
| Anywhere else | no | No |

- **Also readable:** `bundled-skills/` and the session's `tasks/` in the CLI's tmp dir (`/tmp/yena-claude-<uid>/claude-<uid>`), and the host's `logs/`.
- **Also refused:** background Bash.
- **The host's state dir** (`YENA_HOST_STATE`, set by the host's `cli.ts`) is outside every root, and shell commands naming it are refused (`hostStateDenied`; a heuristic).
- **Read-only image:** `withProjects` marks `imageReadOnly` when `access(W_OK)` on the yena root gives `EROFS` (`isReadOnlyDir`). The chat's cwd stays the yena root, so transcripts and `resume` keep their folder.
- **`md` and `config/<folder>` links:** writes through them are refused by the hook, and only by it. A deny rule in the settings would close the hub itself, because Claude Code resolves symlinks in rule paths. Outside the container (data under `./.yena`) the `Edit(./.yena/**)` rule also closes the hub.

### Definitions that skip prompts

In the hub's `agents/`, `skills/`, `commands/`, `output-styles/` and in any `.claude/` folder, the hook refuses an Edit or Write that adds or changes the frontmatter keys `allowed-tools`, `hooks`, `permissionMode` or `mcpServers` (near spellings included), because they let later calls skip the prompts (`src/chat/definition-guard.ts`). Removing them is fine. You make such changes by hand. Bash writes are not checked.

### Secret files

`isSecretName` in `src/policy.ts`:

- `.env`, `.envrc`, `.env.<x>`, `.env-<x>`, `.env_<x>`;
- `*.pem`, `*.key`, `*.p12`, `*.pfx`, `.netrc`, `.npmrc`, `.pgpass`;
- SSH private keys `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519*`.

**Not secret:** env templates (`.env.example`, `.env.sample`, `.env.template`, `.env.dist`, also `.env.<x>.example`; `ENV_TEMPLATE`), `*.d.ts` such as `.env.d.ts`, and public keys `id_*.pub`.

The chat's settings rules name only `**/.env` and `**/id_rsa`, because they cannot express exceptions; the hook and the bridge refuse the rest. `chat ask` keeps the broad `**/.env*` and `**/id_rsa*`, templates included.

### Glob and Grep patterns

A pattern that is absolute or contains `..` is checked by the folder before its first wildcard (`globBase`): `/app/src/**/*.ts` is allowed, `/etc/*`, `/**`, `*/../..` and `~/…` are refused.

## Projects

With the `project` module, the chat and `ask` read the projects in `/workplace` and the stages in `/stage`.

**Writing** is refused ("that project is read-only in this work session") unless the target lands inside an isolated project's folder, its docs folder `<hub>/projects/<name>` or one of its stages.

- Inside an isolated project the usual rules apply: secret files and `.claude` are refused, a change of its `CLAUDE.md` or `CLAUDE.local.md` is shown and asked about each time in every mode, a rules entry asks or refuses, the rest is accepted in `accept-edits`. Docs folders are free like the rest of the hub.
- **A chat that works for another** (`src/policy.ts`, `scopedTools`) has only the tools and the agents it was given. Agents of others are hidden (`Agent(<name>)` is disallowed) and refused by the hook (`createAgentGuard`), and an agent gets no tool the chat itself lacks. When its questions go to whoever gave the work, it has no `AskUserQuestion`.
- `project isolate` and `project finish` take effect in the open chat at once: the module's `accessReader` is asked on every check. claude never reads the project module's files itself.

| State of the project module | What follows |
|---|---|
| Not installed, or no state yet | No project roots |
| Unreadable or invalid state | The workplace is not readable and every docs folder is read-only |
| Installed but not loadable | Every write into the md hub is refused |

- **Its data dir:** the chat settings deny `Edit` in `<YENA_DATA>/project/`, and the hook refuses a Bash command naming it.
- `/workplace` and `/stage` are added as working directories when they exist at spawn.
- Code: the connector's `deps/project.ts` loads the module's public entry at runtime, for every model; `withProjects` in `src/config.ts` applies it.

## Account secrets

With the `account` module (`src/deps/account.ts`), the paths its `deniedPathsFor` gives are closed to every file tool in `ask` and the chat: everything in its data dir except `ssh_config`. That is secrets, keys, the vault folder with its key, the grants, accounts and kinds files.

- The hook refuses a Bash command naming the account data dir, or the `account/secrets` and `account/keys` tails (a heuristic, bypassable by globbing).
- An installed account module that fails to load stops the chat and `ask` with an error, instead of running unguarded.
- **ssh-agent:** the sandbox hides the socket; without the sandbox the hook refuses a Bash command that names the agent socket yena was started with (or its folder), `SSH_AUTH_SOCK` or `ssh-add`, because a forwarded agent signs with the host user's own keys. yena's `compose.yaml` no longer forwards one; the check stays in case it comes back. Git in yena repositories uses the account keys.

## Rules files

`.yenarules` files in any folder of a repository, and the project rules file kept by the project module (`project rules <name>`), list paths with gitignore patterns. The engine lives in the `rules` module (`src/deps/rules.ts` is the adapter).

| Section | Effect |
|---|---|
| `[deny read]` | Refuses Read, Glob and Grep, and Bash when the command names the path (`src/chat/bash-paths.ts`); the sandbox closes the path too |
| `[deny write]` | Refuses Edit and Write |
| `[ask read]`, `[ask write]` | Prompt every time, with no "always" and no auto-accept in any mode |

- **The model cannot unblock itself:** every `.yenarules` file is deny write. You edit them by hand; the model is told to name the exact change instead.
- **A file that does not parse** closes its folder, and the chat warns at spawn.
- **Folders:** the rules close the paths a command names. A command that only works in a folder holding closed files (`npm ci`, a build, `cp -r`, `tar`, `grep -r` over the root) is not refused for them.
- **In the Bash sandbox** the checks refuse only what they are sure of. Reading a folder with closed files, an unknown program's arguments as writes, guessed paths (`$VAR`, relative after `cd $VAR`) and names that only appear in a heredoc or text do not refuse the command; the sandbox closes those paths itself.
- **Shared denied paths** (`sharedDenied`: other modules' secrets, grok's login, the other chats' run folders, `.yena`, `~/.ssh`) join the denied paths, the `Read` deny rules and the sandbox's read denies.

**The rules module is optional, but nothing runs unguarded without it.**

- Not installed: every chat, `ask` and module chat runs with no tools at all, and the chat warns. `withoutTools` in `src/config.ts` removes tools, MCP servers, the console server, hooks, agents, plugins, skills, the sandbox and extra folders; `canUseTool` refuses, and the system prompt says so.
- Installed but too old to answer: claude does not load.

`tests/rules-conformance.test.ts` checks the file checks against the rules module's conformance kit. The format, sources, Bash classification and remaining risks are in the md hub, `architecture/claude/rules-files.md`.

## Text checks on Bash commands

Only with the [sandbox](sandbox.md) off. In it these places are hidden from every command, so its text is not judged. Without it the hook's checks for auth files, account secrets, the host state, project data, process environments and ssh-agent match the command text. They therefore also refuse a command that only mentions a name: a heredoc writing a test, a grep or sed pattern.

Their messages end with `BASH_TEXT_NOTE`: write such files with Edit or Write and search with Grep, which check the real path.

## "Always" answers

"Always" is saved in `state.json` (`allowedCommands`, at most 200) and applies to later chats. The `Claude` settings tab lists the rules after the model settings; Remove drops one, also from the open chat.

| Kind | Saved as |
|---|---|
| Bash command | Its kind, below, or the exact line |
| MCP tool | `mcp:<tool>` |
| Console command | `cmd:<command> <subcommand path>` |
| Web host | `web:<host>` |

**Kinds of Bash commands** (`src/chat/bash-pattern.ts`): `npm test *`, `npm run build *`, `git commit *`, `cargo check *`, `pytest *`.

- The line is split into its simple commands. It runs without asking only when each one has an allowed kind, is a filter such as `tail`, or is a `cd` into a project.
- No kind, so remembered as the exact line or not at all: anything the splitter is not sure of (variables, `$(…)`, redirections to files, `&`), an option that runs another program or writes elsewhere, `git push`, package installs.
- A saved kind never skips a flagged command, a rules file or a safety check.

## `chat ask`

A one-shot question in a read-only mode.

- **Tools:** `Read`, `Glob`, `Grep`. Disallowed: Bash, Edit, Write, web tools, agents, skills, the task tools (`TaskCreate`, `TaskUpdate`, `TaskGet`, `TaskList`, `TodoWrite`) and MCP tools; MCP servers are not loaded.
- **Hooks:** `disableAllHooks`.
- **Limits:** at most 20 turns and 5 minutes.
- **`bypassPermissions`** is never used.
- **Paths:** `canUseTool` resolves every path with realpath; it must be inside the project (`/app`), the md dir or the project roots above. Symlinks leaving them are refused.
- **Deny rules:** the credential and state files under `<dataDir>` (including `auth.json`), edits (not reads) of `config/`, `.yena`, `/proc`, `~/.ssh`, `.env*`, `*.pem`, `id_rsa*`, and edits of `CLAUDE.md`, `CLAUDE.local.md` and `.claude/` in the project. `md/` and `config/` stay readable. Instructions come only from the hub's `YENA.md`, in the system prompt.

## Logins and transcripts

Closed to Read, Grep and Glob in both `ask` and the chat:

- Claude Code's login files: `config/.credentials.json`, `config/.claude.json`, `config/backups/**`. In the chat the hook also denies Bash commands that reference them.
- Earlier transcripts (`config/projects/**/*.jsonl`) and the prompt history (`config/history.jsonl`), so text once pasted or fetched does not come back into the context. `memory/` and `tool-results/` stay readable.

## Known limits

- **Bash without the sandbox** can still read transcripts (in `default` mode it asks), and the check for login files is a regex on the command text: globbing or obfuscation (`cat .cred*`, quoting tricks, backticks) bypasses it.
- **Everything else is readable:** any non-denied file in `/app`, the md dir and the config dir (agents, commands and settings included). Its content goes to the Anthropic API and into transcripts under `<dataDir>/config/projects`.
- **Hiding secret files from Grep and Glob** rests partly on ripgrep and Claude Code behaviour plus best-effort deny rules.
