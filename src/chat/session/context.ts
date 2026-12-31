import type {Logger} from '../../../../../src/api.js';
import {subtract, UsageMeter, type AgentUsage, type ChatUsage, type ContextInfo, type TurnUsage} from '../../deps/chat.js';
import {errClass} from '../../log.js';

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

type Ask = (opts: {detail: 'summary'}) => Promise<unknown>;

/** What a turn took: of the main agent, of the other agents, and how large its context grew. */
export type TurnTook = {main: ChatUsage['main']; agents: ChatUsage['agents']; /** The same by type and model, with what ran in the background since the last turn. */ byAgent: readonly AgentUsage[]; peak: number; cold: boolean};

/** The tokens a chat uses: all of it, the turn that runs, and how full its context is. */
export class ContextMeter {
	readonly meter = new UsageMeter();
	info: ContextInfo | undefined;
	readonly #tell: (info: ContextInfo) => void;
	readonly #log: Logger;
	#limit: number | undefined;
	#last: object | undefined;
	#from: ChatUsage | undefined;
	#peak = 0;
	#cold: boolean | undefined;

	constructor(tell: (info: ContextInfo) => void, log: Logger) {
		this.#tell = tell;
		this.#log = log;
	}

	get usage(): ChatUsage {
		return {main: {...this.meter.total.main}, agents: {...this.meter.total.agents}};
	}

	reset(): void {
		this.info = undefined;
		this.#limit = undefined;
		this.#last = undefined;
	}

	beginTurn(): void {
		this.#from = this.usage;
		this.#peak = 0;
		this.#cold = undefined;
	}

	endTurn(): TurnTook | undefined {
		const from = this.#from;
		this.#from = undefined;
		return from && {main: subtract(this.meter.total.main, from.main), agents: subtract(this.meter.total.agents, from.agents), byAgent: this.meter.takeAgents(), peak: this.#peak, cold: this.#cold === true};
	}

	/** Reads the meter after a message. */
	note(): void {
		const last = this.meter.lastMain;
		if (!last || last === this.#last) return;
		this.#last = last;
		this.#noteTurn(last.context);
		this.#set(last.context, this.#limit);
	}

	/** Asks Claude Code itself; `current` says that the answer is still wanted. */
	async refresh(ask: Ask, current: () => boolean): Promise<void> {
		let timer: NodeJS.Timeout | undefined;
		try {
			const timeout = new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error('timed out')), CONTEXT_USAGE_MS);
				timer.unref();
			});
			const raw = await Promise.race([ask({detail: 'summary'}), timeout]);
			if (!current()) return;
			const usage = parseContextUsage(raw);
			if (!usage) return;
			this.#limit = usage.limit;
			this.#set(usage.used, usage.limit);
		} catch (err) {
			this.#log.debug('context usage unavailable', {errClass: errClass(err)});
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	#set(used: number, limit: number | undefined): void {
		const info: ContextInfo = {used: Math.min(MAX_CONTEXT, Math.max(0, Math.round(used))), ...(limit !== undefined && {limit})};
		const was = this.info;
		if (was && was.used === info.used && was.limit === info.limit) return;
		this.info = info;
		this.#tell(info);
	}

	// A turn whose first main call reads nothing from the cache rewrote its whole history (a resume after the cache expired).
	#noteTurn(context: number): void {
		const from = this.#from;
		if (!from) return;
		this.#peak = Math.max(this.#peak, context);
		if (this.#cold === undefined) this.#cold = this.meter.total.main.cacheRead === from.main.cacheRead && context >= COLD_CACHE_MIN;
	}
}

/** A turn's tokens for the log. */
export const tookFields = ({main, agents, peak, cold}: TurnTook): Record<string, unknown> => ({
	...(main.calls > 0 && {
		calls: main.calls,
		inputTokens: main.input,
		cacheWrite: main.cacheWrite,
		cacheRead: main.cacheRead,
		outputTokens: main.output,
		contextPeak: peak,
		...(cold && {coldCache: true}),
	}),
	...(agents.calls > 0 && {
		agentCalls: agents.calls,
		agentCacheWrite: agents.cacheWrite,
		agentCacheRead: agents.cacheRead,
		agentOutputTokens: agents.output,
	}),
});

/** A turn's tokens for its report; undefined when no model was called. */
export const tookUsage = ({main, byAgent}: TurnTook): TurnUsage | undefined => (main.calls > 0 || byAgent.length > 0 ? {...main, ...(byAgent.length > 0 && {agents: byAgent})} : undefined);
