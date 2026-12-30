import {randomUUID} from 'node:crypto';

// Which part of a chat Claude Code sends to the model is decided by its transcript: it starts at the last entry and follows
// `parentUuid` back. So a stretch of the chat is taken out of the context by a parent link that passes it, and put back by
// the old link. The entries themselves stay in the file, for the user's history and for the way back, unless they are erased.

export type Entry = Record<string, unknown> & {uuid?: string; parentUuid?: string | null; type?: string};

/** One message of the user with all that followed it, up to the next. */
export type Turn = {uuid: string; text: string; tokens: number; entries: Entry[]; /** It is not in the context. */ out: boolean};

/** What stands where a folded stretch was; `at` is the message it begins with. */
export type Stub = {at: string; text: string};

export type View = {
	/** Messages out of the context. */
	hidden: ReadonlySet<string>;
	/** The hidden messages that are erased with all that followed them. */
	gone: ReadonlySet<string>;
	stubs: readonly Stub[];
	/** Tool results with this in front are copies of a stretch that has its own place: only a line is left of them. */
	copyMark: string;
	copyText: string;
};

// Fields of yena's own in the entries; Claude Code keeps what it does not know.
const PARENT = 'yenaParent';
const STUB = 'yenaStub';
// The thinking after a changed place. The API refuses it there (it is bound to what stood before it), and Claude Code passes
// over entries of a type it does not know.
export const OLD_THINKING = 'yena-thinking';

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const messageOf = (e: Entry): Record<string, unknown> => (isRec(e['message']) ? e['message'] : {});
const blocksOf = (e: Entry): Record<string, unknown>[] => {
	const c = messageOf(e)['content'];
	return Array.isArray(c) ? c.filter(isRec) : [];
};
const isThinking = (e: Entry): boolean => {
	const blocks = e.type === 'assistant' ? blocksOf(e) : [];
	return blocks.length > 0 && blocks.every(b => b['type'] === 'thinking' || b['type'] === 'redacted_thinking');
};

// The instructions and tools as they were first sent. It is no message, and without it Claude Code writes them anew, which
// costs the cache of all of it.
const isSnapshot = (e: Entry): boolean => e.type === 'attachment' && isRec(e['attachment']) && e['attachment']['type'] === 'prompt_snapshot';

export type Transcript = {
	/** The lines of the file, one that cannot be read as its text. */
	lines: (Entry | string)[];
	/** From the first entry to the last, by the links Claude Code made. */
	chain: Entry[];
	turns: Turn[];
	/** How large the context was at the last answer. */
	context: number | undefined;
	/** When the model last answered. */
	answeredAt: number | undefined;
};

// A character is about a quarter of a token.
const sizeOf = (e: Entry): number => {
	// Claude Code's own notes come again when they leave.
	if (e.type !== 'user' && e.type !== 'assistant') return 0;
	const c = messageOf(e)['content'];
	if (typeof c === 'string') return c.length / 4;
	// A picture is no text: about what the API counts for one.
	return blocksOf(e).reduce((n, b) => n + (b['type'] === 'image' ? 1500 : JSON.stringify(b).length / 4), 0);
};

const usedBy = (e: Entry): number | undefined => {
	const u = messageOf(e)['usage'];
	if (!isRec(u)) return undefined;
	const n = ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'].reduce((sum, k) => sum + (typeof u[k] === 'number' ? (u[k] as number) : 0), 0);
	return n > 0 ? n : undefined;
};

