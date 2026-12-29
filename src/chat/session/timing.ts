import {MAX_DURATION_MS, type Clock, type TurnStats, type UiEvent} from '../../deps/chat.js';

const MAX_TOOL_STARTS = 256;

/** How long tools and thoughts took: Claude Code does not tell, so their events are timed as they come. */
export class Timing {
	readonly #clock: Clock;
	readonly #tools = new Map<string, number>();
	#from: number | undefined;
	#to: number | undefined;

	constructor(clock: Clock) {
		this.#clock = clock;
	}

	newTurn(): void {
		this.#from = undefined;
		this.#to = undefined;
	}

	reset(): void {
		this.#tools.clear();
		this.newTurn();
	}

	/** The user answered about this tool: the time it waited for them is not its own. */
	toolAllowed(id: string): void {
		if (this.#tools.has(id)) this.#tools.set(id, this.#clock.now());
	}

	/** The event with the time it started at, or how long it took. */
	stamp(event: UiEvent): UiEvent {
		let ev = event;
		if (ev.kind === 'tool-use') {
			const at = this.#clock.now();
			this.#tools.set(ev.toolUseId, at);
			if (this.#tools.size > MAX_TOOL_STARTS) this.#tools.delete(this.#tools.keys().next().value!);
			ev = {...ev, at};
		} else if (ev.kind === 'tool-result') {
			const start = this.#tools.get(ev.toolUseId);
			if (start !== undefined) {
				this.#tools.delete(ev.toolUseId);
				ev = {...ev, durationMs: Math.min(MAX_DURATION_MS, Math.max(0, this.#clock.now() - start))};
			}
		}
		if (ev.kind === 'thinking') {
			// an ended thought without thinking-text must not keep its old start
			if (this.#to !== undefined) this.#from = this.#clock.now();
			else this.#from ??= this.#clock.now();
			this.#to = undefined;
		} else if (this.#from !== undefined && (ev.kind === 'text-delta' || ev.kind === 'tool-input' || ev.kind === 'thinking-text')) {
			this.#to ??= this.#clock.now();
			if (ev.kind === 'thinking-text') {
				ev = {...ev, durationMs: Math.min(MAX_DURATION_MS, Math.max(0, this.#to - this.#from))};
				this.#from = undefined;
				this.#to = undefined;
			}
		}
		return ev;
	}
}

/** What a turn's summary counts: tools, their failures, changed lines. */
export function feedStats(stats: TurnStats, ev: UiEvent): void {
	if (ev.kind === 'tool-use') stats.use(ev.toolUseId, ev.name, ev.input);
	else if (ev.kind === 'tool-result') stats.result(ev.toolUseId, ev.isError, ev.patch);
	else if (ev.kind === 'agent-message') {
		for (const item of ev.items) {
			if (item.type === 'tool-use') stats.use(item.toolUseId, item.name, item.input);
			else if (item.type === 'tool-result') stats.result(item.toolUseId, item.isError, item.patch);
		}
	}
}
