import {randomUUID} from 'node:crypto';
import {cpSync, existsSync, readFileSync, rmSync, statSync} from 'node:fs';
import path from 'node:path';
import type {Logger} from '../../../../src/api.js';
import {
	callSegments,
	pendingOf,
	segmentsOf,
	segmentsSpec,
	SEGMENTS_TOOL,
	SegmentStore,
	settled,
	takesOver,
	UNFOLDED_AGAIN,
	UNFOLDED_MARK,
	viewOf,
	type SegmentState,
	type ToolResult,
} from '../deps/connector.js';
import {isCarry, type CarryLine} from '../deps/chat.js';
import {writeFileAtomicSync} from '../deps/host.js';
import {errClass} from '../log.js';
import type {ConsoleSdk} from './console-tools.js';
import {promptOf} from './history.js';
import {transcriptFile} from './title.js';
import {readTranscript, withView, type Entry, type Transcript, type Turn} from './transcript-view.js';

// The segments of a Claude chat (connector's segments.ts says what they are). Claude Code sends the model what its transcript
// links together, so a folded segment is taken out there, between two processes of Claude Code.

export const SEGMENTS_SERVER = 'yena_segments';
export const SEGMENTS_TOOL_NAME = `mcp__${SEGMENTS_SERVER}__${SEGMENTS_TOOL}`;

