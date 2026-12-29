import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, realpathSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {z} from 'zod';
import type {CommandBridge, CommandRunRequest, CommandRunResult} from '../../../../src/api.js';
import {createConsoleFlags, createConsoleServer, RESOLVE_MCP_TIMEOUT_MS, CONSOLE_MCP_TIMEOUT_MS, type ConsoleSdk} from '../../src/chat/console-tools.js';
import {createDeferred, DEFERRED_FULL_MESSAGE, DEFERRED_MAX, deferKey, RESOLVE_DEFERRED_TOOL} from '../../src/chat/deferred.js';
import {createChatCanUseTool} from '../../src/chat/permission-bridge.js';
import type {PermissionPrompter} from '../../src/chat/permission.js';
import type {AuditEntry, ChatMode, PermissionDecision, PermissionRequest} from '../../src/deps/chat.js';
import {noopLog} from '../../src/deps/host.js';
import {buildScope} from '../../src/policy.js';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'claude-deferred-')));
after(() => rmSync(tmp, {recursive: true, force: true}));
const projectDir = path.join(tmp, 'project');
const mdDir = path.join(projectDir, '.yena', 'claude', 'md');
mkdirSync(mdDir, {recursive: true});
const scope = buildScope(
	{projectDir, mdDir, configDir: path.join(tmp, 'config'), stateFile: path.join(projectDir, '.yena', 'claude', 'state.json'), credentialsFile: path.join(tmp, 'creds')},
	path.join(tmp, 'home'),
);

class FakePrompter implements PermissionPrompter {
	mode: ChatMode = 'auto';
	requests: PermissionRequest[] = [];
	audits: AuditEntry[] = [];
	approved = new Set<string>();
	next: (r: PermissionRequest) => PermissionDecision = () => ({kind: 'allow'});
	request(req: PermissionRequest): Promise<PermissionDecision> {
		this.requests.push(req);
		return Promise.resolve(this.next(req));
	}
	hasApproved = (k: string) => this.approved.has(k);
	remember = (k: string) => void this.approved.add(k);
	audit = (e: AuditEntry) => void this.audits.push(e);
}

const setup = () => {
	const prompter = new FakePrompter();
	const deferred = createDeferred();
	const tool = createChatCanUseTool({scope, projectDir, mdDir, prompter, deferred});
	const call = (name: string, input: Record<string, unknown>) =>
		tool(name, input, {signal: new AbortController().signal, toolUseID: 'tu1', suggestions: [{type: 'addRules', rules: [{toolName: 'Bash'}], behavior: 'allow', destination: 'session'}]} as never);
	const resolve = () => deferred.resolve(prompter, new AbortController().signal);
	return {prompter, deferred, call, resolve};
};
const message = (r: unknown): string => (r as {message?: string}).message ?? '';

