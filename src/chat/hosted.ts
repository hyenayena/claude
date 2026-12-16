import type {Logger} from '../../../../src/api.js';
import {pinnedAccount} from '../accounts.js';
import {EFFORTS, OUTPUT_STYLES, type LivePatch} from '../chat-prefs.js';
import {accountsCtx, type CredentialOpts} from '../credentials.js';
import {isTier, makeScrub, type ChatSession, type HostFeeds, type HostedExtras, type Tier} from '../deps/chat.js';
import {errClass} from '../log.js';
import type {SessionHub} from '../session-hub.js';
import {createPinWatch} from './pin-watch.js';
import {createShellWatch} from './shell-watch.js';
import {ensureShellTmp} from './shell-tmp.js';

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A live settings patch from a window, checked field by field (unknown fields are refused). */
export function readLivePatch(v: unknown): LivePatch {
	if (!isRec(v)) throw new Error('Invalid settings');
	const out: LivePatch = {};
	for (const [key, value] of Object.entries(v)) {
		switch (key) {
			case 'model':
				if (value !== null && !(typeof value === 'string' && value.length <= 100)) throw new Error('Invalid model');
				out.model = value as string | null;
				break;
			case 'effort':
				if (value !== null && !EFFORTS.includes(value as (typeof EFFORTS)[number])) throw new Error('Invalid effort');
				out.effort = value as LivePatch['effort'];
				break;
			case 'thinking':
				if (value !== null && value !== 'disabled') throw new Error('Invalid thinking');
				out.thinking = value as LivePatch['thinking'];
				break;
			case 'fastMode':
				if (typeof value !== 'boolean') throw new Error('Invalid fast mode');
				out.fastMode = value;
				break;
			case 'outputStyle':
				if (value !== null && !OUTPUT_STYLES.includes(value as (typeof OUTPUT_STYLES)[number])) throw new Error('Invalid output style');
				out.outputStyle = value as LivePatch['outputStyle'];
				break;
			default:
				throw new Error('Invalid settings');
		}
	}
	return out;
}

/** In yena's service: what a window asks of a chat open here (its Chat tab, "claude tier", a removed rule); `session`: that chat. */
export async function hostCall(hub: SessionHub, op: string, arg: unknown, session?: ChatSession): Promise<unknown> {
	const entry = session ? hub.open?.get(session) : undefined;
	switch (op) {
		case 'applyLive': {
			const patch = readLivePatch(arg);
			const apply = entry?.applyLive ?? hub.applyOpenChat;
			if (!apply) throw new Error('No chat is open');
			apply(patch);
			return undefined;
		}
		case 'setTier': {
			if (arg !== 'auto' && !isTier(arg)) throw new Error('Unknown tier');
			const set = entry?.setTier ?? hub.setOpenTier;
			if (!set) throw new Error('No chat is open');
			set(arg as Tier | 'auto');
			return undefined;
		}
		case 'forget': {
			if (typeof arg !== 'string' || arg.length > 4096) throw new Error('Invalid rule');
			if (entry) entry.forget(arg);
			else if (hub.open?.size) for (const e of hub.open.values()) e.forget(arg);
			else hub.openSession?.forget(arg);
			return undefined;
		}
		default:
			throw new Error('Unknown call');
	}
}

export type HostedDeps = {credOpts: CredentialOpts; redact: (text: string) => string; log: Logger; shellTmp?: () => string};

/**
 * In a window that shows the chat of yena's service: the live Bash panel and the account pin are read here (the
 * same /tmp and account store), and this window's live settings go to the service.
 */
/** The live Bash panel and the account pin of a chat, read on this machine (the same /tmp and account store). */
function liveParts(session: ChatSession, deps: HostedDeps) {
	const log = deps.log;
	let root: string | undefined;
	try {
		root = (deps.shellTmp ?? ensureShellTmp)();
	} catch (err) {
		log.warn('shell tmp unavailable', {error: errClass(err)});
	}
	const watch = createShellWatch({root, sessionId: () => session.sessionId, scrub: makeScrub(deps.redact), log});
	const unfeed = session.subscribe(e => watch.feed(e));
	const pin = createPinWatch(() => pinnedAccount(accountsCtx(deps.credOpts))?.name);
	const unpin = session.subscribe(e => {
		if (e.type === 'account' || e.type === 'turn-end') pin.refresh();
	});
	return {root, watch, pin, close: () => (unfeed(), unpin(), watch.close())};
}

/** In yena's service: the live parts of its open chat, which the chat host sends to the windows that show it (the yena app). */
export function hostFeeds(session: ChatSession, deps: HostedDeps): HostFeeds {
	const {root, watch, pin, close} = liveParts(session, deps);
	return {shell: {feed: watch, hasTmp: root !== undefined}, pin: {current: pin.current, subscribe: pin.subscribe}, dispose: close};
}

export function hostedExtras(session: ChatSession, hub: SessionHub, deps: HostedDeps): HostedExtras {
	const log = deps.log;
	const {root, watch, pin, close} = liveParts(session, deps);
	const call = (op: string, arg: unknown): void => {
		void session.providerCall?.(op, arg).catch((err: unknown) => log.warn('hosted call failed', {op, error: errClass(err)}));
	};
	hub.hostedSession = session;
	hub.applyOpenChat = patch => call('applyLive', patch);
	hub.setOpenTier = tier => call('setTier', tier);
	hub.forgetOpenRule = rule => call('forget', rule);
	hub.refreshOpenPin = pin.refresh;
	return {
		shell: {feed: watch, hasTmp: root !== undefined},
		pin: {current: pin.current, subscribe: pin.subscribe},
		dispose: () => {
			close();
			if (hub.hostedSession === session) {
				hub.hostedSession = undefined;
				hub.applyOpenChat = undefined;
				hub.setOpenTier = undefined;
				hub.forgetOpenRule = undefined;
				hub.refreshOpenPin = undefined;
			}
		},
	};
}
