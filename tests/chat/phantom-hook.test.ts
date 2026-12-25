import assert from 'node:assert/strict';
import {mkdir, mkdtemp, realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {HookEvent, HookInput} from '@anthropic-ai/claude-agent-sdk';
import {joinHooks, phantomHooks} from '../../src/chat/phantom-hook.js';
import type {Phantom, PhantomNotes} from '../../src/deps/phantom.js';
import type {Scope} from '../../src/policy.js';
import {makeFakeLog} from '../helpers/fake-log.js';

const MARK = '@@';
type Placed = Parameters<PhantomNotes['place']>;

async function setup(over: Partial<PhantomNotes> = {}) {
	const root = await realpath(await mkdtemp(path.join(tmpdir(), 'phantom-hook-')));
	const web = path.join(root, 'workplace', 'web');
	await mkdir(web, {recursive: true});
	await mkdir(path.join(root, 'docs', 'web'), {recursive: true});
	const scope: Scope = {
		roots: [root],
		denied: [],
		projects: async () => ({roots: [path.join(root, 'workplace')], docs: path.join(root, 'docs'), managed: [path.join(root, 'workplace')], writable: [web]}),
	};
	const placed: Placed[] = [];
	const notes = {
		// Rows that start with the mark are notes.
		take: async (_file: string, text: string) => {
			const lines = text.split('\n');
			return {text: lines.filter(l => !l.startsWith(MARK)).join('\n'), taken: lines.filter(l => l.startsWith(MARK)).map(t => ({text: t.slice(2).trim(), line: 0}))};
		},
		place: async (...a: Placed) => {
			placed.push(a);
			return [{id: 'k1', line: 1}];
		},
		view: async (_file: string, content: string) => `${MARK} k1\r${content}`,
		...over,
	} as unknown as PhantomNotes;
	const hooks = phantomHooks({notes, mark: MARK, hint: ''} as Phantom, scope, makeFakeLog());
	const fire = async (event: HookEvent, input: Record<string, unknown>) => {
		const all: Record<string, unknown>[] = [];
		for (const m of hooks[event] ?? []) {
			if (m.matcher !== undefined && !new RegExp(`^(?:${m.matcher})$`).test(String(input.tool_name))) continue;
			for (const h of m.hooks) {
				const out = await h({hook_event_name: event, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: root, ...input} as HookInput, 't1', {signal: new AbortController().signal});
				const spec = (out as {hookSpecificOutput?: Record<string, unknown>}).hookSpecificOutput;
				if (spec) all.push(spec);
			}
		}
		assert.ok(all.length <= 1);
		return all[0];
	};
	return {fire, placed, file: path.join(web, 'a.ts'), root};
}

test('an edit goes on without its notes and with no decision of its own; they are saved after it', async () => {
	const {fire, placed, file} = await setup();
	const tool_input = {file_path: file, old_string: 'a', new_string: `${MARK} why\nb`, replace_all: false};
	const out = await fire('PreToolUse', {tool_name: 'Edit', tool_input});
	assert.deepEqual(out, {hookEventName: 'PreToolUse', updatedInput: {...tool_input, new_string: 'b'}});
	assert.equal(placed.length, 0);
	const after = await fire('PostToolUse', {tool_name: 'Edit', tool_input, tool_response: {originalFile: 'a'}});
	assert.match(String(after?.additionalContext), /k1 over line 1/);
	assert.deepEqual(placed, [[file, {text: 'b', taken: [{text: 'why', line: 0}], by: 'claude', old: 'a', original: 'a'}]]);
	assert.equal(await fire('PostToolUse', {tool_name: 'Edit', tool_input, tool_response: {}}), undefined);
});

test('a write that failed or was refused saves nothing', async () => {
	for (const event of ['PostToolUseFailure', 'PermissionDenied'] as const) {
		const {fire, placed, file} = await setup();
		const tool_input = {file_path: file, content: `${MARK} why\nb`};
		assert.deepEqual((await fire('PreToolUse', {tool_name: 'Write', tool_input}))?.updatedInput, {file_path: file, content: 'b'});
		await fire(event, {tool_name: 'Write', tool_input});
		await fire('PostToolUse', {tool_name: 'Write', tool_input, tool_response: {}});
		assert.equal(placed.length, 0);
	}
});

test('a note alone is saved without the edit, but not in plan mode or in a read-only project', async () => {
	const {fire, placed, file, root} = await setup();
	const input = (file_path: string) => ({tool_name: 'Edit', tool_input: {file_path, old_string: 'a', new_string: `${MARK} why\na`}});
	assert.match(String((await fire('PreToolUse', {...input(file), permission_mode: 'plan'}))?.permissionDecisionReason), /plan mode/);
	assert.equal(await fire('PreToolUse', input(path.join(root, 'workplace', 'other', 'a.ts'))), undefined);
	assert.equal(placed.length, 0);
	const out = await fire('PreToolUse', input(file));
	assert.equal(out?.permissionDecision, 'deny');
	assert.match(String(out?.permissionDecisionReason), /No change of the file was needed.*k1 over line 1/);
	assert.equal(placed.length, 1);
});

test('what cannot be taken out is not written', async () => {
	const bad = await setup({take: async (_f, text) => ({text, taken: [], problem: 'Not closed'})});
	const broken = await setup({take: async () => Promise.reject(new Error('disk'))});
	for (const s of [bad, broken]) {
		const out = await s.fire('PreToolUse', {tool_name: 'Write', tool_input: {file_path: s.file, content: `${MARK} x`}});
		assert.equal(out?.permissionDecision, 'deny');
	}
});

test('the text of a file under .claude is refused, never changed', async () => {
	const {fire, root} = await setup();
	const write = (file_path: string, content: string) => fire('PreToolUse', {tool_name: 'Write', tool_input: {file_path, content}});
	const agent = path.join(root, 'docs', 'web', '.claude', 'agents', 'a.md');
	assert.match(String((await write(agent, `${MARK} x\n---\nhooks: y`))?.permissionDecisionReason), /no phantom comments/);
	assert.equal(await write(agent, 'x'), undefined);
});

test('an input without the mark is left alone', async () => {
	const {fire, file} = await setup({take: async () => assert.fail('not asked')});
	assert.equal(await fire('PreToolUse', {tool_name: 'Write', tool_input: {file_path: file, content: 'x'}}), undefined);
});

test('notes that could not be saved are told to the model', async () => {
	const {fire, file} = await setup({place: async () => Promise.reject(new Error('The notes are busy'))});
	const tool_input = {file_path: file, content: `${MARK} why\nb`};
	await fire('PreToolUse', {tool_name: 'Write', tool_input});
	assert.match(String((await fire('PostToolUse', {tool_name: 'Write', tool_input, tool_response: {}}))?.additionalContext), /busy.*phantom add/);
});

test('a read shows the notes and keeps the rest of its result', async () => {
	const {fire, file} = await setup();
	const response = {type: 'text', file: {filePath: file, content: 'a\nb', numLines: 2, startLine: 1, totalLines: 2}};
	const read = (tool_response: unknown) => fire('PostToolUse', {tool_name: 'Read', tool_input: {file_path: file}, tool_response});
	assert.deepEqual((await read(response))?.updatedToolOutput, {...response, file: {...response.file, content: `${MARK} k1\ra\nb`}});
	assert.equal(await read({type: 'file_unchanged', file: {filePath: file}}), undefined);
	const failing = await setup({view: async () => Promise.reject(new Error('broken store'))});
	assert.equal(await failing.fire('PostToolUse', {tool_name: 'Read', tool_input: {file_path: failing.file}, tool_response: response}), undefined);
});

test('hints: a note in old_string, and a mark in a Bash command', async () => {
	const {fire, file} = await setup();
	const calls = (old_string: string, tool_response: string) => ({tool_calls: [{tool_name: 'Edit', tool_input: {file_path: file, old_string, new_string: 'x'}, tool_use_id: 't1', tool_response}]});
	assert.match(String((await fire('PostToolBatch', calls(`${MARK} k1\na`, 'String to replace not found in file.')))?.additionalContext), /repeat the edit without them/);
	assert.equal(await fire('PostToolBatch', calls('a', 'String to replace not found in file.')), undefined);
	assert.equal(await fire('PostToolBatch', calls(`${MARK} k1`, 'updated')), undefined);
	assert.match(String((await fire('PostToolUse', {tool_name: 'Bash', tool_input: {command: `echo ${MARK}`}, tool_response: {}}))?.additionalContext), /as they are/);
	assert.equal(await fire('PostToolUse', {tool_name: 'Bash', tool_input: {command: 'ls'}, tool_response: {}}), undefined);
});

test('joined hooks keep the order of each event', () => {
	const m = (matcher: string) => ({matcher, hooks: []});
	assert.deepEqual(joinHooks({PreToolUse: [m('a')]}, {PreToolUse: [m('b')], Stop: [m('c')]}), {PreToolUse: [m('a'), m('b')], Stop: [m('c')]});
});
