import {existsSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../../src/api.js';
import type {PhantomNotes} from '../../../phantom/src/public.js';

export type {PhantomNotes, Taken} from '../../../phantom/src/public.js';

export type Phantom = {notes: PhantomNotes; mark: string; hint: string};

const ENTRY = new URL('../../../phantom/src/public.ts', import.meta.url);
const MANIFEST = new URL('../../../phantom/yena.json', import.meta.url);

// Optional: without the phantom module (or with a broken one) the chat reads and writes files as they are.
export async function loadPhantom(moduleDataDir: string, log: Logger): Promise<Phantom | undefined> {
	if (!existsSync(fileURLToPath(MANIFEST))) return undefined;
	try {
		const mod = (await import(ENTRY.href)) as {phantomNotes?: (dir: string, log?: Logger) => PhantomNotes; MARK?: unknown; PHANTOM_HINT?: unknown};
		if (typeof mod.phantomNotes === 'function' && typeof mod.MARK === 'string' && typeof mod.PHANTOM_HINT === 'string') {
			return {notes: mod.phantomNotes(moduleDataDir, log), mark: mod.MARK, hint: mod.PHANTOM_HINT};
		}
		log.warn('phantom module has no notes for a chat');
	} catch (err) {
		log.warn('phantom module not loaded', {err});
	}
	return undefined;
}
