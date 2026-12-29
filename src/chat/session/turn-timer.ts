/** Ends a turn that shows no sign of life; stands still while the user is asked something. */
export class TurnTimer {
	#timer: NodeJS.Timeout | undefined;
	#deadline = 0;
	#remaining: number | undefined;
	#expired: () => void = () => undefined;
	#holds = 0;
	// A hold of an earlier turn releases nothing.
	#epoch = 0;
	readonly #mayResume: () => boolean;

	constructor(mayResume: () => boolean) {
		this.#mayResume = mayResume;
	}

	start(ms: number, expired: () => void): void {
		this.#expired = expired;
		this.#arm(ms);
	}

	/** The turn gave a sign of life: the whole time again. */
	keepAlive(ms: number): void {
		if (!this.#timer) return;
		clearTimeout(this.#timer);
		this.#arm(ms);
	}

	hold(): () => void {
		const epoch = this.#epoch;
		let released = false;
		if (++this.#holds === 1) this.#pause();
		return () => {
			if (released || epoch !== this.#epoch) return;
			released = true;
			if (--this.#holds === 0) this.#resume();
		};
	}

	stop(): void {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#remaining = undefined;
	}

	/** The turn is over, and every hold with it. */
	clear(): void {
		this.stop();
		this.#holds = 0;
		this.#epoch++;
	}

	#arm(ms: number): void {
		this.#deadline = Date.now() + ms;
		this.#timer = setTimeout(this.#expired, ms);
		this.#timer.unref();
	}

	#pause(): void {
		if (!this.#timer) return;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		this.#remaining = Math.max(1, this.#deadline - Date.now());
	}

	#resume(): void {
		const remaining = this.#remaining;
		this.#remaining = undefined;
		if (remaining === undefined || this.#timer || !this.#mayResume()) return;
		this.#arm(remaining);
	}
}
