import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, describe, it} from 'node:test';
import {adoptTranscripts} from '../../src/chat/adopt.js';
import {listSessions} from '../../src/chat/history.js';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'claude-adopt-')));
after(() => rmSync(tmp, {recursive: true, force: true}));

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const line = (text: string) => JSON.stringify({type: 'user', message: {role: 'user', content: text}}) + '\n';

function setup(name: string): string {
	const config = path.join(tmp, name);
	const put = (rel: string, text: string) => {
		mkdirSync(path.dirname(path.join(config, 'projects', rel)), {recursive: true});
		writeFileSync(path.join(config, 'projects', rel), text);
	};
	put(`-app/${A}.jsonl`, line('from the image'));
	put(`-data-host/${B}.jsonl`, line('from the overlay'));
	put(`-data-host/${B}/subagents/x.jsonl`, line('sub'));
	put(`-data-host/memory/notes.md`, 'kept');
	put(`-workplace-yenapi/${C}.jsonl`, line('here already'));
	return config;
}

describe('adoptTranscripts', () => {
	it('moves the chats of the other yena roots under the current one, with their folders', () => {
		const config = setup('move');
		assert.equal(adoptTranscripts(config, '/workplace/yenapi'), 3);
		const here = path.join(config, 'projects', '-workplace-yenapi');
		for (const f of [`${A}.jsonl`, `${B}.jsonl`, `${B}/subagents/x.jsonl`, `${C}.jsonl`]) assert.ok(existsSync(path.join(here, f)), f);
		assert.ok(!existsSync(path.join(config, 'projects', '-app')), 'an emptied folder is removed');
		assert.equal(readFileSync(path.join(config, 'projects', '-data-host', 'memory', 'notes.md'), 'utf8'), 'kept', 'what is not a session stays');
		assert.equal(adoptTranscripts(config, '/workplace/yenapi'), 0, 'a second call has nothing to do');
	});

	it('keeps a session the current root already has', () => {
		const config = setup('clash');
		writeFileSync(path.join(config, 'projects', '-app', `${C}.jsonl`), line('older copy'));
		adoptTranscripts(config, '/workplace/yenapi');
		assert.equal(readFileSync(path.join(config, 'projects', '-workplace-yenapi', `${C}.jsonl`), 'utf8'), line('here already'));
		assert.ok(existsSync(path.join(config, 'projects', '-app', `${C}.jsonl`)));
	});

	it('leaves a symlinked folder alone and copes with no projects folder', () => {
		const config = setup('link');
		const outside = path.join(tmp, 'outside');
		mkdirSync(outside);
		writeFileSync(path.join(outside, `${A.replace('1111', '4444')}.jsonl`), line('outside'));
		symlinkSync(outside, path.join(config, 'projects', '-elsewhere'));
		adoptTranscripts(config, '/workplace/yenapi');
		assert.ok(existsSync(path.join(outside, `${A.replace('1111', '4444')}.jsonl`)));
		assert.equal(adoptTranscripts(path.join(tmp, 'none'), '/app'), 0);
	});

	it('listSessions shows the chats of every root after a switch', async () => {
		const config = setup('list');
		const ids = (await listSessions(config, '/workplace/yenapi')).map(s => s.sessionId).sort();
		assert.deepEqual(ids, [A, B, C]);
	});
});
