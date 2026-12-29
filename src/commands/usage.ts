import {existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync} from 'node:fs';
import type {CommandContext, Logger, StyledBlock, StyledCell} from '../../../../src/api.js';
import {line, printStyled, span, table} from '../deps/core.js';
import {resolvePaths} from '../config.js';
import {editFile} from '../terminal.js';
import {INSTRUCTIONS} from '../deps/md.js';
import {adoptHubInstructions, memoryFile} from '../instructions.js';
import {buildUsageReport, tokens} from '../usage-report.js';
import type {ClaudeDeps} from '../commands.js';

export type UsageCommandsScope = {
	deps: ClaudeDeps;
	dataDir: string;
	log: Logger;
};

/** `claude memory` and `claude usage` */
export function usageCommands({deps, dataDir, log}: UsageCommandsScope) {
	const memory = async (args: string[], ctx: CommandContext): Promise<void> => {
		if (args.length > 1) throw new Error('Usage: claude memory [file]');
		if (!ctx.suspend && !ctx.dialog) throw new Error('"claude memory" needs an interface that can hand over the terminal');
		const paths = resolvePaths(dataDir, deps.moduleDir);
		const name = args[0] ?? INSTRUCTIONS;
		if (!/^[\w.-]+\.md$/.test(name)) throw new Error('Give a file name in the md directory, such as YENA.md or SOUL.md');
		adoptHubInstructions(paths.mdDir);
		const file = memoryFile(paths.mdDir, name);
		let ok: boolean;
		if (ctx.suspend) ok = await ctx.suspend(() => editFile(file, process.env));
		else {
			// The yena app: the text goes to the user's own editor there and comes back; never through a symlink.
			if (existsSync(file) && lstatSync(file).isSymbolicLink()) throw new Error(`${file} is a symbolic link; edit it on the server`);
			const edited = await ctx.dialog!.edit(name, existsSync(file) ? readFileSync(file, 'utf8') : '');
			ok = edited !== undefined;
			if (edited !== undefined) {
				mkdirSync(paths.mdDir, {recursive: true, mode: 0o700});
				writeFileSync(file, edited);
			}
		}
		ctx.print(ok ? `Edited ${file}; new chats read it.` : `The editor did not finish; ${file} may be unchanged.`);
	};

	const usage = async (args: string[], ctx: CommandContext): Promise<void> => {
		let days = 7;
		if (args.length > 0) {
			const n = args.length === 2 && args[0] === '--days' && /^\d{1,3}$/.test(args[1]!) ? Number(args[1]) : NaN;
			if (!(n >= 1 && n <= 365)) throw new Error('Usage: claude usage [--days <1-365>]');
			days = n;
		}
		const paths = resolvePaths(dataDir, deps.moduleDir);
		const r = await buildUsageReport(paths.configDir, days);
		log.info('usage report', {days, sessions: r.sessions, calls: r.main.calls + r.agents.calls});
		if (r.sessions === 0) {
			ctx.print(`No chat transcripts in the last ${days} day${days === 1 ? '' : 's'}.`);
			return;
		}
		const share = (a: number, b: number): string => (a + b === 0 ? '' : `${Math.round((b * 100) / (a + b))}%`);
		const row = (name: string, t: typeof r.main): StyledCell[] => [name, `${t.calls}`, tokens(t.cacheRead), tokens(t.cacheWrite), tokens(t.input), tokens(t.output)];
		const blocks: StyledBlock[] = [
			line(span(`Token use in the last ${days} day${days === 1 ? '' : 's'}`, {bold: true}), span(` (${r.sessions} transcripts)`, {tone: 'muted'})),
			table([row('main', r.main), row('agents', r.agents)], {head: ['', 'calls', 'cache read', 'cache write', 'input', 'output']}),
			line(span('Agents: ', {tone: 'muted'}), `${share(r.main.cacheRead, r.agents.cacheRead)} of the cache reads`),
			line(
				span('Main context per call: ', {tone: 'muted'}),
				`median ${tokens(r.context.p50)}, p90 ${tokens(r.context.p90)}, max ${tokens(r.context.max)}`,
			),
			line(
				span('Cold resumes: ', {tone: 'muted'}),
				`${r.coldResumes.count} (history rewritten to the cache: ${tokens(r.coldResumes.cacheWrite)})`,
				...(r.coldResumes.count > 0 ? [span(' a new chat after a long pause is cheaper', {tone: 'muted'})] : []),
			),
			line(span('Largest tool output (chars stay in the context for every later call)', {bold: true})),
			table(
				r.tools.map(t => [t.name, `${t.calls}`, tokens(t.chars)]),
				{head: ['tool', 'calls', 'chars']},
			),
		];
		if (r.rereads.length > 0) {
			blocks.push(line(span('Files read most often', {bold: true})), table(r.rereads.map(x => [x.file, `${x.count}`]), {head: ['file', 'reads']}));
		}
		blocks.push(
			line(span('Costliest chats', {bold: true})),
			table(
				r.sessionsByCost.map(x => [x.id, `${x.calls}`, tokens(x.cacheRead), tokens(x.peak)]),
				{head: ['session', 'calls', 'cache read', 'peak context']},
			),
		);
		printStyled(ctx, blocks);
	};

	return {memory, usage};
}
