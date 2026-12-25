# Accounts and credentials

Which account a chat runs on, how to add one, and what yena stores. Back to the [README](../README.md).

## In short

- **You choose, yena never switches on its own.** Each turn uses the pinned account when it is usable, else the first usable one in the order.
- **A limit ends the turn.** A usage limit or a billing error prints the reason and the reset time. Nothing is resent, no other account is tried, and no limit is recorded.
- **One subscription per chat.** A session never runs on two Claude subscriptions.
- **Unattended runs use an API key only.**
- **yena stores no claude.ai login and no subscription token.**

## Kinds of accounts

| Account | Where it comes from | Added with |
|---|---|---|
| `env-key` | `ANTHROPIC_API_KEY` | the environment; cannot be removed here |
| `env-token` | `CLAUDE_CODE_OAUTH_TOKEN` | the environment; cannot be removed here |
| `login` | Claude Code's own login in `config/` | `claude auth login` |
| any name | An API key in the account module (kind `anthropic-key`), encrypted there | `claude auth add` |

- **Default order:** the environment, the login, then stored keys in the order they were added.
- **Stored keys** need `account grant claude`, which only you can run. Without the grant or the account module only the environment and the login work; `auth status` says why.
- **Listed with a reason and never used:** accounts disabled in the account module, named like an environment account, or without a secret.
- **Names** in the account module have up to 32 lowercase letters, digits, `_`, `-`.

## Commands

**`claude auth status`** prints:

- the active credential, e.g. `Active credential: Claude Code login (subscription)` or `Active credential: account "work": API key (stored in the account module)`;
- a table of the accounts in order: `▸` marks the one new turns use, `*` the pinned one, with the kind of each;
- the `Pinned:` line, warnings about file modes and one-time notices.

Names and emails are shown on screen only, never logged.

**`claude auth add [--name <account>]`** asks for an API key (`sk-ant-…`) with hidden input.

- In the app the input is core's `SecretInput` in the console panel (`src/ui/secret-prompt.tsx`); from a terminal (`./yena claude auth add`) a read without echo (`stty -echo`).
- The key never goes through arguments (refused: it would stay in the scrollback and history), a file or the log.
- Without `--name` it then asks for a new name, prefilled with `key` (then `-2`…). On the terminal an empty line keeps the suggestion, and a bad or taken name asks again, up to 3 times.
- With `--name` the question is skipped, and the value of an existing stored account with that name is replaced.
- The same value twice is refused. Esc at either prompt saves nothing.
- A subscription token (`sk-ant-oat…`) is refused.

**`claude auth login [--console|--claudeai] [--sso] [--email <address>]`** hands the terminal to Claude Code's own browser login, with the module's config dir and without credentials from the environment.

- **When the login has ended** (Claude Code reports it signed out while its file is still there) a chat says so as it opens, not only when a message fails. It stays open: sign in and go on.
- There is one login, the account `login`; `--name` is refused. So is signing in while a chat is answering.

**`claude auth order <account>…`** puts these first, the others keep their order after them.

**`claude auth use <account>`** pins one account for new turns: the chat, `ask` and cold starts all use it while it is usable. **`claude auth auto`** clears the pin. `--only` is refused, since a pin already keeps the account.

**`claude auth remove <account>`** removes a stored API key. Removing the pinned account clears the pin. `auth remove login` is refused with a hint to `auth logout`.

**`claude auth logout`** takes no arguments. It runs Claude Code's own logout when that reports a login (30 s, output discarded), and warns if a login remains. Stored keys and environment variables stay.

`auth add` and `auth login` print a note when the new account is not the one used next. Unknown or unusable accounts are refused by `order` and `use`.

## Changing the account of an open chat

The chat changes account only when you change the pin or the order.

- **When:** at its next send. A warm process with no background tasks is dropped and a new one starts in the same session, never mid-turn. If the process is busy the move waits. A steering message, or a turn Claude Code starts itself, is not checked.
- **Notices:** `Now on account "X" (chosen with "claude auth use").` for a pinned account, `Now on account "X" instead of "Y".` otherwise.
- **Status bar:** `*name` while the chat runs on the pinned account, `current -> *name` from the pin until the move (`src/chat/pin-watch.ts`). A pin cleared by a runner shows at the next event.

### One subscription per session

A session, with its resumes, forks, rewinds and `ask` follow-ups, uses at most one Claude subscription for its whole life (`src/session-accounts.ts`).

- **Recorded** in `<dataDir>/session-accounts.json` at the first subscription it runs on: `{v: 1, sessions: {<id>: {account, email?, at}}}`, 0600, the latest 1000. A login is also recorded by its email, so a login to another plan counts as another subscription. Older sessions are recorded at their next use.
- **An API key is always allowed** (billed per use).
- **Another subscription is not followed.** The chat stays on its own and says once: `This chat stays on the Claude subscription "X": a chat uses only one subscription. Start a new chat ("claude new") to use "Y".`
- **Its subscription is gone** (signed out, another login, variable unset) and no API key is chosen: the chat does not start, `This chat runs on the Claude subscription "X", which is not available now…`.

### Unattended runs

The scheduler, another module or an unknown origin:

- runs only on an API key account, on every open and on `chat ask`; without one it does not start and says why;
- never joins a background runner that may run on a login; a busy one is refused;
- cannot send into a chat that was not opened key-only (`admitSend`; `openKeyOnly` is set only by a key-only open and reset when it ends).

