# Logging

Every record of this module. Back to the [README](../README.md).

- **Where:** the host logger (`host.log`, scope `claude`) writes JSON lines to `<YENA_DATA>/host/logs/yena.log` (`<YENA_HOME or cwd>/logs/yena.log` without `YENA_DATA`). Format, levels, rotation and redaction are in the host `CLAUDE.md`. Without `host.log` a noop logger is used (`src/log.ts`).
- **Never logged:** the prompt (only its length), assistant text, tool arguments and results, file contents, the environment, names and emails of accounts, a credential or any part of it.
- **Scrubbed:** `reason` and `err` values go through the credential redactor and are clipped to 300 characters.
- **Exact values:** `registerLogValues` (`src/credentials.ts`) adds a redactor for every stored API key and for `ANTHROPIC_API_KEY` whenever the credentials are loaded, before `credential resolved` and every later record (once per value, keyed by a SHA-256 digest).

- **Dropped errors:** a real failure that does not stop the work is a `warn` or `debug` record with `err`; an expected one has a `quiet: <reason>` comment in the code. The records of the shared parts are in the [connector's docs](../../connector/docs/logs.md).

## Accounts

| Record | Level | Fields |
|---|---|---|
| `auth status` | info | kind, source, accounts |
| `auth order`, `auth use` | info | count |
| `auth auto` | info | cleared |
| `auth remove` | info | |
| `claude login started` | info | method, sso, email (boolean) |
| `claude login finished` | info | exitOk, loggedIn, method, subscriptionType |
| `claude logout` | info | ok, stillLoggedIn |
| `credential stored` | info | type: key |
| `credential resolved` | info | kind, source (ask) |
| `no credential` | warn | (ask and chat) |
| `credential store unavailable` | warn | errClass |
| `credentials migrated` | info | moved, skipped, dropped |
| `credential migration failed` | warn | errClass, step |
| `auth state migrated` | info | |
| `auth state not migrated`, `retired credentials record unavailable` | warn | errClass |
| `account changing` | info | The warm process is dropped for the next account at a send |
| `account changed` | info | reason: changed or pinned |
| `account change failed`, `account check failed` | warn | errClass |
| `session account kept` | info | |
| `session subscription mismatch` | warn | |
| `session account not saved` | warn | errClass |

## Ask

| Record | Level | Fields |
|---|---|---|
| `ask started` | info | fresh, promptChars |
| `ask finished` | info | outcome, ms, model, numTurns, session8 |
| `ask failed` | warn | outcome (`timeout` or `error`), ms, errClass, reason |
| `ask timed out` | warn | timeoutMs |
| `sdk load failed` | error | missingModule, err |
| `result error` | warn | subtype, authFailed |
| `query threw` | warn | errClass, aborted |

## Chat

| Record | Level | Fields |
|---|---|---|
| `plugin loaded` | debug | |
| `chat starting` | info | fresh, kind, source, resuming, model (the chosen id or `default`) |
| `chat started with a message` | info | chars, byCaller, apiKeyOnly |
| `chat setting set` | info | key, value |
| `chat closed` | info | ms, session8, model |
| `chat dependencies failed to load` | error | missingModule, err |
| `cold resume` | info | idleMin, context |
| `session prepare skipped` | info | errClass: the sandbox was not narrowed before the first message |
| `usage report` | info | days, sessions, calls |
| `sdk session spawned` | info | resuming |
| `turn started` | info | chars, or origin: 'claude-code' for a turn Claude Code started |
| `message steered` | info | chars |
| `turn continues` | info | queued |
| `first output` | info | ms, warm |
| `turn aborting` | info | outcome |
| `turn ended` | info | below |
| `turn lock busy for a Claude Code turn` | warn | |
| `sdk stream threw` | warn | errClass |
| `sdk stream ended unexpectedly` | warn | authFailed |
| `authentication failed` | warn | |
| `interrupt grace expired; recycling` | warn | graceMs |
| `session recycled` | warn | |
| `state write failed` | warn | code |
| `process status write failed` (once per chat), `process status remove failed` | warn | err |
| `exit hook aborting requests` | warn | count |
| `sandbox leftovers removed` | debug | The count and kinds, never paths |
| `shell tmp unavailable` | warn | The error class |
| `shell view` | debug | shown, calls, ms, outputBytes, bound (`file` or `task`), fallback (`busy`, `focus`, `ambiguous`, `nofile`, `tmp`) |

**`turn ended`** has outcome, ms, and optionally reason, calls, inputTokens, cacheWrite, cacheRead, outputTokens, contextPeak, coldCache, agentCalls, agentCacheWrite, agentCacheRead, agentOutputTokens.

- `contextPeak` is the largest main call of the turn.
- The agents' numbers go to the `usage` module by type and model (`UsageMeter.takeAgents`). The last call of an agent in the background, which only writes its answer, is told by nobody and is missing there.
- `coldCache` means its first main call read nothing from the cache and had at least 20k tokens.
- The counts end in `Tokens` because the log omits keys named `input` and `output`.

A failure from limits is recorded as `failure: <kind>`, never the CLI text.

## Router

| Record | Level | Fields |
|---|---|---|
| `route` | info | outcome (`rated`, `kept`, `pinned`, `off`), tier?, rated?, newTask?, held?, reason?, ms?, inTokens?, outTokens? |
| `tier set` | info | tier |
| `agent routed` | info | tier, source |
| `classifier failed` | debug | errClass |
| `agent tier invalid` | debug | |
| `agent definition skipped` | debug | reason |
| `agent definitions` | debug | count, skipped |
| `agent definitions failed` | warn | errClass |

## Sessions and the runner

Metadata only.

| Record | Level | Fields |
|---|---|---|
| `session lock` | debug | action (`acquired`, `released`), kind, where |
| `session lock` | info | action (`stale-removed`), kind, where |
| `session stop` | info | where, via (`socket` or `signal`), ok |
| `runner spawned` | info | ms |
| `runner attached`, `runner detached` | info | keep |
| `runner exit` | info | reason, turns, ms |
| `chat remote` | info | action (`spawned`, `attached`, `detached`), running |
| `chat remote` | warn | action (`lost`, `fallback`) |
| `queue flushed` | info | count |
| `runner spawn failed`, `runner protocol error`, `runner frame failed`, `runner request failed`, `runner server error`, `runner open failed` | warn | |
| `control request failed`, `control server error`, `control stop failed` | warn | |
| `chat remote write failed`, `chat remote state update failed`, `queue flush failed`, `engine warning`, `initial mode rejected` | warn | |
