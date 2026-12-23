import path from 'node:path';

/**
 * "Always" for a kind of Bash command ("npm test *") instead of one exact line. A pattern is never matched as text:
 * a command is split into its simple commands, each is given the pattern it falls under, and it runs without asking only
 * when every one of them has a pattern the user allowed (or only filters or changes the folder). Whatever the splitter
 * does not fully understand (variables, substitutions, redirections to files, background jobs) has no pattern.
 */

const TOOLS = new Set(['pytest', 'phpunit', 'pest', 'phpstan', 'jest', 'vitest', 'eslint', 'tsc', 'ruff', 'mypy']);
const SUBS: Record<string, ReadonlySet<string>> = {
	git: new Set(['status', 'diff', 'log', 'show', 'blame', 'add', 'commit', 'fetch']),
	npm: new Set(['test']),
	pnpm: new Set(['test']),
	yarn: new Set(['test']),
	bun: new Set(['test']),
	composer: new Set(['test']),
	cargo: new Set(['build', 'test', 'check', 'clippy', 'fmt']),
	go: new Set(['build', 'test', 'vet', 'fmt']),
};
const RUNS_SCRIPT = new Set(['npm', 'pnpm', 'yarn', 'bun', 'composer']);
const FILTERS = new Set(['head', 'tail', 'wc', 'grep', 'cut', 'tr', 'cat', 'echo', 'true']);
const SCRIPT = /^[A-Za-z0-9][A-Za-z0-9:._-]*$/;
// Options that make an allowed tool run another program or write a file of its choice.
const RISKY = ['exec', 'toolexec', 'vettool', 'ext-diff', 'textconv', 'output', 'upload-pack', 'no-index', 'config', 'rootdir', 'basetemp', 'junitxml', 'rulesdir', 'plugin', 'parser', 'resolve-plugins-relative-to', 'globalSetup', 'bootstrap', 'script-shell', 'prefix'];
const risky = (word: string, prog: string): boolean => {
	const long = /^--([^=]+)/.exec(word)?.[1] ?? (prog === 'go' ? /^-([^=]+)/.exec(word)?.[1] : undefined);
	// Git and others take a shortened option ("--outp=x"), so a prefix counts too.
	if (long !== undefined) return RISKY.some(r => long.startsWith(r) || (long.length > 1 && r.startsWith(long))) || long === 'o' || long === 'C';
	return /^-[copC]/.test(word);
};
const QUIET = /^(?:2>&1|(?:[12]|&)?>\s?\/dev\/null)(?=[\s;|&]|$)/;

/** The simple commands of a line as words, or undefined when it holds anything that is not plain words, quotes, pipes and lists. */
export function simpleCommands(command: string): string[][] | undefined {
	const out: string[][] = [];
	let words: string[] = [];
	let word: string | undefined;
	const endWord = () => {
		if (word !== undefined) words.push(word);
		word = undefined;
	};
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		if (word === undefined) {
			const quiet = QUIET.exec(command.slice(i));
			if (quiet) {
				i += quiet[0].length - 1;
				continue;
			}
		}
		if (c === ' ' || c === '\t') endWord();
		else if (c === "'" || c === '"') {
			const end = command.indexOf(c, i + 1);
			if (end < 0) return undefined;
			const text = command.slice(i + 1, end);
			if (/[\n\r\0]/.test(text) || (c === '"' && /[$`\\!]/.test(text))) return undefined;
			word = (word ?? '') + text;
			i = end;
		} else if (c === ';' || c === '|' || c === '&') {
			const two = command.slice(i, i + 2);
			if (two === '&&' || two === '||') i++;
			else if (c === '&' || two === '|&') return undefined;
			endWord();
			if (words.length === 0) return undefined;
			out.push(words);
			words = [];
		} else if (/[$`\\<>(){}\n\r\0!]/.test(c) || (c === '#' && word === undefined)) return undefined;
		else word = (word ?? '') + c;
	}
	endWord();
	if (words.length > 0) out.push(words);
	return out.length > 0 ? out : undefined;
}

/** The pattern a simple command falls under ("npm run build *"), or undefined when it only runs with a yes of its own. */
export function patternOf(words: readonly string[]): string | undefined {
	const [prog, a, b] = words;
	if (prog === undefined) return undefined;
	const of = (n: number): string | undefined => (words.slice(n).some(w => risky(w, prog)) ? undefined : `${words.slice(0, n).join(' ')} *`);
	if (TOOLS.has(prog)) return of(1);
	if (a === undefined) return undefined;
	if (SUBS[prog]?.has(a)) return of(2);
	if (RUNS_SCRIPT.has(prog) && a === 'run' && b !== undefined && SCRIPT.test(b)) return of(3);
	if (prog === 'npx' && TOOLS.has(a)) return of(2);
	if ((prog === 'python' || prog === 'python3') && a === '-m' && b !== undefined && TOOLS.has(b)) return of(3);
	if (prog === 'php' && a === 'artisan' && b === 'test') return of(3);
	return undefined;
}

/** A folder a "cd" may enter without a yes: an absolute path inside `roots`, outside the folders the model writes freely. */
export type Folders = {roots: readonly string[]; free: readonly string[]};

const inside = (p: string, dir: string): boolean => p === dir || p.startsWith(dir.endsWith('/') ? dir : `${dir}/`);

function neutral(words: readonly string[], folders: Folders): boolean {
	const prog = words[0] as string;
	const within = (p: string) => folders.roots.some(r => inside(p, r)) && !folders.free.some(f => inside(p, f));
	// A filter may name files of the projects; anything else it reads is asked about.
	if (FILTERS.has(prog)) return words.slice(1).every(w => !/^~|(?:^|\/)\.\.(?:\/|$)|=[~/]/.test(w) && (!w.startsWith('/') || within(path.resolve(w))));
	if (prog !== 'cd' || words.length !== 2) return false;
	const dir = words[1] as string;
	if (!path.isAbsolute(dir)) return false;
	return within(path.resolve(dir));
}

/** The patterns a whole line needs (at least one), or undefined when some part of it has none. */
export function patternsOf(command: string, folders: Folders): string[] | undefined {
	const parts = simpleCommands(command);
	if (!parts) return undefined;
	const out = new Set<string>();
	for (const words of parts) {
		if (neutral(words, folders)) continue;
		const p = patternOf(words);
		if (p === undefined) return undefined;
		out.add(p);
	}
	return out.size > 0 ? [...out] : undefined;
}
