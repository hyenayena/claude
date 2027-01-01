import {randomUUID} from 'node:crypto';
import type {Options, SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../src/api.js';
import {errClass} from '../log.js';
import type {ChatQueryFn} from '../types.js';

// One question to a model beside the chat: no tools, no session, one answer.

export type Tokens = {in: number; out: number};
export type OneShot = {ok: true; text: string; ms: number; tokens: Tokens} | {ok: false; reason: 'timeout' | 'error' | 'aborted'; ms: number};

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null;
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

async function* once(text: string): AsyncIterable<SDKUserMessage> {
	yield {
		type: 'user',
		message: {role: 'user', content: text},
		parent_tool_use_id: null,
		uuid: randomUUID(),
		session_id: '',
	};
}

export async function askOnce(p: {query: ChatQueryFn; options: () => Options; prompt: string; timeoutMs: number; maxChars: number; log: Logger; signal?: AbortSignal}): Promise<OneShot> {
	const {signal} = p;
	const started = Date.now();
	const ms = (): number => Date.now() - started;
	if (signal?.aborted) return {ok: false, reason: 'aborted', ms: 0};
	let q: ReturnType<ChatQueryFn> | undefined;
	let stop: ((reason: 'timeout' | 'aborted') => void) | undefined;
	const stopped = new Promise<'timeout' | 'aborted'>(resolve => {
		stop = resolve;
	});
	const onAbort = (): void => stop?.('aborted');
	signal?.addEventListener('abort', onAbort, {once: true});
	const timer = setTimeout(() => stop?.('timeout'), p.timeoutMs);
	timer.unref?.();
	const run = async (): Promise<{text: string; tokens: Tokens} | 'error'> => {
		q = p.query({prompt: once(p.prompt), options: p.options()});
		for await (const msg of q) {
			const m = msg as unknown;
			if (!isRec(m) || m['type'] !== 'result') continue;
			if (m['subtype'] !== 'success' || m['is_error'] === true || typeof m['result'] !== 'string') return 'error';
			const usage = isRec(m['usage']) ? m['usage'] : {};
			return {
				text: m['result'].slice(0, p.maxChars),
				tokens: {in: count(usage['input_tokens']) + count(usage['cache_read_input_tokens']) + count(usage['cache_creation_input_tokens']), out: count(usage['output_tokens'])},
			};
		}
		return 'error';
	};
	try {
		const running = run();
		// quiet: it is raced below
		running.catch(() => {});
		const outcome = await Promise.race([running, stopped]);
		if (outcome === 'timeout' || outcome === 'aborted' || outcome === 'error') return {ok: false, reason: outcome, ms: ms()};
		return {ok: true, ...outcome, ms: ms()};
	} catch (err) {
		p.log.debug('question beside the chat failed', {errClass: errClass(err)});
		return {ok: false, reason: signal?.aborted ? 'aborted' : 'error', ms: ms()};
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener('abort', onAbort);
		try {
			q?.close?.();
		} catch {
			// quiet: it is closed already
		}
	}
}
