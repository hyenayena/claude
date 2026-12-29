import {type AccountView, checkAccountName} from '../accounts.js';
import {makeScrub} from '../deps/chat.js';
import type {CredentialInfo} from '../types.js';

export const ruleKind = (rule: string): string =>
	rule.startsWith('mcp:')
		? 'MCP tool allowed with "always"'
		: rule.startsWith('cmd:')
			? 'Console command allowed with "always"'
			: rule.startsWith('web:')
				? 'Host WebFetch may reach without asking'
				: rule.endsWith(' *')
					? 'Bash commands of this kind, with any arguments, allowed with "always"'
					: 'Bash command allowed with "always"';

export const unknownSubcommand = (name: string): string => `Unknown subcommand "${makeScrub(s => s)(name).slice(0, 64)}". See "claude help"`;

export const AUTH_USAGE = 'Usage: claude auth <status|login|add|order|use|auto|remove|logout>';

export const ORDER_USAGE = 'Usage: claude auth order <account>…';

export const ADD_USAGE = 'Usage: claude auth add [--name <account>]';

export const TIER_USAGE = 'Usage: claude tier [auto|light|standard|strong|max]';

export const takeName = (args: string[]): {name: string | undefined; rest: string[]} => {
	const at = args.indexOf('--name');
	if (at < 0) return {name: undefined, rest: args};
	const name = args[at + 1];
	if (name === undefined || name.startsWith('--')) throw new Error('"--name" needs an account name');
	if (args.indexOf('--name', at + 1) >= 0) throw new Error('"--name" was given twice');
	return {name: checkAccountName(name), rest: [...args.slice(0, at), ...args.slice(at + 2)]};
};

export const TYPE_LABELS: Record<AccountView['type'], string> = {
	env: 'environment variable',
	login: 'Claude Code login',
	key: 'API key',
};

export const SOURCE_LABELS: Record<CredentialInfo['source'], string> = {
	env: 'environment variable',
	'claude-login': 'Claude Code login',
	stored: 'stored in the account module',
};

export const UNUSABLE_LABELS: Record<NonNullable<AccountView['unusable']>, string> = {
	disabled: 'disabled in the account module',
	reserved: 'not used: the name is reserved for an environment variable',
	missing: 'not used: no secret is set',
};

export const LOGOUT_USAGE = 'Usage: claude auth logout';
