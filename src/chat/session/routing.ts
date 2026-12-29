import type {Logger} from '../../../../../src/api.js';
import type {RouteInfo} from '../../deps/chat.js';
import {errClass} from '../../log.js';
import type {ChatQueryFn} from '../../types.js';
import type {RouteApply} from './options.js';
import {within} from './within.js';

const ROUTE_APPLY_MS = 3_000;

/** The route of a message that was sent before its choice was made: the one the chat has. */
export function keptRoute(prev: RouteInfo | undefined): RouteInfo {
	if (!prev || prev.outcome === 'off') return {outcome: 'off'};
	return {
		outcome: 'kept',
		...(prev.main !== undefined && {main: prev.main}),
		...(prev.rated !== undefined && {rated: prev.rated}),
		...(prev.pinned !== undefined && {pinned: prev.pinned}),
	};
}

/** Puts the chosen model and effort on; false when Claude Code did not take one of them in time. */
export async function applyRouted(q: ReturnType<ChatQueryFn>, apply: RouteApply, log: Logger): Promise<boolean> {
	const bounded = async (what: string, run: (() => Promise<unknown>) | undefined): Promise<boolean> => {
		if (!run) return false;
		try {
			await within(run(), ROUTE_APPLY_MS);
			return true;
		} catch (err) {
			log.warn('route apply failed', {what, errClass: errClass(err)});
			return false;
		}
	};
	let ok = true;
	if (apply.model !== undefined) ok = (await bounded('model', q.setModel && (() => q.setModel!(apply.model ?? undefined)))) && ok;
	if (apply.effort !== undefined) ok = (await bounded('effort', q.applyFlagSettings && (() => q.applyFlagSettings!({effortLevel: apply.effort})))) && ok;
	return ok;
}
