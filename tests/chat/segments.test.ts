import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {formatCarry} from '../../../chat/src/public.js';
import {listPrompts, readHistory, readTranscriptDetail} from '../../src/chat/history.js';
import {createChatSegments} from '../../src/chat/segments.js';
import {transcriptFile} from '../../src/chat/title.js';
import {OLD_THINKING, type Entry} from '../../src/chat/transcript-view.js';
import {makeFakeLog} from '../helpers/fake-log.js';

const START = Date.parse('2026-01-01T10:00:00Z');
const HOUR = 60 * 60_000;
const ID = '11111111-2222-4333-8444-555555555555';
const load = {cacheTtlMs: HOUR};

// A chat as Claude Code writes it: an entry for every block, two calls at once with the second result beside the chain.
const chat = (turns: number) => {
	const root = mkdtempSync(path.join(tmpdir(), 'claude-segments-'));
	const dirs = {dataDir: path.join(root, 'data'), configDir: path.join(root, 'config'), projectDir: '/proj'};
	const file = transcriptFile(dirs.configDir, dirs.projectDir, ID);
	mkdirSync(path.dirname(file), {recursive: true});
	const entries: Entry[] = [{type: 'mode', sessionId: ID}];
	let parent: string | null = null;
	const add = (uuid: string, type: string, fields: Record<string, unknown>, from = parent): void => {
		entries.push({uuid, parentUuid: from, type, sessionId: ID, isSidechain: false, timestamp: new Date(START).toISOString(), ...fields});
		parent = uuid;
	};
	const answer = (uuid: string, id: string, block: Record<string, unknown>, context: number): void =>
		add(uuid, 'assistant', {message: {id, role: 'assistant', content: [block], usage: {input_tokens: 10, cache_read_input_tokens: context, cache_creation_input_tokens: 0, output_tokens: 5}}});
	for (let n = 1; n <= turns; n++) {
		add(`p${n}`, 'user', {message: {role: 'user', content: `question ${n}`}});
		if (n === 1) add('snap', 'attachment', {attachment: {type: 'prompt_snapshot', systemPrompt: ['x']}});
		answer(`t${n}`, `m${n}`, {type: 'thinking', thinking: `thought ${n}`, signature: 's'}, n * 10_000);
		answer(`c${n}`, `m${n}`, {type: 'tool_use', id: `tu${n}`, name: 'Bash', input: {command: `run ${n}`}}, n * 10_000);
		answer(`d${n}`, `m${n}`, {type: 'tool_use', id: `tv${n}`, name: 'Bash', input: {command: `also ${n}`}}, n * 10_000);
		add(`r${n}`, 'user', {message: {role: 'user', content: [{type: 'tool_result', tool_use_id: `tu${n}`, content: `output ${n}`}]}}, `c${n}`);
		add(`q${n}`, 'user', {message: {role: 'user', content: [{type: 'tool_result', tool_use_id: `tv${n}`, content: 'x'.repeat(4000)}]}}, `d${n}`);
		answer(`a${n}`, `n${n}`, {type: 'text', text: `answer ${n}`}, n * 10_000);
	}
	const write = (): void => writeFileSync(file, `${entries.map(e => JSON.stringify(e)).join('\n')}\n`, {mode: 0o600});
	write();
	const read = (of = file): Entry[] => readFileSync(of, 'utf8').trim().split('\n').map(l => JSON.parse(l) as Entry);
	let clock = START + 1000;
	const segments = createChatSegments({...dirs, log: makeFakeLog(), now: () => clock});
	const run = (action: string, ...parts: Record<string, unknown>[]) => segments.call(ID, {action, parts});
	// What Claude Code sends: from the last entry back.
	const seen = (of = file): string[] => {
		const byId = new Map(read(of).flatMap(e => (e.uuid ? [[e.uuid, e] as const] : [])));
		const out: string[] = [];
		for (let e = [...byId.values()].filter(x => x.type !== OLD_THINKING).at(-1); e; e = byId.get(e.parentUuid ?? '')) {
			const c = (e['message'] as {content?: unknown} | undefined)?.content;
			out.unshift(typeof c === 'string' ? c : e.uuid!);
		}
		return out;
	};
	return {dirs, file, read, run, segments, seen, write: (more: Entry[]) => (entries.splice(0, entries.length, ...read(), ...more), write()), cold: () => (clock = START + 2 * HOUR), warm: () => (clock = START + 1000)};
};

const turn = (n: number): string[] => [`question ${n}`, `c${n}`, `d${n}`, `q${n}`, `a${n}`];

