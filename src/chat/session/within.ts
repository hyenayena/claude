/** A promise that ends in time, or as soon as the signal says so. */
export const within = <T>(p: Promise<T>, ms: number, signal?: AbortSignal): Promise<T> =>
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
