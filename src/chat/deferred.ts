import type {PermissionDecision, PermissionRequest} from '../deps/chat.js';
import {sanitizeBlock, sanitizeText} from '../deps/core.js';
import {CONSOLE_SERVER_NAME} from '../deps/chat.js';
import type {PermissionPrompter} from './permission.js';

// Deferred decisions (auto mode): what would ask the user — a tool call that needs approval, a question, a console
// command's confirmation — is not asked at once. The model gets a "deferred" answer and goes on with other work; the
// requests pile up here, and when it cannot go on without the user it calls the resolve tool, which puts them all to
// the user in one batch. An approved call is granted once: the model makes the same call again and it goes through.

export const RESOLVE_DEFERRED_NAME = 'resolve_deferred';
export const RESOLVE_DEFERRED_TOOL = `mcp__${CONSOLE_SERVER_NAME}__${RESOLVE_DEFERRED_NAME}`;
export const DEFERRED_MAX = 16;
const SUMMARY_MAX = 200;
const ANSWER_MAX = 500;

export const RESOLVE_DEFERRED_DESCRIPTION =
	'Auto mode defers what needs the user (a tool call that needs approval, AskUserQuestion, a console command\'s confirmation) instead of asking at once. ' +
	'This tool puts every deferred request to the user in one batch and returns their decisions: an approved call is to be made again exactly as before (it then goes through once), a denied one is not retried, a question comes back with its answer. ' +
	'Call it only when you cannot go on without those decisions, or before you end your turn while anything is still deferred; not after every deferral.';

export const deferredMessage = (n: number, what: 'call' | 'question' | 'command'): string => {
	const retry =
		what === 'question'
			? 'its answer comes back from the batch'
			: what === 'command'
				? 'if the user approves, run the same console line again and it goes through'
				: 'if the user approves, make exactly the same call again and it goes through';
	return (
		`Deferred as #${n}: in auto mode the user decides in batches, not one by one. ` +
		`Go on with the work that does not depend on it (for a question, you may proceed on a stated assumption you can revise); ${retry}. ` +
		`When you cannot go on without the user, or before ending your turn, call ${RESOLVE_DEFERRED_TOOL} once to put everything deferred to the user.`
	);
};

export const DEFERRED_FULL_MESSAGE = `Too many requests are deferred already: call ${RESOLVE_DEFERRED_TOOL} now to put them to the user, then make this call again.`;

type Item = {
	n: number;
	key: string;
	what: 'call' | 'question' | 'command';
	summary: string;
	req: PermissionRequest;
};

export type Deferred = {
	/** The number the request is deferred as, or undefined when the batch is full. The same key twice keeps one item. */
	add(p: Omit<Item, 'n'>): number | undefined;
	/** The user's approval of this key from a batch (used up by the call), or undefined. */
	take(key: string): Extract<PermissionDecision, {kind: 'allow'}> | undefined;
	pending(): number;
	resolve(prompter: PermissionPrompter, signal: AbortSignal): Promise<string>;
};

const one = (s: string, max: number): string => sanitizeText(sanitizeBlock(s).replace(/\s+/g, ' ').trim(), max);

export function summarize(req: PermissionRequest): string {
	if (req.kind === 'question') return one(req.questions.map(q => q.question).join(' / '), SUMMARY_MAX);
	const i = req.input;
	const s = (v: unknown): string => (typeof v === 'string' ? v : '');
	switch (req.toolName) {
		case 'Bash':
			return `Bash: ${one(s(i.command), SUMMARY_MAX)}`;
		case 'Edit':
		case 'Write':
		case 'Read':
		case 'Grep':
			return `${req.toolName}: ${one(req.path ?? (s(i.file_path) || s(i.path)), SUMMARY_MAX)}`;
		case 'WebFetch':
			return `WebFetch: ${one(s(i.url), SUMMARY_MAX)}`;
		case 'Command':
			return `Console: ${one(s(i.command), SUMMARY_MAX)}`;
		default:
			return one(req.toolName, SUMMARY_MAX);
	}
}

