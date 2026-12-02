import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {coldResume, coldResumeNotice, lastMainContext, MAIN_CACHE_TTL_MS} from '../../src/chat/cold-resume.js';

const usage = (read: number, write: number, side = false) =>
	JSON.stringify({type: 'assistant', isSidechain: side, message: {usage: {input_tokens: 1, cache_read_input_tokens: read, cache_creation_input_tokens: write}}});

test('the last main call gives the context; sidechain calls and broken lines are skipped', () => {
	assert.equal(lastMainContext([usage(100, 9), usage(5, 5, true), '{"usage": broken'].join('\n')), 110);
	assert.equal(lastMainContext('{"type":"user"}'), undefined);
});

const root = mkdtempSync(path.join(tmpdir(), 'cold-'));
after(() => rmSync(root, {recursive: true, force: true}));
const dir = path.join(root, 'projects', '-workplace-yena');
mkdirSync(dir, {recursive: true});

test('a large chat idle longer than the cache lifetime is cold; a fresh, small or unknown one is not', async () => {
	const now = Date.now();
	const file = (id: string, context: number, idleMs: number) => {
		const f = path.join(dir, `${id}.jsonl`);
		writeFileSync(f, `${usage(context, 0)}\n`);
		const t = new Date(now - idleMs);
		utimesSync(f, t, t);
	};
	file('big-old', 300_000, MAIN_CACHE_TTL_MS + 60_000);
	file('big-new', 300_000, 60_000);
	file('small-old', 20_000, 3 * MAIN_CACHE_TTL_MS);
	const cold = await coldResume(root, 'big-old', now);
	assert.equal(cold?.context, 300_001);
	assert.equal(await coldResume(root, 'big-new', now), undefined);
	assert.equal(await coldResume(root, 'small-old', now), undefined);
	assert.equal(await coldResume(root, 'missing', now), undefined);
	assert.equal(await coldResume(root, '../escape', now), undefined);
	assert.equal(await coldResume(root, undefined, now), undefined);
	assert.match(coldResumeNotice({idleMs: 3 * 3_600_000, context: 650_000}), /idle for 3 h and holds about 650k tokens.*"chat new"/);
	assert.match(coldResumeNotice({idleMs: 72 * 3_600_000, context: 650_000}), /idle for 3 days/);
});
