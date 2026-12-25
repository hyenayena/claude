import assert from 'node:assert/strict';
import path from 'node:path';
import {after, beforeEach, test} from 'node:test';
import {createPolicyHook} from '../../src/chat/policy-hook.js';
import {resetRulesCaches} from '../../src/deps/rules.js';
import {rulesFixture} from './rules-fixture.js';

const fx = rulesFixture();
after(fx.cleanup);
beforeEach(() => resetRulesCaches());
const w = (rel: string) => path.join(fx.web, rel);

const run = async (command: string, permission_mode = 'auto') => {
	const hook = createPolicyHook(fx.scope, fx.paths.configDir);
	const input = {hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: fx.web, permission_mode};
	const out = (await hook(input as never, 't', {signal: new AbortController().signal})) as {hookSpecificOutput?: {permissionDecision?: string}};
	return out.hookSpecificOutput?.permissionDecision ?? 'pass';
};

test('in auto mode a command that only reads open files needs no classifier', async () => {
	for (const c of ['cat a.ts', `cd ${fx.web} && sed -n "1,5p" a.ts | head -2`, 'ls -la scripts; wc -l *.ts']) assert.equal(await run(c), 'allow', c);
});

test('other modes, other commands and closed or asked paths are decided as before', async () => {
	for (const mode of ['default', 'plan', 'acceptEdits']) assert.equal(await run('cat a.ts', mode), 'pass', mode);
	for (const c of ['rm a.ts', 'cat a.ts > b.ts', 'cat a.ts | sh', 'git status', 'npm test', 'cat /etc/passwd', 'cat ../x', 'grep -rl x .']) assert.notEqual(await run(c), 'allow', c);
	assert.equal(await run('cat .env'), 'deny');
	assert.equal(await run(`cat ${w('notes/private.md')}`), 'ask');
	for (const c of ['cat .e*', 'cat notes/*', 'grep -r -l x notes', 'cat secrets/*']) assert.notEqual(await run(c), 'allow', c);
});
