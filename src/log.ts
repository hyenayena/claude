export const errClass = (err: unknown): string => {
	const name = (err as {constructor?: {name?: unknown}} | null | undefined)?.constructor?.name;
	return typeof name === 'string' ? name : typeof err;
};

export const clip = (text: string, max = 300): string => (text.length > max ? `${text.slice(0, max)}…` : text);