/** `promptOf`: the text of a message of the user, undefined for any other entry. */
export function readTranscript(text: string, promptOf: (e: Entry) => string | undefined): Transcript {
	const lines = text
		.split('\n')
		.filter(l => l !== '')
		.map((l): Entry | string => {
			try {
				const e: unknown = JSON.parse(l);
				return isRec(e) ? (e as Entry) : l;
			} catch {
				// quiet: a line cut by a crash; it is written back as it is
				return l;
			}
		});
	const main = lines.filter((l): l is Entry => typeof l !== 'string' && typeof l.uuid === 'string' && l['isSidechain'] !== true);
	const byId = new Map(main.map(e => [e.uuid!, e]));
	const chain: Entry[] = [];
	const seen = new Set<string>();
	let at = main.filter(e => e.type !== OLD_THINKING).at(-1);
	while (at && !seen.has(at.uuid!)) {
		seen.add(at.uuid!);
		chain.unshift(at);
		const own = at[PARENT];
		// A copy of the chat may have been made without the hidden entries: there the new link is all there is.
		at = (typeof own === 'string' ? byId.get(own) : undefined) ?? (own === null ? undefined : byId.get(at.parentUuid ?? ''));
	}
	const seenByModel = new Set<string>();
	for (let e = chain.at(-1); e && !seenByModel.has(e.uuid!); e = byId.get(e.parentUuid ?? '')) seenByModel.add(e.uuid!);
	const turns: Turn[] = [];
	const starts = new Map<string, string>();
	for (const e of chain) {
		const prompt = e[STUB] === undefined ? promptOf(e) : undefined;
		if (prompt !== undefined) starts.set(e.uuid!, prompt);
	}
	// By their place in the file: parallel calls stand beside the chain.
	const first = chain[0] === undefined ? 0 : main.indexOf(chain[0]);
	for (const e of main.slice(Math.max(0, first))) {
		const prompt = starts.get(e.uuid!);
		if (prompt !== undefined) turns.push({uuid: e.uuid!, text: prompt, tokens: 0, entries: [], out: !seenByModel.has(e.uuid!)});
		const turn = turns.at(-1);
		if (!turn || e[STUB] !== undefined) continue;
		turn.entries.push(e);
		if (e.type !== OLD_THINKING) turn.tokens += sizeOf(e);
	}
	for (const t of turns) t.tokens = Math.round(t.tokens);
	const answer = main.filter(e => e.type === 'assistant' && usedBy(e) !== undefined).at(-1);
	const answered = answer ? Date.parse(String(answer['timestamp'])) : NaN;
	return {lines, chain, turns, context: answer && usedBy(answer), answeredAt: Number.isFinite(answered) ? answered : undefined};
}

const stubText = (e: Entry): string => String(messageOf(e)['content'] ?? '');

const blank = (e: Entry, view: View): Entry => {
	if (e.type !== 'user') return e;
	let changed = false;
	const content = blocksOf(e).map(b => {
		if (b['type'] !== 'tool_result') return b;
		const c = b['content'];
		const text = typeof c === 'string' ? c : Array.isArray(c) && isRec(c[0]) ? c[0]['text'] : undefined;
		if (typeof text !== 'string' || !text.startsWith(view.copyMark)) return b;
		changed = true;
		return {...b, content: [{type: 'text', text: view.copyText}]};
	});
	return changed ? {...e, message: {...messageOf(e), content}} : e;
};

/** The entry that stood before this one when it was written. */
export const ownParent = (e: Entry): string | null => (e[PARENT] === undefined ? (e.parentUuid ?? null) : (e[PARENT] as string | null));

const linked = (e: Entry, parent: string | null): Entry => {
	const own = ownParent(e);
	if (parent === (e.parentUuid ?? null)) return e;
	const {[PARENT]: _, ...rest} = e;
	return parent === own ? {...rest, parentUuid: parent} : {...rest, parentUuid: parent, [PARENT]: own};
};

