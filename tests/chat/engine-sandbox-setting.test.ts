import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createChatEngine} from '../../src/chat/engine.js';
import {storeSecret, type CredentialOpts} from '../../src/credentials.js';
import type {ChatQueryFn, ClaudeState} from '../../src/types.js';
import {hostVault} from '../../src/vault.js';
import {fakeCredentials} from '../helpers/fake-credentials.js';
import {makeFakeLog} from '../helpers/fake-log.js';

const start = async (state: ClaudeState) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-engine-sandbox-')));
	const dataDir = join(root, 'data', 'claude');
	const moduleDir = join(root, 'proj', 'modules', 'claude');
	await mkdir(moduleDir, {recursive: true});
	const shell = join(root, 'shell');
	mkdirSync(shell, {mode: 0o700});
	const log = makeFakeLog();
	const vault = hostVault(fakeCredentials(), log);
	const opts: CredentialOpts = {env: {}, dataDir, vault, log};
	await storeSecret(opts, 'sk-ant-api03-AAAAVALUE0123456789abcdef', 'a');
	const query: ChatQueryFn = () => {
		throw new Error('no query expected');
	};
	let checked = 0;
	const warnings: string[] = [];
	const engine = await createChatEngine(
		{fresh: true},
		{
			dataDir,
			moduleDir,
			env: {},
			log,
			vault,
			loadChatQuery: async () => query,
			store: {read: async () => state},
			isMissingModule: () => false,
			shellTmp: () => shell,
			sandboxProblem: () => (checked++, 'unavailable'),
			idleCloseMs: 60_000,
		},
		{stateUpdate: async () => undefined, warn: w => void warnings.push(w)},
	);
	engine.close();
	return {checked, warnings};
};

class Q {
	buf: unknown[] = [];
	wake: (() => void) | undefined;
	closed = false;
	constructor(readonly options: {sandbox?: {enabled?: boolean}; resume?: string}) {}
	emit(m: unknown): void {
		this.buf.push(m);
		this.wake?.();
	}
	async interrupt(): Promise<void> {}
	async setPermissionMode(): Promise<void> {}
	async applyFlagSettings(): Promise<void> {}
	close(): void {
		this.closed = true;
	}
	async *[Symbol.asyncIterator](): AsyncGenerator<unknown> {
		for (;;) {
			if (this.buf.length > 0) yield this.buf.shift();
			else await new Promise<void>(r => (this.wake = r));
		}
	}
}

const open = async (state: ClaudeState, problem?: string) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-engine-sandbox-')));
	const dataDir = join(root, 'data', 'claude');
	const moduleDir = join(root, 'proj', 'modules', 'claude');
	await mkdir(moduleDir, {recursive: true});
	mkdirSync(join(root, 'shell'), {mode: 0o700});
	const log = makeFakeLog();
	const vault = hostVault(fakeCredentials(), log);
	await storeSecret({env: {}, dataDir, vault, log}, 'sk-ant-api03-AAAAVALUE0123456789abcdef', 'a');
	const queries: Q[] = [];
	const engine = await createChatEngine(
		{fresh: true},
		{
			dataDir,
			moduleDir,
			env: {},
			log,
			vault,
			loadChatQuery: async () => ((p: {options: Q['options']}) => {
				const q = new Q(p.options);
				queries.push(q);
				return q;
			}) as never,
			store: {read: async () => state},
			isMissingModule: () => false,
			shellTmp: () => join(root, 'shell'),
			sandboxProblem: () => problem,
			idleCloseMs: 60_000,
		},
		{stateUpdate: async () => undefined, warn: () => undefined},
	);
	const settle = () => new Promise(r => setTimeout(r, 30));
	const turn = async (text: string) => {
		engine.session.send(text);
		await settle();
		queries.at(-1)!.emit({type: 'system', subtype: 'init', session_id: 'sess-1', model: 'm', apiKeySource: 'env'});
		queries.at(-1)!.emit({type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 'sess-1'});
		await settle();
	};
	return {engine, queries, turn};
};

test('with the Bash sandbox setting off: no check, no warning, Bash is not refused', async () => {
	const {checked, warnings} = await start({chatSandbox: 'off'});
	assert.equal(checked, 0);
	assert.ok(!warnings.some(w => /Bash is off/.test(w)));
});

test('the Bash sandbox is on by default, and one that cannot start turns Bash off', async () => {
	const {checked, warnings} = await start({});
	assert.equal(checked, 1);
	assert.ok(warnings.some(w => /Bash is off in this chat because its sandbox cannot start: unavailable/.test(w)));
});

test('with the setting off, the sandbox mode turns the sandbox on from the next message, and leaving it turns it off', async () => {
	const {engine, queries, turn} = await open({chatSandbox: 'off'});
	await turn('one');
	assert.equal(queries.at(-1)!.options.sandbox?.enabled, undefined);
	engine.session.setMode('sandbox');
	await turn('two');
	assert.equal(queries.length, 2);
	assert.equal(queries.at(-1)!.options.sandbox?.enabled, true);
	assert.equal(queries.at(-1)!.options.resume, 'sess-1');
	await turn('three');
	assert.equal(queries.length, 2);
	engine.session.setMode('default');
	await turn('four');
	assert.equal(queries.length, 3);
	assert.equal(queries.at(-1)!.options.sandbox?.enabled, undefined);
	engine.close();
});

test('the sandbox mode is refused with the reason where the sandbox cannot start', async () => {
	const {engine} = await open({}, 'no bwrap');
	const modes: {mode: string; error?: string}[] = [];
	engine.session.subscribe(e => e.type === 'mode' && modes.push(e));
	engine.session.setMode('sandbox');
	assert.equal(engine.session.mode, 'default');
	assert.match(modes.at(-1)!.error ?? '', /cannot start: no bwrap/);
	engine.close();
});