test('a folded segment leaves the chain once the cache is cold, and only its line is linked', () => {
	const c = chat(4);
	c.run('split', {from: 1, title: 'First'}, {from: 2, title: 'Second'}, {from: 4, title: 'Now'});
	const before = readFileSync(c.file, 'utf8');
	assert.equal(c.segments.due(ID, load), false);
	c.run('fold', {from: 2, summary: 'It works.'});
	assert.equal(c.segments.due(ID, load), false);
	c.segments.apply(ID, load);
	assert.equal(readFileSync(c.file, 'utf8'), before);

	c.cold();
	assert.equal(c.segments.due(ID, load), true);
	assert.ok(c.segments.leaves(ID) > 2000);
	c.segments.apply(ID, load);
	const seen = c.seen();
	const note = seen.find(s => s.startsWith('[Folded'))!;
	assert.match(note, /messages 2-3 "Second"\. It works\./);
	assert.deepEqual(seen, ['question 1', 'snap', 't1', 'c1', 'd1', 'q1', 'a1', note, ...turn(4)]);
	// Thinking after the changed place would be refused.
	assert.deepEqual(c.read().filter(e => e.type === OLD_THINKING).map(e => e.uuid), ['t4']);
	assert.equal(c.segments.due(ID, load), false);
	assert.equal(c.segments.leaves(ID), 0);
});

test('the user still has the whole chat', async () => {
	const c = chat(3);
	const [history, prompts, detail] = [await readHistory(c.file), await listPrompts(c.file), await readTranscriptDetail(c.file)];
	c.run('split', {from: 1, title: 'A'}, {from: 2, title: 'B'}, {from: 3, title: 'Now'});
	c.run('fold', {from: 1}, {from: 2});
	c.cold();
	c.segments.apply(ID, load);
	assert.match(c.seen()[0]!, /^\[Folded segment/);
	assert.match(c.seen()[2]!, /^\[Folded segment/);
	assert.deepEqual([c.seen()[1], ...c.seen().slice(3)], ['snap', ...turn(3)]);
	assert.deepEqual(await readHistory(c.file), history);
	assert.deepEqual(await listPrompts(c.file), prompts);
	assert.deepEqual(await readTranscriptDetail(c.file), detail);
});

test('a deleted segment is erased for good, and what is left hangs together', async () => {
	const c = chat(5);
	c.write([
		{type: 'file-history-snapshot', messageId: 'p2', snapshot: {}},
		{type: 'queue-operation', operation: 'enqueue', content: 'question 2'},
		{type: 'last-prompt', lastPrompt: 'question 2', leafUuid: 'a2'},
		{type: 'last-prompt', lastPrompt: 'question 2', leafUuid: 'p1'},
		{uuid: 'h2', parentUuid: 'a5', type: 'user', sessionId: ID, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'z', content: 'ok'}]}, toolUseResult: {agentId: 'kept'}},
	]);
	const at = c.read().findIndex(e => e.uuid === 'r2');
	const all = c.read();
	all[at] = {...all[at]!, toolUseResult: {agentId: 'lost'}};
	writeFileSync(c.file, `${all.map(e => JSON.stringify(e)).join('\n')}\n`);
	const agents = path.join(path.dirname(c.file), ID, 'subagents');
	mkdirSync(agents, {recursive: true});
	for (const a of ['lost', 'kept']) writeFileSync(path.join(agents, `agent-${a}.jsonl`), '{}');

	c.run('split', {from: 1, title: 'A'}, {from: 2, title: 'B'}, {from: 3, title: 'C'}, {from: 5, title: 'Now'});
	c.run('fold', {from: 3});
	c.run('delete', {from: 2, title: 'B'});
	assert.match(readFileSync(c.file, 'utf8'), /question 2/);
	c.cold();
	c.segments.apply(ID, load);
	const text = readFileSync(c.file, 'utf8');
	assert.doesNotMatch(text, /question 2|answer 2|output 2|thought 2|"p2"|"a2"/);
	assert.deepEqual(readdirSync(agents), ['agent-kept.jsonl']);
	const seen = c.seen();
	assert.match(seen[7]!, /messages 2-3 "C"/);
	assert.deepEqual([...seen.slice(0, 7), ...seen.slice(8)], ['question 1', 'snap', 't1', 'c1', 'd1', 'q1', 'a1', ...turn(5), 'h2']);
	// A rewind goes to a message that is there.
	assert.deepEqual((await listPrompts(c.file)).map(p => [p.uuid, p.parentUuid]), [['p1', null], ['p3', 'a1'], ['p4', 'a3'], ['p5', 'a4']]);
	assert.equal(c.segments.due(ID, load), false);
	assert.match(c.run('list').content[0]!.text, /^1 · "A".*\n2-3 · "C" · folded.*\n4 · "Now"/);

	c.run('unfold', {from: 2});
	c.segments.apply(ID, load);
	assert.deepEqual(c.seen().slice(7), [...turn(3), ...turn(4), ...turn(5), 'h2']);
});

test('the first segment, folded already, can be erased; the instructions the chat began with stay', () => {
	const c = chat(3);
	c.run('split', {from: 1, title: 'A'}, {from: 3, title: 'Now'});
	c.run('fold', {from: 1});
	c.cold();
	c.segments.apply(ID, load);
	c.run('delete', {from: 1, title: 'A'});
	assert.equal(c.segments.due(ID, load), true);
	c.segments.apply(ID, load);
	assert.deepEqual(c.seen(), ['snap', ...turn(3)]);
	assert.equal(c.read().find(e => e.uuid === 'snap')!.parentUuid, null);
	assert.doesNotMatch(readFileSync(c.file, 'utf8'), /question [12]|"p[12]"/);
});