test('in auto mode a call that would ask is deferred: no prompt, a numbered deferral, the same call kept once', async () => {
	const {call, prompter, deferred} = setup();
	const r = await call('Bash', {command: 'npm i left-pad', description: 'install'});
	assert.equal(r?.behavior, 'deny');
	assert.match(message(r), /^Deferred as #1:/);
	assert.match(message(r), new RegExp(RESOLVE_DEFERRED_TOOL));
	assert.equal(prompter.requests.length, 0);
	assert.deepEqual(prompter.audits.map(a => a.outcome), ['deferred']);
	const again = await call('Bash', {command: 'npm i left-pad', description: 'other words'});
	assert.match(message(again), /^Deferred as #1:/, 'the description does not make it another request');
	assert.equal(deferred.pending(), 1);
});

test('outside auto mode the bridge asks at once, as before', async () => {
	for (const mode of ['default', 'acceptEdits'] as const) {
		const {call, prompter, deferred} = setup();
		prompter.mode = mode;
		const r = await call('Bash', {command: 'ls'});
		assert.equal(r?.behavior, 'allow', mode);
		assert.equal(prompter.requests.length, 1, mode);
		assert.equal(deferred.pending(), 0, mode);
	}
});

test('an approval from the batch lets the same call through once; "always" is remembered as usual', async () => {
	const {call, prompter, resolve, deferred} = setup();
	await call('Bash', {command: 'ls -la'});
	await call('Bash', {command: 'git status'});
	prompter.next = r => (r.kind === 'tool' && r.input.command === 'ls -la' ? {kind: 'allow', always: true} : {kind: 'allow'});
	const report = await resolve();
	assert.equal(prompter.requests.length, 2, 'the whole batch is put to the user');
	assert.match(report, /#1 Bash: ls -la: approved/);
	assert.match(report, /#2 Bash: git status: approved/);
	assert.equal(deferred.pending(), 0);
	const ok = await call('Bash', {command: 'ls -la'});
	assert.equal(ok?.behavior, 'allow');
	assert.equal(prompter.approved.has('ls -la'), true);
	assert.equal(prompter.requests.length, 2, 'no new prompt');
	assert.equal((await call('Bash', {command: 'git status'}))?.behavior, 'allow');
	const third = await call('Bash', {command: 'git status'});
	assert.match(message(third), /^Deferred as #3:/, 'a grant is used up by one call');
});

test('a denial from the batch is reported with its reason and not granted', async () => {
	const {call, prompter, resolve} = setup();
	await call('Bash', {command: 'rm -rf build'});
	prompter.next = () => ({kind: 'deny', reason: 'keep the build'});
	const report = await resolve();
	assert.match(report, /#1 Bash: rm -rf build: denied; do not retry it .* User's reason: keep the build/);
	const again = await call('Bash', {command: 'rm -rf build'});
	assert.equal(again?.behavior, 'deny');
	assert.match(message(again), /^Deferred as #2:/);
});

test('a deferred question comes back answered from the batch', async () => {
	const {call, prompter, resolve} = setup();
	const questions = [{question: 'Which database?', header: 'DB', options: [{label: 'Postgres', description: ''}, {label: 'SQLite', description: ''}]}];
	const r = await call('AskUserQuestion', {questions});
	assert.match(message(r), /^Deferred as #1:.*stated assumption/);
	prompter.next = () => ({kind: 'answers', answers: {'Which database?': 'SQLite'}});
	const report = await resolve();
	assert.equal(prompter.requests[0]?.kind, 'question');
	assert.match(report, /#1 Which database\?: answered: "Which database\?" = "SQLite"/);
});

test('leaving the batch keeps that request and the rest deferred', async () => {
	const {call, prompter, resolve, deferred} = setup();
	await call('Bash', {command: 'a'});
	await call('Bash', {command: 'b'});
	await call('Bash', {command: 'c'});
	prompter.next = r => (r.kind === 'tool' && r.input.command === 'b' ? {kind: 'cancel', cause: 'interrupted'} : {kind: 'allow'});
	const report = await resolve();
	assert.equal(prompter.requests.length, 2, 'c is not asked after the user left');
	assert.match(report, /#1 Bash: a: approved/);
	assert.match(report, /2 requests are still deferred .*#2, #3/);
	assert.equal(deferred.pending(), 2);
	prompter.next = () => ({kind: 'allow'});
	assert.match(await resolve(), /#2 Bash: b: approved[\s\S]*#3 Bash: c: approved/);
});

test('a full batch asks the model to resolve it first', async () => {
	const {call, deferred} = setup();
	for (let i = 0; i < DEFERRED_MAX; i++) await call('Bash', {command: `echo ${i}`});
	assert.equal(deferred.pending(), DEFERRED_MAX);
	assert.equal(message(await call('Bash', {command: 'echo more'})), DEFERRED_FULL_MESSAGE);
});

test('an empty batch says so', async () => {
	assert.equal(await setup().resolve(), 'Nothing is deferred.');
});

test('the resolve tool itself never asks', async () => {
	const {call, prompter} = setup();
	assert.equal((await call(RESOLVE_DEFERRED_TOOL, {}))?.behavior, 'allow');
	assert.equal(prompter.requests.length, 0);
});

test('deferKey ignores the description and the order of keys', () => {
	assert.equal(deferKey('Bash', {command: 'x', description: 'a'}), deferKey('Bash', {description: 'b', command: 'x'}));
	assert.notEqual(deferKey('Bash', {command: 'x'}), deferKey('Bash', {command: 'y'}));
});

// The console server: a confirmation is deferred in auto mode and the resolve tool puts the batch to the user.

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{content: {text: string}[]; isError?: boolean}>;
type Def = {name: string; handler: Handler};
const sdk: ConsoleSdk = {
	tool: ((name: string, _d: string, _s: unknown, handler: Handler) => ({name, handler})) as never,
	createSdkMcpServer: ((o: {name: string; tools: Def[]; timeout?: number}) => ({name: o.name, tools: o.tools, timeout: o.timeout})) as never,
	z,
};
const ok = (output: string): CommandRunResult => ({status: 'ok', output, truncated: false, ms: 1});

const consoleSetup = (withDeferred = true) => {
	const prompter = new FakePrompter();
	const deferred = withDeferred ? createDeferred() : undefined;
	const flags = createConsoleFlags();
	const bridge: CommandBridge = {
		list: () => [],
		run: async (req: CommandRunRequest) => {
			const yes = await req.confirm!({line: req.line, command: 'chat', subcommand: 'send', caller: 'yena'});
			return yes ? ok('sent') : {status: 'declined', output: 'Declined.', truncated: false, ms: 1};
		},
	};
	const server = createConsoleServer({bridge, sdk, prompter, redact: s => s, cwd: '/app', log: noopLog, flags, ...(deferred && {deferred})}) as unknown as {tools: Def[]; timeout: number};
	const byName = (n: string) => server.tools.find(t => t.name === n);
	return {prompter, server, run: byName('run_command')!, resolveTool: byName('resolve_deferred')};
};

test('a console confirmation is deferred in auto mode, then the approved line runs without a prompt', async () => {
	const {prompter, run, resolveTool, server} = consoleSetup();
	assert.ok(resolveTool);
	assert.equal(server.timeout, RESOLVE_MCP_TIMEOUT_MS);
	const first = await run.handler({command: 'chat send hi'}, {});
	assert.match(first.content[0]!.text, /Declined\.[\s\S]*Deferred as #1:.*run the same console line again/);
	assert.equal(prompter.requests.length, 0);
	const report = await resolveTool.handler({}, {});
	assert.match(report.content[0]!.text, /#1 Console: chat send hi: approved: run the same console line again now\./);
	assert.equal(prompter.requests.length, 1);
	const second = await run.handler({command: 'chat send hi'}, {});
	assert.match(second.content[0]!.text, /sent/);
	assert.equal(prompter.requests.length, 1, 'no new prompt for the approved line');
});

test('without the deferred queue the console asks at once and has no resolve tool', async () => {
	const {prompter, run, resolveTool, server} = consoleSetup(false);
	assert.equal(resolveTool, undefined);
	assert.equal(server.timeout, CONSOLE_MCP_TIMEOUT_MS);
	const r = await run.handler({command: 'chat send hi'}, {});
	assert.match(r.content[0]!.text, /sent/);
	assert.equal(prompter.requests.length, 1);
});