export function createDeferred(): Deferred {
	let items: Item[] = [];
	const grants = new Map<string, Extract<PermissionDecision, {kind: 'allow'}>[]>();
	let next = 0;
	let resolving: Promise<string> | undefined;

	const run = async (prompter: PermissionPrompter, signal: AbortSignal): Promise<string> => {
		const batch = items;
		items = [];
		if (batch.length === 0) return 'Nothing is deferred.';
		const lines: string[] = [];
		let stopped = false;
		for (const item of batch) {
			if (stopped || signal.aborted) {
				items.push(item);
				continue;
			}
			let d: PermissionDecision;
			try {
				d = await prompter.request(item.req, signal);
			} catch {
				d = {kind: 'cancel', cause: 'aborted'};
			}
			const head = `#${item.n} ${item.summary}`;
			if (d.kind === 'cancel') {
				// The user left the batch: this one and the rest stay deferred.
				items.push(item);
				stopped = true;
				continue;
			}
			if (item.req.kind === 'question') {
				if (d.kind === 'answers') {
					const answers = item.req.questions.map(q => {
						const raw = Object.hasOwn(d.answers, q.question) ? d.answers[q.question] : undefined;
						const a = typeof raw === 'string' ? one(raw, ANSWER_MAX) : '';
						return `"${one(q.question, SUMMARY_MAX)}" = ${a === '' ? '(no answer)' : `"${a}"`}`;
					});
					lines.push(`${head}: answered: ${answers.join('; ')}`);
				} else lines.push(`${head}: the user dismissed the question without answering.`);
				continue;
			}
			if (d.kind === 'allow') {
				grants.set(item.key, [...(grants.get(item.key) ?? []), d]);
				lines.push(
					item.what === 'command'
						? `${head}: approved: run the same console line again now.`
						: `${head}: approved: make exactly the same call again now.`,
				);
			} else {
				const reason = d.kind === 'deny' && d.reason !== undefined ? one(d.reason, ANSWER_MAX) : '';
				lines.push(`${head}: denied; do not retry it or work around it.${reason === '' ? '' : ` User's reason: ${reason}`}`);
			}
		}
		if (items.length > 0) {
			lines.push(
				`${items.length} request${items.length === 1 ? ' is' : 's are'} still deferred (the user left the batch: ${items.map(i => `#${i.n}`).join(', ')}).`,
			);
		}
		return lines.join('\n');
	};

	return {
		add: p => {
			const same = items.find(i => i.key === p.key);
			if (same) return same.n;
			if (items.length >= DEFERRED_MAX) return undefined;
			const item = {...p, n: ++next};
			items.push(item);
			return item.n;
		},
		take: key => {
			const list = grants.get(key);
			const d = list?.shift();
			if (list?.length === 0) grants.delete(key);
			return d;
		},
		pending: () => items.length,
		resolve: (prompter, signal) => {
			// One batch at a time: a second call (a subagent's) waits for the first and then resolves what is left.
			const prev = resolving ?? Promise.resolve('');
			// quiet: the batch before told its own caller
			const mine = prev.catch(() => '').then(() => run(prompter, signal));
			resolving = mine;
			return mine;
		},
	};
}

// The key a request is granted by: the tool and its exact input (but its free-text description), so only the same
// call goes through.
export function deferKey(toolName: string, input: unknown): string {
	const plain =
		typeof input === 'object' && input !== null && !Array.isArray(input)
			? Object.fromEntries(Object.entries(input).filter(([k]) => k !== 'description'))
			: input;
	return `${toolName}\0${stable(plain)}`;
}

function stable(v: unknown): string {
	if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
	if (typeof v === 'object' && v !== null) {
		const r = v as Record<string, unknown>;
		return `{${Object.keys(r)
			.sort()
			.map(k => `${JSON.stringify(k)}:${stable(r[k])}`)
			.join(',')}}`;
	}
	return JSON.stringify(v) ?? 'null';
}
