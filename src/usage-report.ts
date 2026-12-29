import {createReadStream} from 'node:fs';
import {readdir, stat} from 'node:fs/promises';
import path from 'node:path';
import {createInterface} from 'node:readline';

export type Totals = {calls: number; input: number; cacheRead: number; cacheWrite: number; output: number};

export type UsageReport = {
	sessions: number;
	main: Totals;
	agents: Totals;
	context: {p50: number; p90: number; max: number};
	coldResumes: {count: number; cacheWrite: number};
	tools: {name: string; chars: number; calls: number}[];
	rereads: {file: string; count: number}[];
	sessionsByCost: {id: string; calls: number; cacheRead: number; peak: number}[];
};

export const COLD_RESUME_MIN = 20_000;
const MAX_FILES = 2000;
const TOP = 8;
const MIN_REREADS = 3;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
const emptyTotals = (): Totals => ({calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0});

function resultChars(content: unknown): number {
	if (typeof content === 'string') return content.length;
	if (!Array.isArray(content)) return 0;
	let n = 0;
	for (const part of content) if (isRecord(part) && typeof part['text'] === 'string') n += part['text'].length;
	return n;
}

const percentile = (sorted: readonly number[], p: number): number => (sorted.length === 0 ? 0 : sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!);

export class UsageAnalyzer {
	private readonly main = emptyTotals();
	private readonly agents = emptyTotals();
	private readonly contexts: number[] = [];
	private readonly tools = new Map<string, {chars: number; calls: number}>();
	private readonly reads = new Map<string, number>();
	private readonly sessions: UsageReport['sessionsByCost'] = [];
	private readonly cold = {count: 0, cacheWrite: 0};
	private sessionCount = 0;

	addSession(id: string, lines: Iterable<string>, agent: boolean): void {
		const seen = new Set<string>();
		const toolOf = new Map<string, string>();
		const into = agent ? this.agents : this.main;
		let calls = 0;
		let cacheRead = 0;
		let peak = 0;
		for (const raw of lines) {
			let d: unknown;
			try {
				d = JSON.parse(raw);
			} catch {
				continue;
			}
			if (!isRecord(d) || !isRecord(d['message'])) continue;
			const m = d['message'];
			if (d['type'] === 'assistant') {
				for (const c of Array.isArray(m['content']) ? m['content'] : []) {
					if (!isRecord(c) || c['type'] !== 'tool_use' || typeof c['id'] !== 'string' || typeof c['name'] !== 'string') continue;
					toolOf.set(c['id'], c['name']);
					const t = this.tools.get(c['name']) ?? {chars: 0, calls: 0};
					t.calls++;
					this.tools.set(c['name'], t);
					const input = c['input'];
					if (c['name'] === 'Read' && isRecord(input) && typeof input['file_path'] === 'string') {
						this.reads.set(input['file_path'], (this.reads.get(input['file_path']) ?? 0) + 1);
					}
				}
				const u = m['usage'];
				const id = typeof m['id'] === 'string' ? m['id'] : undefined;
				if (!isRecord(u) || (id !== undefined && seen.has(id))) continue;
				if (id !== undefined) seen.add(id);
				const read = num(u['cache_read_input_tokens']);
				const write = num(u['cache_creation_input_tokens']);
				const input = num(u['input_tokens']);
				if (!agent && calls > 0 && read === 0 && write >= COLD_RESUME_MIN) {
					this.cold.count++;
					this.cold.cacheWrite += write;
				}
				calls++;
				cacheRead += read;
				into.calls++;
				into.input += input;
				into.cacheRead += read;
				into.cacheWrite += write;
				into.output += num(u['output_tokens']);
				const context = input + read + write;
				peak = Math.max(peak, context);
				if (!agent) this.contexts.push(context);
			} else if (d['type'] === 'user' && Array.isArray(m['content'])) {
				for (const c of m['content']) {
					if (!isRecord(c) || c['type'] !== 'tool_result' || typeof c['tool_use_id'] !== 'string') continue;
					const name = toolOf.get(c['tool_use_id']);
					if (name === undefined) continue;
					this.tools.get(name)!.chars += resultChars(c['content']);
				}
			}
		}
		if (calls === 0) return;
		this.sessionCount++;
		if (!agent) this.sessions.push({id, calls, cacheRead, peak});
	}

	report(): UsageReport {
		const sorted = [...this.contexts].sort((a, b) => a - b);
		return {
			sessions: this.sessionCount,
			main: {...this.main},
			agents: {...this.agents},
			context: {p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), max: sorted.at(-1) ?? 0},
			coldResumes: {...this.cold},
			tools: [...this.tools]
				.map(([name, t]) => ({name, ...t}))
				.sort((a, b) => b.chars - a.chars)
				.slice(0, TOP),
			rereads: [...this.reads]
				.filter(([, count]) => count >= MIN_REREADS)
				.map(([file, count]) => ({file, count}))
				.sort((a, b) => b.count - a.count)
				.slice(0, TOP),
			sessionsByCost: [...this.sessions].sort((a, b) => b.cacheRead - a.cacheRead).slice(0, 5),
		};
	}
}

async function* fileLines(file: string): AsyncGenerator<string> {
	const rl = createInterface({input: createReadStream(file, {encoding: 'utf8'}), crlfDelay: Infinity});
	try {
		for await (const l of rl) yield l;
	} finally {
		rl.close();
	}
}

async function listDir(dir: string): Promise<string[]> {
	try {
		return (await readdir(dir)).sort();
	} catch {
		return [];
	}
}

async function recentFiles(projectsDir: string, since: number): Promise<{file: string; id: string; agent: boolean}[]> {
	const out: {file: string; id: string; agent: boolean}[] = [];
	const push = async (file: string, id: string, agent: boolean): Promise<void> => {
		if (out.length >= MAX_FILES) return;
		try {
			const st = await stat(file);
			if (st.isFile() && st.mtimeMs >= since) out.push({file, id, agent});
		} catch {
			// quiet: a transcript removed while listing is skipped
		}
	};
	for (const project of await listDir(projectsDir)) {
		const dir = path.join(projectsDir, project);
		for (const name of await listDir(dir)) {
			if (name.endsWith('.jsonl')) await push(path.join(dir, name), name.slice(0, 8), false);
			else {
				const sub = path.join(dir, name, 'subagents');
				for (const a of await listDir(sub)) if (a.endsWith('.jsonl')) await push(path.join(sub, a), a.slice(0, 14), true);
			}
		}
	}
	return out;
}

export async function buildUsageReport(configDir: string, days: number, now: number = Date.now()): Promise<UsageReport> {
	const analyzer = new UsageAnalyzer();
	for (const f of await recentFiles(path.join(configDir, 'projects'), now - days * 86_400_000)) {
		const lines: string[] = [];
		for await (const l of fileLines(f.file)) lines.push(l);
		analyzer.addSession(f.id, lines, f.agent);
	}
	return analyzer.report();
}

export const tokens = (v: number): string => (v < 1000 ? `${v}` : v < 1_000_000 ? `${(v / 1000).toFixed(1)}k` : `${(v / 1_000_000).toFixed(2)}M`);
