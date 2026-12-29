import type {Logger} from '../../../../../src/api.js';
import type {AuditEntry, CancelCause, ChatEvent, PermissionDecision, PermissionRequest} from '../../deps/chat.js';
import {MAX_QUEUE} from '../permission.js';

type Entry = {
	req: PermissionRequest;
	resolve: (d: PermissionDecision) => void;
	// The Claude Code process that asked.
	handle: object | undefined;
	detach: () => void;
	at: number;
};

const MAX_APPROVED = 100;

const toolNameOf = (req: PermissionRequest): string => (req.kind === 'tool' ? req.toolName : 'AskUserQuestion');

const summaryOf = (req: PermissionRequest): string => {
	const raw =
		req.kind === 'question'
			? `${req.questions.length} question(s)`
			: req.path !== undefined
				? req.resolvedPath === undefined
					? req.path
					: `${req.path} -> ${req.resolvedPath}`
				: typeof req.input.command === 'string'
					? req.input.command
					: '';
	return raw.replace(/\s+/g, ' ').trim();
};

const outcomeOf = (req: PermissionRequest, d: PermissionDecision): AuditEntry['outcome'] => {
	switch (d.kind) {
		case 'allow':
			return 'allowed';
		case 'answers':
			return 'answered';
		case 'deny':
			return req.kind === 'question' ? 'dismissed' : 'denied';
		case 'cancel':
			return 'cancelled';
	}
};

export type ApprovalsDeps = {
	/** Why nothing may be asked now. */
	refusal(): CancelCause | undefined;
	handle(): object | undefined;
	/** Stops the clock of the turn while the user reads; the result starts it again. */
	hold(): () => void;
	answered(toolUseId: string): void;
	emit(e: ChatEvent): void;
	redact(text: string): string;
	log: Logger;
	saved?: readonly string[];
	onRemember?: (key: string) => void;
};

/** The questions of a chat that wait for the user, and what the user allowed for good. */
export class Approvals {
	readonly #d: ApprovalsDeps;
	readonly #queue: Entry[] = [];
	readonly #approved = new Set<string>();
	readonly #saved: Set<string>;
	#hold: (() => void) | undefined;

	constructor(deps: ApprovalsDeps) {
		this.#d = deps;
		this.#saved = new Set(deps.saved ?? []);
	}

	get waiting(): readonly PermissionRequest[] {
		return this.#queue.map(e => e.req);
	}

	/** Forgets what was allowed for this session only. */
	clear(): void {
		this.#approved.clear();
	}

	answer(id: string, decision: PermissionDecision): boolean {
		const entry = this.#queue.find(e => e.req.id === id);
		if (!entry) return false;
		if (decision.kind === 'answers' && entry.req.kind !== 'question') return false;
		if (decision.kind === 'allow' && entry.req.kind !== 'tool') return false;
		this.#settle(entry, decision);
		return true;
	}

	hasApproved(key: string): boolean {
		return this.#approved.has(key) || this.#saved.has(key);
	}

	forget(key: string): void {
		this.#approved.delete(key);
		this.#saved.delete(key);
	}

	remember(key: string): void {
		if (!this.#saved.has(key)) {
			this.#saved.add(key);
			this.#d.onRemember?.(key);
		}
		this.#approved.delete(key);
		if (this.#approved.size >= MAX_APPROVED) {
			const oldest = this.#approved.values().next().value;
			if (oldest !== undefined) this.#approved.delete(oldest);
		}
		this.#approved.add(key);
	}

	audit(entry: AuditEntry): void {
		this.#d.log.info('permission audit', {outcome: entry.outcome, tool: entry.toolName});
		this.#d.emit({type: 'audit', entry: {...entry, summary: this.#d.redact(entry.summary)}});
	}

	request(req: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> {
		const cancelNow = (cause: CancelCause): Promise<PermissionDecision> => {
			this.#d.log.info('permission cancelled', {tool: toolNameOf(req), cause, queued: false});
			this.audit({outcome: 'cancelled', toolName: toolNameOf(req), summary: summaryOf(req)});
			return Promise.resolve({kind: 'cancel', cause});
		};
		const refusal = this.#d.refusal();
		if (refusal) return cancelNow(refusal);
		if (signal.aborted) return cancelNow('aborted');
		if (this.#queue.length >= MAX_QUEUE) return cancelNow('replaced');

		return new Promise<PermissionDecision>(resolve => {
			const onAbort = () => {
				const e = this.#queue.find(x => x.req.id === req.id);
				if (e) this.#settle(e, {kind: 'cancel', cause: 'aborted'});
			};
			signal.addEventListener('abort', onAbort, {once: true});
			const entry: Entry = {
				req,
				resolve,
				handle: this.#d.handle(),
				detach: () => signal.removeEventListener('abort', onAbort),
				at: Date.now(),
			};
			this.#queue.push(entry);
			this.#d.log.info('permission requested', {tool: toolNameOf(req), kind: req.kind, queued: this.#queue.length});
			if (this.#queue.length === 1) this.#hold = this.#d.hold();
			this.#d.emit({type: 'permission-requested', request: req, pending: this.#queue.length});
		});
	}

	#settle(entry: Entry, decision: PermissionDecision): void {
		const i = this.#queue.indexOf(entry);
		if (i < 0) return;
		this.#queue.splice(i, 1);
		entry.detach();
		const tool = toolNameOf(entry.req);
		this.#d.log.info('permission resolved', {
			tool,
			kind: entry.req.kind,
			decision: decision.kind,
			...(decision.kind === 'allow' && {always: decision.always === true}),
			...(decision.kind === 'cancel' && {cause: decision.cause}),
			ms: Date.now() - entry.at,
		});
		if (entry.req.kind === 'tool') this.#d.answered(entry.req.id);
		this.#d.emit({type: 'permission-resolved', id: entry.req.id, pending: this.#queue.length});
		this.audit({outcome: outcomeOf(entry.req, decision), toolName: tool, summary: summaryOf(entry.req)});
		if (this.#queue.length === 0) {
			const release = this.#hold;
			this.#hold = undefined;
			release?.();
		}
		entry.resolve(decision);
	}

	cancelAll(cause: CancelCause, handle?: object): void {
		for (const entry of [...this.#queue]) {
			if (handle && entry.handle !== handle) continue;
			this.#settle(entry, {kind: 'cancel', cause});
		}
	}
}
