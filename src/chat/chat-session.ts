import {randomUUID} from 'node:crypto';
import type {Options, SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../src/api.js';
import {clip, errClass, noopLog} from '../log.js';
import {AUTH_MESSAGE, mapFailure, RESUME_MESSAGE} from '../session.js';
import type {Effort, LivePatch} from '../chat-prefs.js';
import type {ChatQueryFn, RewindResult} from '../types.js';
import type {ChatController, ChatEvent, ChatState, ContextInfo, RouteInfo, TurnOutcome, UiEvent} from '../deps/chat.js';
import type {CacheInfo} from './router.js';
import type {ProviderCommand, TaskInfo, Tier} from '../deps/chat.js';
import {InputQueue} from './input-queue.js';
import {classifyFailure, failureMessage, type FailureKind} from './limits.js';
import {checkImages, type ChatImage, type Clock, type RateLimitInfo, type SendOptions, isTimeContext, SHELL_LIMITS, systemClock} from '../deps/chat.js';
import {normalize} from './normalize.js';
import {PlanTracker} from './plan.js';
import {type PlanItem} from '../deps/chat.js';
import {MAX_DURATION_MS, TurnStats} from '../deps/chat.js';
import {type ChatUsage, subtract, UsageMeter} from '../deps/chat.js';
import {MAX_QUEUE, type PermissionPrompter, sdkPermissionMode} from './permission.js';
import {type AuditEntry, type CancelCause, type ChatMode, MODE_CYCLE, type PermissionDecision, type PermissionRequest} from '../deps/chat.js';

const FIRST_OUTPUT: ReadonlySet<UiEvent['kind']> = new Set(['text-delta', 'text', 'thinking', 'thinking-tokens', 'tool-input', 'tool-use']);

export const MAX_TURNS_MESSAGE = 'Reached the maximum number of turns for one request';

export type ChatSessionOptions = {
	query: ChatQueryFn;
	buildOptions: (abortController: AbortController, resume: string | undefined, prompter: PermissionPrompter) => Options;
	redact: (s: string) => string;
	timeoutMs?: number;
	graceMs?: number;
	initialResume?: string;
	initialMode?: ChatMode;
	savedApprovals?: readonly string[];
	onRemember?: (key: string) => void;
	log?: Logger;
	clock?: Clock;
	turnLock?: {acquire(): void; release(): void};
	idleCloseMs?: number;
	idleCompact?: {minTokens: number; afterMs: number};
	preferAccount?: () => boolean;
	// The next message needs a new Claude Code process: what the mode asks for is fixed when a process starts.
	respawn?: () => boolean;
	modeProblem?: (mode: ChatMode) => string | undefined;
	spawnedAccount?: () => {account: string; previous: string; reason: 'changed' | 'pinned'} | undefined;
	route?: (p: {text: string; signal: AbortSignal; cache: CacheInfo; started: () => void}) => Promise<RouteResult | undefined>;
	routeGuardMs?: number;
	onReset?: () => void;
	// Runs once on a fresh Claude Code process before its first message goes in; the messages wait for it (at most PREPARE_MS).
	prepare?: () => Promise<void>;
};

export type RouteApply = {model?: string | null; effort?: Effort | null};
export type RouteResult = {apply?: RouteApply; info?: RouteInfo; previous?: Tier; settled?: (applied: boolean) => void};

export const ROUTE_GUARD_MS = 10_000;
const ROUTE_APPLY_MS = 3_000;
export const PREPARE_MS = 3_000;

const within = <T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> =>
	new Promise<T>((resolve, reject) => {
		const done = (): void => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		};
		const onAbort = (): void => {
			done();
			reject(new Error('aborted'));
		};
		const timer = setTimeout(() => {
			done();
			reject(new Error('timeout'));
		}, ms);
		timer.unref?.();
		if (signal?.aborted) return onAbort();
		signal?.addEventListener('abort', onAbort, {once: true});
		p.then(
			v => {
				done();
				resolve(v);
			},
			(e: unknown) => {
				done();
				reject(e);
			},
		);
	});

type Images = readonly ChatImage[];
type Routing = {ac: AbortController; steers: {text: string; images: Images}[]; done: Promise<void>};


export type SlashCommandInfo = ProviderCommand;
export type {TaskInfo};
const MAX_TASKS = 100;
const MAX_TOOL_STARTS = 256;

const MAX_COMMANDS = 300;
export const isCommandName = (name: string): boolean => /^[A-Za-z0-9][A-Za-z0-9:._-]{0,63}$/.test(name);

type Handle = {
	q: ReturnType<ChatQueryFn>;
	input: InputQueue<SDKUserMessage>;
	ac: AbortController;
	held?: SDKUserMessage[];
};

type Pending = {outcome: TurnOutcome; error?: string};
type TurnError = {code: string; detail?: string};

