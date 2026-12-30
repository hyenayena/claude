import assert from 'node:assert/strict';
import {chmod, mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {after, test} from 'node:test';
import type {ClaudeDeps} from '../src/commands.js';
import type {CredentialOpts} from '../src/credentials.js';
import type {ChatSession} from '../src/deps/chat.js';
import {setChatLimit} from '../../chat/src/public.js';

const MOST = 4;
import {createSessionHub} from '../src/session-hub.js';
import {readHolder} from '../src/sessions/lock.js';
import {createStore} from '../src/store.js';
import type {ChatQueryFn, QueryFn} from '../src/types.js';
import {makeFakeLog} from './helpers/fake-log.js';

const setup = async (withDir = true) => {
	const dataDir = await mkdtemp(join(tmpdir(), 'claude-hub-'));
	const sessionDir = await mkdtemp(join(tmpdir(), 'claude-hub-run-'));
	await chmod(sessionDir, 0o700);
	const log = makeFakeLog();
	const deps: ClaudeDeps = {
		dataDir,
		env: {},
		log,
		loadQuery: async () => (() => (async function* () {})()) as unknown as QueryFn,
		loadChatQuery: async () => (() => undefined) as unknown as ChatQueryFn,
		login: {probe: async () => undefined},
		loadRetired: async () => undefined,
		...(withDir && {sessionDir: () => sessionDir}),
	};
	const credOpts: CredentialOpts = {env: {}, dataDir, log};
	return {hub: createSessionHub(deps, createStore(dataDir, log), credOpts, log), sessionDir};
};

const session = (over: Partial<ChatSession> = {}): ChatSession => ({state: 'running', pendingPermissions: [], interrupt: async () => {}, ...over}) as unknown as ChatSession;

test('chats of this process work side by side, up to the limit of the user, if there is one; the lock another yena sees is held while any works', async () => {
	const {hub, sessionDir} = await setup();
	const locks = Array.from({length: MOST}, () => hub.chatTurnLock(() => session()));
	for (const l of locks) l.acquire();
	assert.equal(hub.working, MOST);
	const holder = readHolder(sessionDir).holder;
	assert.equal(holder?.pid, process.pid, 'one lock for the whole process');
	setChatLimit(MOST);
	after(() => setChatLimit(undefined));
	const extra = hub.chatTurnLock(() => session());
	assert.throws(() => extra.acquire(), new RegExp(`${MOST} chats are working`));
	assert.equal(extra.held, false);
	locks[0]!.release();
	extra.acquire();
	assert.equal(hub.working, MOST);
	for (const l of [...locks.slice(1), extra]) l.release();
	assert.equal(hub.working, 0);
	assert.equal(readHolder(sessionDir).holder, undefined, 'given back once no chat works');
});

test("this process's own working chats do not make a new chat wait, however many are open", async () => {
	const {hub} = await setup();
	const lock = hub.chatTurnLock(() => session());
	lock.acquire();
	const route = hub.routeChat({attach: false, keep: false});
	assert.equal(route.kind, 'local');
	if (route.kind === 'local') route.release();
	const releases: (() => void)[] = [];
	for (let i = 0; i < 12; i++) {
		const r = hub.routeChat({attach: false, keep: false});
		assert.equal(r.kind, 'local');
		if (r.kind === 'local') releases.push(r.release);
	}
	assert.equal(hub.chatOpen, true);
	for (const r of releases) r();
	assert.equal(hub.chatOpen, false);
	lock.release();
});
