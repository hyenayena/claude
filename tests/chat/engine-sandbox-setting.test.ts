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

test('the Bash sandbox is off by default: no check, no warning, Bash is not refused', async () => {
	const {checked, warnings} = await start({});
	assert.equal(checked, 0);
	assert.ok(!warnings.some(w => /Bash is off/.test(w)));
});

test('with the Bash sandbox setting on, a sandbox that cannot start turns Bash off', async () => {
	const {checked, warnings} = await start({chatSandbox: 'on'});
	assert.equal(checked, 1);
	assert.ok(warnings.some(w => /Bash is off in this chat because its sandbox cannot start: unavailable/.test(w)));
});
