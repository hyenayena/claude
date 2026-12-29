import type {ProviderCommand} from '../../deps/chat.js';

export type SlashCommandInfo = ProviderCommand;

const MAX_COMMANDS = 300;
const COMMAND_DESCRIPTION_CAP = 4096;
const COMMAND_HINT_CAP = 1024;

export const isCommandName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(name);

/** The known commands with these added; a later one completes an earlier one of its name. */
export function mergeCommands(known: readonly SlashCommandInfo[], list: readonly SlashCommandInfo[]): SlashCommandInfo[] {
	const byName = new Map(known.map(c => [c.name, c]));
	for (const c of list) {
		if (!isCommandName(c.name)) continue;
		byName.set(c.name, {...byName.get(c.name), ...c});
	}
	return [...byName.values()].slice(0, MAX_COMMANDS);
}

/** What Claude Code tells about its commands, checked and cut. */
export const readCommands = (list: readonly unknown[]): SlashCommandInfo[] =>
	list
		.filter((c): c is {name: string; description?: unknown; argumentHint?: unknown} => typeof (c as {name?: unknown} | null | undefined)?.name === 'string')
		.map(c => ({
			name: c.name,
			...(typeof c.description === 'string' && {description: c.description.slice(0, COMMAND_DESCRIPTION_CAP)}),
			...(typeof c.argumentHint === 'string' && c.argumentHint !== '' && {argumentHint: c.argumentHint.slice(0, COMMAND_HINT_CAP)}),
		}));