test('unfold gives the text at once, then the segment is back in its place and the copy is gone', () => {
	const c = chat(3);
	c.run('split', {from: 1, title: 'A'}, {from: 2, title: 'Now'});
	c.run('fold', {from: 1});
	c.cold();
	c.segments.apply(ID, load);
	const text = c.run('unfold', {from: 1}).content[0]!.text;
	assert.match(text, /^\[Unfolded segment 1 "A"\]\nUser: question 1\n\nYou called Bash: \{"command":"run 1"\}/);
	assert.match(text, /Result: output 1\n\n/);
	assert.match(text, /You: answer 1$/);
	c.write([{uuid: 'u1', parentUuid: 'a3', type: 'user', sessionId: ID, message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'z', content: [{type: 'text', text}]}]}}]);
	c.segments.apply(ID, load);
	assert.deepEqual(c.seen(), ['question 1', 'snap', ...turn(1).slice(1), ...turn(2), ...turn(3), 'u1']);
	assert.doesNotMatch(JSON.stringify(c.read().at(-1)), /question 1/);
});

test('half of the context leaves at once; a transcript that cannot be read stays as it is', () => {
	const c = chat(4);
	c.run('split', {from: 1, title: 'A'}, {from: 4, title: 'Now'});
	c.run('fold', {from: 1});
	assert.equal(c.segments.due(ID, load), false);
	assert.equal(c.segments.due(ID, {...load, limit: 45_000}), true);
	writeFileSync(c.file, 'not a transcript\n');
	c.cold();
	assert.equal(c.segments.due(ID, load), false);
	c.segments.apply(ID, load);
	assert.equal(readFileSync(c.file, 'utf8'), 'not a transcript\n');
	assert.equal(c.segments.due('99999999-2222-4333-8444-555555555555', load), false);
});

test('a copy of a divided chat keeps its folded segments; one up to a folded message has it open', () => {
	const c = chat(4);
	assert.equal(c.segments.copy(ID), undefined);
	c.run('split', {from: 1, title: 'A'}, {from: 3, title: 'Now'});
	c.run('fold', {from: 1});
	c.cold();
	c.segments.apply(ID, load);
	const copy = c.segments.copy(ID)!;
	const file = transcriptFile(c.dirs.configDir, c.dirs.projectDir, copy);
	assert.deepEqual(c.seen(file), c.seen());
	assert.ok(c.read(file).every(e => e['sessionId'] === copy));
	assert.match(c.segments.call(copy, {action: 'unfold', parts: [{from: 1}]}).content[0]!.text, /question 2/);

	const early = c.segments.copy(ID, 'a1')!;
	c.segments.apply(early, load);
	assert.ok(c.seen(transcriptFile(c.dirs.configDir, c.dirs.projectDir, early)).includes('question 1'));
	assert.equal(c.segments.copy(ID, 'nothing'), undefined);
});

test('what Claude Code writes itself is no message', () => {
	const c = chat(1);
	const add = (uuid: string, content: string, more = {}): Entry => ({uuid, parentUuid: 'a1', type: 'user', sessionId: ID, message: {role: 'user', content}, ...more});
	c.write([add('x1', '<command-name>/compact</command-name>'), {...add('x2', '[Request interrupted by user]'), parentUuid: 'x1'}, {...add('x3', 'summary', {isCompactSummary: true}), parentUuid: 'x2'}, {...add('x4', 'question 2'), parentUuid: 'x3'}]);
	assert.match(c.run('list').content[0]!.text, /^1-2 .*\n {4}1\. question 1\n {4}2\. question 2$/);
});

test('what the chat holds in words: folded segments as their lines, deleted ones not, with what it was opened on', () => {
	const c = chat(4);
	const carry = formatCarry('Old', 'the door is red');
	c.write([{uuid: 'p5', parentUuid: 'a4', type: 'user', sessionId: ID, message: {role: 'user', content: [{type: 'text', text: carry}, {type: 'text', text: 'question 5'}]}}]);
	assert.equal(c.segments.said(ID).length, 10);
	c.run('split', {from: 1, title: 'A'}, {from: 2, title: 'B'}, {from: 3, title: 'Now'});
	c.run('fold', {from: 1, summary: 'It went well.'});
	c.run('delete', {from: 2, title: 'B'});
	const words = c.segments.said(ID);
	assert.match(words[0]!.text, /^\[Folded segment .*"A"\. It went well\./);
	assert.deepEqual(words.slice(1), [
		{role: 'user', text: 'question 3'},
		{role: 'assistant', text: 'answer 3'},
		{role: 'user', text: 'question 4'},
		{role: 'assistant', text: 'answer 4'},
		{role: 'note', text: carry},
		{role: 'user', text: 'question 5'},
	]);
});
