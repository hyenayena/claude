import assert from 'node:assert/strict';
import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {test} from 'node:test';
import type {Options, SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';
import {onUsage, type UsageNote} from '../src/deps/chat.js';
import {transcriptFile} from '../src/chat/title.js';
import {createClaude} from '../src/commands.js';
import {resolvePaths} from '../src/config.js';
import type {ChatQueryFn, QueryFn} from '../src/types.js';

const ID = '11111111-aaaa-4bbb-8ccc-222222222222';
const KEY = 'sk-ant-api03-AAAAVALUE0123456789abcdef';

const setup = async (answer: Record<string, unknown>) => {
	const root = await mkdtemp(join(tmpdir(), 'claude-summary-'));
	const dataDir = join(root, 'data');
	const moduleDir = join(root, 'modules', 'claude');
	const paths = resolvePaths(dataDir, moduleDir);
	const file = transcriptFile(paths.configDir, paths.projectDir, ID);
	await mkdir(dirname(file), {recursive: true});
	const rows = [
		{type: 'user', uuid: 'u1', parentUuid: null, message: {role: 'user', content: 'fix the build'}},
		{type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: {id: 'm1', content: [{type: 'text', text: 'Done'}]}},
	];
	await writeFile(file, rows.map(r => `${JSON.stringify(r)}\n`).join(''));
	const calls: {options: Options; prompt: string}[] = [];
	const loadChatQuery = async (): Promise<ChatQueryFn> => p =>
		Object.assign(
			(async function* () {
				for await (const m of p.prompt as AsyncIterable<SDKUserMessage>) {
					calls.push({options: p.options!, prompt: String(m.message.content)});
					break;
				}
				yield {type: 'result', subtype: 'success', usage: {input_tokens: 100, output_tokens: 20}, ...answer};
			})(),
			{close: () => undefined},
		) as never;
	const {provider} = createClaude({dataDir, moduleDir, env: {ANTHROPIC_API_KEY: KEY}, loadQuery: async () => (() => (async function* () {})()) as unknown as QueryFn, loadChatQuery, login: {probe: async () => undefined}});
	return {provider, calls};
};

test('the light model writes the summary without tools or a session, and it is counted', async () => {
	const {provider, calls} = await setup({result: `The build is fixed. ${KEY}`});
	const notes: UsageNote[] = [];
	const off = onUsage(n => notes.push(n));
	const text = await provider.summarize!(ID, {origin: 'user'});
	off();
	assert.match(text!, /^The build is fixed\. /);
	assert.ok(!text!.includes(KEY));
	const {options, prompt} = calls[0]!;
	assert.match(prompt, /User: fix the build\n\nAssistant: Done/);
	assert.match(String(options.systemPrompt), /note a coding assistant takes/);
	assert.deepEqual([options.model, options.tools, options.persistSession, options.maxTurns, options.mcpServers], ['haiku', [], false, 1, {}]);
	assert.deepEqual(notes.map(n => [n.purpose, n.model, n.input, n.output, n.session]), [['carry', 'haiku', 100, 20, ID]]);
});

test('no summary is an error, not a text of the failure', async () => {
	const {provider} = await setup({result: 'Credit balance is too low', is_error: true});
	await assert.rejects(provider.summarize!(ID, {origin: 'user'}), /not written \(error\)/);
});