A subchat's report and a monitor's event are not unattended runs: they answer work the user started from the same chat. `admitSend` lets them into a chat on a login, within the bounds in chat's `docs/subchats.md`.

## How credentials reach Claude Code

| Account | What the child process gets |
|---|---|
| `env-key` | `ANTHROPIC_API_KEY` |
| `env-token` | `CLAUDE_CODE_OAUTH_TOKEN`, passed as it is; yena checks only that it is set |
| stored key | The key as `ANTHROPIC_API_KEY` |
| `login` | Both variables removed, so Claude Code uses its own login |

- **Stored keys** come through `host.credentials`. `src/vault.ts` is the adapter: it keeps them in memory only, hidden from `JSON.stringify` and `inspect`.
- **The login** is present when `config/.credentials.json` is a non-empty regular file (`loginPresent`; mode 0600, denied to the model). yena never opens it. Email and method come from Claude Code's `auth status --json` (`probeLogin`, cached for 60 s, refreshed after `auth login`, `auth logout` and `claude code`). It is shown as `subscription login` (claude.ai) or `API key (login)` (Console).
- **The background runner** gets the stored keys from the yena attached to it, over its private socket (a `credentials` frame, on attach and on every change). It sees the login in the shared config dir. Account changes are made in yena.
- **No credential:** `ask` fails with `No credentials found. Run "claude auth login" …`. When the store is not usable the error names the way out: `account grant claude`, `mod install account`, `account vault status`.
- **`ANTHROPIC_BASE_URL`:** if it is set in your environment, the credential is sent there. This is accepted, it is your own environment.

## Files

- **`auth.json`** (0600) holds only `{v: 1, order, pin?, migrated?}`. The pin is `{name}`, validated on read and dropped on save when its account is gone or unusable.
- **File modes:** `auth status` warns when `auth.json` or `config/.credentials.json` is readable by others (`chmod 600`). Every chat and `ask` start sets the data dir and `config/` to 0700 (`restrictDataDirs`; real dirs only, a failed chmod is ignored), because Claude Code creates transcripts, file history and shell snapshots world-readable.
- **How long transcripts are kept** is Claude Code's `cleanupPeriodDays` in `config/settings.json`, which you set.

## Migration from old versions

One time and idempotent; any error leaves the files untouched and it is retried.

- **Account module:** when it loads it removes its stored subscription tokens and claude.ai logins with their secrets, drops them from the grants and writes the counts to `retired.json` (`src/retire.ts` there).
- **Old files of claude** (`<dataDir>/accounts.json`, `accounts/<name>/login.json`, `credentials.json`) are read once. Their API keys are created in the account module, read back and compared, and then the files are deleted. Their tokens and logins are dropped, never moved.
- **`auth.json` of 0.20.0** is rewritten: `installed` becomes `login`, `limits` and `pin.only` are dropped.
- **The config dir** is never touched.
- **What was removed is shown once**, by `claude auth status`, `ask`, the chat start, `auth add` or `auth login` (`retiredNoticeAt` in `state.json`).
- **`<dataDir>/.token`** is no longer read and not migrated. If it was your only credential, add an account as above, then delete the file yourself. The model cannot read it.

Removed commands: `auth key --from-file` and `auth login --token` (use `auth add`), `auth accounts` and `auth list` (use `auth status`), `auth login --name`, `auth use --only`.

## Anthropic's rules

From code.claude.com/docs/en/legal-and-compliance, checked 2026-11-03, and Consumer Terms §2 and §3:

- OAuth sign-in is for purchasers of Claude plans and for ordinary use of Claude Code and other native Anthropic applications. The advertised Pro, Max and Ultra limits assume ordinary, individual usage of Claude Code and the Agent SDK.
- Developers may not collect, store or intermediate Claude.ai credentials or session tokens: sign-in must complete through Anthropic's own flow. An end user may sign in to the unmodified Claude Code binary with their own subscription.
- Accounts are your own. Do not share credentials, and do not bypass usage systems or protective measures.

yena therefore:

- runs the unmodified Claude Code through the Agent SDK;
- uses only the login Claude Code keeps itself, or your own `CLAUDE_CODE_OAUTH_TOKEN`;
- stores no claude.ai login and no session, refresh or subscription token;
- never switches accounts at a usage limit, and never lets one session run on two subscriptions.

**Use it only for yourself, with your own subscription.** Do not share or run this setup for others, and do not offer it to anyone else. For anything else use an API key; API keys are recommended for everyone.

A one-time notice about this is printed by `auth status`, `ask`, `chat` and `auth login` when a subscription is in use (`subscriptionNotice` in `state.json`; it shows again when its wording changes).

## Known limits

- Claude Code's login leaves a long-lived refresh token on disk (`config/.credentials.json`). A Console login stores its API key in plain text in `config/.claude.json` and `config/backups/`. yena does not read these files.
- The login probe relies on the undocumented shape of `auth status --json` and may write into the config dir. A revoked login still reads as signed in until Claude Code notices.
- The config dir is shared with `./yena claude code`, so a login made or refreshed in either place is the one both use.
- Several yena processes changing the order or the pin at the same moment can lose one of the updates: each write is atomic, the read-modify-write is not.
- The credential channel is an in-process guard and audit point, not a hard boundary. Keys are encrypted in the account module, but this module holds them in memory, and the runner receives them over its 0600 socket.
