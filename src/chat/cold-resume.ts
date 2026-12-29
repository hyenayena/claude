import {open, readdir, stat} from 'node:fs/promises';
import path from 'node:path';

// The main chat writes its prompt cache with a one-hour lifetime on every account (mainCacheTtl); after that a resume writes the whole history again.
export const MAIN_CACHE_TTL_MS = 60 * 60_000;
export const COLD_RESUME_WARN = 100_000;
const TAIL_BYTES = 512 * 1024;
const SESSION_ID = /^[A-Za-z0-9-]{1,100}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

async function transcriptOf(configDir: string, sessionId: string): Promise<string | undefined> {
	const root = path.join(configDir, 'projects');
	let dirs: string[];
	try {
		dirs = await readdir(root);
	} catch {
		return undefined;
	}
	for (const d of dirs) {
		const file = path.join(root, d, `${sessionId}.jsonl`);
		try {
			if ((await stat(file)).isFile()) return file;
		} catch {
			// quiet: not in this project folder
		}
	}
	return undefined;
}

export function lastMainContext(tail: string): number | undefined {
	const lines = tail.split('\n');
	for (let i = lines.length - 1; i >= 0; i--) {
		const raw = lines[i]!;
		if (!raw.includes('"usage"')) continue;
		let d: unknown;
		try {
			d = JSON.parse(raw);
		} catch {
			continue;
		}
		if (!isRecord(d) || d['type'] !== 'assistant' || d['isSidechain'] === true || !isRecord(d['message'])) continue;
		const u = d['message']['usage'];
		if (!isRecord(u)) continue;
		return num(u['input_tokens']) + num(u['cache_read_input_tokens']) + num(u['cache_creation_input_tokens']);
	}
	return undefined;
}

export async function coldResume(configDir: string, sessionId: string | undefined, now: number = Date.now()): Promise<{idleMs: number; context: number} | undefined> {
	if (sessionId === undefined || !SESSION_ID.test(sessionId)) return undefined;
	const file = await transcriptOf(configDir, sessionId);
	if (file === undefined) return undefined;
	const fh = await open(file, 'r');
	try {
		const {size, mtimeMs} = await fh.stat();
		const idleMs = now - mtimeMs;
		if (idleMs <= MAIN_CACHE_TTL_MS) return undefined;
		const length = Math.min(size, TAIL_BYTES);
		const buf = Buffer.alloc(length);
		await fh.read(buf, 0, length, size - length);
		const context = lastMainContext(buf.toString('utf8'));
		return context !== undefined && context >= COLD_RESUME_WARN ? {idleMs, context} : undefined;
	} finally {
		await fh.close();
	}
}

export function coldResumeNotice(c: {idleMs: number; context: number}): string {
	const hours = Math.floor(c.idleMs / 3_600_000);
	const idle = hours >= 48 ? `${Math.floor(hours / 24)} days` : `${hours} h`;
	return (
		`This chat was idle for ${idle} and holds about ${Math.round(c.context / 1000)}k tokens. ` +
		'Its prompt cache has expired, so the next message writes all of it to the cache again; "chat new" starts fresh for much less.'
	);
}
