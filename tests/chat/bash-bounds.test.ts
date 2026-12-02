import assert from 'node:assert/strict';
import {test} from 'node:test';
import {unboundedSearch} from '../../src/chat/bash-bounds.js';

test('a recursive grep or rg whose output nothing limits is unbounded', () => {
	for (const c of [
		'grep -rn foo src',
		'grep -R foo .',
		'cd /a && grep --recursive -i foo .',
		'rg foo',
		'rg -n "a|b" src',
		'FOO=1 /usr/bin/grep -rin x .',
		'git status; grep -rn TODO modules',
		'grep -rn foo src | tr a b',
	]) {
		assert.equal(unboundedSearch(c), true, c);
	}
});

test('a limit, a counting flag, a filter stage, a redirect or a plain grep is bounded', () => {
	for (const c of [
		'grep -rn foo src | head -20',
		'grep -rl foo src',
		'grep -rc foo src',
		'grep -r -m 5 foo src',
		'grep -r --count foo .',
		'grep -rn foo src | wc -l',
		'rg -l foo',
		'rg --files src',
		'rg foo | head',
		'grep foo file.txt',
		'cat x | grep foo',
		'grep -rn foo src > /tmp/out.txt',
		'echo "grep -rn foo"',
		'git log --oneline | grep fix',
	]) {
		assert.equal(unboundedSearch(c), false, c);
	}
});
