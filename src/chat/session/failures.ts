import type {Logger} from '../../../../../src/api.js';
import type {Clock, RateLimitInfo, UiEvent} from '../../deps/chat.js';
import {classifyFailure, failureMessage, type FailureKind} from '../limits.js';

type TurnError = {code: string; detail?: string};

/** Why a turn failed, put together from what Claude Code told on the way. */
export class Failures {
	authFailed = false;
	rateLimit: RateLimitInfo | undefined;
	readonly #log: Logger;
	readonly #clock: Clock;
	#error: TurnError | undefined;

	constructor(log: Logger, clock: Clock) {
		this.#log = log;
		this.#clock = clock;
	}

	newTurn(): void {
		this.authFailed = false;
		this.#error = undefined;
	}

	onUi(ev: UiEvent): void {
		if (ev.kind === 'api-error') {
			if (ev.code === 'authentication_failed') {
				if (!this.authFailed) this.#log.warn('authentication failed');
				this.authFailed = true;
			}
			this.#error = {code: ev.code, ...(ev.detail !== undefined && {detail: ev.detail})};
		}
		if (ev.kind === 'rate-limit') this.#noteLimit(ev.info);
	}

	classify(detail: string | undefined, terminalReason?: string): FailureKind | undefined {
		const cliDetail = this.#error?.detail ?? detail;
		return classifyFailure({
			...(this.#error !== undefined && {code: this.#error.code}),
			...(terminalReason !== undefined && {terminalReason}),
			...(cliDetail !== undefined && {detail: cliDetail}),
			...(this.rateLimit !== undefined && {rateLimit: this.rateLimit}),
		});
	}

	message(kind: FailureKind): string {
		const cliText = this.#error?.detail;
		return failureMessage(kind, {
			...(this.rateLimit !== undefined && {rateLimit: this.rateLimit}),
			...(cliText !== undefined && {cliText}),
			surface: 'chat',
			clock: this.#clock,
		});
	}

	#noteLimit(info: RateLimitInfo): void {
		const prev = this.rateLimit;
		this.rateLimit = info;
		const fields = {
			status: info.status,
			...(info.type !== undefined && {type: info.type}),
			...(info.utilization !== undefined && {pct: Math.round(info.utilization * 100)}),
			...(info.resetsAt !== undefined && {resetsInMin: Math.max(0, Math.round((info.resetsAt * 1000 - this.#clock.now()) / 60_000))}),
		};
		if (prev?.status !== info.status || prev?.type !== info.type) this.#log.info('rate limit', fields);
		else if (prev.utilization !== info.utilization) this.#log.debug('rate limit', fields);
	}
}
