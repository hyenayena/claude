# Development

Back to the [README](../README.md).

## Checks

```sh
npm install && npm run typecheck && npm test
```

- **`npm test`** runs the `.ts` and `.tsx` tests under `tests/`; `typecheck` also checks them (`tests/tsconfig.json`). Tests fake the SDK.
- **Only inside the host tree:** `tsc` and `tsx` come from the host's `node_modules`, types from the host's `src/api.ts`. From the host root `npm run typecheck:modules` and `npm run test:modules` run every module.
- **Dependencies:** the SDK and its peers are in the module's own `node_modules`. `ink` and `react` come from the host (`/app/node_modules`) and must not be added here.
- **Every `.tsx` file starts with `import React from 'react'`.** yena runs tsx from `/app`, where the module's JSX settings do not apply, and `npm test` would not notice. `tests/ui/runtime.test.ts` renders the components from the host root to catch it (it reports a missing frame text, not the `ReferenceError`).

## Rules for imports

- Core's kit only through `src/deps/core.ts` and `src/deps/core-ui.ts`; other modules only through `src/deps/`. They are named imports, so an older core makes the module fail to load.
- `ping` and `ask` never load React, Ink or the kit UI. `src/chat/limits.ts` imports only the pure chat contract, to keep `ask` that way.

## Code

| Area | Files |
|---|---|
| Commands and settings | `src/index.ts`, `src/commands.ts` with `src/commands/`, `src/chat-prefs.ts`, `src/usage-report.ts` |
| Provider and sessions | `src/provider.ts`, `src/session-hub.ts`, `src/chat/open.ts`, `src/sessions/` |
| Engine | `src/chat/engine.ts`, `src/chat/chat-session.ts` with `src/chat/session/`, `src/config.ts` |
| Accounts | `src/accounts.ts`, `src/session-accounts.ts`, `src/vault.ts`, `src/credentials.ts`, `src/claude-login.ts`, `src/migrate.ts` |
| Permissions | `src/policy.ts`, `src/chat/policy-hook.ts`, `src/chat/permission-bridge.ts`, `src/chat/bash-*.ts`, `src/chat/sandbox.ts`, `src/chat/auto-mode.ts`, `src/chat/deferred.ts` |
| Router | `src/chat/classifier.ts`, `src/chat/router.ts`, `src/chat/tiers.ts`, `src/chat/agent-route.ts`, `src/chat/agent-defs.ts` |
| Runner | `src/runner/`, `src/chat/remote-session.ts` |

## Claude Code wrapper

- **`bin/claude`** is what `./yena claude code` runs. Its `GUARD` and `HINT` strings are kept in sync with `src/config.ts` by a test.
- **`bin/install`** installs the Claude Code named in `runtime/package-lock.json` into `.runtime/` with `npm ci`, which checks every package against its SHA-512 there; the new version replaces the old one only after it has run. It also runs `npm install --prefix <module>` when `npm ls --omit=dev --depth=0` finds a dependency missing or at another version (the Agent SDK is pinned to 0.3.302). A failed install of these prints `Failed to install module dependencies`.
- **A newer Claude Code:** `npm install --prefix runtime --package-lock-only --save-exact @anthropic-ai/claude-code@<version>`, then the tests and a commit. Nothing updates it by itself.

## Host-side steps

- `./yena rebuild` (or recreate the container), so the image has `ripgrep` and the container gets `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` from the host environment. They also reach `./yena claude code`, where they are the only credential besides a Claude Code login.
- Commit module changes in this repo, and `Dockerfile` / `compose.yaml` in the host repo.

## Manual checks

Automated tests use fake terminal streams, so real terminal behaviour needs this. Use a throwaway session and a cheap model, with the credential only in the environment and never printed:

```sh
./yena sh
ANTHROPIC_MODEL=claude-haiku-5-5 npm run dev
```

Then in yena `chat ask hello` and `chat new`, and in the chat:

1. Send `hello`; ask it to read a file.
2. Press Esc mid-answer and send another message; paste several lines.
3. Try `/foo` (refused), `/help`, `/new`, `/exit`.
4. Run `chat continue` again: it resumes.
5. Resize the terminal during streaming.
6. Press Ctrl+C when idle, then Ctrl+C at the main prompt: yena exits.
7. The cursor is visible, typing echoes, and `ps` shows no leftover `claude` process.
