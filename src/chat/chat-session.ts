import type {SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../src/api.js';
import {noopLog} from '../deps/host.js';
import {clip, errClass} from '../log.js';
import {AUTH_MESSAGE, mapFailure, RESUME_MESSAGE} from '../session.js';
import type {LivePatch} from '../chat-prefs.js';
import type {ChatQueryFn, RewindResult} from '../types.js';
import {
	checkImages,
	isTimeContext,
	MODE_CYCLE,
	SHELL_LIMITS,
	systemClock,
	TurnStats,
	type AuditEntry,
	type ChatController,
	type ChatEvent,
	type ChatImage,
	type ChatMode,
	type ChatState,
	type ChatUsage,
	type Clock,
	type ContextInfo,
	type PermissionDecision,
	type PermissionRequest,
	type PlanItem,
	type RateLimitInfo,
	type RouteInfo,
	type SendOptions,
	type TaskInfo,
	type Tier,
	type TurnOutcome,
	type UiEvent,
} from '../deps/chat.js';
import {InputQueue} from './input-queue.js';
import {type FailureKind} from './limits.js';
import {normalize} from './normalize.js';
import {type PermissionPrompter, sdkPermissionMode} from './permission.js';
import {PlanTracker} from './plan.js';
import type {CacheInfo} from './router.js';
import {Approvals} from './session/approvals.js';
import {mergeCommands, readCommands, type SlashCommandInfo} from './session/commands.js';
import {ContextMeter, tookFields, tookUsage} from './session/context.js';
import {Failures} from './session/failures.js';
import {userMessage} from './session/message.js';
import type {ChatSessionOptions, RouteApply, RouteResult} from './session/options.js';
import {applyRouted, keptRoute} from './session/routing.js';
import {TaskList} from './session/tasks.js';
import {feedStats, Timing} from './session/timing.js';
import {TurnTimer} from './session/turn-timer.js';
import {within} from './session/within.js';

export type {ChatSessionOptions, RouteApply, RouteResult} from './session/options.js';
export {isCommandName, type SlashCommandInfo} from './session/commands.js';
export type {TaskInfo} from '../deps/chat.js';

const FIRST_OUTPUT: ReadonlySet<UiEvent['kind']> = new Set(['text-delta', 'text', 'thinking', 'thinking-tokens', 'tool-input', 'tool-use']);

export const MAX_TURNS_MESSAGE = 'Reached the maximum number of turns for one request';

export const ROUTE_GUARD_MS = 10_000;
export const PREPARE_MS = 3_000;

type Images = readonly ChatImage[];
type Routing = {ac: AbortController; steers: {text: string; images: Images}[]; done: Promise<void>};

type Handle = {
	q: ReturnType<ChatQueryFn>;
	input: InputQueue<SDKUserMessage>;
	ac: AbortController;
	held?: SDKUserMessage[];
};

type Pending = {outcome: TurnOutcome; error?: string};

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
	private readonly failures: Failures;
	private readonly clock: Clock;
	private readonly timing: Timing;
	private pending: Pending | undefined;
	private readonly timer = new TurnTimer(() => this._state === 'running' && !this.pending);
	private graceTimer: NodeJS.Timeout | undefined;
	private turnStartedAt = 0;
	private turnHandle: Handle | undefined;
	private readonly contextMeter: ContextMeter;
	private stats: TurnStats | undefined;
	private turnClockStart = 0;
	private readonly planTracker = new PlanTracker();
	private compacting = false;
	private firstOutput: {at: number; warm: boolean} | undefined;
	private lockHeld = false;
	private idleTimer: NodeJS.Timeout | undefined;
	private idleCompactDone = false;
	private idleCompacting = false;
	private _mode: ChatMode = 'default';
	private _commands: SlashCommandInfo[] = [];
	private _title: string | undefined;
	private readonly taskList = new TaskList();
	private readonly approvals: Approvals;
	private routing: Routing | undefined;
	private _route: RouteInfo | undefined;

	constructor(opts: ChatSessionOptions) {
		this.opts = opts;
		this.timeoutMs = opts.timeoutMs ?? 300_000;
		this.graceMs = opts.graceMs ?? 8_000;
		this.log = opts.log ?? noopLog;
		this.clock = opts.clock ?? systemClock;
		this.timing = new Timing(this.clock);
		this.contextMeter = new ContextMeter(info => this.emit({type: 'ui', event: {kind: 'context', ...info}}), this.log);
		this.failures = new Failures(this.log, this.clock);
		this.approvals = new Approvals({
			refusal: () => (this._state === 'closed' ? 'closed' : this.pending ? 'interrupted' : undefined),
			handle: () => this.handle,
			hold: () => this.timer.hold(),
			answered: id => this.timing.toolAllowed(id),
			emit: e => this.emit(e),
			redact: opts.redact,
			log: this.log,
			...(opts.savedApprovals && {saved: opts.savedApprovals}),
			...(opts.onRemember && {onRemember: opts.onRemember}),
		});
		this._sessionId = opts.initialResume;
		if (opts.initialMode && MODE_CYCLE.includes(opts.initialMode)) this._mode = opts.initialMode;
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
		return this.failures.rateLimit;
	}

	get mode(): ChatMode {
		return this._mode;
	}

	get route(): RouteInfo | undefined {
		return this._route;
	}

	get context(): ContextInfo | undefined {
		return this.contextMeter.info;
	}

	get plan(): readonly PlanItem[] {
		return this.planTracker.items;
	}

	applyRoute(apply: RouteApply, info: RouteInfo, previous?: Tier, settled?: (applied: boolean) => void): void {
		if (this._state === 'closed') return;
		const handle = this.handle;
		if (handle) {
			void applyRouted(handle.q, apply, this.log).then(ok => settled?.(ok && !this.lost(handle)));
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
		return this.contextMeter.usage;
	}

	get tasks(): readonly TaskInfo[] {
		return this.taskList.items;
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
		return this.approvals.waiting;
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
		if (this.handle && this.opts.preferAccount && !this.taskList.running) {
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
		if (this.handle && !this.taskList.running && this.opts.respawn?.()) {
			this.log.info('sandbox or history changing');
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
		this.startTurn(handle, {chars: text.length, contextChars: context?.length ?? 0, time: time !== undefined});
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
			if (result?.apply && !cut) applied = await applyRouted(handle.q, result.apply, this.log);
			if (this.lost(handle)) {
				applied = false;
				return;
			}
			const info: RouteInfo = cut ? keptRoute(this._route) : (result?.info ?? {outcome: 'off'});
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

	private lost(handle: Handle): boolean {
		return this._state === 'closed' || this.handle !== handle;
	}

	private cacheInfo(): CacheInfo {
		const last = this.contextMeter.meter.lastMain;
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
		const message = userMessage({text, command, session: this._sessionId ?? '', lead, images, ...(priority && {priority})});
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
		this.endTurn(kind === 'context' ? 'context' : 'limit', this.failures.message(kind), kind);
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
		return this.approvals.answer(id, decision);
	}

	hasApproved(key: string): boolean {
		return this.approvals.hasApproved(key);
	}

	forget(key: string): void {
		this.approvals.forget(key);
	}

	remember(key: string): void {
		this.approvals.remember(key);
	}

	audit(entry: AuditEntry): void {
		this.approvals.audit(entry);
	}

	request(req: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision> {
		return this.approvals.request(req, signal);
	}

	holdTurnTimer(): () => void {
		return this.timer.hold();
	}

	reset(): void {
		if (this._state === 'closed') throw new Error('The chat is closed');
		if (this._state === 'running') throw new Error('Cannot start a new session while a request is running');
		this.dropHandle();
		this.approvals.clear();
		this.timing.reset();
		if (this._mode !== 'default') {
			this._mode = 'default';
			this.emit({type: 'mode', mode: 'default'});
		}
		this._sessionId = undefined;
		this._model = undefined;
		this._costUsd = undefined;
		this._needsNewSession = false;
		this._route = undefined;
		this.contextMeter.reset();
		this.planTracker.reset();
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
		this.approvals.cancelAll('closed');
		this.approvals.clear();
		this.clearTimers();
		this.dropHandle();
		this.pending = undefined;
		this._state = 'closed';
		if (wasRunning) this.emit({type: 'turn-end', outcome: 'interrupted'});
		this.emit({type: 'state', state: 'closed'});
		this.listeners.clear();
	}

	private fetchCommands(handle: Handle): void {
		const q = handle.q as {supportedCommands?: () => Promise<unknown>};
		if (typeof q.supportedCommands !== 'function') return;
		q.supportedCommands().then(
			list => {
				if (this.handle !== handle || !Array.isArray(list)) return;
				this._commands = mergeCommands(this._commands, readCommands(list));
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
		this.startTurn(handle, {origin: 'claude-code'});
	}

	private startTurn(handle: Handle, fields: Record<string, unknown>): void {
		this.failures.newTurn();
		this.pending = undefined;
		this.timing.newTurn();
		this.setState('running');
		this.turnStartedAt = Date.now();
		this.contextMeter.beginTurn();
		this.stats = new TurnStats();
		this.turnClockStart = this.clock.now();
		this.log.info('turn started', fields);
		this.turnHandle = handle;
		this.timer.start(this.timeoutMs, () => void this.abortTurn({outcome: 'timeout', error: `Request timed out: no activity for ${Math.round(this.timeoutMs / 1000)} seconds`}, handle));
	}

	private async pump(handle: Handle): Promise<void> {
		try {
			for await (const msg of handle.q) {
				if (this.handle !== handle) return;
				this.contextMeter.meter.add(msg, this.clock.now());
				this.contextMeter.note();
				if (this.turnHandle === handle && this._state === 'running') this.timer.keepAlive(this.timeoutMs);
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
				this.failures.authFailed ? AUTH_MESSAGE : mapFailure(raw, this.opts.redact).message,
				this.failures.authFailed ? undefined : this.failures.classify(raw),
			);
			return;
		}
		if (this.handle !== handle) return;
		this.log.warn('sdk stream ended unexpectedly', {authFailed: this.failures.authFailed});
		this.dropHandle();
		this.failTurn(
			this.failures.authFailed ? AUTH_MESSAGE : 'Claude request failed: the session ended unexpectedly',
			this.failures.authFailed ? undefined : this.failures.classify(undefined),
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
			if (ev.slashCommands) this._commands = mergeCommands(this._commands, ev.slashCommands.map(name => ({name})));
		}
		this.failures.onUi(ev);
		if (ev.kind === 'task') {
			if (ev.status !== 'running') queueMicrotask(() => this.settleIdle());
			ev = this.taskList.update(ev);
		}
		if (this.stats) feedStats(this.stats, ev);
		if (ev.kind === 'status') {
			const wasCompacting = this.compacting;
			this.compacting = ev.status === 'compacting';
			if (wasCompacting && ev.status === null) queueMicrotask(() => this.refreshContext(handle));
		}
		ev = this.timing.stamp(ev);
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
		if (ev.ok && !this.failures.authFailed) {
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
		if (!this.failures.authFailed) {
			const kind = this.failures.classify(detail, ev.terminalReason);
			if (kind) {
				this.limitTurn(kind);
				return;
			}
		}
		const failure = this.failures.authFailed ? new Error(AUTH_MESSAGE) : mapFailure(detail, this.opts.redact);
		if (failure.message === RESUME_MESSAGE) {
			this._needsNewSession = true;
			this.recycle(handle);
		}
		this.endTurn('error', failure.message);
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
		this.approvals.cancelAll('interrupted');
		this.timer.stop();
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
		} catch (err) {
			this.log.warn('chat not interrupted', {err});
		}
	}

	private endTurn(outcome: TurnOutcome, error?: string, failure?: FailureKind): void {
		if (this._state !== 'running') return;
		this.firstOutput = undefined;
		this.clearTimers();
		this.pending = undefined;
		this.setState('idle');
		const took = this.contextMeter.endTurn();
		this.log.info('turn ended', {
			outcome,
			ms: Date.now() - this.turnStartedAt,
			...(took && tookFields(took)),
			...(failure !== undefined && {failure}),
			...(error !== undefined && failure === undefined && {reason: clip(this.opts.redact(error))}),
		});
		const stats = this.stats;
		this.stats = undefined;
		const summary = stats && took ? stats.finish(this.clock.now() - this.turnClockStart, Math.max(0, took.main.output) + Math.max(0, took.agents.output)) : undefined;
		const usage = took && tookUsage(took);
		this.emit({type: 'turn-end', outcome, ...(error !== undefined && {error}), ...(summary !== undefined && {summary}), ...(usage && {usage})});
		this.settleIdle();
		const handle = this.handle;
		if (handle) this.refreshContext(handle);
	}

	private refreshContext(handle: Handle): void {
		const ask = handle.q.getContextUsage;
		if (ask && this.handle === handle) void this.contextMeter.refresh(opts => ask.call(handle.q, opts), () => this.handle === handle);
	}

	private settleIdle(): void {
		if (this._state !== 'idle' || this.taskList.running) return;
		if (this.lockHeld) {
			this.lockHeld = false;
			this.opts.turnLock?.release();
		}
		if (this.opts.idleCloseMs === undefined || !this.handle || this.idleTimer) return;
		if (this.armIdleCompact()) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this._state !== 'idle' || this.taskList.running || !this.handle) return;
			this.log.info('sdk session closed while idle');
			this.dropHandle();
		}, this.opts.idleCloseMs);
		this.idleTimer.unref?.();
	}

	// Claude Code compacts an idle chat before its one-hour cache expires only when its server flag is on; yena does the same
	// itself, so the compaction reads the history from the warm cache instead of a later message rewriting all of it.
	private armIdleCompact(): boolean {
		const cfg = this.opts.idleCompact;
		const last = this.contextMeter.meter.lastMain;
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
		if (this._state !== 'idle' || this.taskList.running || !this.handle) return;
		const context = this.contextMeter.meter.lastMain?.context ?? 0;
		const cfg = this.opts.idleCompact;
		if (cfg?.leaving && context - cfg.leaving() < cfg.minTokens) {
			this.log.info('idle compact not needed', {context});
			return this.settleIdle();
		}
		this.log.info('idle compact', {context});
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
		this.approvals.cancelAll('replaced', h);
		try {
			h.input.close();
		} catch {
			// quiet: it is closed already
		}
		h.ac.abort();
		try {
			h.q.close?.();
		} catch {
			// quiet: it is closed already
		}
	}

	private clearTimers(): void {
		clearTimeout(this.graceTimer);
		this.graceTimer = undefined;
		this.timer.clear();
	}

	private setState(state: ChatState): void {
		this._state = state;
		this.emit({type: 'state', state});
	}

	private emit(e: ChatEvent): void {
		for (const cb of [...this.listeners]) {
			try {
				cb(e);
			} catch (err) {
				this.log.warn('chat listener failed', {err});
			}
		}
	}
}
