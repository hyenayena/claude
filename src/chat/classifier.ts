import type {Options} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../src/api.js';
import type {ChatQueryFn} from '../types.js';
import {askOnce} from './one-shot.js';
import {parseVerdict, type Verdict} from './router.js';

export const ROUTE_TIMEOUT_MS = 6000;
const RESULT_CAP = 400;

export type ClassifyResult =
	| {ok: true; verdict: Verdict; ms: number; tokens: {in: number; out: number}}
	| {ok: false; reason: 'timeout' | 'error' | 'invalid' | 'aborted'; ms: number; /** An answer that cannot be read was paid for too. */ tokens?: {in: number; out: number}};

export type Classifier = {classify(prompt: string, signal?: AbortSignal): Promise<ClassifyResult>};

export function createClassifier(p: {query: ChatQueryFn; options: () => Options; log: Logger; timeoutMs?: number}): Classifier {
	const {query, options, log, timeoutMs = ROUTE_TIMEOUT_MS} = p;
	return {
		async classify(prompt, signal) {
			const r = await askOnce({query, options, log, prompt, timeoutMs, maxChars: RESULT_CAP, ...(signal && {signal})});
			if (!r.ok) return r;
			const verdict = parseVerdict(r.text);
			return verdict ? {ok: true, verdict, ms: r.ms, tokens: r.tokens} : {ok: false, reason: 'invalid', ms: r.ms, tokens: r.tokens};
		},
	};
}