type Entry = {
	req: PermissionRequest;
	resolve: (d: PermissionDecision) => void;
	handle: Handle | undefined;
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

const MAX_CONTEXT = 100_000_000;
const COLD_CACHE_MIN = 20_000;
const CONTEXT_USAGE_MS = 3000;

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

// The limit is the auto-compact point: the window minus the compaction reserve.
export function parseContextUsage(raw: unknown): {used: number; limit?: number} | undefined {
	if (typeof raw !== 'object' || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	const used = num(r['totalTokens'] ?? r['total_tokens']);
	if (used === undefined) return undefined;
	const max = num(r['rawMaxTokens'] ?? r['raw_max_tokens']);
	if (max === undefined || max <= 0) return {used};
	let buffer = 0;
	const categories = r['categories'];
	if (Array.isArray(categories)) {
		for (const c of categories.slice(0, 100)) {
			if (typeof c === 'object' && c !== null && (c as {kind?: unknown}).kind === 'buffer') buffer += num((c as {tokens?: unknown}).tokens) ?? 0;
		}
	}
	const limit = Math.min(MAX_CONTEXT, Math.round(max - buffer));
	return limit > 0 ? {used, limit} : {used};
}

const COMMAND_DESCRIPTION_CAP = 4096;
const COMMAND_HINT_CAP = 1024;

export class ChatSession implements ChatController, PermissionPrompter {
	private readonly opts: ChatSessionOptions;
	private readonly timeoutMs: number;
	private readonly graceMs: number;
	private readonly log: Logger;
	private readonly listeners = new Set<(e: ChatEvent) => void>();
	private handle: Handle | undefined;
	private _state: ChatState = 'idle';
	private _sessionId: string | undefined;
	private _model: string | undefined;
	private _needsNewSession = false;
	private _costUsd: number | undefined;
	private authFailed = false;
	private turnError: TurnError | undefined;
	private _rateLimit: RateLimitInfo | undefined;
	private readonly clock: Clock;
	private readonly toolStarts = new Map<string, number>();
	private thinkingStart: number | undefined;
	private thinkingEnd: number | undefined;
	private pending: Pending | undefined;
	private turnTimer: NodeJS.Timeout | undefined;
	private graceTimer: NodeJS.Timeout | undefined;
	private turnStartedAt = 0;
	private turnHandle: Handle | undefined;
	private turnDeadline = 0;
	private turnRemaining: number | undefined;
	private holds = 0;
	private readonly meter = new UsageMeter();
	private turnUsageFrom: ChatUsage | undefined;
	private turnPeak = 0;
	private turnColdCache: boolean | undefined;
	private stats: TurnStats | undefined;
	private turnClockStart = 0;
	private _context: ContextInfo | undefined;
	private readonly planTracker = new PlanTracker();
	private contextLimit: number | undefined;
	private lastContextMain: object | undefined;
	private compacting = false;
	private firstOutput: {at: number; warm: boolean} | undefined;
	private lockHeld = false;
	private idleTimer: NodeJS.Timeout | undefined;
	private idleCompactDone = false;
	private idleCompacting = false;
	private holdEpoch = 0;
	private permissionHold: (() => void) | undefined;
	private _mode: ChatMode = 'default';
	private _commands: SlashCommandInfo[] = [];
	private _title: string | undefined;
	private readonly _tasks = new Map<string, TaskInfo>();
	private readonly queue: Entry[] = [];
	private readonly approved = new Set<string>();
	private readonly saved = new Set<string>();
	private routing: Routing | undefined;
	private _route: RouteInfo | undefined;

	constructor(opts: ChatSessionOptions) {
		this.opts = opts;
		this.timeoutMs = opts.timeoutMs ?? 300_000;
		this.graceMs = opts.graceMs ?? 8_000;
		this.log = opts.log ?? noopLog;
		this.clock = opts.clock ?? systemClock;
		this._sessionId = opts.initialResume;
		if (opts.initialMode && MODE_CYCLE.includes(opts.initialMode)) this._mode = opts.initialMode;
		for (const key of opts.savedApprovals ?? []) this.saved.add(key);
	}

	get state(): ChatState {
		return this._state;
	}
	get sessionId(): string | undefined {
		return this._sessionId;
	}
	get model(): string | undefined {
		return this._model;
	}
	get needsNewSession(): boolean {
		return this._needsNewSession;
	}
	get costUsd(): number | undefined {
		return this._costUsd;
	}

	get rateLimit(): RateLimitInfo | undefined {
		return this._rateLimit;
	}

	get mode(): ChatMode {
		return this._mode;
	}

	get route(): RouteInfo | undefined {
		return this._route;
	}

	get context(): ContextInfo | undefined {
		return this._context;
	}

	get plan(): readonly PlanItem[] {
		return this.planTracker.items;
	}

	applyRoute(apply: RouteApply, info: RouteInfo, previous?: Tier, settled?: (applied: boolean) => void): void {
		if (this._state === 'closed') return;
		const handle = this.handle;
		if (handle) {
			void this.applyRouted(handle, apply).then(ok => settled?.(ok && !this.lost(handle)));
		} else {
			settled?.(true);
		}
		this._route = info;
		this.emit({type: 'route', route: info, ...(previous !== undefined && {previous}), source: 'command'});
	}

	applyLive(patch: LivePatch): void {
		const q = this.handle?.q;
		if (!q || this._state === 'closed') return;
		const fail = (what: string) => (error: unknown) => this.log.warn('live setting rejected', {what, err: error});
		if (patch.model !== undefined) q.setModel?.(patch.model ?? undefined).catch(fail('model'));
		if (patch.thinking !== undefined) q.setMaxThinkingTokens?.(patch.thinking === 'disabled' ? 0 : null).catch(fail('thinking'));
		const flags: Record<string, unknown> = {};
		if (patch.effort !== undefined) flags['effortLevel'] = patch.effort;
		if (patch.fastMode !== undefined) flags['fastMode'] = patch.fastMode ? true : null;
		if (patch.outputStyle !== undefined) flags['outputStyle'] = patch.outputStyle;
		if (Object.keys(flags).length > 0) q.applyFlagSettings?.(flags).catch(fail('flags'));
		this.log.info('live settings applied', {keys: Object.keys(patch)});
	}

	async applySandbox(sandbox: Record<string, unknown>): Promise<void> {
		const q = this.handle?.q;
		if (!q || this._state === 'closed') return;
		if (!q.applyFlagSettings) throw new Error('This run of Claude Code cannot change its sandbox');
		await q.applyFlagSettings({sandbox});
	}

	get usage(): ChatUsage {
		return {main: {...this.meter.total.main}, agents: {...this.meter.total.agents}};
	}

	get tasks(): readonly TaskInfo[] {
		return [...this._tasks.values()].reverse();
	}

	async stopTask(id: string): Promise<void> {
		const q = this.handle?.q;
		if (!q?.stopTask) throw new Error('Tasks cannot be stopped in this run of the chat');
		await q.stopTask(id);
	}

	async backgroundTasks(): Promise<boolean> {
		const q = this.handle?.q;
		if (!q?.backgroundTasks || this._state !== 'running') return false;
		return q.backgroundTasks();
	}

	async mcpStatus(): Promise<Array<{name: string; status: string; error?: string}> | undefined> {
		const q = this.handle?.q;
		return q?.mcpServerStatus ? q.mcpServerStatus() : undefined;
	}

	async reconnectMcp(name: string): Promise<void> {
		const q = this.handle?.q;
		if (!q?.reconnectMcpServer) throw new Error('Start the chat (send a message) before reconnecting MCP servers');
		await q.reconnectMcpServer(name);
	}

	async rewindFiles(userMessageId: string): Promise<RewindResult> {
		const q = this.handle?.q;
		if (!q?.rewindFiles) return {canRewind: false, error: 'no file checkpoints in this run of the chat'};
		return q.rewindFiles(userMessageId);
	}

	get title(): string | undefined {
		return this._title;
	}
	setTitle(title: string): void {
		if (this._state === 'closed' || title === '' || title === this._title) return;
		this._title = title;
		this.emit({type: 'title', title});
	}
	get commands(): readonly SlashCommandInfo[] {
		return this._commands;
	}
	get pendingPermissions(): readonly PermissionRequest[] {
		return this.queue.map(e => e.req);
	}

	subscribe(cb: (e: ChatEvent) => void): () => void {
		this.listeners.add(cb);
		return () => {
			this.listeners.delete(cb);
		};
	}

	readonly takesImages = true;

	send(text: string, opts: SendOptions = {}): void {
		if (this._state === 'closed') throw new Error('The chat is closed');
		if (this._state === 'running') throw new Error('A request is already running');
		if (this._needsNewSession) throw new Error(RESUME_MESSAGE);
		const images = opts.images ?? [];
		checkImages(images);
		if (!this.idleCompacting) this.idleCompactDone = false;
		const command = opts.command === true;
		const context = !command && !text.startsWith('/') && opts.context ? opts.context : undefined;
		if (context !== undefined && context.length > SHELL_LIMITS.contextChars) throw new Error('The shell context is too long');
		const time = !command && !text.startsWith('/') && opts.time ? opts.time : undefined;
		if (time !== undefined && !isTimeContext(time)) throw new Error('The time context is invalid');
		const lead = [time, context].filter((t): t is string => t !== undefined);

		if (!this.lockHeld && this.opts.turnLock) {
			this.opts.turnLock.acquire();
			this.lockHeld = true;
		}
		this.clearIdleTimer();
		if (this.handle && this.opts.preferAccount && !this.hasRunningTasks()) {
			let back = false;
			try {
				back = this.opts.preferAccount();
			} catch (err) {
				this.log.warn('account change failed', {errClass: errClass(err)});
			}
			if (back) {
				this.log.info('account changing');
				this.dropHandle();
			}
		}
		if (this.handle && !this.hasRunningTasks() && this.opts.respawn?.()) {
			this.log.info('sandbox changing');
			this.dropHandle();
		}
		const warm = this.handle !== undefined;
		let handle: Handle;
		try {
			handle = this.handle ?? this.spawn();
		} catch (err) {
			this.settleIdle();
			throw err;
		}
		this.firstOutput = {at: Date.now(), warm};
		this.authFailed = false;
		this.turnError = undefined;
		this.pending = undefined;
		this.thinkingStart = undefined;
		this.thinkingEnd = undefined;
		this.setState('running');
		this.turnStartedAt = Date.now();
		this.turnUsageFrom = this.usage;
		this.turnPeak = 0;
		this.turnColdCache = undefined;
		this.stats = new TurnStats();
		this.turnClockStart = this.clock.now();
		this.log.info('turn started', {chars: text.length, contextChars: context?.length ?? 0, time: time !== undefined});
		this.turnHandle = handle;
		this.armTurnTimer(this.timeoutMs);
		if (this.opts.route && !command && !text.startsWith('/')) {
			this.emit({type: 'sent', text, ...(context !== undefined && {context})});
			this.startRouting(handle, text, lead, images);
			return;
		}
		this.pushUser(handle, text, command, undefined, lead, images);
		this.emit({type: 'sent', text, ...(context !== undefined && {context})});
	}

	private startRouting(handle: Handle, text: string, lead: string[], images: Images): void {
		const routing: Routing = {ac: new AbortController(), steers: [], done: Promise.resolve()};
		this.routing = routing;
		routing.done = this.runRoute(handle, text, routing, lead, images);
	}

	private async runRoute(handle: Handle, text: string, routing: Routing, lead: string[], images: Images): Promise<void> {
		let result: RouteResult | undefined;
		try {
			let announced = false;
			const started = (): void => {
				if (announced || this.routing !== routing || routing.ac.signal.aborted) return;
				announced = true;
				this.emit({type: 'route-start'});
			};
			const pending = this.opts.route!({text, signal: routing.ac.signal, cache: this.cacheInfo(), started});
			result = await within(pending, this.opts.routeGuardMs ?? ROUTE_GUARD_MS, routing.ac.signal);
		} catch (err) {
			if (!routing.ac.signal.aborted) {
				this.log.info('route skipped', {errClass: errClass(err)});
				routing.ac.abort();
			}
			result = undefined;
		}
		const cut = routing.ac.signal.aborted;
		let applied = false;
		try {
			if (this.lost(handle)) return;
			if (result?.apply && !cut) applied = await this.applyRouted(handle, result.apply);
			if (this.lost(handle)) {
				applied = false;
				return;
			}
			const info: RouteInfo = cut ? this.keptRoute() : (result?.info ?? {outcome: 'off'});
			this._route = info;
			const previous = cut ? undefined : result?.previous;
			this.emit({type: 'route', route: info, ...(previous !== undefined && {previous}), source: 'message'});
			this.pushUser(handle, text, false, undefined, lead, images);
			for (const steer of routing.steers) this.pushUser(handle, steer.text, false, 'next', [], steer.images);
		} finally {
			if (result?.apply) result.settled?.(applied);
			if (this.routing === routing) this.routing = undefined;
		}
	}

	private keptRoute(): RouteInfo {
		const prev = this._route;
		if (!prev || prev.outcome === 'off') return {outcome: 'off'};
		return {
			outcome: 'kept',
			...(prev.main !== undefined && {main: prev.main}),
			...(prev.rated !== undefined && {rated: prev.rated}),
			...(prev.pinned !== undefined && {pinned: prev.pinned}),
		};
	}

	private async applyRouted(handle: Handle, apply: RouteApply): Promise<boolean> {
		const q = handle.q;
		const bounded = async (what: string, run: (() => Promise<unknown>) | undefined): Promise<boolean> => {
			if (!run) return false;
			try {
				await within(run(), ROUTE_APPLY_MS);
				return true;
			} catch (err) {
				this.log.warn('route apply failed', {what, errClass: errClass(err)});
				return false;
			}
		};
		let ok = true;
		if (apply.model !== undefined) ok = (await bounded('model', q.setModel && (() => q.setModel!(apply.model ?? undefined)))) && ok;
		if (apply.effort !== undefined) ok = (await bounded('effort', q.applyFlagSettings && (() => q.applyFlagSettings!({effortLevel: apply.effort})))) && ok;
		return ok;
	}

	private lost(handle: Handle): boolean {
		return this._state === 'closed' || this.handle !== handle;
	}

	private cacheInfo(): CacheInfo {
		const last = this.meter.lastMain;
		return {
			...(last && {lastMainAt: last.at, lastContext: last.context}),
			sessionKnown: this._sessionId !== undefined,
		};
	}

	steer(text: string, opts: Pick<SendOptions, 'images'> = {}): void {
		const images = opts.images ?? [];
		checkImages(images);
		const handle = this.handle;
		if (this._state !== 'running' || !handle || this.turnHandle !== handle) throw new Error('No request is running');
		if (this.pending) throw new Error('The request is being stopped');
		if (this.routing) {
			this.log.info('message steered', {chars: text.length, routing: true});
			this.routing.steers.push({text, images});
			this.emit({type: 'sent', text});
			return;
		}
		this.log.info('message steered', {chars: text.length});
		this.pushUser(handle, text, false, 'next', [], images);
		this.emit({type: 'sent', text});
	}

	private pushUser(handle: Handle, text: string, command: boolean, priority?: 'next', lead: string[] = [], images: Images = []): void {
		const blocks = [
			...lead.map(t => ({type: 'text' as const, text: t})),
			...images.map(i => ({type: 'image' as const, source: {type: 'base64' as const, media_type: i.mediaType, data: i.data}})),
			{type: 'text' as const, text},
		];
		const message: SDKUserMessage = {
			...(priority && {priority}),
			type: 'user',
			message: {role: 'user', content: blocks.length > 1 ? blocks : text},
			parent_tool_use_id: null,
			uuid: randomUUID(),
			session_id: this._sessionId ?? '',
			origin: {kind: 'human'},
			...(!command && text.startsWith('/') && {client_composed: true as const}),
		};
		if (handle.held) handle.held.push(message);
		else handle.input.push(message);
	}

	private prepareHandle(handle: Handle, prepare: () => Promise<void>): void {
		handle.held = [];
		const release = (): void => {
			const held = handle.held ?? [];
			handle.held = undefined;
			if (this.lost(handle)) return;
			for (const m of held) handle.input.push(m);
		};
		let run: Promise<void>;
		try {
			run = prepare();
		} catch (err) {
			run = Promise.reject(err);
		}
		within(run, PREPARE_MS, handle.ac.signal)
			.catch(err => this.log.info('session prepare skipped', {errClass: errClass(err)}))
			.finally(release);
	}

	private limitTurn(kind: FailureKind): void {
		this.endTurn(kind === 'context' ? 'context' : 'limit', this.failureText(kind), kind);
	}

	async interrupt(): Promise<void> {
		const routing = this.routing;
		if (routing) {
			routing.ac.abort();
			await routing.done;
		}
		const handle = this.handle;
		if (this._state !== 'running' || !handle || this.pending) return;
		await this.abortTurn({outcome: 'interrupted'}, handle);
	}

	setMode(mode: ChatMode): void {
		if (this._state === 'closed') throw new Error('The chat is closed');
		if (!MODE_CYCLE.includes(mode)) throw new Error('Unknown permission mode');
		const problem = this.opts.modeProblem?.(mode);
		if (problem !== undefined) {
			this.log.warn('permission mode unavailable', {mode});
			this.setMode('default');
			this.emit({type: 'mode', mode: 'default', error: this.opts.redact(problem)});
			return;
		}
		const previous = this._mode;
		this._mode = mode;
		this.log.info('permission mode set', {mode});
		this.emit({type: 'mode', mode});
		const handle = this.handle;
		if (!handle?.q.setPermissionMode || sdkPermissionMode(previous) === sdkPermissionMode(mode)) return;
		handle.q.setPermissionMode(sdkPermissionMode(mode)).catch((error: unknown) => {
			if (this._state === 'closed' || this._mode !== mode) return;
			this.log.warn('permission mode rejected', {mode, err: error});
			this._mode = 'default';
			this.emit({
				type: 'mode',
				mode: 'default',
				error: this.opts.redact(error instanceof Error ? error.message : String(error)),
			});
		});
	}

	answerPermission(id: string, decision: PermissionDecision): boolean {
		const entry = this.queue.find(e => e.req.id === id);
		if (!entry) return false;
		if (decision.kind === 'answers' && entry.req.kind !== 'question') return false;
		if (decision.kind === 'allow' && entry.req.kind !== 'tool') return false;
		this.settle(entry, decision);
		return true;
	}

	hasApproved(key: string): boolean {
		return this.approved.has(key) || this.saved.has(key);
	}

	forget(key: string): void {
		this.approved.delete(key);
		this.saved.delete(key);
	}

	remember(key: string): void {
		if (!this.saved.has(key)) {
			this.saved.add(key);
			this.opts.onRemember?.(key);
		}
		this.approved.delete(key);
		if (this.approved.size >= MAX_APPROVED) {
			const oldest = this.approved.values().next().value;
			if (oldest !== undefined) this.approved.delete(oldest);
		}
		this.approved.add(key);
	}

	audit(entry: AuditEntry): void {
		this.log.info('permission audit', {outcome: entry.outcome, tool: entry.toolName});
		this.emit({type: 'audit', entry: {...entry, summary: this.opts.redact(entry.summary)}});
	}

	request(req: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> {
		const cancelNow = (cause: CancelCause): Promise<PermissionDecision> => {
			this.log.info('permission cancelled', {tool: toolNameOf(req), cause, queued: false});
			this.audit({outcome: 'cancelled', toolName: toolNameOf(req), summary: summaryOf(req)});
			return Promise.resolve({kind: 'cancel', cause});
		};
		if (this._state === 'closed') return cancelNow('closed');
		if (this.pending) return cancelNow('interrupted');
		if (signal.aborted) return cancelNow('aborted');
		if (this.queue.length >= MAX_QUEUE) return cancelNow('replaced');

		return new Promise<PermissionDecision>(resolve => {
			const onAbort = () => {
				const e = this.queue.find(x => x.req.id === req.id);
				if (e) this.settle(e, {kind: 'cancel', cause: 'aborted'});
			};
			signal.addEventListener('abort', onAbort, {once: true});
			const entry: Entry = {
				req,
				resolve,
				handle: this.handle,
				detach: () => signal.removeEventListener('abort', onAbort),
				at: Date.now(),
			};
			this.queue.push(entry);
			this.log.info('permission requested', {tool: toolNameOf(req), kind: req.kind, queued: this.queue.length});
			if (this.queue.length === 1) this.permissionHold = this.holdTurnTimer();
			this.emit({type: 'permission-requested', request: req, pending: this.queue.length});
		});
	}

	reset(): void {
		if (this._state === 'closed') throw new Error('The chat is closed');
		if (this._state === 'running') throw new Error('Cannot start a new session while a request is running');
		this.dropHandle();
		this.approved.clear();
		this.toolStarts.clear();
		this.thinkingStart = undefined;
		this.thinkingEnd = undefined;
		if (this._mode !== 'default') {
			this._mode = 'default';
			this.emit({type: 'mode', mode: 'default'});
		}
		this._sessionId = undefined;
		this._model = undefined;
		this._costUsd = undefined;
		this._needsNewSession = false;
		this._route = undefined;
		this._context = undefined;
		this.planTracker.reset();
		this.contextLimit = undefined;
		this.lastContextMain = undefined;
		this.opts.onReset?.();
	}

	close(): void {
		if (this._state === 'closed') return;
		const wasRunning = this._state === 'running';
		this.routing?.ac.abort();
		this.routing = undefined;
		this.clearIdleTimer();
		if (this.lockHeld) {
			this.lockHeld = false;
			this.opts.turnLock?.release();
		}
		this.cancelAll('closed');
		this.approved.clear();
		this.clearTimers();
		this.dropHandle();
		this.pending = undefined;
		this._state = 'closed';
		if (wasRunning) this.emit({type: 'turn-end', outcome: 'interrupted'});
		this.emit({type: 'state', state: 'closed'});
		this.listeners.clear();
	}

	private mergeCommands(list: SlashCommandInfo[]): void {
		const byName = new Map(this._commands.map(c => [c.name, c]));
		for (const c of list) {
			if (!isCommandName(c.name)) continue;
			byName.set(c.name, {...byName.get(c.name), ...c});
		}
		this._commands = [...byName.values()].slice(0, MAX_COMMANDS);
	}

	private fetchCommands(handle: Handle): void {
		const q = handle.q as {supportedCommands?: () => Promise<unknown>};
		if (typeof q.supportedCommands !== 'function') return;
		q.supportedCommands().then(
			list => {
				if (this.handle !== handle || !Array.isArray(list)) return;
				this.mergeCommands(
					list
						.filter((c): c is {name: string; description?: unknown; argumentHint?: unknown} => typeof c?.name === 'string')
						.map(c => ({
							name: c.name,
							...(typeof c.description === 'string' && {description: c.description.slice(0, COMMAND_DESCRIPTION_CAP)}),
							...(typeof c.argumentHint === 'string' && c.argumentHint !== '' && {argumentHint: c.argumentHint.slice(0, COMMAND_HINT_CAP)}),
						})),
				);
			},
			(error: unknown) => this.log.debug('supported commands unavailable', {err: error}),
		);
	}

	private spawn(): Handle {
		const ac = new AbortController();
		const input = new InputQueue<SDKUserMessage>();
		this.log.info('sdk session spawned', {resuming: this._sessionId !== undefined});
		const options = this.opts.buildOptions(ac, this._sessionId, this);
		let change: ReturnType<NonNullable<ChatSessionOptions['spawnedAccount']>>;
		try {
			change = this.opts.spawnedAccount?.();
		} catch (err) {
			this.log.warn('account check failed', {errClass: errClass(err)});
		}
		if (change) {
			this.log.info('account changed', {reason: change.reason});
			this.emit({type: 'account', ...change});
		}
		const q = this.opts.query({prompt: input, options});
		const handle: Handle = {q, input, ac};
		this.handle = handle;
		if (this.opts.prepare) this.prepareHandle(handle, this.opts.prepare);
		void this.pump(handle);
		this.fetchCommands(handle);
		return handle;
	}

	private beginCliTurn(handle: Handle): void {
		if (this._state !== 'idle' || this.handle !== handle) return;
		this.clearIdleTimer();
		if (!this.lockHeld && this.opts.turnLock) {
			try {
				this.opts.turnLock.acquire();
				this.lockHeld = true;
			} catch {
				this.log.warn('turn lock busy for a Claude Code turn');
			}
		}
		this.authFailed = false;
		this.turnError = undefined;
		this.pending = undefined;
		this.thinkingStart = undefined;
		this.thinkingEnd = undefined;
		this.setState('running');
		this.turnStartedAt = Date.now();
		this.turnUsageFrom = this.usage;
		this.turnPeak = 0;
		this.turnColdCache = undefined;
		this.stats = new TurnStats();
		this.turnClockStart = this.clock.now();
		this.log.info('turn started', {origin: 'claude-code'});
		this.turnHandle = handle;
		this.armTurnTimer(this.timeoutMs);
	}

	private async pump(handle: Handle): Promise<void> {
		try {
			for await (const msg of handle.q) {
				if (this.handle !== handle) return;
				this.meter.add(msg, this.clock.now());
				this.noteContext();
				this.keepTurnAlive(handle);
				for (const ev of normalize(msg, this.clock)) {
					if (this.handle !== handle) return;
					this.onUi(ev, handle);
				}
			}
		} catch (err) {
			if (this.handle !== handle) return;
			this.log.warn('sdk stream threw', {errClass: errClass(err)});
			this.dropHandle();
			const raw = err instanceof Error ? err.message : String(err);
			this.failTurn(
				this.authFailed ? AUTH_MESSAGE : mapFailure(raw, this.opts.redact).message,
				this.authFailed ? undefined : this.classifyTurn(raw),
			);
			return;
		}
		if (this.handle !== handle) return;
		this.log.warn('sdk stream ended unexpectedly', {authFailed: this.authFailed});
		this.dropHandle();
		this.failTurn(
			this.authFailed ? AUTH_MESSAGE : 'Claude request failed: the session ended unexpectedly',
			this.authFailed ? undefined : this.classifyTurn(undefined),
		);
	}

	private onUi(event: UiEvent, handle: Handle): void {
		let ev = event;
		// Claude Code often starts a turn by itself (after a subagent hand-back) without a "running" state change;
		// main-agent output while idle is such a turn, or the idle close would cut it.
		if ((ev.kind === 'cli-state' && ev.state === 'running') || (this._state === 'idle' && FIRST_OUTPUT.has(ev.kind))) this.beginCliTurn(handle);
		if (this.firstOutput && FIRST_OUTPUT.has(ev.kind)) {
			this.log.info('first output', {ms: Date.now() - this.firstOutput.at, warm: this.firstOutput.warm});
			this.firstOutput = undefined;
		}
		if (ev.kind === 'session') {
			this._sessionId = ev.sessionId;
			this._model = ev.model ?? this._model;
			if (ev.slashCommands) this.mergeCommands(ev.slashCommands.map(name => ({name})));
		} else if (ev.kind === 'api-error' && ev.code === 'authentication_failed') {
			if (!this.authFailed) this.log.warn('authentication failed');
			this.authFailed = true;
		}
		if (ev.kind === 'api-error') this.turnError = {code: ev.code, ...(ev.detail !== undefined && {detail: ev.detail})};
		if (ev.kind === 'rate-limit') this.noteRateLimit(ev.info);
		if (ev.kind === 'task') {
			const known = this._tasks.get(ev.id);
			this._tasks.set(ev.id, {
				id: ev.id,
				status: ev.status,
				description: ev.description ?? known?.description ?? 'task',
				background: ev.background ?? known?.background ?? false,
				startedAt: known?.startedAt ?? Date.now(),
				...((ev.summary ?? known?.summary) !== undefined && {summary: ev.summary ?? known?.summary}),
				...((ev.taskType ?? known?.taskType) !== undefined && {taskType: ev.taskType ?? known?.taskType}),
				...((ev.toolUseId ?? known?.toolUseId) !== undefined && {toolUseId: ev.toolUseId ?? known?.toolUseId}),
				...((ev.subagentType ?? known?.subagentType) !== undefined && {subagentType: ev.subagentType ?? known?.subagentType}),
			});
			if (this._tasks.size > MAX_TASKS) this._tasks.delete(this._tasks.keys().next().value!);
			const t = this._tasks.get(ev.id)!;
			if (ev.status !== 'running') queueMicrotask(() => this.settleIdle());
			ev = {...ev, background: t.background, description: t.description};
		}
		this.feedStats(ev);
		if (ev.kind === 'status') {
			const wasCompacting = this.compacting;
			this.compacting = ev.status === 'compacting';
			if (wasCompacting && ev.status === null) queueMicrotask(() => this.refreshContext(handle));
		}
		if (ev.kind === 'tool-use') {
			const at = this.clock.now();
			this.toolStarts.set(ev.toolUseId, at);
			if (this.toolStarts.size > MAX_TOOL_STARTS) this.toolStarts.delete(this.toolStarts.keys().next().value!);
			ev = {...ev, at};
		} else if (ev.kind === 'tool-result') {
			const start = this.toolStarts.get(ev.toolUseId);
			if (start !== undefined) {
				this.toolStarts.delete(ev.toolUseId);
				ev = {...ev, durationMs: Math.min(MAX_DURATION_MS, Math.max(0, this.clock.now() - start))};
			}
		}
		if (ev.kind === 'thinking') {
			// an ended thought without thinking-text must not keep its old start
			if (this.thinkingEnd !== undefined) this.thinkingStart = this.clock.now();
			else this.thinkingStart ??= this.clock.now();
			this.thinkingEnd = undefined;
		} else if (this.thinkingStart !== undefined && (ev.kind === 'text-delta' || ev.kind === 'tool-input' || ev.kind === 'thinking-text')) {
			this.thinkingEnd ??= this.clock.now();
			if (ev.kind === 'thinking-text') {
				ev = {...ev, durationMs: Math.min(MAX_DURATION_MS, Math.max(0, this.thinkingEnd - this.thinkingStart))};
				this.thinkingStart = undefined;
				this.thinkingEnd = undefined;
			}
		}
		if (ev.kind === 'result' && ev.sessionId) this._sessionId = ev.sessionId;
		if (ev.kind === 'result' && ev.costUsd !== undefined) this._costUsd = ev.costUsd;
		this.emit({type: 'ui', event: ev});
		const plan = this.planTracker.onUi(ev);
		if (plan !== undefined) this.emit({type: 'ui', event: {kind: 'plan', items: plan}});
		if (ev.kind === 'result') this.onResult(ev, handle);
	}

	private onResult(ev: Extract<UiEvent, {kind: 'result'}>, handle: Handle): void {
		if (this._state !== 'running') return;
		if (this.pending) {
			const {outcome, error} = this.pending;
			this.endTurn(outcome, error);
			return;
		}
		if (ev.ok && !this.authFailed) {
			if (ev.queuedTurns !== undefined && ev.queuedTurns > 0) {
				this.log.info('turn continues', {queued: ev.queuedTurns});
				return;
			}
			this.endTurn('ok');
			return;
		}
		if (ev.subtype === 'error_max_turns') {
			this.recycle(handle);
			this.endTurn('max-turns', MAX_TURNS_MESSAGE);
			return;
		}
		const detail = ev.text || (ev.errors ?? []).join('; ') || ev.subtype;
		if (!this.authFailed) {
			const kind = this.classifyTurn(detail, ev.terminalReason);
			if (kind) {
				this.limitTurn(kind);
				return;
			}
		}
		const failure = this.authFailed ? new Error(AUTH_MESSAGE) : mapFailure(detail, this.opts.redact);
		if (failure.message === RESUME_MESSAGE) {
			this._needsNewSession = true;
			this.recycle(handle);
		}
		this.endTurn('error', failure.message);
	}

	private classifyTurn(detail: string | undefined, terminalReason?: string): FailureKind | undefined {
		const cliDetail = this.turnError?.detail ?? detail;
		return classifyFailure({
			...(this.turnError !== undefined && {code: this.turnError.code}),
			...(terminalReason !== undefined && {terminalReason}),
			...(cliDetail !== undefined && {detail: cliDetail}),
			...(this._rateLimit !== undefined && {rateLimit: this._rateLimit}),
		});
	}

	private failureText(kind: FailureKind): string {
		const cliText = this.turnError?.detail;
		return failureMessage(kind, {
			...(this._rateLimit !== undefined && {rateLimit: this._rateLimit}),
			...(cliText !== undefined && {cliText}),
			surface: 'chat',
			clock: this.clock,
		});
	}

	private noteRateLimit(info: RateLimitInfo): void {
		const prev = this._rateLimit;
		this._rateLimit = info;
		const fields = {
			status: info.status,
			...(info.type !== undefined && {type: info.type}),
			...(info.utilization !== undefined && {pct: Math.round(info.utilization * 100)}),
			...(info.resetsAt !== undefined && {resetsInMin: Math.max(0, Math.round((info.resetsAt * 1000 - this.clock.now()) / 60_000))}),
		};
		if (prev?.status !== info.status || prev?.type !== info.type) this.log.info('rate limit', fields);
		else if (prev.utilization !== info.utilization) this.log.debug('rate limit', fields);
	}

	private failTurn(message: string, kind?: FailureKind): void {
		if (this._state !== 'running') return;
		if (this.pending) this.endTurn(this.pending.outcome, this.pending.error);
		else if (kind) this.limitTurn(kind);
		else this.endTurn('error', this.opts.redact(message));
	}

	private async abortTurn(p: Pending, handle: Handle): Promise<void> {
		if (this._state !== 'running' || this.pending || this.handle !== handle) return;
		this.pending = p;
		this.log.info('turn aborting', {outcome: p.outcome});
		this.cancelAll('interrupted');
		if (this.turnTimer) clearTimeout(this.turnTimer);
		this.turnTimer = undefined;
		this.turnRemaining = undefined;
		this.graceTimer = setTimeout(() => {
			this.graceTimer = undefined;
			if (this._state !== 'running' || this.handle !== handle) return;
			this.log.warn('interrupt grace expired; recycling', {graceMs: this.graceMs});
			this.recycle(handle);
			this.endTurn(p.outcome, p.error);
		}, this.graceMs);
		this.graceTimer.unref();
		try {
			if (handle.q.interrupt) await handle.q.interrupt();
			else {
				this.recycle(handle);
				this.endTurn(p.outcome, p.error);
			}
		} catch {
		}
	}

	private endTurn(outcome: TurnOutcome, error?: string, failure?: FailureKind): void {
		if (this._state !== 'running') return;
		this.firstOutput = undefined;
		this.clearTimers();
		this.pending = undefined;
		this.setState('idle');
		const from = this.turnUsageFrom;
		this.turnUsageFrom = undefined;
		const main = from ? subtract(this.meter.total.main, from.main) : undefined;
		const agents = from ? subtract(this.meter.total.agents, from.agents) : undefined;
		this.log.info('turn ended', {
			outcome,
			ms: Date.now() - this.turnStartedAt,
			...(main &&
				main.calls > 0 && {
					calls: main.calls,
					inputTokens: main.input,
					cacheWrite: main.cacheWrite,
					cacheRead: main.cacheRead,
					outputTokens: main.output,
					contextPeak: this.turnPeak,
					...(this.turnColdCache && {coldCache: true}),
				}),
			...(agents &&
				agents.calls > 0 && {
					agentCalls: agents.calls,
					agentCacheWrite: agents.cacheWrite,
					agentCacheRead: agents.cacheRead,
					agentOutputTokens: agents.output,
				}),
			...(failure !== undefined && {failure}),
			...(error !== undefined && failure === undefined && {reason: clip(this.opts.redact(error))}),
		});
		const stats = this.stats;
		this.stats = undefined;
		const summary =
			stats && main && agents ? stats.finish(this.clock.now() - this.turnClockStart, Math.max(0, main.output) + Math.max(0, agents.output)) : undefined;
		this.emit({type: 'turn-end', outcome, ...(error !== undefined && {error}), ...(summary !== undefined && {summary})});
		this.settleIdle();
		const handle = this.handle;
		if (handle) void this.refreshContext(handle);
	}

	private feedStats(ev: UiEvent): void {
		const stats = this.stats;
		if (!stats) return;
		if (ev.kind === 'tool-use') stats.use(ev.toolUseId, ev.name, ev.input);
		else if (ev.kind === 'tool-result') stats.result(ev.toolUseId, ev.isError, ev.patch);
		else if (ev.kind === 'agent-message') {
			for (const item of ev.items) {
				if (item.type === 'tool-use') stats.use(item.toolUseId, item.name, item.input);
				else if (item.type === 'tool-result') stats.result(item.toolUseId, item.isError, item.patch);
			}
		}
	}

	private setContext(used: number, limit: number | undefined): void {
		const info: ContextInfo = {used: Math.min(MAX_CONTEXT, Math.max(0, Math.round(used))), ...(limit !== undefined && {limit})};
		const was = this._context;
		if (was && was.used === info.used && was.limit === info.limit) return;
		this._context = info;
		this.emit({type: 'ui', event: {kind: 'context', ...info}});
	}

	private noteContext(): void {
		const last = this.meter.lastMain;
		if (!last || last === this.lastContextMain) return;
		this.lastContextMain = last;
		this.noteTurnContext(last.context);
		this.setContext(last.context, this.contextLimit);
	}

	// A turn whose first main call reads nothing from the cache rewrote its whole history (a resume after the cache expired).
	private noteTurnContext(context: number): void {
		const from = this.turnUsageFrom;
		if (!from) return;
		this.turnPeak = Math.max(this.turnPeak, context);
		if (this.turnColdCache === undefined) this.turnColdCache = this.meter.total.main.cacheRead === from.main.cacheRead && context >= COLD_CACHE_MIN;
	}

	private async refreshContext(handle: Handle): Promise<void> {
		const ask = handle.q.getContextUsage;
		if (!ask || this.handle !== handle) return;
		let timer: NodeJS.Timeout | undefined;
		try {
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('timed out')), CONTEXT_USAGE_MS);
				timer.unref();
			});
			const raw = await Promise.race([ask.call(handle.q, {detail: 'summary'}), timeout]);
			if (this.handle !== handle) return;
			const usage = parseContextUsage(raw);
			if (!usage) return;
			this.contextLimit = usage.limit;
			this.setContext(usage.used, usage.limit);
		} catch (err) {
			this.log.debug('context usage unavailable', {errClass: errClass(err)});
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	private hasRunningTasks(): boolean {
		for (const t of this._tasks.values()) if (t.status === 'running') return true;
		return false;
	}

	private settleIdle(): void {
		if (this._state !== 'idle' || this.hasRunningTasks()) return;
		if (this.lockHeld) {
			this.lockHeld = false;
			this.opts.turnLock?.release();
		}
		if (this.opts.idleCloseMs === undefined || !this.handle || this.idleTimer) return;
		if (this.armIdleCompact()) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this._state !== 'idle' || this.hasRunningTasks() || !this.handle) return;
			this.log.info('sdk session closed while idle');
			this.dropHandle();
		}, this.opts.idleCloseMs);
		this.idleTimer.unref?.();
	}

	// Claude Code compacts an idle chat before its one-hour cache expires only when its server flag is on; yena does the same
	// itself, so the compaction reads the history from the warm cache instead of a later message rewriting all of it.
	private armIdleCompact(): boolean {
		const cfg = this.opts.idleCompact;
		const last = this.meter.lastMain;
		if (!cfg || !last || this.idleCompactDone || last.context < cfg.minTokens) return false;
		const wait = Math.max(0, last.at + cfg.afterMs - this.clock.now());
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			this.runIdleCompact();
		}, wait);
		this.idleTimer.unref?.();
		return true;
	}

	private runIdleCompact(): void {
		this.idleCompactDone = true;
		if (this._state !== 'idle' || this.hasRunningTasks() || !this.handle) return;
		this.log.info('idle compact', {context: this.meter.lastMain?.context ?? 0});
		this.idleCompacting = true;
		try {
			this.send('/compact', {command: true});
		} catch (err) {
			this.log.info('idle compact skipped', {errClass: errClass(err)});
			this.settleIdle();
		} finally {
			this.idleCompacting = false;
		}
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) clearTimeout(this.idleTimer);
		this.idleTimer = undefined;
	}

	private recycle(handle: Handle): void {
		if (this.handle !== handle) return;
		this.log.warn('session recycled');
		this.dropHandle();
	}

	private dropHandle(): void {
		const h = this.handle;
		this.handle = undefined;
		if (!h) return;
		this.cancelAll('replaced', h);
		try {
			h.input.close();
		} catch {
		}
		h.ac.abort();
		try {
			h.q.close?.();
		} catch {
		}
	}

	private clearTimers(): void {
		if (this.turnTimer) clearTimeout(this.turnTimer);
		if (this.graceTimer) clearTimeout(this.graceTimer);
		this.turnTimer = undefined;
		this.graceTimer = undefined;
		this.turnRemaining = undefined;
		this.holds = 0;
		this.holdEpoch++;
		this.permissionHold = undefined;
	}

	holdTurnTimer(): () => void {
		const epoch = this.holdEpoch;
		let released = false;
		if (++this.holds === 1) this.pauseTurnTimer();
		return () => {
			if (released || epoch !== this.holdEpoch) return;
			released = true;
			if (--this.holds === 0) this.resumeTurnTimer();
		};
	}

	private armTurnTimer(ms: number): void {
		const handle = this.turnHandle;
		if (!handle) return;
		this.turnDeadline = Date.now() + ms;
		this.turnTimer = setTimeout(
			() =>
				this.abortTurn(
					{outcome: 'timeout', error: `Request timed out: no activity for ${Math.round(this.timeoutMs / 1000)} seconds`},
					handle,
				),
			ms,
		);
		this.turnTimer.unref();
	}

	private keepTurnAlive(handle: Handle): void {
		if (!this.turnTimer || this.turnHandle !== handle || this._state !== 'running') return;
		clearTimeout(this.turnTimer);
		this.turnTimer = undefined;
		this.armTurnTimer(this.timeoutMs);
	}

	private pauseTurnTimer(): void {
		if (!this.turnTimer) return;
		clearTimeout(this.turnTimer);
		this.turnTimer = undefined;
		this.turnRemaining = Math.max(1, this.turnDeadline - Date.now());
	}

	private resumeTurnTimer(): void {
		const remaining = this.turnRemaining;
		this.turnRemaining = undefined;
		if (remaining === undefined || this._state !== 'running' || this.pending || this.turnTimer) return;
		this.armTurnTimer(remaining);
	}

	private settle(entry: Entry, decision: PermissionDecision): void {
		const i = this.queue.indexOf(entry);
		if (i < 0) return;
		this.queue.splice(i, 1);
		entry.detach();
		const tool = toolNameOf(entry.req);
		this.log.info('permission resolved', {
			tool,
			kind: entry.req.kind,
			decision: decision.kind,
			...(decision.kind === 'allow' && {always: decision.always === true}),
			...(decision.kind === 'cancel' && {cause: decision.cause}),
			ms: Date.now() - entry.at,
		});
		if (entry.req.kind === 'tool' && this.toolStarts.has(entry.req.id)) this.toolStarts.set(entry.req.id, this.clock.now());
		this.emit({type: 'permission-resolved', id: entry.req.id, pending: this.queue.length});
		this.audit({outcome: outcomeOf(entry.req, decision), toolName: tool, summary: summaryOf(entry.req)});
		if (this.queue.length === 0) {
			const release = this.permissionHold;
			this.permissionHold = undefined;
			release?.();
		}
		entry.resolve(decision);
	}

	private cancelAll(cause: CancelCause, handle?: Handle): void {
		for (const entry of [...this.queue]) {
			if (handle && entry.handle !== handle) continue;
			this.settle(entry, {kind: 'cancel', cause});
		}
	}

	private setState(state: ChatState): void {
		this._state = state;
		this.emit({type: 'state', state});
	}

	private emit(e: ChatEvent): void {
		for (const cb of [...this.listeners]) {
			try {
				cb(e);
			} catch {
			}
		}
	}
}
