import type {CommandContext, Logger} from '../../../../src/api.js';
import {newAccountNameProblem, suggestSecretName} from '../accounts.js';
import {degradedReason} from '../vault.js';
import {type ClaudePaths, cliEnv} from '../config.js';
import type {LoginProbe} from '../claude-login.js';
import {accountsCtx, type CredentialOpts, describeCredential, loadBundle, noteLoginStatus, resolveCredential, storeSecret} from '../credentials.js';
import {ADD_USAGE, LOGOUT_USAGE, takeName} from './text.js';
import type {ClaudeDeps} from '../commands.js';
import type {SessionHub} from '../session-hub.js';

export type SignInScope = {
	deps: ClaudeDeps;
	env: NodeJS.ProcessEnv;
	log: Logger;
	loginPaths: () => ClaudePaths;
	cliBin: () => string | undefined;
	probe: LoginProbe;
	credOpts: CredentialOpts;
	readSecret: (prompt: string) => string;
	readName: (prompt: string) => string;
	logoutCli: (bin: string, env: Record<string, string | undefined>) => Promise<boolean>;
	hub: SessionHub;
	printActive: (ctx: CommandContext) => Promise<void>;
};

/** Adds an account and signs out. */
export function signIn({deps, env, log, loginPaths, cliBin, probe, credOpts, readSecret, readName, logoutCli, hub, printActive}: SignInScope) {
	const promptSecret =
		deps.login?.promptSecret ??
		(async (ctx: CommandContext, label: string): Promise<string> => {
			if (ctx.dialog) return (await ctx.dialog.prompt({kind: 'secret', label})) ?? '';
			if (ctx.mount && !ctx.headless) {
				const {secretPrompt} = await import('../ui/secret-prompt.js');
				let value = '';
				await ctx.mount(control => secretPrompt(control, label, v => (value = v)), {target: 'panel'});
				return value;
			}
			if (ctx.suspend) return ctx.suspend(() => readSecret(`${label} (input hidden): `));
			throw new Error('"claude auth add" needs the app (./yena) or a terminal: the key is typed into a hidden input');
		});

	const promptName =
		deps.login?.promptName ??
		(async (ctx: CommandContext, label: string, initial: string, validate: (v: string) => string | undefined): Promise<string | undefined> => {
			if (ctx.dialog) {
				let problem: string | undefined;
				for (let i = 0; i < 3; i++) {
					const typed = await ctx.dialog.prompt({kind: 'text', label: problem ? `${problem}. ${label}` : label, initial});
					if (typed === undefined) return undefined;
					const name = typed.trim() === '' ? initial : typed.trim();
					problem = validate(name);
					if (problem === undefined) return name;
				}
				throw new Error(problem);
			}
			if (ctx.mount && !ctx.headless) {
				const {namePrompt} = await import('../ui/name-prompt.js');
				let value: string | undefined;
				await ctx.mount(control => namePrompt(control, label, initial, validate, v => (value = v)), {target: 'panel'});
				return value;
			}
			if (!ctx.suspend) return initial;
			return ctx.suspend(() => {
				let problem: string | undefined;
				for (let i = 0; i < 3; i++) {
					const typed = readName(`${problem ? `${problem}\n` : ''}${label} [${initial}]: `).trim();
					const name = typed === '' ? initial : typed;
					problem = validate(name);
					if (!problem) return name;
				}
				throw new Error(problem);
			});
		});

	const authAdd = async (rawArgs: string[], ctx: CommandContext): Promise<void> => {
		const {name: given, rest} = takeName(rawArgs);
		if (rest.length > 0) {
			throw new Error(`Keys are not accepted as arguments: they would stay in the scrollback and history. ${ADD_USAGE}`);
		}
		const reason = degradedReason((await loadBundle(credOpts)).status);
		if (reason) throw new Error(reason);
		const value = (await promptSecret(ctx, 'API key (sk-ant-…)')).trim();
		if (value === '') {
			ctx.print('Cancelled; nothing was saved.');
			return;
		}
		let name = given;
		if (name === undefined) {
			const actx = accountsCtx(credOpts);
			name = await promptName(ctx, 'Account name', suggestSecretName(actx, value), v => newAccountNameProblem(actx, v));
			if (name === undefined) {
				ctx.print('Cancelled; nothing was saved.');
				return;
			}
		}
		const account = await storeSecret(credOpts, value, name);
		log.info('credential stored', {type: account.type});
		ctx.print(`API key stored as account "${account.name}" in the account module (account list shows it).`);
		await noteIfShadowed(account.name, ctx);
		await hub.showRetiredOnce(ctx);
	};

	const noteIfShadowed = async (name: string, ctx: CommandContext): Promise<void> => {
		const active = await resolveCredential(credOpts);
		if (active && active.account !== name) {
			ctx.print(`Note: "${name}" is used after ${describeCredential(active)} in priority order; "claude auth order ${name}" puts it first.`);
		}
	};

	const cliLoggedIn = async (): Promise<boolean> => {
		const status = await probe().catch((err: unknown) => void log.warn('login status not read', {err}));
		noteLoginStatus(credOpts, status);
		return status?.loggedIn === true;
	};

	const authLogout = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error(LOGOUT_USAGE);
		if (await cliLoggedIn()) {
			const bin = cliBin();
			const ok = bin ? await logoutCli(bin, cliEnv(env, loginPaths())) : false;
			const still = await cliLoggedIn();
			log.info('claude logout', {ok, stillLoggedIn: still});
			if (still) {
				ctx.print('Warning: Claude Code still reports a login. Run "claude auth logout" in the Claude Code CLI, or remove it from the Claude Code config directory.');
			} else {
				ctx.print('Claude Code is signed out.');
				if (hub.chatOpen) ctx.print('The open chat keeps running with its credentials until you close it.');
			}
		} else {
			ctx.print('Claude Code was not signed in.');
		}
		ctx.print('Stored API keys stay; "claude auth remove <account>" removes one.');
		await printActive(ctx);
	};

	return {noteIfShadowed, authAdd, authLogout};
}
