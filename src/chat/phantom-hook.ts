import path from 'node:path';
import type {HookCallback, HookCallbackMatcher, HookEvent, HookInput, HookJSONOutput} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../src/api.js';
import type {Phantom, Taken} from '../deps/phantom.js';
import {classifyEditTarget, type Scope} from '../policy.js';

// Phantom comments (the phantom module) in Claude Code's file tools: a Read shows them, an Edit or a Write has them
// taken out of its input before anything is asked or written, and they are saved once the file was written.
// These hooks run beside the policy hook and decide nothing: `updatedInput` goes without a permissionDecision, so
// the rules, the prompts and the modes see the cleaned input and hold as ever. The one refusal is of an input that
// would put a phantom comment on disk, or has nothing left to change.

type Hooks = Partial<Record<HookEvent, HookCallbackMatcher[]>>;
type Pending = {file: string; text: string; taken: Taken[]; old?: string};

const PENDING_MAX = 200;
const nothing: HookJSONOutput = {continue: true};

const refuse = (reason: string): HookJSONOutput => ({
	hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason},
});
const tell = (event: 'PostToolUse' | 'PostToolBatch', additionalContext: string): HookJSONOutput => ({hookSpecificOutput: {hookEventName: event, additionalContext}});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export function phantomHooks(phantom: Phantom, scope: Scope, log: Logger): Hooks {
	const {notes, mark} = phantom;
	const pending = new Map<string, Pending>();
	const fileOf = (args: Record<string, unknown>): string | undefined =>
		typeof args.file_path === 'string' && args.file_path !== '' ? path.resolve(scope.roots[0] ?? '/', args.file_path) : undefined;

	const save = async (p: Pending, original?: string): Promise<string> => {
		try {
			const saved = await notes.place(p.file, {text: p.text, taken: p.taken, by: 'claude', ...(p.old !== undefined && {old: p.old}), ...(original !== undefined && {original})});
			return `Phantom comments saved: ${saved.map(s => `${s.id} over line ${s.line}`).join(', ')}. They are not in the file.`;
		} catch (err) {
			log.warn('phantom notes not saved', {err});
			return `${messageOf(err)}. The file has no phantom comments in it; leave them again with the console line "phantom add <file>:<line> <text>".`;
		}
	};

	const before: HookCallback = async input => {
		if (input.hook_event_name !== 'PreToolUse') return nothing;
		const args = isRecord(input.tool_input) ? input.tool_input : {};
		const key = input.tool_name === 'Write' ? 'content' : 'new_string';
		const file = fileOf(args);
		const raw = args[key];
		if (file === undefined || typeof raw !== 'string' || !raw.includes(mark)) return nothing;
		try {
			// Reads the file for lines with a mark of their own, so only where the chat may write.
			if ((await classifyEditTarget(file, scope)).startsWith('deny')) return nothing;
			const r = await notes.take(file, raw);
			if (r.problem !== undefined) return refuse(`${r.problem}. Nothing was written.`);
			if (r.text === raw) return nothing;
			// The policy hook judges a definition file (its frontmatter may grant tools) by the text the model wrote, so that text is never changed here.
			if (file.split(path.sep).includes('.claude')) return refuse('Files under .claude take no phantom comments. Nothing was written.');
			const old = input.tool_name === 'Edit' && typeof args.old_string === 'string' ? args.old_string : undefined;
			const p: Pending = {file, text: r.text, taken: r.taken, ...(old !== undefined && {old})};
			if (old !== undefined && r.text === old) {
				// Claude Code refuses an edit that changes nothing, so a note alone is saved here.
				if (input.permission_mode === 'plan') return refuse('Phantom comments are not saved in plan mode.');
				return refuse(`The edit changes no code, so it was not run${r.taken.length > 0 ? `; a note alone needs no more. ${await save(p)}` : '.'}`);
			}
			if (pending.size >= PENDING_MAX) pending.delete(pending.keys().next().value as string);
			pending.set(input.tool_use_id, p);
			return {hookSpecificOutput: {hookEventName: 'PreToolUse', updatedInput: {...args, [key]: r.text}}};
		} catch (err) {
			log.warn('phantom comments not taken out', {err});
			return refuse('The phantom comments could not be taken out, so nothing was written. Try again without them.');
		}
	};

	const written: HookCallback = async input => {
		if (input.hook_event_name !== 'PostToolUse') return nothing;
		const p = pending.get(input.tool_use_id);
		pending.delete(input.tool_use_id);
		if (!p || p.taken.length === 0) return nothing;
		const out = input.tool_response;
		return tell('PostToolUse', await save(p, isRecord(out) && typeof out.originalFile === 'string' ? out.originalFile : undefined));
	};

	const read: HookCallback = async input => {
		if (input.hook_event_name !== 'PostToolUse') return nothing;
		const out = input.tool_response;
		const file = fileOf(isRecord(input.tool_input) ? input.tool_input : {});
		if (file === undefined || !isRecord(out) || out.type !== 'text' || !isRecord(out.file)) return nothing;
		const {content, startLine} = out.file;
		if (typeof content !== 'string' || typeof startLine !== 'number') return nothing;
		try {
			const shown = await notes.view(file, content, startLine);
			if (shown === undefined) return nothing;
			return {hookSpecificOutput: {hookEventName: 'PostToolUse', updatedToolOutput: {...out, file: {...out.file, content: shown}}}};
		} catch (err) {
			log.warn('phantom notes not shown', {err});
			return nothing;
		}
	};

	const bash: HookCallback = async input => {
		if (input.hook_event_name !== 'PostToolUse') return nothing;
		const command = isRecord(input.tool_input) ? input.tool_input.command : undefined;
		return typeof command === 'string' && command.includes(mark)
			? tell('PostToolUse', `This command carried ${mark}. Bash writes files as they are: if it wrote a phantom comment into one, take it out of the file and leave the note with Edit or "phantom add".`)
			: nothing;
	};

	const dropped: HookCallback = async input => {
		if ('tool_use_id' in input && typeof input.tool_use_id === 'string') pending.delete(input.tool_use_id);
		return nothing;
	};

	// Claude Code checks old_string before any hook of the call runs, so the hint comes after its refusal.
	const missed: HookCallback = async (input: HookInput) => {
		if (input.hook_event_name !== 'PostToolBatch') return nothing;
		const hit = input.tool_calls.some(c => {
			const old = c.tool_name === 'Edit' && isRecord(c.tool_input) ? c.tool_input.old_string : undefined;
			if (typeof old !== 'string' || !old.includes(mark)) return false;
			return (typeof c.tool_response === 'string' ? c.tool_response : JSON.stringify(c.tool_response ?? '')).includes('not found in file');
		});
		return hit ? tell('PostToolBatch', `An old_string held a phantom comment (${mark}). Those rows are not in the file: repeat the edit without them. The notes stay.`) : nothing;
	};

	return {
		PreToolUse: [{matcher: 'Edit|Write', hooks: [before]}],
		PostToolUse: [
			{matcher: 'Edit|Write', hooks: [written]},
			{matcher: 'Read', hooks: [read]},
			{matcher: 'Bash', hooks: [bash]},
		],
		PostToolUseFailure: [{matcher: 'Edit|Write', hooks: [dropped]}],
		PermissionDenied: [{matcher: 'Edit|Write', hooks: [dropped]}],
		PostToolBatch: [{hooks: [missed]}],
	};
}

export function joinHooks(...all: Hooks[]): Hooks {
	const out: Hooks = {};
	for (const hooks of all) for (const [event, list] of Object.entries(hooks) as Array<[HookEvent, HookCallbackMatcher[]]>) out[event] = [...(out[event] ?? []), ...list];
	return out;
}
