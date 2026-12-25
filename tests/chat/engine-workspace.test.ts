import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs';
import {mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createChatEngine} from '../../src/chat/engine.js';
import {storeSecret, type CredentialOpts} from '../../src/credentials.js';
import type {ChatQueryFn} from '../../src/types.js';
import {hostVault} from '../../src/vault.js';
import {fakeCredentials} from '../helpers/fake-credentials.js';
import {makeFakeLog} from '../helpers/fake-log.js';

const start = async (workspace?: (workplace: string) => string[]) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'claude-engine-sandbox-')));
	const dataDir = join(root, 'data', 'claude');
	const moduleDir = join(root, 'proj', 'modules', 'claude');
	await mkdir(moduleDir, {recursive: true});
	const workplace = join(root, 'workplace');
	await mkdir(join(root, 'data', 'project'), {recursive: true});
	const state = {v: 1, workplace, stage: join(root, 'stage'), session: {isolated: ['app'], stages: []}};
	writeFileSync(join(root, 'data', 'project', 'state.json'), JSON.stringify(state));
	const shell = join(root, 'shell');
	mkdirSync(shell, {mode: 0o700});
	const log = makeFakeLog();
	const vault = hostVault(fakeCredentials(), log);
	const opts: CredentialOpts = {env: {}, dataDir, vault, log};
	await storeSecret(opts, 'sk-ant-api03-AAAAVALUE0123456789abcdef', 'a');
	const query: ChatQueryFn = () => {
		throw new Error('no query expected');
	};
	const engine = await createChatEngine(
		{fresh: true, ...(workspace && {workspace: {write: workspace(workplace)}})},
		{
			dataDir,
			moduleDir,
			env: {},
			log,
			vault,
			loadChatQuery: async () => query,
			store: {read: async () => ({})},
			isMissingModule: () => false,
			shellTmp: () => shell,
			idleCloseMs: 60_000,
		},
		{stateUpdate: async () => undefined, warn: () => undefined},
	);
	engine.close();
	return {workplace, access: await engine.paths.projects!.read(), sync: engine.paths.projects!.readSync()};
};

test('a subchat writes only in its workspace; the projects stay readable', async () => {
	const tree = join('app', '.yena-worktrees', 'x');
	const all = await start();
	assert.equal(all.access!.writable[0], join(all.workplace, 'app'));
	const sub = await start(w => [join(w, tree), join(w, 'other')]);
	assert.deepEqual(sub.access!.writable, [join(sub.workplace, tree)]);
	assert.deepEqual(sub.sync!.writable, sub.access!.writable);
	assert.equal(sub.access!.roots[0], sub.workplace);
	assert.deepEqual((await start(() => [])).access!.writable, []);
});
