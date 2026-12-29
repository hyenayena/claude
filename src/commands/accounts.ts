import type {Credential} from '../types.js';
import type {CommandContext, Logger, StyledBlock, StyledCell, StyledSpan} from '../../../../src/api.js';
import {line, printStyled, span, table, textBlock} from '../deps/core.js';
import {type AccountView, chooseAccount, clearPin, listAccounts, pinnedAccount, removeAccount, setOrder, useAccount} from '../accounts.js';
import {legacyCount} from '../migrate.js';
import {type ClaudeVault, degradedReason} from '../vault.js';
import {makeScrub} from '../deps/chat.js';
import {accountsCtx, type CredentialOpts, describeCredential, inspectFileMode, loadBundle, noCredentials, resolveCredential} from '../credentials.js';
import {readHolder} from '../sessions/lock.js';
import {ORDER_USAGE, TYPE_LABELS, UNUSABLE_LABELS} from './text.js';
import type {SessionHub} from '../session-hub.js';

export type AccountCommandsScope = {
	dataDir: string;
	log: Logger;
	redactor: (cred?: Credential | undefined) => (text: string) => string;
	credOpts: CredentialOpts;
	vault: ClaudeVault;
	hub: SessionHub;
};

/** The accounts of the chat: which there are, which one is used. */
export function accountCommands({dataDir, log, redactor, credOpts, vault, hub}: AccountCommandsScope) {
	const printActive = async (ctx: CommandContext): Promise<void> => {
		const active = await resolveCredential(credOpts);
		if (active) ctx.print(`Active credential: ${describeCredential(active)}`);
	};

	const chatRunning = (): boolean => {
		if ([...hub.open.keys()].some(s => s.state === 'running') || hub.hostedSession?.state === 'running') return true;
		const dir = hub.sessionsDir();
		return dir !== undefined && readHolder(dir).holder !== undefined;
	};

	const accountTable = (list: AccountView[]): StyledBlock => {
		const chosen = chooseAccount(accountsCtx(credOpts));
		const pinned = pinnedAccount(accountsCtx(credOpts))?.name;
		const scrub = makeScrub(redactor());
		return table(
			list.map((a, i) => {
				const what =
					a.type === 'login'
						? `Claude Code login (${a.kind === 'oauth' ? 'subscription' : 'Console'}${a.email ? `, ${a.email}` : ''})`
						: a.type === 'env'
							? `${a.kind === 'api-key' ? 'ANTHROPIC_API_KEY' : 'CLAUDE_CODE_OAUTH_TOKEN'} (${TYPE_LABELS.env})`
							: 'API key (stored in the account module)';
				const state: StyledCell = a.unusable !== undefined ? span(scrub(UNUSABLE_LABELS[a.unusable]), {tone: 'error'}) : '';
				const head: StyledSpan[] = [
					chosen?.name === a.name ? span('▸', {tone: 'accent'}) : span(' '),
					span(` ${i + 1}. `),
					...(pinned === a.name ? [span('*', {tone: 'accent'})] : []),
					span(scrub(a.name), {bold: true}),
				];
				return [head, scrub(what), state];
			}),
		);
	};

	const authStatus = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: claude auth status');
		await loadBundle(credOpts);
		const list = listAccounts(accountsCtx(credOpts));
		const active = await resolveCredential(credOpts);
		const status = vault.current().status;
		log.info('auth status', {kind: active?.kind, source: active?.source, accounts: list.length});
		const blocks: StyledBlock[] = [];
		if (!active) {
			blocks.push(textBlock(noCredentials(vault.current()), 'warn'));
		} else {
			blocks.push(line(span('Active credential:', {bold: true}), ` ${describeCredential(active)}`));
			const pin = pinnedAccount(accountsCtx(credOpts));
			if (pin) blocks.push(line(span(`Pinned: "${pin.name}" ("claude auth auto" unpins)`, {tone: 'accent'})));
			blocks.push(
				line(
					span('Accounts', {bold: true}),
					span(' (▸ is used for new turns: the pinned account, else the first in this order; yena never switches on its own):', {tone: 'muted'}),
				),
			);
			blocks.push(accountTable(list));
			const reason = degradedReason(status);
			if (reason) blocks.push(line(span(reason, {tone: 'warn'})));
		}
		const waiting = status === 'ok' ? 0 : legacyCount(dataDir);
		if (waiting > 0) {
			blocks.push(line(span(`${waiting} stored Claude account${waiting === 1 ? '' : 's'} wait${waiting === 1 ? 's' : ''} to move to the account module: account grant claude`, {tone: 'warn'})));
		}
		for (const warning of await inspectFileMode(dataDir)) blocks.push(line(span(`Warning: ${warning}`, {tone: 'warn'})));
		printStyled(ctx, blocks);
		if (active) await hub.showNoticeOnce(active, ctx);
		else await hub.showRetiredOnce(ctx);
	};

	const authOrder = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length === 0) throw new Error(ORDER_USAGE);
		await loadBundle(credOpts);
		const list = setOrder(accountsCtx(credOpts), args);
		log.info('auth order', {count: list.length});
		printStyled(ctx, [accountTable(list)]);
	};

	const authUse = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.includes('--only')) {
			throw new Error('Unknown option "--only": yena no longer switches accounts on its own, so "claude auth use <account>" already keeps it until "claude auth auto"');
		}
		if (args.length !== 1 || args[0]!.startsWith('--')) throw new Error('Usage: claude auth use <account>');
		const name = args[0]!;
		await loadBundle(credOpts);
		const list = useAccount(accountsCtx(credOpts), name);
		log.info('auth use', {count: list.length});
		printStyled(ctx, [line(`"${name}" is pinned: new turns use it until "claude auth auto".`), accountTable(list)]);
		hub.refreshOpenPin?.();
	};

	const authAuto = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 0) throw new Error('Usage: claude auth auto');
		await loadBundle(credOpts);
		const cleared = clearPin(accountsCtx(credOpts));
		log.info('auth auto', {cleared});
		printStyled(ctx, [
			line(cleared ? 'No account is pinned any more; new turns use the first account in the order.' : 'No account was pinned.'),
			accountTable(listAccounts(accountsCtx(credOpts))),
		]);
		hub.refreshOpenPin?.();
	};

	const authRemove = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length !== 1) throw new Error('Usage: claude auth remove <account>');
		await loadBundle(credOpts);
		await removeAccount(accountsCtx(credOpts), vault, args[0]!);
		log.info('auth remove');
		ctx.print(`Account "${args[0]}" removed.`);
		if (hub.chatOpen) ctx.print('The open chat keeps its current account until Claude Code restarts.');
		await printActive(ctx);
		hub.refreshOpenPin?.();
	};

	return {printActive, chatRunning, authStatus, authOrder, authUse, authAuto, authRemove};
}