/** Without the erased messages: what is left links to what is left. */
function erased(lines: readonly (Entry | string)[], turns: readonly Turn[], gone: ReadonlySet<string>): (Entry | string)[] {
	const before = new Map(turns.flatMap(t => (gone.has(t.uuid) ? t.entries.filter(e => !isSnapshot(e)).map(e => [e.uuid!, ownParent(e)] as const) : [])));
	const texts = new Set(turns.flatMap(t => (gone.has(t.uuid) ? [t.text] : [])));
	const left = (id: string | null): string | null => {
		let at = id;
		for (let n = 0; at !== null && before.has(at) && n <= before.size; n++) at = before.get(at)!;
		return at;
	};
	let after = false;
	return lines.flatMap((l): (Entry | string)[] => {
		if (typeof l === 'string') return [l];
		if (l.uuid === undefined) {
			// What Claude Code notes beside the chat: the files as they were before a message, the message as it waited in the
			// queue, the last message as of an entry.
			const of = l['messageId'];
			const leaf = l['leafUuid'];
			const about = (typeof of === 'string' && gone.has(of)) || (typeof leaf === 'string' && before.has(leaf));
			return about || (l.type === 'queue-operation' && texts.has(String(l['content']))) || (l.type === 'last-prompt' && texts.has(String(l['lastPrompt']))) ? [] : [l];
		}
		if (before.has(l.uuid)) {
			after = true;
			return [];
		}
		if (l.parentUuid === undefined) return [l];
		const {[PARENT]: _, ...rest} = l;
		const parent = left(l.parentUuid);
		const own = left(ownParent(l));
		// A folded stretch behind it will not come back to what stood before its thinking.
		return [{...rest, ...(after && isThinking(l) && {type: OLD_THINKING}), parentUuid: parent, ...(own !== parent && {[PARENT]: own})}];
	});
}

/** The transcript with this view; undefined when it has it already. */
export function withView({lines, chain, turns}: Transcript, view: View): string | undefined {
	const prompts = new Set(turns.map(t => t.uuid));
	const stubAt = new Map(view.stubs.map(s => [s.at, s.text]));
	const oldStubs = new Map(lines.flatMap(l => (typeof l !== 'string' && typeof l[STUB] === 'string' && !chain.includes(l) ? [[l[STUB] as string, l] as const] : [])));
	const next = new Map<string, Entry>();
	const before = new Map<string, Entry[]>();
	let parent: string | null = null;
	let hidden = false;
	let waiting: Entry[] = [];
	// From the first place that differs from what the model has seen.
	let changed = false;
	for (const [i, was] of chain.entries()) {
		if (prompts.has(was.uuid!)) {
			hidden = view.hidden.has(was.uuid!);
			const text = stubAt.get(was.uuid!);
			if (text !== undefined) {
				const old = oldStubs.get(was.uuid!);
				const {[PARENT]: _, ...rest} = was;
				const kept = old !== undefined && stubText(old) === text ? old : undefined;
				if (!kept || (kept.parentUuid ?? null) !== parent) changed = true;
				const stub: Entry = {...(kept ?? {...rest, uuid: randomUUID(), isMeta: true, [STUB]: was.uuid, message: {role: 'user', content: text}}), parentUuid: parent};
				waiting.push(stub);
				parent = stub.uuid!;
			}
		}
		if (hidden && !isSnapshot(was)) {
			// With its old link the chat can still be continued from here.
			next.set(was.uuid!, linked(was, ownParent(was)));
			continue;
		}
		const e = blank(was, view);
		if (e !== was) changed = true;
		// The link of the first entry ends the chain; it stays unless what stood before it moved.
		const link = i === 0 && parent === null ? (e.parentUuid ?? null) : parent;
		if (link !== (was.parentUuid ?? null)) changed = true;
		if (changed && isThinking(e)) {
			next.set(e.uuid!, {...e, type: OLD_THINKING});
			continue;
		}
		if (was.type === OLD_THINKING) continue;
		next.set(e.uuid!, linked(e, link));
		if (waiting.length > 0) {
			before.set(e.uuid!, waiting);
			waiting = [];
		}
		parent = e.uuid!;
	}
	const chained = new Set(chain);
	const out = lines.flatMap((l): (Entry | string)[] => {
		if (typeof l === 'string') return [l];
		if (l[STUB] !== undefined && !chained.has(l)) return [];
		const own = typeof l.uuid === 'string' && chained.has(l) ? (next.get(l.uuid) ?? l) : l;
		// Thinking beside the chain (parallel calls) goes the same way as the message it belongs to.
		return [...(l.uuid === undefined ? [] : (before.get(l.uuid) ?? [])), own];
	});
	const left = view.gone.size > 0 ? erased(out, turns, view.gone) : out;
	const text = left.map(l => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n';
	const same = left.length === lines.length && left.every((l, i) => l === lines[i] || (typeof l !== 'string' && typeof lines[i] !== 'string' && JSON.stringify(l) === JSON.stringify(lines[i])));
	return same ? undefined : text;
}
