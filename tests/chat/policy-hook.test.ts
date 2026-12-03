import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {createPolicyHook, policyHooks, webKey} from '../../src/chat/policy-hook.js';
import {createLeftoverSweeper} from '../../src/chat/sandbox-leftovers.js';
import {noopLog} from '../../src/log.js';
import {POLICY_DENY, scratchDenied} from '../../src/chat/permission.js';
import {buildScope} from '../../src/policy.js';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'claude-hook-')));
after(() => rmSync(tmp, {recursive: true, force: true}));
const projectDir = path.join(tmp, 'project');
const dataDir = path.join(tmp, 'data');
const paths = {
	projectDir,
	mdDir: path.join(dataDir, 'md'),
	configDir: path.join(dataDir, 'config'),
	stateFile: path.join(dataDir, 'state.json'),
	credentialsFile: path.join(dataDir, 'credentials.json'),
};
for (const d of [projectDir, paths.mdDir, paths.configDir]) mkdirSync(d, {recursive: true});
writeFileSync(path.join(projectDir, 'a.txt'), 'a');
const hook = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir);
const opts = {signal: new AbortController().signal};

const run = (tool_name: string, tool_input: Record<string, unknown>) =>
	hook(
		{hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
		't',
		opts,
	);
const decision = async (tool: string, input: Record<string, unknown>) => {
	const out = (await run(tool, input)) as {hookSpecificOutput?: {permissionDecision?: string; permissionDecisionReason?: string}};
	return out.hookSpecificOutput ? `${out.hookSpecificOutput.permissionDecision}:${out.hookSpecificOutput.permissionDecisionReason}` : 'pass';
};

test('the hook does not deny the yena console tools', async () => {
	assert.equal(await decision('mcp__yena__list_commands', {}), 'pass');
	assert.equal(await decision('mcp__yena__run_command', {command: 'help'}), 'pass');
	assert.equal(await decision('mcp__yena__read_output', {id: 'q7x-3'}), 'pass');
});

test('the hook never allows by itself and passes calls inside the policy', async () => {
	assert.equal(await decision('Read', {file_path: path.join(projectDir, 'a.txt')}), 'pass');
	assert.equal(await decision('Edit', {file_path: path.join(projectDir, 'a.txt'), old_string: 'a', new_string: 'b'}), 'pass');
	assert.equal(await decision('Bash', {command: 'ls'}), 'pass');
	assert.equal(await decision('AskUserQuestion', {}), 'pass');
	assert.equal(await decision('Agent', {subagent_type: 'coder', prompt: 'x'}), 'pass');
});

test('the hook denies paths outside the policy in any mode', async () => {
	assert.equal(await decision('Read', {file_path: '/etc/passwd'}), `deny:${POLICY_DENY.outside}`);
	assert.equal(await decision('Grep', {pattern: 'x', path: '/etc'}), `deny:${POLICY_DENY.outside}`);
	assert.equal(await decision('Write', {file_path: '/etc/x', content: ''}), `deny:${POLICY_DENY.outside}`);
	assert.equal(await decision('Edit', {file_path: path.join(projectDir, 'CLAUDE.local.md')}), `deny:${POLICY_DENY.guard}`);
	assert.equal(await decision('Write', {file_path: path.join(projectDir, '.claude', 'x.md'), content: ''}), `deny:${POLICY_DENY.guard}`);
	assert.equal(await decision('Edit', {file_path: path.join(projectDir, 'CLAUDE.md'), old_string: 'a', new_string: 'b'}), `deny:${POLICY_DENY.guard}`);
	assert.equal(await decision('Write', {file_path: path.join(projectDir, '.env'), content: ''}), `deny:${POLICY_DENY.secret}`);
	assert.equal(await decision('Read', {file_path: path.join(dataDir, '.token')}), `deny:${POLICY_DENY.outside}`);
	assert.equal(await decision('Edit', {}), `deny:${POLICY_DENY.invalidInput}`);
	assert.equal(await decision('Bash', {command: 'sleep 9', run_in_background: true}), 'pass');
	assert.equal(await decision('Bash', {command: 'ls', dangerouslyDisableSandbox: true}), `deny:${POLICY_DENY.background}`);
	assert.equal(await decision('Agent', {prompt: 'x', run_in_background: true}), 'pass');
	assert.equal(await decision('Agent', {prompt: 'x', isolation: 'remote'}), `deny:${POLICY_DENY.isolation}`);
});

test('policyHooks registers the hook for PreToolUse only', () => {
	const hooks = policyHooks(buildScope(paths));
	assert.deepEqual(Object.keys(hooks), ['PreToolUse']);
	assert.equal(hooks.PreToolUse![0]!.hooks.length, 1);
});

test('the hook keeps the Claude config read-only except the plan files of plan mode', async () => {
	assert.equal(await decision('Write', {file_path: path.join(paths.configDir, 'plans', 'p.md'), content: ''}), 'pass');
	for (const f of ['settings.json', 'agents/a.md', 'new-unknown-file', 'plansx/a.md']) {
		assert.equal(await decision('Write', {file_path: path.join(paths.configDir, f), content: ''}), `deny:${POLICY_DENY.guard}`, f);
	}
	symlinkSync(paths.configDir, path.join(projectDir, 'cfg-link'));
	assert.equal(await decision('Edit', {file_path: path.join(projectDir, 'cfg-link', 'settings.json')}), `deny:${POLICY_DENY.guard}`);
});

test('the hook denies the auth files of the config dir for every tool', async () => {
	mkdirSync(path.join(paths.configDir, 'backups'), {recursive: true});
	mkdirSync(path.join(paths.configDir, 'projects'), {recursive: true});
	const creds = path.join(paths.configDir, '.credentials.json');
	const state = path.join(paths.configDir, '.claude.json');
	const backups = path.join(paths.configDir, 'backups');
	const denied = `deny:${POLICY_DENY.outside}`;
	for (const f of [creds, state]) {
		assert.equal(await decision('Read', {file_path: f}), denied, f);
		assert.equal(await decision('Grep', {pattern: 'k', path: f}), denied, f);
		assert.notEqual(await decision('Edit', {file_path: f, old_string: 'a', new_string: 'b'}), 'pass', f);
		assert.notEqual(await decision('Write', {file_path: f, content: ''}), 'pass', f);
	}
	assert.equal(await decision('Glob', {pattern: '*', path: backups}), denied);
	assert.equal(await decision('Read', {file_path: path.join(backups, '.claude.json.backup.1')}), denied);
	assert.equal(await decision('Read', {file_path: path.join(paths.configDir, 'projects', 'p', 'memory', 'm.md')}), 'pass');
	assert.equal(await decision('Read', {file_path: path.join(paths.configDir, 'projects', 'x.jsonl')}), denied);
	assert.equal(await decision('Read', {file_path: path.join(paths.configDir, 'history.jsonl')}), denied);
});

test('the hook denies Bash commands that name an auth file', async () => {
	const reason = POLICY_DENY.authFiles;
	for (const command of [
		`cat ${path.join(paths.configDir, '.credentials.json')}`,
		'cat ~/.claude.json',
		'grep k "$X/credentials.json"',
		`ls ${path.join(paths.configDir, 'backups')}`,
		'cat $HOME/.claude.json',
		'cat ../config/.credentials.json',
	]) {
		assert.equal(await decision('Bash', {command}), `deny:${reason}`, command);
	}
	for (const command of ['ls', 'echo token', 'cat notes.tokens.md', 'git status', 'cat my.token', 'npm run token', 'cat foo/.tokens', 'cat .token', 'cat /data/claude/.token']) {
		assert.equal(await decision('Bash', {command}), 'pass', command);
	}
});

test('the hook denies permission frontmatter in skills, agents and commands, also through the config links', async () => {
	const skills = path.join(paths.mdDir, 'skills');
	mkdirSync(path.join(skills, 's'), {recursive: true});
	symlinkSync(skills, path.join(paths.configDir, 'skills'));
	const denied = `deny:${POLICY_DENY.privileged}`;
	const skill = '---\nname: s\nallowed-tools: Bash\n---\n';
	assert.equal(await decision('Write', {file_path: path.join(skills, 's', 'SKILL.md'), content: skill}), denied);
	assert.equal(await decision('Write', {file_path: path.join(paths.configDir, 'skills', 's', 'SKILL.md'), content: skill}), denied);
	assert.equal(await decision('Write', {file_path: path.join(paths.mdDir, 'agents', 'a.md'), content: '---\npermissionMode: auto\n---\n'}), denied);
	assert.equal(await decision('Write', {file_path: path.join(projectDir, 'src', '.claude', 'skills', 'x', 'SKILL.md'), content: skill}), denied);
	assert.equal(await decision('Write', {file_path: path.join(skills, 's', 'SKILL.md'), content: '---\nname: s\n---\nBody\n'}), 'pass');
	assert.equal(await decision('Write', {file_path: path.join(paths.mdDir, 'notes.md'), content: skill}), 'pass');
	writeFileSync(path.join(skills, 's', 'SKILL.md'), skill);
	assert.equal(await decision('Edit', {file_path: path.join(skills, 's', 'SKILL.md'), old_string: 'name: s', new_string: 'name: t'}), 'pass');
	assert.equal(await decision('Edit', {file_path: path.join(skills, 's', 'SKILL.md'), old_string: 'Bash', new_string: 'Bash Write'}), denied);
});

test('the hook denies Bash commands that read process environments', async () => {
	for (const command of ['cat /proc/1/environ', "tr '\\0' '\\n' < /proc/self/environ", 'for p in /proc/*; do cat $p/environ; done']) {
		assert.equal(await decision('Bash', {command}), `deny:${POLICY_DENY.procEnv}`, command);
	}
	for (const command of ['cat /proc/cpuinfo', 'echo environment', 'grep -rl environment src']) {
		assert.equal(await decision('Bash', {command}), 'pass', command);
	}
});

test('with /proc hidden by the sandbox the hook lets commands that name process environments through', async () => {
	const sandboxed = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {procHidden: true});
	for (const command of ['cat /proc/1/environ', "grep -n environ src/x.ts", "cat >> notes.md <<'EOF'\nprocess environ\nEOF"]) {
		const out = (await sandboxed(
			{hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: unknown};
		assert.equal(out.hookSpecificOutput, undefined, command);
	}
});

test('the hook denies Bash commands that use the host ssh-agent', async () => {
	const sock = '/run/host-services/ssh-auth.sock';
	const guarded = createPolicyHook(buildScope({...paths, agentSocket: sock}), paths.configDir);
	const verdict = async (command: string) => {
		const out = (await guarded(
			{hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: {permissionDecisionReason?: string}};
		return out.hookSpecificOutput?.permissionDecisionReason ?? 'pass';
	};
	for (const command of [`SSH_AUTH_SOCK=${sock} git push`, 'ls /run/host-services/', 'ssh-add -l', 'export SSH_AUTH_SOCK=/x']) {
		assert.equal(await verdict(command), POLICY_DENY.sshAgent, command);
	}
	for (const command of ['git push', 'ssh -V', 'ls /run']) {
		assert.equal(await verdict(command), 'pass', command);
	}
	assert.equal(await decision('Bash', {command: 'ssh-add -l'}), `deny:${POLICY_DENY.sshAgent}`);
});

test('the hook denies the account secrets to Bash and the file tools', async () => {
	const accountDir = path.join(dataDir, 'account');
	const secretDirs = [path.join(accountDir, 'secrets'), path.join(accountDir, 'keys')];
	const guarded = createPolicyHook(buildScope({...paths, accountSecrets: {dataDir: accountDir, secretDirs}}), paths.configDir);
	const verdict = async (tool_name: string, tool_input: Record<string, unknown>) => {
		const out = (await guarded(
			{hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: {permissionDecisionReason?: string}};
		return out.hookSpecificOutput?.permissionDecisionReason ?? 'pass';
	};
	for (const command of [`cat ${accountDir}/secrets/gh.json`, `ls ${accountDir}`, 'cd /x && cat account/keys/gh', 'tar c account/secrets']) {
		assert.equal(await verdict('Bash', {command}), POLICY_DENY.accountSecrets, command);
	}
	for (const command of ['git status', 'ls modules/account/src', 'cat accounts.md']) {
		assert.equal(await verdict('Bash', {command}), 'pass', command);
	}
	assert.notEqual(await verdict('Read', {file_path: path.join(accountDir, 'keys', 'gh')}), 'pass');
	assert.notEqual(await verdict('Write', {file_path: path.join(accountDir, 'secrets', 'x.json'), content: ''}), 'pass');
});

test('the account vault and every other denied account path are refused in every layer; ssh_config stays readable', async () => {
	const accountDir = path.join(projectDir, 'mount', 'account');
	const names = ['accounts.json', 'kinds.json', 'secrets', 'keys', 'disabled', 'vault', 'grants.json'];
	const secretDirs = names.map(n => path.join(accountDir, n));
	for (const d of ['secrets', 'keys', 'disabled', 'vault']) mkdirSync(path.join(accountDir, d), {recursive: true});
	for (const f of ['accounts.json', 'kinds.json', 'grants.json', 'ssh_config', 'vault/key']) writeFileSync(path.join(accountDir, f), '{}');
	const guarded = {...paths, accountSecrets: {dataDir: accountDir, secretDirs}};
	const scope = buildScope(guarded, path.join(tmp, 'home'));
	const {isPathAllowed, buildAskSettings, buildChatSettings} = await import('../../src/policy.js');
	const {buildSandbox} = await import('../../src/chat/sandbox.js');
	const vaultKey = path.join(accountDir, 'vault', 'key');
	assert.equal(await isPathAllowed(vaultKey, scope), false, 'Read, Glob, Grep');
	assert.equal(await isPathAllowed(path.join(accountDir, 'vault'), scope), false);
	assert.equal(await isPathAllowed(path.join(accountDir, 'grants.json'), scope), false);
	assert.equal(await isPathAllowed(path.join(accountDir, 'ssh_config'), scope), true, 'ssh_config is not denied');
	const hook = createPolicyHook(scope, paths.configDir);
	const verdict = async (tool_name: string, tool_input: Record<string, unknown>) => {
		const out = (await hook(
			{hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: {permissionDecisionReason?: string}};
		return out.hookSpecificOutput?.permissionDecisionReason ?? 'pass';
	};
	assert.notEqual(await verdict('Read', {file_path: vaultKey}), 'pass');
	assert.notEqual(await verdict('Edit', {file_path: vaultKey, old_string: 'a', new_string: 'b'}), 'pass');
	assert.notEqual(await verdict('Grep', {pattern: 'x', path: path.join(accountDir, 'vault')}), 'pass');
	assert.notEqual(await verdict('Glob', {pattern: '**/*', path: path.join(accountDir, 'vault')}), 'pass');
	assert.equal(await verdict('Read', {file_path: path.join(accountDir, 'ssh_config')}), 'pass');
	assert.ok(scope.shellDenied!.includes('account/vault'), 'the Bash heuristic names the vault');
	for (const command of [`cat ${vaultKey}`, 'cd / && base64 account/vault/key', 'cat account/grants.json']) {
		assert.equal(await verdict('Bash', {command}), POLICY_DENY.accountSecrets, command);
	}
	const settings = [...buildAskSettings(guarded).permissions.deny, ...buildChatSettings(guarded).permissions.deny];
	for (const p of secretDirs) {
		for (const rule of [`Read(/${p})`, `Read(/${p}/**)`, `Edit(/${p})`, `Edit(/${p}/**)`]) assert.ok(settings.includes(rule), rule);
	}
	assert.ok(!settings.some(r => r.includes('ssh_config') || r === `Read(/${accountDir}/**)`), 'no rule covers ssh_config');
	const box = buildSandbox(guarded, undefined, () => [], path.join(tmp, 'home'));
	for (const p of secretDirs) assert.ok(box.filesystem.denyRead.includes(p), p);
	const sshConfig = path.join(accountDir, 'ssh_config');
	assert.ok(!box.filesystem.denyRead.some(d => sshConfig === d || sshConfig.startsWith(`${d}/`)), 'no denied parent of ssh_config');
	assert.ok(!scope.denied.some(d => sshConfig === d || sshConfig.startsWith(`${d}/`)));
});

test('auth.json is denied in the scope, the settings, the sandbox and the Bash heuristic', async () => {
	const authFile = path.join(dataDir, 'auth.json');
	const scope = buildScope(paths, path.join(tmp, 'home'));
	assert.ok(scope.denied.includes(authFile));
	const {buildAskSettings, buildChatSettings} = await import('../../src/policy.js');
	const {buildSandbox} = await import('../../src/chat/sandbox.js');
	assert.ok(buildAskSettings(paths).permissions.deny.includes(`Read(/${authFile})`));
	assert.ok(buildChatSettings(paths).permissions.deny.includes(`Edit(/${authFile})`));
	assert.ok(buildSandbox(paths, undefined, () => [], path.join(tmp, 'home')).filesystem.denyRead.includes(authFile));
	assert.equal(await decision('Bash', {command: 'cat /data/claude/auth.json'}), `deny:${POLICY_DENY.authFiles}`);
	assert.equal(await decision('Bash', {command: 'cat src/auth.json'}), 'pass');
});

test('the hub instructions are edited without a prompt, like the rest of the hub', async () => {
	const md = (f: string) => path.join(paths.mdDir, f);
	writeFileSync(md('SOUL.md'), 's');
	assert.equal(await decision('Edit', {file_path: md('CLAUDE.md'), old_string: 'a', new_string: 'b'}), 'pass');
	assert.equal(await decision('Write', {file_path: md('SOUL.md'), content: 'x'}), 'pass');
	assert.equal(await decision('Write', {file_path: md('notes.md'), content: 'x'}), 'pass');
});

test('the hook lets a WebFetch through for any valid http or https URL', async () => {
	const webHook = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir);
	const fetchDecision = async (url: unknown) => {
		const out = (await webHook(
			{hook_event_name: 'PreToolUse', tool_name: 'WebFetch', tool_input: {url, prompt: 'p'}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: {permissionDecision?: string}};
		return out.hookSpecificOutput?.permissionDecision ?? 'pass';
	};
	assert.equal(await fetchDecision('https://docs.example.com/a?q=1'), 'pass');
	assert.equal(await fetchDecision('https://DOCS.Example.com/b'), 'pass');
	assert.equal(await fetchDecision('https://evil.example.net/?d=secret'), 'pass');
	assert.equal(await fetchDecision('https://docs.example.com.evil.net/'), 'pass');
	assert.equal(await fetchDecision('ftp://docs.example.com/'), 'deny');
	assert.equal(await fetchDecision(42), 'deny');
	assert.equal(await decision('WebFetch', {url: 'https://docs.example.com/'}), 'pass');
});

test('webKey keys a fetch by its lower-case host', () => {
	assert.equal(webKey('https://User:pw@Example.COM:8443/x'), 'web:example.com');
	assert.equal(webKey('http://[::1]/'), 'web:[::1]');
	assert.equal(webKey('file:///etc/passwd'), undefined);
	assert.equal(webKey('not a url'), undefined);
});

test('the hook brings the Bash sandbox up to date before a command and denies when it cannot', async () => {
	let calls = 0;
	let fail = false;
	const synced = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {
		beforeBash: async () => {
			calls++;
			if (fail) throw new Error('no query');
		},
	});
	const ask = async (command: string) => {
		const out = (await synced(
			{hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: {permissionDecisionReason?: string}};
		return out.hookSpecificOutput?.permissionDecisionReason ?? 'pass';
	};
	assert.equal(await ask('ls'), 'pass');
	assert.equal(calls, 1);
	fail = true;
	assert.equal(await ask('ls'), POLICY_DENY.sandbox);
	assert.equal(await ask('cat /proc/1/environ'), POLICY_DENY.procEnv);
	assert.equal(calls, 2, 'a command refused by name never reaches the sandbox');
});

const fakeTracker = () => {
	const begun: string[] = [];
	const ended: Array<[string, string | undefined]> = [];
	return {
		begun,
		ended,
		begin: (id: string) => void begun.push(id),
		end: async (id: string, cwd?: string) => void ended.push([id, cwd]),
	};
};

const preCall = (h: ReturnType<typeof createPolicyHook>, tool_name: string, tool_input: Record<string, unknown>) =>
	h({hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never, 't', opts);

test('an allowed Bash call begins tracking, a denied one or another tool does not', async () => {
	const tracker = fakeTracker();
	const h = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {bashTracker: tracker});
	await preCall(h, 'Bash', {command: 'ls'});
	await preCall(h, 'Bash', {});
	assert.deepEqual(tracker.begun, ['t', 't']);
	await preCall(h, 'Bash', {command: 'ls', dangerouslyDisableSandbox: true});
	await preCall(h, 'Bash', {command: `cat ${path.join(paths.configDir, '.credentials.json')}`});
	await preCall(h, 'Read', {file_path: path.join(projectDir, 'a.txt')});
	await preCall(h, 'Edit', {file_path: path.join(projectDir, 'a.txt'), old_string: 'a', new_string: 'b'});
	assert.deepEqual(tracker.begun, ['t', 't']);
	const failing = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {
		bashTracker: tracker,
		beforeBash: async () => {
			throw new Error('sandbox');
		},
	});
	const out = (await preCall(failing, 'Bash', {command: 'ls'})) as {hookSpecificOutput?: {permissionDecision?: string}};
	assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
	assert.deepEqual(tracker.begun, ['t', 't']);
});

test('policyHooks with a tracker ends Bash calls after use, failure and denial', async () => {
	const tracker = fakeTracker();
	const hooks = policyHooks(buildScope(paths), paths.configDir, {bashTracker: tracker});
	assert.deepEqual(Object.keys(hooks), ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionDenied']);
	for (const event of ['PostToolUse', 'PostToolUseFailure', 'PermissionDenied'] as const) {
		const matchers = hooks[event]!;
		assert.equal(matchers.length, 1);
		assert.equal(matchers[0]!.matcher, 'Bash');
		const out = await matchers[0]!.hooks[0]!(
			{hook_event_name: event, tool_name: 'Bash', tool_input: {}, tool_use_id: event, session_id: 's', transcript_path: '', cwd: `/w/${event}`} as never,
			event,
			opts,
		);
		assert.deepEqual(out, {continue: true});
	}
	assert.deepEqual(tracker.ended, [
		['PostToolUse', '/w/PostToolUse'],
		['PostToolUseFailure', '/w/PostToolUseFailure'],
		['PermissionDenied', '/w/PermissionDenied'],
	]);
});

test('the hooks and a real sweeper remove a placeholder only once no Bash call is in flight', async () => {
	const dir = path.join(tmp, 'sweep-wiring');
	const placeholder = path.join(dir, '.claude', '.cc-writes');
	mkdirSync(placeholder, {recursive: true});
	const sweeper = createLeftoverSweeper({dirs: () => [], log: noopLog});
	const hooks = policyHooks(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {bashTracker: sweeper});
	const pre = hooks.PreToolUse![0]!.hooks[0]!;
	const post = hooks.PostToolUse![0]!.hooks[0]!;
	const input = (event: string, id: string) =>
		({hook_event_name: event, tool_name: 'Bash', tool_input: {command: 'ls'}, tool_use_id: id, session_id: 's', transcript_path: '', cwd: dir}) as never;
	await pre(input('PreToolUse', 'a'), 'a', opts);
	await pre(input('PreToolUse', 'b'), 'b', opts);
	await post(input('PostToolUse', 'a'), 'a', opts);
	assert.equal(existsSync(placeholder), true);
	await post(input('PostToolUse', 'b'), 'b', opts);
	assert.equal(existsSync(placeholder), false);
	assert.equal(existsSync(path.join(dir, '.claude')), false);
});

test('an Agent call routed by agentRoute is allowed with the updated input; isolation is still denied first', async () => {
	const seen: Record<string, unknown>[] = [];
	const routed = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {
		agentRoute: async input => {
			seen.push(input);
			return input.subagent_type === 'plain' ? undefined : {...input, model: 'opus', effort: 'high'};
		},
	});
	const call = (tool_name: string, tool_input: Record<string, unknown>) =>
		routed({hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never, 't', opts);
	assert.deepEqual(await call('Agent', {subagent_type: 'coder', prompt: 'x'}), {
		hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: {subagent_type: 'coder', prompt: 'x', model: 'opus', effort: 'high'}},
	});
	assert.deepEqual(await call('Task', {subagent_type: 'plain', prompt: 'x'}), {continue: true});
	const denied = (await call('Agent', {prompt: 'x', isolation: 'remote'})) as {hookSpecificOutput: {permissionDecision: string}};
	assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
	assert.equal(seen.length, 2, 'agentRoute is not asked for a denied call');
});

test('without agentRoute an Agent call passes as before', async () => {
	assert.deepEqual(await run('Agent', {subagent_type: 'coder', prompt: 'x', model: 'haiku'}), {continue: true});
});

test('the hook allows the own scratch and points shared tmp denials at it', async () => {
	const sessionTmp = path.join(tmp, 'shell', 'claude-0');
	const scratch = path.join(sessionTmp, 'scratch', 'aaaaaaaa');
	mkdirSync(scratch, {recursive: true});
	const withScratch = buildScope({...paths, sessionTmp, scratch}, path.join(tmp, 'home'));
	const scratchHook = createPolicyHook(withScratch, paths.configDir);
	const ask = async (tool: string, input: Record<string, unknown>) => {
		const out = (await scratchHook(
			{hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never,
			't',
			opts,
		)) as {hookSpecificOutput?: {permissionDecision?: string; permissionDecisionReason?: string}};
		return out.hookSpecificOutput ? `${out.hookSpecificOutput.permissionDecision}:${out.hookSpecificOutput.permissionDecisionReason}` : 'pass';
	};
	const message = `deny:${scratchDenied(scratch)}`;
	assert.equal(await ask('Write', {file_path: path.join(scratch, 'n.txt'), content: 'x'}), 'pass');
	assert.equal(await ask('Write', {file_path: path.join(sessionTmp, 'n.txt'), content: 'x'}), message);
	assert.equal(await ask('Read', {file_path: path.join(sessionTmp, 'claude-settings-abc.json')}), message);
	assert.equal(await ask('Write', {file_path: '/tmp/n.txt', content: 'x'}), message);
	assert.equal(await ask('Read', {file_path: '/etc/passwd'}), `deny:${POLICY_DENY.outside}`);
	assert.equal(await decision('Write', {file_path: path.join(sessionTmp, 'n.txt'), content: 'x'}), `deny:${POLICY_DENY.outside}`);
	assert.equal(await decision('Read', {file_path: '/tmp/n.txt'}), `deny:${POLICY_DENY.outside}`);
});

test('the hook denies a recursive search without a limit and passes a bounded one', async () => {
	assert.equal(await decision('Bash', {command: 'grep -rn foo .'}), `deny:${POLICY_DENY.unboundedSearch}`);
	assert.equal(await decision('Bash', {command: 'grep -rn foo . | head -40'}), 'pass');
});

test('in the sandbox the path checks look at the paths a command names, not at text it carries', async () => {
	const boxed = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {sandboxed: true, procHidden: true});
	const verdict = async (command: string) => {
		const out = (await boxed({hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never, 't', opts)) as {
			hookSpecificOutput?: {permissionDecision?: string; permissionDecisionReason?: string};
		};
		const h = out.hookSpecificOutput;
		return h ? `${h.permissionDecision}:${h.permissionDecisionReason}` : 'pass';
	};
	const note = path.join(projectDir, 'notes.md');
	for (const command of [
		`cat > ${note} <<'EOF'\nThe login lives in credentials.json and ~/.claude.json.\nEOF`,
		`echo "see ${path.join(paths.configDir, 'backups')} in the docs" > ${note}`,
	]) {
		assert.equal(await verdict(command), 'pass', command);
		assert.match(await decision('Bash', {command}), /^deny:/, `${command} without the sandbox`);
	}
	for (const command of [`cat ${path.join(paths.configDir, '.credentials.json')}`, 'cat ~/.claude.json', `ls ${path.join(paths.configDir, 'backups')}`]) {
		assert.equal(await verdict(command), `deny:${POLICY_DENY.authFiles}`, command);
	}
	const doc = `sed -n 1,40p ${path.join(dataDir, 'md', 'architecture', 'claude', 'accounts.md')}`;
	assert.equal(await verdict(doc), 'pass', 'a doc named accounts.md is not the accounts store');
	assert.equal(await decision('Bash', {command: doc}), 'pass');
	assert.match(await decision('Bash', {command: 'cat /data/claude/accounts/x'}), /^deny:/);
});

test('without a working sandbox every Bash command is refused, never run unsandboxed', async () => {
	const off = createPolicyHook(buildScope(paths, path.join(tmp, 'home')), paths.configDir, {noSandbox: 'bwrap not installed'});
	const out = (await off({hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {command: 'ls'}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never, 't', opts)) as {
		hookSpecificOutput?: {permissionDecision?: string; permissionDecisionReason?: string};
	};
	assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny');
	assert.equal(out.hookSpecificOutput?.permissionDecisionReason, `${POLICY_DENY.noSandbox} (bwrap not installed)`);
	const read = await off({hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {file_path: path.join(projectDir, 'a.txt')}, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: projectDir} as never, 't', opts);
	assert.deepEqual(read, await run('Read', {file_path: path.join(projectDir, 'a.txt')}), 'the file tools keep working');
});
