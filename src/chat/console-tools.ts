import {randomUUID} from 'node:crypto';
import type {z as Zod} from 'zod';
import type {createSdkMcpServer, tool} from '@anthropic-ai/claude-agent-sdk';
import type {CommandBridge, CommandConfirmRequest, Logger} from '../../../../src/api.js';
import {BATCH_MAX_LINES, COMMAND_TOOLS, GREP_MAX_PATTERN, READ_MAX_LINES, sanitizeText, type OutputStore} from '../deps/core.js';
import {alwaysAsk, commandKey as lineKey, createConsoleTools, neverAlways, type ToolResult} from '../deps/connector.js';
import {errClass} from '../log.js';
import type {PermissionPrompter} from './permission.js';
import {DEFERRED_FULL_MESSAGE, deferKey, type Deferred, deferredMessage, RESOLVE_DEFERRED_DESCRIPTION, RESOLVE_DEFERRED_NAME} from './deferred.js';
import {CONSOLE_SERVER_NAME, LIST_COMMANDS_TOOL, READ_OUTPUT_TOOL, RUN_COMMAND_TOOL} from '../deps/chat.js';
import {makeScrub} from '../deps/chat.js';

export const CONSOLE_TOOL_NAMES: readonly string[] = [LIST_COMMANDS_TOOL, RUN_COMMAND_TOOL, READ_OUTPUT_TOOL];

// A console line's confirmation that auto mode deferred: told to the model with the line's result.
type Deferrals = string[];

export type ConsoleSdk = {
	createSdkMcpServer: typeof createSdkMcpServer;
	tool: typeof tool;
	z: typeof Zod;
};

export type ConsoleFlags = {
	flag(line: string): void;
	take(line: string): boolean;
};

export function createConsoleFlags(): ConsoleFlags {
	const counts = new Map<string, number>();
	return {
		flag: line => {
			counts.set(line, (counts.get(line) ?? 0) + 1);
		},
		take: line => {
			const n = counts.get(line) ?? 0;
			if (n === 0) return false;
			if (n === 1) counts.delete(line);
			else counts.set(line, n - 1);
			return true;
		},
	};
}

export type ConsoleServerDeps = {
	bridge: CommandBridge;
	sdk: ConsoleSdk;
	prompter: PermissionPrompter;
	flags?: ConsoleFlags;
	redact: (s: string) => string;
	cwd: string;
	log: Logger;
	holdTurn?: () => () => void;
	outputs?: OutputStore;
	now?: () => number;
	// Deferred decisions (auto mode): confirmations are deferred, and the resolve tool puts them to the user.
	deferred?: Deferred;
};

export const CONSOLE_TIMEOUT_MS = 600_000;
export const CONSOLE_MCP_TIMEOUT_MS = 610_000;
// A batch of deferred requests waits for the user; what is not answered by then stays deferred.
export const RESOLVE_BATCH_MS = 55 * 60_000;
export const RESOLVE_MCP_TIMEOUT_MS = RESOLVE_BATCH_MS + 60_000;

let seq = 0;

export const COMMAND_KEY_PREFIX = 'cmd:';
export const commandKey = (req: Pick<CommandConfirmRequest, 'command' | 'subcommand'>): string => `${COMMAND_KEY_PREFIX}${lineKey(req)}`;

const signalOf = (extra: unknown): AbortSignal | undefined => {
	const s = typeof extra === 'object' && extra !== null ? (extra as {signal?: unknown}).signal : undefined;
	return s instanceof AbortSignal ? s : undefined;
};

