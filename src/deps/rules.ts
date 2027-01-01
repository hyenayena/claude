import type * as Public from '../../../rules/src/public.js';

export type {Expansion, PathPolicy, PolicyRequest, RulesIndexReader, RulesScope, RulesVerdict, Verdict} from '../../../rules/src/public.js';

type Api = typeof Public;

const ENTRY = new URL('../../../rules/src/public.ts', import.meta.url);

// By the failed import and not by a look at the disk: rules is in the image and this module beside the data, where only
// the host's resolver finds it.
const notInstalled = (err: unknown): boolean => {
	const {code, url} = err as {code?: unknown; url?: unknown};
	return code === 'ERR_MODULE_NOT_FOUND' && typeof url === 'string' && url.split('?')[0] === ENTRY.href;
};

// The rules module decides what a chat may touch; it is optional. Not installed: undefined, and every chat and ask
// runs with no tools at all. Installed but unable to say (too old, broken): claude does not load, so nothing runs on
// a guess.
const loaded: Api | undefined = await (import(ENTRY.href) as Promise<Api>).catch((err: unknown) => {
	if (notInstalled(err)) return undefined;
	throw err;
});
if (loaded && (typeof loaded.sharedDenied !== 'function' || typeof loaded.rulesVerdict !== 'function')) {
	throw new Error('The rules module cannot say what the chat may touch (update it: mod install rules)');
}

// Tests turn the module off to see the chat without it.
let api: Api | undefined = loaded;
export const setRulesForTests = (on: boolean): void => {
	api = on ? loaded : undefined;
};

export const rulesInstalled = (): boolean => api !== undefined;

/** The whole rules module, for the tests that run its conformance kit against claude's enforcement. */
export const rulesKitForTests = (): Api => {
	if (loaded === undefined) throw new Error('The rules module is not installed: its conformance kit cannot run');
	return loaded;
};

// Reached only when tools run, which they never do without the module: an error, never an empty answer.
const need = (): Api => {
	if (api === undefined) throw new Error('The rules module is not installed: no tool may run');
	return api;
};

export const RULES_FILE = '.yenarules';
export const INDEX_MAX_AGE_MS = 15_000;

export const entriesInside: Api['entriesInside'] = (...a) => need().entriesInside(...a);
export const rulesIndex: Api['rulesIndex'] = (...a) => need().rulesIndex(...a);
export const rulesLists: Api['rulesLists'] = (...a) => need().rulesLists(...a);
export const rulesVerdict: Api['rulesVerdict'] = (...a) => need().rulesVerdict(...a);
export const sharedDenied: Api['sharedDenied'] = (...a) => need().sharedDenied(...a);
/** With a rules module older than 0.2.7 a chat that was given only a part does not open, for nothing would close the rest. */
export const reachOf: Api['reachOf'] = (...a) => {
	const m = need() as Partial<Api>;
	if (typeof m.reachOf !== 'function') throw new Error('The rules module cannot keep a chat to the folders it was given (update it: mod install rules)');
	return m.reachOf(...a);
};
export const resetRulesCaches = (): void => api?.resetRulesCaches();

/** False with a rules module older than 0.2.3: the usual check decides. */
export const onlyReads = async (...a: Parameters<Api['onlyReads']>): Promise<boolean> => {
	const m = need() as Partial<Api>;
	return typeof m.onlyReads === 'function' && m.onlyReads(...a);
};
