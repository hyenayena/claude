import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {editHint, subagentInstructions} from '../src/chat/instruction-hooks.js';
import {createPolicyHook, policyHooks} from '../src/chat/policy-hook.js';
import {buildChatOptions, buildOptions, ensureMdLinks, resolvePaths} from '../src/config.js';
import {ALIAS_TEXT, aliasTarget, hubInstructions, memoryFile} from '../src/instructions.js';
import {buildScope} from '../src/policy.js';

const tmp = mkdtempSync(path.join(tmpdir(), 'claude-instructions-'));
after(() => rmSync(tmp, {recursive: true, force: true}));

const signal = {signal: new AbortController().signal};
const cred = {kind: 'api-key', value: 'k', source: 'test'} as never;

function setup(files: Record<string, string> = {'YENA.md': 'Answer in Ukrainian.\n@SOUL.md\n'}) {
	const root = mkdtempSync(path.join(tmp, 'case-'));
	const paths = {...resolvePaths(path.join(root, 'data', 'claude')), projectDir: path.join(root, 'app')};
	mkdirSync(paths.projectDir, {recursive: true});
	mkdirSync(paths.hubDir, {recursive: true});
	for (const [name, text] of Object.entries(files)) writeFileSync(path.join(paths.hubDir, name), text);
	ensureMdLinks(paths);
	const hook = createPolicyHook(buildScope(paths, path.join(root, 'home')), paths.configDir);
	const run = async (tool_name: string, tool_input: Record<string, unknown>) =>
		((await hook({hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: 't', session_id: 's', transcript_path: '', cwd: paths.projectDir} as never, 't', signal)) as {
			hookSpecificOutput?: {permissionDecision?: string; permissionDecisionReason?: string; updatedInput?: Record<string, unknown>};
		}).hookSpecificOutput;
	return {paths, run, alias: path.join(paths.hubDir, 'CLAUDE.md'), real: path.join(paths.hubDir, 'YENA.md')};
}

test('Read and Grep of the alias reach the one file; Edit and Write are told its path, so no second file appears', async () => {
	const {paths, run, alias, real} = setup();
	assert.deepEqual(await run('Read', {file_path: alias, limit: 5}), {hookEventName: 'PreToolUse', updatedInput: {file_path: real, limit: 5}});
	assert.deepEqual((await run('Read', {file_path: path.join(paths.mdDir, 'CLAUDE.md')}))?.updatedInput, {file_path: real});
	assert.deepEqual((await run('Grep', {pattern: 'a', path: alias}))?.updatedInput, {pattern: 'a', path: real});
	for (const tool of ['Edit', 'Write']) {
		assert.deepEqual(await run(tool, {file_path: alias, content: 'x'}), {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: ALIAS_TEXT.edit(real)});
	}
	assert.ok(!existsSync(alias));
});

test('only the name in the hub is an alias, and a real file with it is itself', async () => {
	const {paths, run, alias} = setup();
	const scope = buildScope(paths);
	for (const f of [path.join(paths.projectDir, 'CLAUDE.md'), path.join(paths.hubDir, 'projects', 'CLAUDE.md'), path.join(paths.hubDir, 'SOUL.md'), 7, undefined]) {
		assert.equal(aliasTarget(scope.alias, paths.projectDir, f), undefined);
	}
	assert.equal((await run('Write', {file_path: path.join(paths.projectDir, 'CLAUDE.md'), content: ''}))?.permissionDecision, 'deny');
	writeFileSync(alias, 'real');
	assert.equal(await run('Read', {file_path: alias}), undefined);
});

test('Bash is told the real path and cannot make a file with the alias name', async () => {
	const {paths, run, alias, real} = setup();
	for (const command of [`cat ${alias}`, `echo x >> ${alias}`, `cd ${paths.hubDir} && echo x > CLAUDE.md`]) {
		assert.equal((await run('Bash', {command}))?.permissionDecisionReason, ALIAS_TEXT.bash(real), command);
	}
	assert.equal(await run('Bash', {command: `cat ${real}`}), undefined);
});

test('an Edit or Write of the alias that Claude Code refused gets the path to repeat it with', async () => {
	const {paths, alias, real} = setup();
	const hint = editHint({hub: paths.hubDir, dirs: [paths.hubDir]}, paths.projectDir);
	const batch = (tool_name: string, file_path: string, tool_response: string) =>
		hint({hook_event_name: 'PostToolBatch', tool_calls: [{tool_name, tool_input: {file_path}, tool_use_id: 't', tool_response}]} as never, undefined, signal);
	const missing = '<tool_use_error>File does not exist.</tool_use_error>';
	const denied = '<tool_use_error>File is in a directory that is denied by your permission settings.</tool_use_error>';
	for (const [tool, error] of [['Edit', missing], ['Edit', denied], ['Write', denied]] as const) {
		assert.deepEqual(await batch(tool, alias, error), {hookSpecificOutput: {hookEventName: 'PostToolBatch', additionalContext: ALIAS_TEXT.edit(real)}});
	}
	assert.deepEqual(await batch('Edit', alias, 'ok'), {continue: true});
	assert.deepEqual(await batch('Edit', real, missing), {continue: true});
	assert.deepEqual(await batch('Read', alias, missing), {continue: true});
});

