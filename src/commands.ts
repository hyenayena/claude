import {accessSync, constants} from 'node:fs';
import {join} from 'node:path';
import type {ArgumentDoc, Command, CommandContext, Logger, OptionDoc, Setting, SettingsTab, Subcommand} from '../../../src/api.js';
import {chatSettings} from './chat-prefs.js';
import type {ClaudeVault} from './vault.js';
import {type ChatProvider, isTier, makeScrub, type RouteInfo} from './deps/chat.js';
import {createSessionHub} from './session-hub.js';
import {createClaudeProvider} from './provider.js';
import {cliEnv, resolvePaths, runtimeInfo} from './config.js';
import {type LoginProbe, type LoginRequest, parseLoginArgs, probeLogin, runLogout} from './claude-login.js';
import {allSecrets, type CredentialOpts, makeRedactor, noteLoginStatus, refreshLoginInfo, vaultOf} from './credentials.js';
import {readHidden, readLine, runInteractive, runInteractiveStatus, waitForEnter} from './terminal.js';
import {loadRetiredCredentials} from './deps/account.js';
import {noopLog} from './deps/host.js';
import type {ChatRunDeps} from './chat/open.js';
import {isModelId} from './deps/connector.js';
import {createStore} from './store.js';
import type {ChatQueryFn, Credential, QueryFn} from './types.js';
import {AUTH_USAGE, ruleKind, TIER_USAGE, unknownSubcommand} from './commands/text.js';
import {accountCommands} from './commands/accounts.js';
import {signIn} from './commands/sign-in.js';
import {usageCommands} from './commands/usage.js';

export type ClaudeDeps = {
	dataDir: string;
	env: NodeJS.ProcessEnv;
	loadQuery: () => Promise<QueryFn>;
	loadChatQuery?: () => Promise<ChatQueryFn>;
	loadConsoleSdk?: ChatRunDeps['loadConsoleSdk'];
	shellTmp?: ChatRunDeps['shellTmp'];
	spawnRunner?: ChatRunDeps['spawnRunner'];
	chatTiming?: Pick<ChatRunDeps, 'remote'>;
	moduleDir?: string;
	runCode?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => number | undefined;
	sessionDir?: () => string;
	log?: Logger;
	vault?: ClaudeVault;
	loadRetired?: typeof loadRetiredCredentials;
	redactExtra?: (text: string) => string;
	timeoutMs?: number;
	registerAbort?: (c: AbortController) => () => void;
	login?: {
		probe?: LoginProbe;
		run?: (bin: string, args: string[], env: NodeJS.ProcessEnv) => boolean;
		logout?: (bin: string, env: Record<string, string | undefined>) => Promise<boolean>;
		wait?: (message: string) => void;
		readSecret?: (prompt: string) => string;
		promptSecret?: (ctx: CommandContext, label: string) => Promise<string>;
		readName?: (prompt: string) => string;
		promptName?: (ctx: CommandContext, label: string, initial: string, validate: (value: string) => string | undefined) => Promise<string | undefined>;
	};
};

export {MODEL_OPTIONS} from './chat-prefs.js';

export const createClaudeCommand = (deps: ClaudeDeps): Command => createClaudeCommands(deps).find(c => c.name === 'claude')!;

export const createClaudeCommands = (deps: ClaudeDeps): Command[] => createClaude(deps).commands;

