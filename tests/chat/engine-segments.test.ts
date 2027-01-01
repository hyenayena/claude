import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {Options} from '@anthropic-ai/claude-agent-sdk';
import * as agentSdk from '@anthropic-ai/claude-agent-sdk';
import {z} from 'zod';
import type {CommandBridge} from '../../../../src/api.js';
import {createChatEngine} from '../../src/chat/engine.js';
import {SEGMENTS_SERVER} from '../../src/chat/segments.js';
import {transcriptFile} from '../../src/chat/title.js';
import {storeSecret} from '../../src/credentials.js';
import {hostVault} from '../../src/vault.js';
import {fakeCredentials} from '../helpers/fake-credentials.js';
import {makeFakeLog} from '../helpers/fake-log.js';

const ID = '11111111-2222-4333-8444-555555555555';

const start = async (more: {fork?: boolean; divided?: boolean}) => {
	const root = mkdtempSync(join(tmpdir(), 'claude-engine-segments-'));
	const dataDir = join(root, 'data', 'claude');
	const moduleDir = join(root, 'proj', 'modules', 'claude');
	mkdirSync(moduleDir, {recursive: true});
	const log = makeFakeLog();
	const vault = hostVault(fakeCredentials(), log);
	await storeSecret({env: {}, dataDir, vault, log}, 'sk-ant-api03-AAAAVALUE0123456789abcdef', 'a');
	const spawned: Options[] = [];
	const engine = await createChatEngine(
		{fresh: false, resume: ID, ...(more.fork && {fork: true})},
		{
			dataDir,
			moduleDir,
			env: {},
			log,
			vault,
			loadChatQuery: async () => p => {
				spawned.push(p.options!);
				return Object.assign((async function* () {
					await new Promise(() => undefined);
				})(), {close: () => undefined}) as never;
			},
			loadConsoleSdk: async () => ({createSdkMcpServer: agentSdk.createSdkMcpServer, tool: agentSdk.tool, z}),
			store: {read: async () => ({})},
			isMissingModule: () => false,
			shellTmp: () => join(root, 'shell'),
			sandboxProblem: () => 'unavailable',
		},
		{commandBridge: {list: () => [], run: async () => assert.fail()} as unknown as CommandBridge, stateUpdate: async () => undefined, warn: () => undefined},
	);
	const fileOf = (id: string): string => transcriptFile(engine.paths.configDir, engine.paths.projectDir, id);
	mkdirSync(join(fileOf(ID), '..'), {recursive: true});
	const entry = (uuid: string, parentUuid: string | null, type: string, message: Record<string, unknown>) => ({uuid, parentUuid, type, sessionId: ID, timestamp: '2026-01-01T10:00:00Z', message});
	const said = (uuid: string) => ({id: `m-${uuid}`, content: [{type: 'text', text: uuid}], usage: {input_tokens: 1000}});
	const all = [entry('p1', null, 'user', {content: 'one'}), entry('a1', 'p1', 'assistant', said('a1')), entry('p2', 'a1', 'user', {content: 'two'}), entry('a2', 'p2', 'assistant', said('a2'))];
	writeFileSync(fileOf(ID), `${all.map(e => JSON.stringify(e)).join('\n')}\n`);
	if (more.divided !== false) {
		mkdirSync(join(dataDir, 'segments'), {recursive: true});
		writeFileSync(join(dataDir, 'segments', `${ID}.json`), JSON.stringify({v: 1, marks: [{at: 'p1', title: 'One', state: 'folded'}, {at: 'p2', title: 'Two', state: 'open'}]}));
	}
	engine.session.send('go on');
	engine.close();
	return {options: spawned[0]!, fileOf, dataDir};
};

test('a chat that starts with a cold cache has its folded segments taken out first, and the tool', async () => {
	const {options, fileOf} = await start({});
	assert.equal(options.resume, ID);
	assert.ok(options.mcpServers?.[SEGMENTS_SERVER]);
	assert.match(readFileSync(fileOf(ID), 'utf8'), /\[Folded segment of this chat, messages 1 \\"One\\"/);
});

test('a fork of a divided chat is a copy of the whole of it', async () => {
	const {options, fileOf, dataDir} = await start({fork: true});
	assert.notEqual(options.resume, ID);
	assert.equal(options.forkSession, undefined);
	assert.match(readFileSync(fileOf(options.resume!), 'utf8'), /\[Folded segment/);
	assert.doesNotMatch(readFileSync(fileOf(ID), 'utf8'), /\[Folded segment/);
	assert.ok(existsSync(join(dataDir, 'segments', `${options.resume}.json`)));
});

test('a chat without segments is forked by Claude Code', async () => {
	const {options} = await start({fork: true, divided: false});
	assert.equal(options.resume, ID);
	assert.equal(options.forkSession, true);
});