export function createConsoleServer(deps: ConsoleServerDeps): ReturnType<typeof createSdkMcpServer> {
	const {bridge, sdk, prompter, redact, log, cwd} = deps;
	const {z} = sdk;
	const scrub = makeScrub(redact);
	const now = deps.now ?? Date.now;
	const text = (s: string, isError: boolean): ToolResult => ({
		content: [{type: 'text', text: scrub(s)}],
		...(isError && {isError: true}),
	});

	const confirmWith =
		(signal: AbortSignal | undefined, flagged: boolean, deferrals?: Deferrals) =>
		async (req: CommandConfirmRequest): Promise<boolean> => {
			const key = commandKey(req);
			const inConsole = lineKey(req);
			// A question from a running command (a doer's .yenarules ask, an autorun file…) is always put to the user.
			const question = req.question;
			if (question === undefined && prompter.mode === 'auto' && !flagged && !alwaysAsk(inConsole)) {
				prompter.audit({outcome: 'auto-accepted', toolName: 'Command', summary: req.line});
				return true;
			}
			const alwaysOk = question === undefined && prompter.mode !== 'plan' && !neverAlways(inConsole);
			if (alwaysOk && prompter.hasApproved(key)) {
				prompter.audit({outcome: 'always-allowed', toolName: 'Command', summary: req.line});
				return true;
			}
			const request = {
				kind: 'tool' as const,
				id: randomUUID(),
				seq: ++seq,
				toolName: 'Command' as const,
				input: {command: req.line, ...(question !== undefined && {question})},
				cwd,
				highlights: [],
				defaultToNo: false,
				always: alwaysOk ? {label: `Yes, always for "${sanitizeText(inConsole, 120)}"`} : (false as const),
				oversize: false,
			};
			const deferred = deps.deferred;
			if (deferred && deferrals && prompter.mode === 'auto') {
				const dkey = deferKey('Command', request.input);
				const granted = deferred.take(dkey);
				if (granted) {
					prompter.audit({outcome: 'allowed', toolName: 'Command', summary: req.line});
					if (granted.always === true && alwaysOk) prompter.remember(key);
					return true;
				}
				const n = deferred.add({key: dkey, what: 'command', summary: `Console: ${sanitizeText(req.line, 200)}${question === undefined ? '' : ` (${sanitizeText(question, 200)})`}`, req: request});
				if (n !== undefined) prompter.audit({outcome: 'deferred', toolName: 'Command', summary: `#${n} ${req.line}`});
				deferrals.push(n === undefined ? DEFERRED_FULL_MESSAGE : deferredMessage(n, 'command'));
				return false;
			}
			try {
				const d = await prompter.request(request, signal ?? new AbortController().signal);
				if (d.kind !== 'allow') return false;
				if (d.always === true && alwaysOk) prompter.remember(key);
				return true;
			} catch {
				return false;
			}
		};

	const tools = createConsoleTools({
		bridge,
		redact,
		log,
		timeoutMs: CONSOLE_TIMEOUT_MS,
		...(deps.outputs && {outputs: deps.outputs}),
		...(deps.now && {now: deps.now}),
		...(deps.holdTurn && {hold: deps.holdTurn}),
		line: (line, signal) => {
			const notes: string[] = [];
			return {confirm: confirmWith(signal, deps.flags?.take(line) ?? false, notes), notes};
		},
	});
	const call = (name: Parameters<typeof tools.call>[0]) => (args: Record<string, unknown>, extra: unknown) =>
		tools.call(name, args, signalOf(extra) ?? new AbortController().signal);

	const listTool = sdk.tool('list_commands', COMMAND_TOOLS.list_commands.description, {command: z.string().max(200).optional()}, call('list_commands'), {annotations: {readOnlyHint: true}});

	const runTool = sdk.tool(
		'run_command',
		COMMAND_TOOLS.run_command.description,
		{
			command: z.string().max(4096).optional(),
			commands: z.array(z.string().max(4096)).min(1).max(BATCH_MAX_LINES).optional(),
			stopOnError: z.boolean().optional(),
			description: z.string().max(200).optional(),
		},
		call('run_command'),
		{annotations: {destructiveHint: true}},
	);

	const readTool = sdk.tool(
		'read_output',
		COMMAND_TOOLS.read_output.description,
		{
			id: z.string().max(32),
			from: z.number().int().min(1).optional(),
			lines: z.number().int().min(1).max(READ_MAX_LINES).optional(),
			grep: z.string().max(GREP_MAX_PATTERN).optional(),
		},
		call('read_output'),
		{annotations: {readOnlyHint: true}},
	);

	const deferred = deps.deferred;
	const resolveTool =
		deferred &&
		sdk.tool(
			RESOLVE_DEFERRED_NAME,
			RESOLVE_DEFERRED_DESCRIPTION,
			{},
			async (_args, extra): Promise<ToolResult> => {
				const started = now();
				const outer = signalOf(extra);
				const signal = outer ? AbortSignal.any([outer, AbortSignal.timeout(RESOLVE_BATCH_MS)]) : AbortSignal.timeout(RESOLVE_BATCH_MS);
				const release = deps.holdTurn?.();
				try {
					const count = deferred.pending();
					const report = await deferred.resolve(prompter, signal);
					log.debug('console tool', {tool: RESOLVE_DEFERRED_NAME, count, left: deferred.pending(), ms: now() - started});
					return text(report, false);
				} catch (err) {
					log.warn('console tool failed', {tool: RESOLVE_DEFERRED_NAME, err: errClass(err)});
					return text('The deferred requests could not be put to the user.', true);
				} finally {
					release?.();
				}
			},
		);
	const all = resolveTool ? [listTool, runTool, readTool, resolveTool] : [listTool, runTool, readTool];
	// run_command keeps its own budget under CONSOLE_TIMEOUT_MS; the longer limit is for a batch waiting on the user.
	return sdk.createSdkMcpServer({name: CONSOLE_SERVER_NAME, version: '1.0.0', tools: all, alwaysLoad: true, timeout: resolveTool ? RESOLVE_MCP_TIMEOUT_MS : CONSOLE_MCP_TIMEOUT_MS});
}