test('the chat and the ask get the text under the name CLAUDE.md, without what it imports', () => {
	const {paths} = setup({'CLAUDE.md': 'Answer in Ukrainian.\n@SOUL.md\n', 'SOUL.md': 'PERSONA'});
	assert.deepEqual(readdirSync(paths.hubDir).filter(n => n.endsWith('.md')).sort(), ['SOUL.md', 'YENA.md'], 'an older file is renamed');
	const append = (o: {systemPrompt?: unknown}) => (o.systemPrompt as {append: string}).append;
	const base = {paths, cred, abortController: new AbortController()};
	const canUseTool = async () => ({behavior: 'deny' as const, message: ''});
	const text = `Contents of ${paths.hubDir}/CLAUDE.md (the user's instructions for every project, already loaded; do not read it again):\n\nAnswer in Ukrainian.\n@SOUL.md`;
	assert.ok(append(buildOptions(base)).endsWith(text));
	assert.ok(!append(buildOptions(base)).includes('PERSONA'));
	const chat = buildChatOptions({...base, canUseTool});
	assert.ok(append(chat).includes(text));
	assert.deepEqual((chat.settings as {claudeMdExcludes: string[]}).claudeMdExcludes, [path.join(paths.hubDir, 'CLAUDE.md')]);
	const profile = {appendSystemPrompt: 'PROFILE', mainTools: [], agents: {}} as never as Record<string, unknown>;
	assert.ok(append(buildChatOptions({...base, canUseTool, profile: profile as never})).includes(text));
	assert.equal(append(buildChatOptions({...base, canUseTool, profile: {...profile, loadInstructions: false} as never})).includes('Ukrainian'), false);
});

const agent = '---\nname: scout\ndescription: d\nomitClaudeMd: true\n---\nx';

test('subagents get the whole text in parts; those without instruction files get none', async () => {
	const long = `START ${'word '.repeat(5000)}END`;
	const {paths} = setup({'YENA.md': long});
	writeFileSync(path.join(paths.hubDir, 'agents', 'scout.md'), agent);
	const hooks = subagentInstructions(paths.hubDir, [path.join(paths.configDir, 'agents')]);
	const parts = async (agent_type: string): Promise<string[]> => {
		const out = await Promise.all(hooks.map(h => h({hook_event_name: 'SubagentStart', agent_id: 'a', agent_type} as never, undefined, signal)));
		return out.flatMap(o => (o as {hookSpecificOutput?: {additionalContext?: string}}).hookSpecificOutput?.additionalContext ?? []);
	};
	const got = await parts('general-purpose');
	assert.equal(got.length, 3);
	assert.ok(got.every(p => p.length < 10_000));
	assert.equal(got.map(p => p.replace(/^\(instructions, part \d of 3\)\n/, '')).join(''), hubInstructions(paths.hubDir));
	for (const type of ['Explore', 'Plan', 'scout']) assert.deepEqual(await parts(type), [], type);

	const script = path.join(resolvePaths('/x').moduleDir, 'bin', 'instructions.mjs');
	const node = (args: string[], input = '') => spawnSync(process.execPath, [script, ...args], {input, encoding: 'utf8'}).stdout;
	assert.equal(node(['prompt', paths.hubDir]), hubInstructions(paths.hubDir), 'bin/claude gives the same text');
	assert.deepEqual([0, 1, 2].map(n => JSON.parse(node(['part', String(n), paths.hubDir], '{"agent_type":"x"}')).hookSpecificOutput.additionalContext), got);
	assert.equal(node(['part', '3', paths.hubDir], '{"agent_type":"x"}'), '');
	assert.equal(node(['part', '0', paths.hubDir], '{"agent_type":"scout"}'), '');
});

test('the hooks for the instructions come only with a chat that has them', () => {
	const {paths} = setup();
	const scope = buildScope(paths);
	assert.deepEqual(Object.keys(policyHooks(scope)), ['PreToolUse']);
	assert.deepEqual(Object.keys(policyHooks(scope, undefined, {instructAgents: []})), ['PreToolUse', 'PostToolBatch', 'SubagentStart']);
});

test('"claude memory" opens the one file for either name', () => {
	const {paths, alias, real} = setup();
	assert.equal(memoryFile(paths.hubDir, 'YENA.md'), real);
	assert.equal(memoryFile(paths.hubDir, 'CLAUDE.md'), real);
	assert.equal(memoryFile(paths.hubDir, 'SOUL.md'), path.join(paths.hubDir, 'SOUL.md'));
	writeFileSync(alias, 'left over');
	assert.equal(memoryFile(paths.hubDir, 'CLAUDE.md'), alias, 'a real second file can still be opened');
});

test('bin/claude: the settings are valid JSON with the guard, the exclusion and the hooks', () => {
	const {paths, alias} = setup({'CLAUDE.md': 'mine'});
	const script = readFileSync(path.join(resolvePaths('/x').moduleDir, 'bin', 'claude'), 'utf8');
	const from = script.indexOf('# The instructions of an older yena');
	const body = script.slice(from, script.indexOf('cd "$PROJECT_DIR"', from));
	const vars = `MODULE_DIR='${resolvePaths('/x').moduleDir}' HUB_DIR='${paths.hubDir}' DATA_DIR=/d CLAUDE_DIR=/c PROJECT_DIR=/p\n`;
	const r = spawnSync('sh', ['-ec', `${vars}${body}printf '%s\\0%s' "$SETTINGS" "$HINT"`], {encoding: 'utf8'});
	assert.equal(r.status, 0, r.stderr);
	const [settings, hint] = r.stdout.split('\0') as [string, string];
	const s = JSON.parse(settings);
	assert.deepEqual(s.claudeMdExcludes, [alias]);
	assert.equal(s.hooks.SubagentStart[0].hooks.length, 8);
	assert.ok(s.permissions.deny.includes('Edit(./CLAUDE.md)'));
	assert.ok(hint.endsWith('\n\nmine'));
	assert.deepEqual(readdirSync(paths.hubDir).filter(n => n.endsWith('.md')), ['YENA.md']);
});
