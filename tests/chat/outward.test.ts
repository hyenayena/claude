import assert from 'node:assert/strict';
import {test} from 'node:test';
import {asksInSandbox} from '../../src/chat/outward.js';

test('commands that send work out, or touch the assistant\'s own instructions, still ask', () => {
	for (const c of [
		'git push',
		'git -C /w/web push origin main',
		'git -c a=b --no-pager push',
		'cd /w && git add -A && git commit -m "x" && git push',
		"git 'pu'sh",
		'git \\\n push',
		'git $CMD origin',
		'npm publish',
		'pnpm -r publish --access public',
		'docker push a/b',
		'gh pr create',
		'x; gh release create v1',
		'echo hi > CLAUDE.md',
		'rm -rf web/.claude/skills',
	]) assert.ok(asksInSandbox(c), c);
});

test('ordinary work does not', () => {
	for (const c of ['npm test', 'npm run build && node dist/x.js', 'git stash push -m x', 'git status', 'git commit -m "add $(date)"', 'git log --oneline | head', 'rm -rf dist', 'curl https://example.com', 'python3 -c "print(1)"', 'php artisan test', 'echo pushed']) assert.ok(!asksInSandbox(c), c);
});
