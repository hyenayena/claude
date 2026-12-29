# Bash sandbox

Runs the chat's Bash in Claude Code's sandbox (bubblewrap and socat). On by default: inside it a command may do anything, and what it must not reach is not there. Code: `src/chat/sandbox.ts`. Back to the [README](../README.md).

Setting: `Bash sandbox` in the `Claude` tab (`chatSandbox: 'off'` in `state.json` turns it off). It applies to new chats. The [sandbox mode](permissions.md#sandbox-mode) turns the sandbox on for as long as a chat is in it, whatever the setting.

| | Off | On (default) |
|---|---|---|
| Where Bash runs | Directly in the container | In bubblewrap |
| Prompts and the policy hook | Yes | Yes |
| Writes | Anywhere the container can | See [Writes](#writes) |
| Network | Any host | Any host; the [sandbox mode](permissions.md#sandbox-mode) asks about a new one |
| yena's service, other chats' folders, the ssh-agent | Reachable: a command can act as you | Hidden |
| Credential variables | Inherited | Removed |

`allowUnsandboxedCommands` and `autoAllowBashIfSandboxed` are off, so sandboxed Bash still goes through the prompts and the [policy hook](permissions.md).

**No working sandbox means no Bash.** At start the chat checks that `bwrap` and `socat` are on `PATH` and that bubblewrap can create its namespaces (`sandboxStarts`, a short `bwrap … true`). If not, it warns and the hook refuses every Bash command (`noSandbox`). The file tools keep working.

## Writes

Claude Code lets sandboxed commands write to the working directory and every additional directory. yena closes, inside them:

- every entry of `/workplace`, `/stage` and `<hub>/projects` that is not an isolated folder. A parent of one is split, never denied whole, because a write deny wins over an allow;
- every entry of the config dir except `plans/`;
- the deny-write paths of the [rules files](permissions.md#rules-files).

`/tmp` is writable. The roots themselves stay writable, so Bash can create a new entry there, though never change an existing project that is not isolated: an accepted risk.

## Reads

Closed:

- the secrets the file tools are denied: claude credentials, accounts, `state.json`, login files, transcripts and history;
- everything else under the data root but the md hub and yena's logs, the run folders in `/tmp` (the service's socket is there), the host's ssh-agent socket, `~/.ssh`, `./.yena`, `./.yenapi` (`sharedDenied` of the rules module);
- `/proc`, because start-up environments hold credentials;
- the chat's own socket folder (`<shell tmp>/session`).

`allowRead` re-opens the host's `logs/` (metadata-only JSON lines). The rest of the host state is not there for a command. Nothing writes there.

## Credentials and network

- **Variables:** `credentials.envVars` denies `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` (`SANDBOX_DENIED_ENV`). Claude Code unsets them before every sandboxed command and keeps them for its own API calls.
- **Why not `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`:** Claude Code then forces the permission mode to `default` and needs a full PID namespace with its own `/proc`, which this unprivileged container cannot mount.
- **Hosts that pass:** `github.com`, `*.github.com`, `*.githubusercontent.com`, `registry.npmjs.org`. In the sandbox mode, where nobody looked at the command, any other host asks. In the default and accept-edits modes the command itself was approved, so its hosts pass. In auto mode Claude Code's classifier judges the host.
- **Git over ssh** signs through the account module's ssh-agents. The sandbox sets its own `GIT_SSH_COMMAND`, so the account picks the agent through the ssh config it writes, which the image includes.
- **Unix sockets:** the Linux sandbox can only allow all or none, so with the account module installed `allowAllUnixSockets` is on. **Any new yena socket must live in a folder the sandbox hides.**

## When isolation changes in an open chat

- Before every Bash call the hook rebuilds the sandbox from the project module and, when it changed, applies it to the running query (`applyFlagSettings`). A failed update denies the command.
- Claude Code narrows a running sandbox at once but never widens it past the one the process started with. So a query starts with no project denies, and the engine narrows it before the first message reaches the model (`prepare`, see [chat.md](chat.md#context-costs)) and again before every Bash call.

## The container

- **seccomp:** Docker's default profile forbids the namespaces, so `compose.yaml` loads `seccomp.json`: the default plus `clone`/`clone3` with namespace flags, `unshare`, `setns`, `mount`, `umount`, `umount2`, `pivot_root`.
- **`enableWeakerNestedSandbox`** is on, because the container is unprivileged: its `/proc` is bind-mounted, then read-denied. The hook's [text checks](permissions.md#text-checks-on-bash-commands) are off in the sandbox.

## Leftovers

Claude Code's sandbox leaves placeholders behind (Claude Code issue 102516). `src/chat/sandbox-leftovers.ts` removes exactly three signatures, and never follows symlinks:

1. an empty `.claude/.cc-writes` folder, and the `.claude` folder when it is empty after that;
2. an empty regular `.mcp.json`;
3. an empty, read-only `config.lock` in the `.git` folder of the enclosing repository. A real git lock is writable and stays.

It sweeps the working directory and the additional directories at chat start. It sweeps again, with the cwd of each finished call, after a Bash call ends and no other is in flight.

## Known limits

- User namespaces inside the container widen the kernel surface reachable from it, as on any host with unprivileged user namespaces.
- With unix sockets open, Bash can use every enabled account's agent (sign as that account, never read the key) and reach the sockets of Claude Code's own sandbox proxy, which is filtered like its network.
- Unsandboxed Bash, your own hooks and stdio MCP servers from the Claude Code config still inherit the credential variables.
- New top-level entries in the config dir or in a managed dir are denied from the next Bash call on, not before.
- Symlinks in the deny lists are resolved by Claude Code.
- Not verified in the real container: how a network prompt reaches the chat through the SDK.
