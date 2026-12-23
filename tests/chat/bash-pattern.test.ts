import assert from 'node:assert/strict';
import {test} from 'node:test';
import {patternOf, patternsOf, simpleCommands} from '../../src/chat/bash-pattern.js';

const folders = {roots: ['/app', '/workplace'], free: ['/workplace/hub']};

test('a line splits into plain commands; what it cannot be sure of is not split at all', () => {
	assert.deepEqual(simpleCommands("git commit -m 'a && b' && npm test 2>&1 | tail -5"), [['git', 'commit', '-m', 'a && b'], ['npm', 'test'], ['tail', '-5']]);
	assert.deepEqual(simpleCommands('npm test > /dev/null; echo "ok"'), [['npm', 'test'], ['echo', 'ok']]);
	const unsure = ['a $X', 'a `b`', 'a "$(b)"', 'a "\\"b"', 'a > f', 'a < f', 'a & b', 'a &', 'a |& b', '(a)', '{ a; }', 'a\nb', 'a \\; b', 'a # b', "a 'b", '&& a', 'a ;; b', '', 'a 2>&1x', 'a >/dev/nullx', 'a !b'];
	for (const line of unsure) assert.equal(simpleCommands(line), undefined, JSON.stringify(line));
});

test('the kind a command falls under', () => {
	const kinds: [string, string | undefined][] = [
		['npm run build -- --watch', 'npm run build *'],
		['npm test', 'npm test *'],
		['npx vitest run a', 'npx vitest *'],
		['python3 -m pytest -k x', 'python3 -m pytest *'],
		['php artisan test --filter A', 'php artisan test *'],
		['git commit -m x', 'git commit *'],
		['cargo clippy', 'cargo clippy *'],
		['pytest', 'pytest *'],
		['git push', undefined],
		['git -C /x status', undefined],
		['git diff --output=x', undefined],
		['git log -c x', undefined],
		['git fetch --upload-pa=x', undefined],
		['git diff --no-index /etc/a b', undefined],
		['eslint --output-file=x', undefined],
		['go test -count=1 ./...', 'go test *'],
		['go test -exec sh ./...', undefined],
		['npm install x', undefined],
		['npm run', undefined],
		['npx cowsay', undefined],
		['node a.js', undefined],
		['rm -rf x', undefined],
		['bash -c x', undefined],
	];
	for (const [line, kind] of kinds) assert.equal(patternOf(line.split(' ')), kind, line);
});

test('a whole line needs every kind in it; filters and a cd into a project need none', () => {
	assert.deepEqual(patternsOf('cd /workplace/web && git add -A && git commit -m x', folders), ['git add *', 'git commit *']);
	assert.deepEqual(patternsOf('npm test | tail -3', folders), ['npm test *']);
	for (const line of ['ls', 'cat a | head', 'npm test && ls', 'cd /etc && npm test', 'cd /workplace/hub/x && npm test', 'cd /workplace/../etc && npm test', 'cd web && npm test', 'cd && npm test', 'npm test && cat ~/.ssh/id', 'npm test && cat /etc/passwd', 'npm test && cat ../../x']) {
		assert.equal(patternsOf(line, folders), undefined, line);
	}
});