export const createClaude = (deps: ClaudeDeps): {commands: Command[]; provider: ChatProvider} => {
	const {dataDir, env} = deps;
	const log = deps.log ?? noopLog;
	const store = createStore(dataDir, log);
	const redactor = (cred?: Credential) => makeRedactor(cred, allSecrets(credOpts), deps.redactExtra);
	const loginPaths = () => resolvePaths(dataDir, deps.moduleDir);
	const cliBin = (): string | undefined => {
		const paths = loginPaths();
		return runtimeInfo(paths).cli ? paths.runtimeBin : undefined;
	};
	const probe: LoginProbe =
		deps.login?.probe ??
		(async () => {
			const bin = cliBin();
			return bin ? probeLogin({bin, env: cliEnv(env, loginPaths())}) : undefined;
		});
	const credOpts: CredentialOpts = {env, dataDir, log, probeLogin: probe, ...(deps.vault && {vault: deps.vault})};
	const vault = vaultOf(credOpts);
	const runCli = deps.login?.run ?? ((bin, args, e) => runInteractive(bin, args, e));
	const runCode = deps.runCode ?? runInteractiveStatus;
	const wait = deps.login?.wait ?? waitForEnter;
	const readSecret = deps.login?.readSecret ?? readHidden;
	const readName = deps.login?.readName ?? readLine;
	const logoutCli = deps.login?.logout ?? ((bin, e) => runLogout({bin, env: e}));
	const hub = createSessionHub(deps, store, credOpts, log);
	const provider = createClaudeProvider(hub, deps);

	let rules: string[] = [];
	const refreshRules = async (): Promise<void> => {
		try {
			rules = (await store.read()).allowedCommands ?? [];
		} catch {
			rules = [];
		}
	};
	void refreshRules();
	hub.onRulesChanged = () => void refreshRules();

	const ruleSettings = (): Setting[] =>
		rules.map((rule, i) => ({
			key: `rule:${i}`,
			label: rule.length > 80 ? `${rule.slice(0, 79)}…` : rule,
			description: ruleKind(rule),
			options: [
				{value: 'keep', label: 'Allowed'},
				{value: 'remove', label: 'Remove', description: 'ask again next time'},
			],
			get: () => (rules.includes(rule) ? 'keep' : 'remove'),
			set: async value => {
				if (value !== 'remove') return;
				const now = (await store.read()).allowedCommands ?? [];
				await store.update({allowedCommands: now.filter(c => c !== rule)});
				if (hub.open.size > 0) for (const e of hub.open.values()) e.forget(rule);
				else hub.forgetOpenRule?.(rule);
				log.info('permission rule removed');
				await refreshRules();
			},
		}));

	const {printActive, chatRunning, authStatus, authOrder, authUse, authAuto, authRemove} = accountCommands({dataDir, log, redactor, credOpts, vault, hub});

	const {noteIfShadowed, authAdd, authLogout} = signIn({deps, env, log, loginPaths, cliBin, probe, credOpts, readSecret, readName, logoutCli, hub, printActive});

	const code = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (!ctx.suspend && !ctx.terminal) throw new Error('"claude code" needs an interface that can hand over the terminal');
		const bin = join(loginPaths().moduleDir, 'bin', 'claude');
		try {
			accessSync(bin, constants.X_OK);
		} catch {
			throw new Error('Claude Code wrapper not found or not executable. Run modules/claude/bin/install.');
		}
		// The yena app: Claude Code runs in a terminal on the server that the app shows.
		const status = ctx.suspend ? await ctx.suspend(() => runCode(bin, args, env)) : (await ctx.terminal!({command: bin, args, env})).code;
		log.info('claude code finished', {args: args.length, status});
		await refreshLoginInfo(credOpts, true);
		if (status === 0) return;
		if (!ctx.headless && ctx.suspend) wait('\nClaude Code did not finish cleanly. Press Enter to return to yena. ');
		throw new Error(status === undefined ? 'Claude Code did not run to completion (it did not start or was stopped by a signal)' : `Claude Code exited with status ${status}`);
	};

	const authLogin = async (args: string[], ctx: CommandContext): Promise<void> => {
		const request = parseLoginArgs(args);
		if (!ctx.suspend && !ctx.terminal) throw new Error('"claude auth login" needs an interface that can hand over the terminal');
		const bin = cliBin();
		if (!bin) throw new Error('Claude Code is not installed for this module. Run modules/claude/bin/install.');
		return authLoginBrowser(bin, request, ctx);
	};

	const authLoginBrowser = async (bin: string, request: LoginRequest, ctx: CommandContext): Promise<void> => {
		const paths = loginPaths();
		const {meta} = request;
		if (chatRunning()) throw new Error('A chat is answering; wait for it (a sign-in replaces the login Claude Code is using)');
		log.info('claude login started', {method: meta.console ? 'console' : 'claude.ai', sso: meta.sso, email: meta.email});
		const loginArgs = ['auth', 'login', ...request.cliArgs];
		const ok = ctx.suspend
			? await ctx.suspend(() => {
					const done = runCli(bin, loginArgs, cliEnv(env, paths) as NodeJS.ProcessEnv);
					if (!done) wait('\n"claude auth login" did not finish. Press Enter to return to yena. ');
					return done;
				})
			: (await ctx.terminal!({command: bin, args: loginArgs, env: cliEnv(env, paths) as NodeJS.ProcessEnv})).code === 0;
		const status = await probe().catch((err: unknown) => void log.warn('login status not read', {err}));
		noteLoginStatus(credOpts, status);
		log.info('claude login finished', {
			exitOk: ok,
			loggedIn: status?.loggedIn === true,
			method: status?.method,
			subscriptionType: status?.subscriptionType,
		});
		if (!status?.loggedIn || !status.method) {
			ctx.print('Login did not complete; nothing was changed.');
			return;
		}
		ctx.print(
			`Signed in with Claude Code (${status.method === 'claude.ai' ? 'claude.ai' : 'Console'} account). yena does not store this login; Claude Code keeps it in its own config.`,
		);
		await noteIfShadowed('login', ctx);
		await hub.showNoticeOnce({kind: status.method === 'claude.ai' ? 'oauth' : 'api-key', source: 'claude-login'}, ctx);
	};

	const {memory, usage} = usageCommands({deps, dataDir, log});

	const auth = async (args: string[], ctx: CommandContext): Promise<void> => {
		const [sub, ...rest] = args;
		switch (sub) {
			case 'status':
				return authStatus(rest, ctx);
			case 'order':
				return authOrder(rest, ctx);
			case 'use':
				return authUse(rest, ctx);
			case 'auto':
				return authAuto(rest, ctx);
			case 'remove':
				return authRemove(rest, ctx);
			case 'add':
				return authAdd(rest, ctx);
			case 'logout':
				return authLogout(rest, ctx);
			case 'login':
				return authLogin(rest, ctx);
			case undefined:
				if (!ctx.showHelp) throw new Error(AUTH_USAGE);
				return ctx.showHelp(['auth']);
			default:
				throw new Error(AUTH_USAGE);
		}
	};

	const tierCmd = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 1) throw new Error(TIER_USAGE);
		const open = hub.openSession && hub.openSession.state !== 'closed' ? hub.openSession : undefined;
		const hosted = hub.hostedSession && hub.hostedSession.state !== 'closed' ? hub.hostedSession : undefined;
		const session: {route?: RouteInfo} | undefined = open ?? hosted;
		const routerOn = (await store.read()).chatRouter === 'on';
		if (args.length === 0) {
			if (!session) {
				ctx.print('No chat is open.');
				return;
			}
			const r = session.route;
			const state = !routerOn
				? 'The model router is off.'
				: r?.pinned !== undefined
					? `Pinned to the ${r.pinned} tier.`
					: r?.rated !== undefined || r?.main !== undefined
						? `Task: ${r.rated ?? 'not rated'} · chat: ${r.main ?? 'configured model'}.`
						: 'The router has not rated a message of this chat yet.';
			ctx.print(state);
			return;
		}
		const wanted = args[0]!.toLowerCase();
		if (wanted !== 'auto' && !isTier(wanted)) {
			throw new Error(`Unknown tier "${makeScrub(s => s)(args[0]!).slice(0, 40)}"; use auto, light, standard, strong or max. ${TIER_USAGE}`);
		}
		if (!routerOn) throw new Error('The model router is off; turn it on in the Claude settings');
		if (!session || !hub.setOpenTier) throw new Error('No chat is open. Start one with "chat".');
		hub.setOpenTier(wanted);
		ctx.print(
			wanted === 'auto'
				? 'The chat follows the router again from the next message.'
				: `The chat is pinned to the ${wanted} tier until "claude tier auto" or a new chat.`,
		);
	};

	const ACCOUNT_ARG: ArgumentDoc = {name: 'account', description: 'Account name, as "claude auth status" lists it'};
	const NAME_OPTION: OptionDoc = {name: '--name', value: '<account>', description: 'Name of the new account (asked for when left out)'};

	const OWN_SUBCOMMANDS: Subcommand[] = [
		{name: 'ping', usage: 'claude ping', description: 'Check that the claude module is loaded', agent: 'confirm'},
		{
			name: 'memory',
			usage: 'claude memory [file]',
			description: 'Edit an md instruction file in your editor',
			agent: 'deny',
			args: [{name: 'file', description: 'File in the md directory (default: YENA.md, the instructions of every model)'}],
		},
		{
			name: 'code',
			usage: 'claude code [args…]',
			description: 'Run the Claude Code CLI in this terminal',
			agent: 'deny',
			args: [{name: 'args', description: 'Arguments passed on to bin/claude as they are'}],
		},
		{
			name: 'tier',
			usage: 'claude tier [auto|light|standard|strong|max]',
			description: 'Pin the open chat to a model tier, or return it to the router',
			agent: 'confirm',
			args: [{name: 'auto|light|standard|strong|max', description: 'A tier to pin, or auto for the router; without it, show the current tier'}],
			notes: ['Needs the model router (Claude settings). A pin lasts until "claude tier auto" or a new chat.'],
		},
		{
			name: 'usage',
			usage: 'claude usage [--days <n>]',
			description: 'Token use of the chats and their agents, from the Claude Code transcripts',
			agent: 'safe',
			options: [{name: '--days', value: '<n>', description: 'How many days back (1-365, default 7)'}],
			notes: ['Shows counts, tool names and file paths only, never message text.'],
		},
		{
			name: 'auth',
			usage: 'claude auth <subcommand>',
			description: 'Accounts in priority order; yena never switches on its own',
			args: [{name: 'subcommand', description: 'One of the subcommands below'}],
			agent: 'confirm',
			subcommands: [
				{name: 'status', usage: 'claude auth status', description: 'Show the active credential and the accounts in order', agent: 'confirm'},
				{
					name: 'login',
					usage: 'claude auth login [--console | --claudeai] [--sso] [--email <address>]',
					description: "Sign in with Claude Code's own browser login (yena stores nothing)",
					agent: 'deny',
					options: [
						{name: '--console', description: 'Sign in with an Anthropic Console account (API billing)'},
						{name: '--claudeai', description: 'Sign in with a claude.ai subscription'},
						{name: '--sso', description: 'Sign in through single sign-on'},
						{name: '--email', value: '<address>', description: 'Email address to prefill on the login page'},
					],
				},
				{
					name: 'add',
					usage: 'claude auth add [--name <account>]',
					description: 'Add an API key (typed into a hidden input)',
					agent: 'confirm',
					options: [NAME_OPTION],
				},
				{
					name: 'order',
					usage: 'claude auth order <account>…',
					description: 'Set the priority order of the accounts',
					agent: 'confirm',
					args: [{...ACCOUNT_ARG, description: 'Accounts, first one first; the ones left out follow'}],
				},
				{
					name: 'use',
					usage: 'claude auth use <account>',
					description: 'Pin an account for new turns until "claude auth auto"',
					agent: 'confirm',
					args: [ACCOUNT_ARG],
				},
				{name: 'auto', usage: 'claude auth auto', description: 'Unpin the account; new turns use the first account in the order', agent: 'confirm'},
				{name: 'remove', usage: 'claude auth remove <account>', description: 'Remove a stored API key account', agent: 'confirm', args: [ACCOUNT_ARG]},
				{name: 'logout', usage: 'claude auth logout', description: 'Sign Claude Code out (stored API keys stay)', agent: 'confirm'},
			],
		},
	];
	const claude: Command = {
		name: 'claude',
		description: 'Claude Code integration',
		usage: 'claude <subcommand> [args…]',
		agent: 'deny',
		args: [
			{name: 'subcommand', description: 'One of the subcommands below'},
			{name: 'args', description: 'Its arguments'},
		],
		subcommands: OWN_SUBCOMMANDS,
		get settings(): SettingsTab {
			return {
				title: 'Claude',
				settings: [...chatSettings(store, isModelId, log, {applyLive: patch => hub.applyOpenChat?.(patch)}), ...ruleSettings()],
			};
		},
		run: async ([sub, ...args], ctx) => {
			switch (sub) {
				case undefined:
					if (!ctx.showHelp) throw new Error('Usage: claude <ping|memory|code|tier|usage|auth|help>');
					return ctx.showHelp();
				case 'ping':
					ctx.print('pong');
					return;
				case 'memory':
					return memory(args, ctx);
				case 'code':
					return code(args, ctx);
				case 'tier':
					return tierCmd(args, ctx);
				case 'usage':
					return usage(args, ctx);
				case 'auth':
					return auth(args, ctx);
				default:
					throw new Error(unknownSubcommand(sub));
			}
		},
	};

	return {commands: [claude], provider};
};
