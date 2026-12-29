import {lstatSync} from 'node:fs';
import path from 'node:path';
import {adoptInstructions, INSTRUCTIONS, instructionsFile, readInstructions} from './deps/md.js';

// The name Claude knows the hub's YENA.md by. There is no file with this name: yena loads the text itself, opens
// the one file when Claude reads the name, and names its path when Claude changes it.
export const ALIAS = 'CLAUDE.md';

const HEAD = (hub: string): string =>
	"The user's instructions are shown below. Be sure to adhere to them: they override any default behavior and you must follow them exactly as written.\n\n" +
	`Contents of ${hub}/${ALIAS} (the user's instructions for every project, already loaded; do not read it again):`;

export function hubInstructions(hub: string): string | undefined {
	const text = readInstructions({hub, followLink: true});
	return text === undefined ? undefined : `${HEAD(hub)}\n\n${text}`;
}

export function instructionsSection(paths: {hubDir: string}): string {
	const text = hubInstructions(paths.hubDir);
	return text === undefined ? '' : `\n\n${text}`;
}

export function adoptHubInstructions(hub: string): void {
	try {
		adoptInstructions(hub);
	} catch {
		// quiet: a hub that cannot be written keeps the old name, and instructionsFile finds it
	}
}

export type Alias = {hub: string; dirs: string[]};

const present = (file: string): boolean => lstatSync(file, {throwIfNoEntry: false}) !== undefined;

// The file a path means when it names the alias. A real file with that name is what it is.
export function aliasTarget(alias: Alias | undefined, cwd: string, file: unknown): string | undefined {
	if (alias === undefined || typeof file !== 'string') return undefined;
	const full = path.resolve(cwd, file);
	if (path.basename(full) !== ALIAS || !alias.dirs.some(d => path.resolve(d) === path.dirname(full))) return undefined;
	return present(path.join(alias.hub, ALIAS)) ? undefined : path.join(alias.hub, INSTRUCTIONS);
}

export const ALIAS_TEXT = {
	bash: (target: string): string => `${ALIAS} of the md hub is a name yena gives you for ${target}; Bash sees only that file. Run the command with ${target}; never create ${ALIAS} there.`,
	edit: (target: string): string => `${ALIAS} of the md hub is your name for ${target}, and Edit and Write need the path on disk: repeat the call with file_path ${target}.`,
};

// The file "claude memory" opens for a name: the alias opens the original.
export function memoryFile(hub: string, name: string): string {
	if (name === INSTRUCTIONS) return instructionsFile(hub);
	return aliasTarget({hub, dirs: [hub]}, hub, name) ?? path.join(hub, name);
}