// Entries of the user's kind that Claude Code writes itself.
const NOT_WRITTEN = /^\s*(?:<(?:command-name|command-message|local-command-|task-notification|bash-)|\[Request interrupted)/;

export const promptIn = (e: Entry): string | undefined => {
	if (e['isCompactSummary'] === true) return undefined;
	const text = promptOf(e as Parameters<typeof promptOf>[0]);
	return text === undefined || text.trim() === '' || NOT_WRITTEN.test(text) ? undefined : text;
};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const textOf = (content: unknown): string =>
	typeof content === 'string' ? content : Array.isArray(content) ? content.map(b => (!isRec(b) ? '' : b['type'] === 'text' ? String(b['text'] ?? '') : b['type'] === 'image' ? '[image]' : '')).filter(Boolean).join('\n') : '';

const contentOf = (e: Entry): unknown => (isRec(e['message']) ? e['message']['content'] : undefined);

/** The chat before in short, when it went with this message (`chat new --carry`). */
const carriedBy = (e: Entry | undefined): string[] => {
	const content = e && contentOf(e);
	return Array.isArray(content) ? content.filter(isRec).flatMap(b => (typeof b['text'] === 'string' && isCarry(b['text']) ? [b['text']] : [])) : [];
};

const turnWords = (t: Turn): CarryLine[] => [
	...carriedBy(t.entries[0]).map(text => ({role: 'note' as const, text})),
	{role: 'user', text: t.text},
	...t.entries.flatMap((e): CarryLine[] => {
		const content = e.type === 'assistant' ? contentOf(e) : undefined;
		const text = Array.isArray(content) ? content.filter(isRec).flatMap(b => (b['type'] === 'text' ? [String(b['text'] ?? '')] : [])).join('\n') : '';
		return text.trim() === '' ? [] : [{role: 'assistant', text}];
	}),
];

const turnText = (t: Turn): string =>
	t.entries
		.flatMap((e): string[] => {
			const content = contentOf(e);
			if (e.uuid === t.uuid) return [...carriedBy(e), `User: ${t.text}`];
			if (!Array.isArray(content) || e['isMeta'] === true) return [];
			return content.filter(isRec).flatMap((b): string[] => {
				if (e.type === 'assistant' && b['type'] === 'text') return [`You: ${String(b['text'] ?? '')}`];
				if (e.type === 'assistant' && b['type'] === 'tool_use') return [`You called ${String(b['name'])}: ${JSON.stringify(b['input'] ?? {})}`];
				if (e.type === 'user' && b['type'] === 'tool_result') return [`Result: ${textOf(b['content'])}`];
				return [];
			});
		})
		.join('\n\n');

const agentOf = (e: Entry): string | undefined => {
	const id = isRec(e['toolUseResult']) ? e['toolUseResult']['agentId'] : undefined;
	return typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined;
};

/** The chats of the subagents that only erased messages started. */
function forgetAgents({turns}: Transcript, gone: ReadonlySet<string>, dir: string): void {
	const agents = (of: readonly Turn[]): string[] => of.flatMap(t => t.entries.flatMap(e => agentOf(e) ?? []));
	const kept = new Set(agents(turns.filter(t => !gone.has(t.uuid))));
	for (const id of agents(turns.filter(t => gone.has(t.uuid)))) {
		if (!kept.has(id)) for (const end of ['jsonl', 'meta.json', 'prefix.json']) rmSync(path.join(dir, `agent-${id}.${end}`), {force: true});
	}
}

export type Load = {cacheTtlMs: number; limit?: number};

export type ChatSegments = {
	call(id: string, args: Record<string, unknown>): ToolResult;
	/** What the chat holds, in words: for a summary of it. */
	said(id: string): CarryLine[];
	/** The changes are worth a new process of Claude Code now. */
	due(id: string, load: Load): boolean;
	/** Writes them into the transcript, when they are due; only while no process of Claude Code has the chat. */
	apply(id: string, load: Load): void;
	/** About how many tokens leave the context with them. */
	leaves(id: string): number;
	/** A copy of a divided chat, up to entry `until`; undefined when it is not divided (Claude Code copies it itself). */
	copy(id: string, until?: string): string | undefined;
};

export function createChatSegments(deps: {dataDir: string; configDir: string; projectDir: string; log: Logger; now?: () => number}): ChatSegments {
	const {configDir, projectDir, log} = deps;
	const store = new SegmentStore(path.join(deps.dataDir, 'segments'), log);
	const now = deps.now ?? Date.now;
	const fileOf = (id: string): string => transcriptFile(configDir, projectDir, id);
	const read = (id: string): Transcript => readTranscript(readFileSync(fileOf(id), 'utf8'), promptIn);
	const quietly = <T>(what: string, otherwise: T, run: () => T): T => {
		try {
			return run();
		} catch (err) {
			// The chat goes on as it was.
			log.warn(what, {errClass: errClass(err)});
			return otherwise;
		}
	};
	const pending = (t: Transcript, state: SegmentState) => {
		const view = viewOf(segmentsOf(t.turns, state.marks));
		return {view, ...pendingOf(t.turns, view.hidden)};
	};
	const ready = (t: Transcript, state: SegmentState, load: Load): boolean => {
		const {view, leaves, returns} = pending(t, state);
		if (leaves === 0 && returns === 0 && view.gone.size === 0) return false;
		const cold = t.answeredAt === undefined || now() - t.answeredAt > load.cacheTtlMs;
		return takesOver({force: state.force === true, cold, leaves, ...(t.context !== undefined && {context: t.context}), ...(load.limit !== undefined && {limit: load.limit})});
	};

	return {
		call: (id, args) => {
			const t = read(id);
			const result = callSegments(args, {
				source: {turns: () => t.turns, text: uuids => t.turns.filter(turn => uuids.includes(turn.uuid)).map(turnText).join('\n\n')},
				state: store.read(id),
				save: state => store.write(id, state),
			});
			log.info('segments', {action: String(args['action']).slice(0, 10), ok: result.isError !== true});
			return result;
		},
		said: id => {
			const t = read(id);
			const {hidden, stubs} = viewOf(segmentsOf(t.turns, store.read(id)?.marks ?? []));
			const notes = new Map(stubs.map(s => [s.at, s.text]));
			// What Claude Code itself made of everything before it.
			const compacted = t.chain.filter(e => e['isCompactSummary'] === true).map(e => ({role: 'note' as const, text: textOf(contentOf(e))}));
			return [
				...compacted,
				...t.turns.flatMap((turn): CarryLine[] => {
					const note = notes.get(turn.uuid);
					return [...(note === undefined ? [] : [{role: 'note' as const, text: note}]), ...(hidden.has(turn.uuid) ? [] : turnWords(turn))];
				}),
			];
		},
		due: (id, load) =>
			quietly('segments not read', false, () => {
				const state = store.read(id);
				return state !== undefined && ready(read(id), state, load);
			}),
		apply: (id, load) =>
			quietly('segments not taken over', undefined, () => {
				const state = store.read(id);
				if (!state) return;
				const file = fileOf(id);
				const {size, mtimeMs, mode} = statSync(file);
				const t = read(id);
				if (!ready(t, state, load)) return;
				const {view, leaves, returns} = pending(t, state);
				const text = withView(t, {...view, copyMark: UNFOLDED_MARK, copyText: UNFOLDED_AGAIN});
				const since = statSync(file);
				if (since.size !== size || since.mtimeMs !== mtimeMs) return log.info('segments wait: the transcript is being written');
				if (text !== undefined) writeFileAtomicSync(file, text, {mode: mode & 0o777});
				if (state.force || view.gone.size > 0) store.write(id, settled(state, view.gone));
				if (view.gone.size > 0) forgetAgents(t, view.gone, path.join(path.dirname(file), id, 'subagents'));
				log.info('segments taken over', {leaves, returns, erased: view.gone.size, context: t.context});
			}),
		leaves: id =>
			quietly('segments not read', 0, () => {
				const state = store.read(id);
				return state ? pending(read(id), state).leaves : 0;
			}),
		copy: (id, until) =>
			quietly('divided chat not copied', undefined, () => {
				if (!store.read(id)) return undefined;
				const lines = readFileSync(fileOf(id), 'utf8').split('\n').filter(l => l !== '');
				const end = until === undefined ? lines.length : lines.findIndex(l => (JSON.parse(l) as Entry).uuid === until) + 1;
				if (end === 0) return undefined;
				const next = randomUUID();
				writeFileAtomicSync(fileOf(next), `${lines.slice(0, end).join('\n').replaceAll(`"sessionId":"${id}"`, `"sessionId":"${next}"`)}\n`, {mode: statSync(fileOf(id)).mode & 0o777});
				store.carry(id, next, true);
				// The files as they were before the messages, for a rewind.
				const kept = path.join(configDir, 'file-history');
				if (existsSync(path.join(kept, id))) cpSync(path.join(kept, id), path.join(kept, next), {recursive: true});
				return next;
			}),
	};
}

/** The tool for Claude; `id` is the chat it is called in. */
export function createSegmentsServer({sdk, segments, id, log}: {sdk: ConsoleSdk; segments: ChatSegments; id: () => string | undefined; log: Logger}): ReturnType<ConsoleSdk['createSdkMcpServer']> {
	const {z} = sdk;
	const fail = (text: string): ToolResult => ({content: [{type: 'text', text}], isError: true});
	const {description, inputSchema} = segmentsSpec;
	const fields = (inputSchema as {properties: {parts: {description: string; items: {properties: Record<'from' | 'title' | 'summary', {description: string}>}}}}).properties.parts;
	const {from, title, summary} = fields.items.properties;
	const tool = sdk.tool(
		SEGMENTS_TOOL,
		description,
		{
			action: z.enum(['list', 'split', 'fold', 'unfold', 'delete']),
			parts: z
				.array(z.object({from: z.number().int().min(1).describe(from.description), title: z.string().optional().describe(title.description), summary: z.string().optional().describe(summary.description)}))
				.max(100)
				.optional()
				.describe(fields.description),
		},
		async (args): Promise<ToolResult> => {
			const session = id();
			if (session === undefined) return fail('The chat has no messages yet.');
			try {
				return segments.call(session, args);
			} catch (err) {
				log.warn('segments tool failed', {errClass: errClass(err)});
				return fail('The segments of the chat could not be read.');
			}
		},
		{annotations: {readOnlyHint: true}},
	);
	return sdk.createSdkMcpServer({name: SEGMENTS_SERVER, version: '1.0.0', tools: [tool], alwaysLoad: true});
}
