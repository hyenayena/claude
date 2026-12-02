import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {buildUsageReport, tokens, UsageAnalyzer} from '../src/usage-report.js';

const call = (id: string, read: number, write: number, content: unknown[] = []) =>
	JSON.stringify({type: 'assistant', message: {id, content, usage: {input_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: 10}}});
const result = (id: string, text: string) => JSON.stringify({type: 'user', message: {content: [{type: 'tool_result', tool_use_id: id, content: text}]}});
const read = (id: string, file: string) => ({type: 'tool_use', id, name: 'Read', input: {file_path: file}});

test('the analyzer sums main and agent calls once per message and finds cold resumes', () => {
	const a = new UsageAnalyzer();
	a.addSession(
		'main1',
		[call('m1', 0, 40_000), call('m1', 0, 40_000), call('m2', 40_000, 500), 'not json', call('m3', 0, 50_000), call('m4', 0, 5_000)],
		false,
	);
	a.addSession('agent', [call('a1', 1_000, 2_000)], true);
	a.addSession('empty', ['{"type":"user","message":{"content":"hi"}}'], false);
	const r = a.report();
	assert.equal(r.sessions, 2);
	assert.equal(r.main.calls, 4);
	assert.equal(r.main.cacheRead, 40_000);
	assert.equal(r.main.output, 40);
	assert.equal(r.agents.calls, 1);
	assert.deepEqual(r.coldResumes, {count: 1, cacheWrite: 50_000});
	assert.equal(r.context.max, 50_001);
	assert.deepEqual(r.sessionsByCost, [{id: 'main1', calls: 4, cacheRead: 40_000, peak: 50_001}]);
});

test('tool output is summed per tool and files read three times or more are listed', () => {
	const a = new UsageAnalyzer();
	const lines: string[] = [];
	for (let i = 0; i < 3; i++) {
		lines.push(call(`m${i}`, 1, 1, [read(`t${i}`, '/x/big.md')]), result(`t${i}`, 'y'.repeat(100)));
	}
	lines.push(call('m9', 1, 1, [read('t9', '/x/once.md')]), result('t9', 'z'), result('unknown', 'w'.repeat(999)));
	a.addSession('s', lines, false);
	const r = a.report();
	assert.deepEqual(r.tools, [{name: 'Read', chars: 301, calls: 4}]);
	assert.deepEqual(r.rereads, [{file: '/x/big.md', count: 3}]);
});

const root = mkdtempSync(path.join(tmpdir(), 'usage-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('the report reads recent main and subagent transcripts and skips old ones', async () => {
	const dir = path.join(root, 'projects', '-workplace-yena');
	mkdirSync(path.join(dir, 'abcdef12-0000', 'subagents'), {recursive: true});
	writeFileSync(path.join(dir, 'abcdef12-0000.jsonl'), `${call('m1', 100, 0)}\n`);
	writeFileSync(path.join(dir, 'abcdef12-0000', 'subagents', 'agent-1234567890.jsonl'), `${call('a1', 7, 0)}\n`);
	const old = path.join(dir, 'old00000-0000.jsonl');
	writeFileSync(old, `${call('o1', 999, 0)}\n`);
	const now = Date.now();
	utimesSync(old, new Date(now - 30 * 86_400_000), new Date(now - 30 * 86_400_000));
	const r = await buildUsageReport(root, 7, now);
	assert.equal(r.sessions, 2);
	assert.equal(r.main.cacheRead, 100);
	assert.equal(r.agents.cacheRead, 7);
	assert.equal(r.sessionsByCost[0]?.id, 'abcdef12');
	assert.equal((await buildUsageReport(path.join(root, 'missing'), 7, now)).sessions, 0);
});

test('token counts read short', () => {
	assert.equal(tokens(999), '999');
	assert.equal(tokens(1_500), '1.5k');
	assert.equal(tokens(2_340_000), '2.34M');
});
