import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {hostCall, hostedExtras, readLivePatch} from '../../src/chat/hosted.js';
import type {ChatEvent, ChatSession} from '../../src/deps/chat.js';
import {noopLog} from '../../src/deps/host.js';
import type {SessionHub} from '../../src/session-hub.js';

const fakeHub = () =>
	({openSession: undefined, hostedSession: undefined, applyOpenChat: undefined, setOpenTier: undefined, forgetOpenRule: undefined, refreshOpenPin: undefined}) as unknown as SessionHub;

test('a live settings patch from a window is checked field by field', () => {
	assert.deepEqual(readLivePatch({model: 'claude-opus-5-5', effort: 'high', thinking: null, fastMode: true, outputStyle: 'Learning'}), {model: 'claude-opus-5-5', effort: 'high', thinking: null, fastMode: true, outputStyle: 'Learning'});
	assert.throws(() => readLivePatch({effort: 'extreme'}), /effort/);
	assert.throws(() => readLivePatch({env: 'x'}), /Invalid settings/);
	assert.throws(() => readLivePatch('model'), /Invalid settings/);
});

test('in the service a host call reaches the open chat, and is refused without one or for an unknown op', async () => {
	const hub = fakeHub();
	await assert.rejects(hostCall(hub, 'applyLive', {model: null}), /No chat is open/);
	const applied: unknown[] = [];
	const tiers: unknown[] = [];
	const forgotten: string[] = [];
	hub.applyOpenChat = p => void applied.push(p);
	hub.setOpenTier = t => void tiers.push(t);
	(hub as {openSession: unknown}).openSession = {forget: (r: string) => void forgotten.push(r)};
	await hostCall(hub, 'applyLive', {fastMode: false});
	await hostCall(hub, 'setTier', 'strong');
	await hostCall(hub, 'forget', 'Bash(ls:*)');
	assert.deepEqual(applied, [{fastMode: false}]);
	assert.deepEqual(tiers, ['strong']);
	assert.deepEqual(forgotten, ['Bash(ls:*)']);
	await assert.rejects(hostCall(hub, 'setTier', 'huge'), /Unknown tier/);
	await assert.rejects(hostCall(hub, 'exec', 'rm'), /Unknown call/);
});

test('in the service a host call for one of several open chats reaches that chat; a rule removed reaches them all', async () => {
	const hub = {...fakeHub(), open: new Map()} as unknown as SessionHub;
	const seen: unknown[] = [];
	const entry = (name: string) => ({
		applyLive: (p: unknown) => void seen.push([name, 'live', p]),
		setTier: (t: unknown) => void seen.push([name, 'tier', t]),
		forget: (r: string) => void seen.push([name, 'forget', r]),
		refreshPin: () => {},
		keyOnly: false,
	});
	const a = {} as ChatSession;
	const b = {} as ChatSession;
	hub.open.set(a, entry('a'));
	hub.open.set(b, entry('b'));
	await hostCall(hub, 'setTier', 'strong', b);
	await hostCall(hub, 'applyLive', {fastMode: true}, a);
	await hostCall(hub, 'forget', 'Bash(ls:*)');
	assert.deepEqual(seen, [['b', 'tier', 'strong'], ['a', 'live', {fastMode: true}], ['a', 'forget', 'Bash(ls:*)'], ['b', 'forget', 'Bash(ls:*)']]);
});

test("a window that shows a hosted chat sends its live settings there and lets go when it leaves", async () => {
	const hub = fakeHub();
	const calls: unknown[] = [];
	const subs = new Set<(e: ChatEvent) => void>();
	const session = {
		sessionId: 's1',
		state: 'idle',
		subscribe: (cb: (e: ChatEvent) => void) => (subs.add(cb), () => subs.delete(cb)),
		providerCall: async (op: string, arg: unknown) => void calls.push([op, arg]),
	} as unknown as ChatSession;
	const dir = mkdtempSync(path.join(os.tmpdir(), 'hosted-'));
	const extras = hostedExtras(session, hub, {credOpts: {env: {}, dataDir: dir, log: noopLog}, redact: t => t, log: noopLog, shellTmp: () => dir});
	assert.equal(hub.hostedSession, session);
	hub.applyOpenChat!({effort: 'low'});
	hub.setOpenTier!('auto');
	hub.forgetOpenRule!('r');
	await new Promise(r => setTimeout(r, 5));
	assert.deepEqual(calls, [['applyLive', {effort: 'low'}], ['setTier', 'auto'], ['forget', 'r']]);
	assert.equal(extras.shell?.hasTmp, true);
	assert.equal(subs.size, 2);
	extras.dispose();
	assert.equal(subs.size, 0);
	assert.equal(hub.hostedSession, undefined);
	assert.equal(hub.applyOpenChat, undefined);
});
