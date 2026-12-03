import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import type {CommandBridge, CommandConfirmRequest, CommandInfo, CommandRunRequest, CommandRunResult} from '../../../../src/api.js';
import {CONSOLE_MCP_TIMEOUT_MS, CONSOLE_TIMEOUT_MS, commandKey, createConsoleFlags, createConsoleServer, alwaysAsk, neverAlways, type ConsoleFlags, type ConsoleSdk} from '../../src/chat/console-tools.js';
import {CONSOLE_SERVER_NAME} from '../../src/deps/chat.js';
import type {PermissionPrompter} from '../../src/chat/permission.js';
import type {AuditEntry, ChatMode, PermissionDecision, PermissionRequest} from '../../src/deps/chat.js';
import {noopLog} from '../../src/log.js';
import {createOutputStore, type OutputStore} from '../../src/kit.js';

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{content: {text: string}[]; isError?: boolean}>;
type Def = {name: string; description: string; handler: Handler; annotations?: Record<string, unknown>};

const sdk: ConsoleSdk = {
	tool: ((name: string, description: string, _schema: unknown, handler: Handler, extras?: {annotations?: Record<string, unknown>}) => ({
		name,
		description,
		handler,
		annotations: extras?.annotations,
	})) as never,
	createSdkMcpServer: ((o: {name: string; tools: Def[]; timeout?: number; alwaysLoad?: boolean}) => ({type: 'sdk', name: o.name, tools: o.tools, timeout: o.timeout, alwaysLoad: o.alwaysLoad})) as never,
	z,
};

const info: CommandInfo[] = [
	{
		name: 'mod',
		description: 'Manage modules',
		usage: 'mod <cmd>',
		policy: 'confirm',
		subcommands: [{name: 'list', aliases: ['ls'], usage: 'mod list', description: 'List', policy: 'safe'}],
	},
];

class FakePrompter implements PermissionPrompter {
	mode: ChatMode = 'default';
	requests: PermissionRequest[] = [];
	audits: AuditEntry[] = [];
	decision: PermissionDecision = {kind: 'allow'};
	throws = false;
	request(req: PermissionRequest): Promise<PermissionDecision> {
		this.requests.push(req);
		return this.throws ? Promise.reject(new Error('x')) : Promise.resolve(this.decision);
	}
	approved = new Set<string>();
	hasApproved = (key: string) => this.approved.has(key);
	remember = (key: string) => void this.approved.add(key);
	audit = (e: AuditEntry) => void this.audits.push(e);
}

const setup = (
	run: (req: CommandRunRequest) => Promise<CommandRunResult>,
	redact = (s: string) => s,
	flags?: ConsoleFlags,
	extra: {outputs?: OutputStore; now?: () => number} = {},
) => {
	const prompter = new FakePrompter();
	const bridge: CommandBridge = {list: () => info, run};
	const server = createConsoleServer({bridge, sdk, prompter, redact, cwd: '/app', log: noopLog, ...(flags && {flags}), ...extra}) as unknown as {
		name: string;
		tools: Def[];
	};
	const byName = (n: string) => server.tools.find(t => t.name === n)!;
	return {server, prompter, list: byName('list_commands'), runTool: byName('run_command'), readTool: byName('read_output')};
};

const ok = (output: string): CommandRunResult => ({status: 'ok', output, truncated: false, ms: 1});

test('the server is named yena with read-only list and read tools and a destructive run tool', () => {
	const {server, list, runTool, readTool} = setup(async () => ok(''));
	assert.equal(server.name, CONSOLE_SERVER_NAME);
	assert.deepEqual(server.tools.map(t => t.name), ['list_commands', 'run_command', 'read_output']);
	assert.deepEqual(list.annotations, {readOnlyHint: true});
	assert.deepEqual(runTool.annotations, {destructiveHint: true});
	assert.deepEqual(readTool.annotations, {readOnlyHint: true});
	assert.ok(list.description.length > 0 && runTool.description.length > 0 && readTool.description.length > 0);
});

test('list_commands lists the top level lazily and one command on request', async () => {
	const {list} = setup(async () => ok(''));
	const r = await list.handler({}, {});
	assert.equal(r.isError, undefined);
	assert.ok(r.content[0]!.text.includes('mod <cmd> [confirm] - Manage modules (1 subcommand)'));
	assert.equal(r.content[0]!.text.includes('mod list (ls) [safe]'), false);
	const tree = await list.handler({command: 'mod'}, {});
	assert.equal(tree.isError, undefined);
	assert.ok(tree.content[0]!.text.includes('mod list (ls) [safe]'));
	const none = await list.handler({command: 'nope'}, {});
	assert.equal(none.isError, true);
	assert.ok(none.content[0]!.text.startsWith('Unknown command "nope"'));
	assert.equal((await list.handler({command: '  '}, {})).content[0]!.text, r.content[0]!.text);
});

test('run_command passes the line, the caller and the signal', async () => {
	let seen: CommandRunRequest | undefined;
	const {runTool} = setup(async req => {
		seen = req;
		return ok('done');
	});
	const ac = new AbortController();
	const r = await runTool.handler({command: '  mod list '}, {signal: ac.signal});
	assert.equal(seen?.line, 'mod list');
	assert.equal(seen?.caller, 'yena');
	assert.equal(seen?.signal, ac.signal);
	assert.equal(r.content[0]!.text, 'done');
	assert.equal(r.isError, undefined);
});

test('confirm maps allow to true and deny, cancel and a throwing request to false', async () => {
	let confirm: CommandRunRequest['confirm'];
	const {runTool, prompter} = setup(async req => {
		confirm = req.confirm;
		return ok('');
	});
	await runTool.handler({command: 'mod remove x'}, {});
	const creq = {line: 'mod remove x', command: 'mod', caller: 'yena'};
	assert.equal(await confirm!(creq), true);
	const sent = prompter.requests[0] as unknown as {toolName: string; input: {command: string}; always: unknown};
	assert.equal(sent.toolName, 'Command');
	assert.equal(sent.input.command, 'mod remove x');
	assert.deepEqual(sent.always, {label: 'Yes, always for "mod"'});
	prompter.decision = {kind: 'deny'};
	assert.equal(await confirm!(creq), false);
	prompter.decision = {kind: 'cancel', cause: 'aborted'};
	assert.equal(await confirm!(creq), false);
	prompter.throws = true;
	assert.equal(await confirm!(creq), false);
});

test('in auto mode confirm passes without a prompt unless the classifier flagged the line', async () => {
	const flags = createConsoleFlags();
	const confirms: CommandRunRequest['confirm'][] = [];
	const {runTool, prompter} = setup(
		async req => {
			confirms.push(req.confirm);
			return ok('');
		},
		s => s,
		flags,
	);
	prompter.mode = 'auto';
	prompter.decision = {kind: 'deny'};
	const creq = {line: 'mod remove x', command: 'mod', caller: 'yena'};

	await runTool.handler({command: 'mod remove x'}, {});
	assert.equal(await confirms[0]!(creq), true);
	assert.equal(prompter.requests.length, 0);
	assert.deepEqual(prompter.audits[0], {outcome: 'auto-accepted', toolName: 'Command', summary: 'mod remove x'});

	flags.flag('mod remove x');
	await runTool.handler({command: ' mod remove x '}, {});
	assert.equal(await confirms[1]!(creq), false);
	assert.equal(prompter.requests.length, 1);

	await runTool.handler({command: 'mod remove x'}, {});
	assert.equal(await confirms[2]!(creq), true);
	assert.equal(prompter.requests.length, 1);
});

test('confirm still prompts outside auto mode', async () => {
	for (const mode of ['default', 'acceptEdits', 'plan'] as const) {
		let confirm: CommandRunRequest['confirm'];
		const {runTool, prompter} = setup(async req => {
			confirm = req.confirm;
			return ok('');
		});
		prompter.mode = mode;
		await runTool.handler({command: 'mod remove x'}, {});
		assert.equal(await confirm!({line: 'mod remove x', command: 'mod', caller: 'yena'}), true);
		assert.equal(prompter.requests.length, 1, mode);
	}
});

test('commandKey joins the command and its subcommand', () => {
	assert.equal(commandKey({command: 'dev', subcommand: 'check'}), 'cmd:dev check');
	assert.equal(commandKey({command: 'clear'}), 'cmd:clear');
});

test('"always" saves the command with its subcommand and later lines with other arguments run without a prompt', async () => {
	const confirms: CommandRunRequest['confirm'][] = [];
	const {runTool, prompter} = setup(async req => {
		confirms.push(req.confirm);
		return ok('');
	});
	await runTool.handler({command: 'dev check claude'}, {});
	prompter.decision = {kind: 'allow', always: true};
	assert.equal(await confirms[0]!({line: 'dev check claude', command: 'dev', subcommand: 'check', caller: 'yena'}), true);
	const sent = prompter.requests[0] as unknown as {always: unknown};
	assert.deepEqual(sent.always, {label: 'Yes, always for "dev check"'});
	assert.deepEqual([...prompter.approved], ['cmd:dev check']);

	prompter.decision = {kind: 'deny'};
	await runTool.handler({command: 'dev check host'}, {});
	assert.equal(await confirms[1]!({line: 'dev check host', command: 'dev', subcommand: 'check', caller: 'yena'}), true);
	assert.equal(prompter.requests.length, 1);
	assert.deepEqual(prompter.audits.at(-1), {outcome: 'always-allowed', toolName: 'Command', summary: 'dev check host'});

	await runTool.handler({command: 'dev test host'}, {});
	assert.equal(await confirms[2]!({line: 'dev test host', command: 'dev', subcommand: 'test', caller: 'yena'}), false);
	assert.equal(prompter.requests.length, 2);
});

test('a saved command also covers a line the auto classifier flagged', async () => {
	const flags = createConsoleFlags();
	let confirm: CommandRunRequest['confirm'];
	const {runTool, prompter} = setup(
		async req => {
			confirm = req.confirm;
			return ok('');
		},
		s => s,
		flags,
	);
	prompter.mode = 'auto';
	prompter.approved.add('cmd:mod install');
	prompter.decision = {kind: 'deny'};
	flags.flag('mod install x');
	await runTool.handler({command: 'mod install x'}, {});
	assert.equal(await confirm!({line: 'mod install x', command: 'mod', subcommand: 'install', caller: 'yena'}), true);
	assert.equal(prompter.requests.length, 0);
});

test('claude auth and plan mode never offer or use "always"', async () => {
	const cases: [ChatMode, CommandConfirmRequest][] = [
		['default', {line: 'claude auth logout', command: 'claude', subcommand: 'auth', caller: 'yena'}],
		...['status', 'login', 'add', 'order', 'use', 'remove', 'logout'].map(
			(sub): [ChatMode, CommandConfirmRequest] => ['default', {line: `claude auth ${sub}`, command: 'claude', subcommand: `auth ${sub}`, caller: 'yena'}],
		),
		['plan', {line: 'mod install x', command: 'mod', subcommand: 'install', caller: 'yena'}],
	];
	for (const [mode, creq] of cases) {
		let confirm: CommandRunRequest['confirm'];
		const {runTool, prompter} = setup(async req => {
			confirm = req.confirm;
			return ok('');
		});
		prompter.mode = mode;
		prompter.approved.add(commandKey(creq));
		prompter.decision = {kind: 'allow', always: true};
		await runTool.handler({command: creq.line}, {});
		assert.equal(await confirm!(creq), true);
		assert.equal(prompter.requests.length, 1, mode);
		assert.equal((prompter.requests[0] as unknown as {always: unknown}).always, false, mode);
		assert.deepEqual([...prompter.approved], [commandKey(creq)], mode);
	}
});

test('output is scrubbed and redacted', async () => {
	const {runTool} = setup(
		async () => ok('key sk-ant-api03-SECRETSECRETSECRET \x1b]52;c;QUJD\x07 end'),
		s => s.replace(/sk-ant-\S+/g, '[redacted]'),
	);
	const text = (await runTool.handler({command: 'x'}, {})).content[0]!.text;
	assert.equal(text.includes('sk-ant'), false);
	assert.equal(/\x1b|\x07/.test(text), false);
	assert.ok(text.includes('end'));
});

test('non-ok statuses and failures are tool errors', async () => {
	const {runTool} = setup(async () => ({status: 'declined', output: '', truncated: false, ms: 1}));
	const r = await runTool.handler({command: 'mod remove x'}, {});
	assert.equal(r.isError, true);
	assert.ok(r.content[0]!.text.includes('declined'));
	const thrown = setup(async () => {
		throw new Error('secret detail');
	});
	const t = await thrown.runTool.handler({command: 'x'}, {});
	assert.equal(t.isError, true);
	assert.equal(t.content[0]!.text.includes('secret detail'), false);
	const empty = await runTool.handler({command: '   '}, {});
	assert.equal(empty.isError, true);
});

const lines = (n: number, prefix = 'line'): string => Array.from({length: n}, (_, i) => `${prefix} ${i + 1}`).join('\n');

test('log records carry metadata only: no command line, output or error text', async () => {
	const records: {msg: string; data: unknown}[] = [];
	const rec = (msg: string, data?: unknown) => void records.push({msg, data});
	const log = {error: rec, warn: rec, info: rec, debug: rec, child: () => log, addRedactor: () => {}} as never;
	const make = (run: () => Promise<CommandRunResult>) => {
		const bridge: CommandBridge = {list: () => info, run};
		const server = createConsoleServer({bridge, sdk, prompter: new FakePrompter(), redact: s => s, cwd: '/app', log}) as unknown as {tools: Def[]};
		return server.tools.find(t => t.name === 'run_command')!;
	};
	await make(async () => ok('SECRET-OUTPUT')).handler({command: 'mod install SECRET-LINE'}, {});
	await make(async () => {
		throw new Error('SECRET-ERROR-TEXT');
	}).handler({command: 'mod install SECRET-LINE'}, {});
	await make(async () => ok(lines(300))).handler({commands: ['mod install SECRET-LINE', 'x']}, {});
	const tools = records.filter(r => r.msg === 'console tool').map(r => r.data as Record<string, unknown>);
	assert.deepEqual(tools.at(-1) && Object.keys(tools.at(-1)!).sort(), ['buffered', 'lines', 'ms', 'ran', 'stopped', 'tool']);
	assert.deepEqual(records.filter(r => r.msg !== 'console tool').map(r => r.msg), ['console tool failed']);
	const readStore = createOutputStore({tag: 'tst'});
	const kept = readStore.put('SECRET-GREP-LINE\nb')!;
	const bridge: CommandBridge = {list: () => info, run: async () => ok('')};
	const reader = (createConsoleServer({bridge, sdk, prompter: new FakePrompter(), redact: s => s, cwd: '/app', log, outputs: readStore}) as unknown as {tools: Def[]}).tools.find(t => t.name === 'read_output')!;
	await reader.handler({id: kept.id, grep: 'SECRET-GREP'}, {});
	await reader.handler({id: 'gone-9'}, {});
	const readLog = records.filter(r => (r.data as {tool?: string})?.tool === 'read_output').map(r => r.data as Record<string, unknown>);
	assert.deepEqual(readLog.map(r => [r['status'], r['mode']]), [['ok', 'grep'], ['error', 'range']]);
	const dump = JSON.stringify(records);
	for (const secret of ['SECRET-LINE', 'SECRET-OUTPUT', 'SECRET-ERROR-TEXT', 'SECRET-GREP', 'gone-9']) assert.equal(dump.includes(secret), false, secret);
});

test('run_command passes the global bridge timeout and the server gets a longer MCP timeout', async () => {
	let seen: CommandRunRequest | undefined;
	const {server, runTool} = setup(async req => {
		seen = req;
		return ok('');
	});
	await runTool.handler({command: 'x'}, {});
	assert.equal(seen?.timeoutMs, CONSOLE_TIMEOUT_MS);
	assert.equal(CONSOLE_TIMEOUT_MS, 600_000);
	assert.equal((server as unknown as {timeout?: number}).timeout, CONSOLE_MCP_TIMEOUT_MS);
	assert.equal((server as unknown as {alwaysLoad?: boolean}).alwaysLoad, true, 'kept out of tool search: the system prompt names these tools');
	assert.ok(CONSOLE_MCP_TIMEOUT_MS > CONSOLE_TIMEOUT_MS);
});

test('holdTurn is taken before the run and released after it, also when the bridge throws', async () => {
	const events: string[] = [];
	const make = (run: () => Promise<CommandRunResult>) => {
		const bridge: CommandBridge = {list: () => info, run};
		const server = createConsoleServer({
			bridge,
			sdk,
			prompter: new FakePrompter(),
			redact: s => s,
			cwd: '/app',
			log: noopLog,
			holdTurn: () => {
				events.push('hold');
				return () => events.push('release');
			},
		}) as unknown as {tools: Def[]};
		return server.tools.find(t => t.name === 'run_command')!;
	};
	await make(async () => {
		events.push('run');
		return ok('');
	}).handler({command: 'x'}, {});
	assert.deepEqual(events, ['hold', 'run', 'release']);
	events.length = 0;
	await make(async () => {
		throw new Error('boom');
	}).handler({command: 'x'}, {});
	assert.deepEqual(events, ['hold', 'release']);
	events.length = 0;
	await make(async () => ok('')).handler({command: '  '}, {});
	assert.deepEqual(events, []);
});

test('neverAlways covers claude auth and every path below it, nothing else', () => {
	for (const key of ['cmd:claude auth', 'cmd:claude auth login', 'cmd:claude auth status', 'cmd:claude auth x y']) assert.equal(neverAlways(key), true, key);
	for (const key of ['cmd:claude', 'cmd:claude authx', 'cmd:claude mcp reconnect', 'cmd:mod auth']) assert.equal(neverAlways(key), false, key);
});

test('claude tier always asks, in auto mode too, never offers "always" and ignores a saved rule', async () => {
	for (const mode of ['auto', 'default', 'acceptEdits'] as const) {
		const confirms: CommandRunRequest['confirm'][] = [];
		const {runTool, prompter} = setup(async req => {
			confirms.push(req.confirm);
			return ok('');
		});
		prompter.mode = mode;
		prompter.approved.add('cmd:claude tier');
		prompter.decision = {kind: 'allow', always: true};
		await runTool.handler({command: 'claude tier max'}, {});
		assert.equal(await confirms[0]!({line: 'claude tier max', command: 'claude', subcommand: 'tier', caller: 'yena'}), true, mode);
		assert.equal(prompter.requests.length, 1, mode);
		const req = prompter.requests[0]!;
		assert.equal(req.kind === 'tool' && req.always, false, mode);
		assert.ok(!prompter.audits.some(a => a.outcome === 'auto-accepted' || a.outcome === 'always-allowed'), mode);
		prompter.decision = {kind: 'deny'};
		assert.equal(await confirms[0]!({line: 'claude tier max', command: 'claude', subcommand: 'tier', caller: 'yena'}), false, mode);
	}
});

test('alwaysAsk covers claude tier, chat start and send, export, doer write and bash, and neverAlways includes them', () => {
	for (const key of ['cmd:claude tier', 'cmd:chat start', 'cmd:chat send', 'cmd:export', 'cmd:doer write', 'cmd:doer bash']) {
		assert.equal(alwaysAsk(key), true, key);
		assert.equal(neverAlways(key), true, key);
	}
	for (const key of ['cmd:claude', 'cmd:claude tierx', 'cmd:claude tasks', 'cmd:chat startx', 'cmd:claude start', 'cmd:claude send', 'cmd:tier', 'cmd:start', 'cmd:exportx', 'cmd:import', 'cmd:doer', 'cmd:doer read', 'cmd:doer list', 'cmd:doer status', 'cmd:doer writex']) assert.equal(alwaysAsk(key), false, key);
});

test('a question from a running command always asks a person, with the question and no always option', async () => {
	for (const mode of ['auto', 'default', 'acceptEdits'] as const) {
		const confirms: CommandRunRequest['confirm'][] = [];
		const {runTool, prompter} = setup(async req => {
			confirms.push(req.confirm);
			return ok('');
		});
		prompter.mode = mode;
		prompter.approved.add('cmd:doer read');
		prompter.decision = {kind: 'allow', always: true};
		await runTool.handler({command: 'doer read mac:web/a'}, {});
		const question = 'mac: Read web/a? .yenarules asks first (ask read).';
		assert.equal(await confirms[0]!({line: 'doer read mac:web/a', command: 'doer', subcommand: 'read', caller: 'yena', question}), true, mode);
		const req = prompter.requests[0]!;
		assert.equal(req.kind === 'tool' && req.always, false, mode);
		assert.deepEqual(req.kind === 'tool' && req.input, {command: 'doer read mac:web/a', question}, mode);
		assert.ok(!prompter.audits.some(a => a.outcome === 'auto-accepted' || a.outcome === 'always-allowed'), mode);
		assert.equal(prompter.approved.has('cmd:doer read'), true, 'the saved rule stays, it just does not answer questions');
	}
});

test('chat start and send always ask a person, in auto mode too, and ignore a saved rule', async () => {
	for (const sub of ['start', 'send'] as const) {
		for (const mode of ['auto', 'default', 'acceptEdits'] as const) {
			const confirms: CommandRunRequest['confirm'][] = [];
			const {runTool, prompter} = setup(async req => {
				confirms.push(req.confirm);
				return ok('');
			});
			prompter.mode = mode;
			prompter.approved.add(`cmd:chat ${sub}`);
			prompter.decision = {kind: 'allow', always: true};
			const line = `chat ${sub} hello`;
			await runTool.handler({command: line}, {});
			assert.equal(await confirms[0]!({line, command: 'chat', subcommand: sub, caller: 'yena'}), true, `${sub} ${mode}`);
			assert.equal(prompter.requests.length, 1, `${sub} ${mode}`);
			const req = prompter.requests[0]!;
			assert.equal(req.kind === 'tool' && req.always, false, `${sub} ${mode}`);
			assert.ok(!prompter.audits.some(a => a.outcome === 'auto-accepted' || a.outcome === 'always-allowed'), `${sub} ${mode}`);
			prompter.decision = {kind: 'deny'};
			assert.equal(await confirms[0]!({line, command: 'chat', subcommand: sub, caller: 'yena'}), false, `${sub} ${mode}`);
		}
	}
});

test('a long output is shortened to its start and end and the rest is read with read_output', async () => {
	const outputs = createOutputStore({tag: 'tst'});
	const {runTool, readTool} = setup(async () => ok(lines(200)), s => s, undefined, {outputs});
	const r = await runTool.handler({command: 'big'}, {});
	assert.equal(r.isError, undefined);
	const rows = r.content[0]!.text.split('\n');
	assert.equal(rows[0], 'line 1');
	assert.equal(rows.at(-1), 'line 200');
	assert.ok(rows.some(row => row.startsWith('… [output tst-1: 200 lines')));
	assert.ok(rows.length < 60);
	const range = await readTool.handler({id: 'tst-1', from: 100, lines: 2}, {});
	assert.equal(range.content[0]!.text, '[output tst-1: lines 100-101 of 200]\n100: line 100\n101: line 101\n[more: from=102]');
	const grep = await readTool.handler({id: 'tst-1', grep: 'LINE 1(5|6)$'}, {});
	assert.equal(grep.isError, undefined);
	assert.ok(grep.content[0]!.text.includes('15: line 15') && grep.content[0]!.text.includes('16: line 16'));
	const gone = await readTool.handler({id: 'zzz-9'}, {});
	assert.equal(gone.isError, true);
	assert.ok(gone.content[0]!.text.includes('is no longer kept'));
});

test('a short output stays inline and nothing is stored', async () => {
	const outputs = createOutputStore();
	const {runTool} = setup(async () => ok(lines(20)), s => s, undefined, {outputs});
	assert.equal((await runTool.handler({command: 'x'}, {})).content[0]!.text, lines(20));
	assert.equal(outputs.size, 0);
});

test('a console truncation is named in the marker and a secret is redacted before it is stored', async () => {
	const outputs = createOutputStore({tag: 'tst'});
	const body = `${lines(100)}\nkey sk-ant-api03-SECRETSECRET`;
	const {runTool, readTool} = setup(
		async () => ({status: 'ok', output: body, truncated: true, ms: 1}),
		s => s.replace(/sk-ant-\S+/g, '[redacted]'),
		undefined,
		{outputs},
	);
	const r = await runTool.handler({command: 'x'}, {});
	assert.ok(r.content[0]!.text.includes('the console kept only the start and the end'));
	assert.equal(r.content[0]!.text.includes('[output truncated]'), false);
	const found = await readTool.handler({id: 'tst-1', grep: 'sk-ant|SECRETSECRET'}, {});
	assert.equal(found.content[0]!.text.includes('SECRETSECRET'), false);
	assert.ok(found.content[0]!.text.includes('0 matching lines'));
	assert.ok((await readTool.handler({id: 'tst-1', grep: 'redacted'}, {})).content[0]!.text.includes('[redacted]'));
});

test('run_command takes either command or commands, up to eight lines', async () => {
	const {runTool} = setup(async () => ok('x'));
	for (const args of [{}, {command: 'a', commands: ['b']}]) {
		const r = await runTool.handler(args, {});
		assert.equal(r.isError, true);
		assert.equal(r.content[0]!.text, 'Give either command or commands.');
	}
});

test('a batch runs the lines in order with labelled results', async () => {
	const seen: string[] = [];
	const {runTool} = setup(async req => {
		seen.push(req.line);
		return ok(`out ${req.line}`);
	});
	const r = await runTool.handler({commands: ['mod list', ' a b ', 'c']}, {});
	assert.deepEqual(seen, ['mod list', 'a b', 'c']);
	assert.equal(r.isError, undefined);
	assert.equal(r.content[0]!.text, '[1/3 ok] mod list\nout mod list\n\n[2/3 ok] a b\nout a b\n\n[3/3 ok] c\nout c');
});

test('a batch stops after a failed line by default and goes on with stopOnError false', async () => {
	const make = () => {
		const seen: string[] = [];
		const s = setup(async req => {
			seen.push(req.line);
			return req.line === 'bad' ? {status: 'error', output: 'boom', truncated: false, ms: 1} : ok('fine');
		});
		return {seen, ...s};
	};
	const stop = make();
	const r = await stop.runTool.handler({commands: ['a', 'bad', 'c']}, {});
	assert.deepEqual(stop.seen, ['a', 'bad']);
	assert.equal(r.isError, true);
	assert.ok(r.content[0]!.text.includes('[2/3 error] bad'));
	assert.ok(r.content[0]!.text.endsWith('[3/3 skipped] c\nnot run: an earlier line failed'));
	const go = make();
	const r2 = await go.runTool.handler({commands: ['a', 'bad', 'c'], stopOnError: false}, {});
	assert.deepEqual(go.seen, ['a', 'bad', 'c']);
	assert.equal(r2.isError, true);
	assert.ok(r2.content[0]!.text.includes('[3/3 ok] c'));
	const empty = make();
	const r3 = await empty.runTool.handler({commands: ['a', ' ', 'c'], stopOnError: false}, {});
	assert.ok(r3.content[0]!.text.includes('[2/3 invalid] \nThe command is empty or invalid.'));
	assert.deepEqual(empty.seen, ['a', 'c']);
});

test('every confirm-level line of a batch asks the user on its own and "always" stays per command', async () => {
	const confirms: CommandRunRequest['confirm'][] = [];
	const {runTool, prompter} = setup(async req => {
		confirms.push(req.confirm);
		return ok('');
	});
	await runTool.handler({commands: ['mod remove a', 'mod remove b']}, {});
	assert.equal(prompter.requests.length, 0);
	assert.equal(await confirms[0]!({line: 'mod remove a', command: 'mod', subcommand: 'remove', caller: 'yena'}), true);
	assert.equal(await confirms[1]!({line: 'mod remove b', command: 'mod', subcommand: 'remove', caller: 'yena'}), true);
	assert.equal(prompter.requests.length, 2);
	prompter.decision = {kind: 'allow', always: true};
	await confirms[0]!({line: 'mod remove a', command: 'mod', subcommand: 'remove', caller: 'yena'});
	assert.deepEqual([...prompter.approved], ['cmd:mod remove']);
	prompter.approved.add('cmd:claude tier');
	assert.equal(await confirms[0]!({line: 'claude tier max', command: 'claude', subcommand: 'tier', caller: 'yena'}), true);
	assert.equal(prompter.requests.length, 4);
});

test('an abort during a batch skips the lines after it', async () => {
	const ac = new AbortController();
	const seen: string[] = [];
	const {runTool} = setup(async req => {
		seen.push(req.line);
		ac.abort();
		return ok('x');
	});
	const r = await runTool.handler({commands: ['a', 'b', 'c'], stopOnError: false}, {signal: ac.signal});
	assert.deepEqual(seen, ['a']);
	assert.equal(r.isError, true);
	assert.ok(r.content[0]!.text.includes('[2/3 skipped] b\nnot run: the call was aborted'));
});

test('a batch that runs out of time skips the rest and gives each line the time left', async () => {
	let clock = 0;
	const timeouts: (number | undefined)[] = [];
	const {runTool} = setup(
		async req => {
			timeouts.push(req.timeoutMs);
			clock += 500_000;
			return ok('x');
		},
		s => s,
		undefined,
		{now: () => clock},
	);
	const r = await runTool.handler({commands: ['a', 'b', 'c']}, {});
	assert.deepEqual(timeouts, [CONSOLE_TIMEOUT_MS, 100_000]);
	assert.ok(r.content[0]!.text.includes('[3/3 skipped] c\nnot run: the batch ran out of time'));
	assert.equal(r.isError, true);
});

test('the classifier flags are taken per line of a batch and the turn is held once', async () => {
	const flags = createConsoleFlags();
	const confirms: CommandRunRequest['confirm'][] = [];
	const events: string[] = [];
	const prompter = new FakePrompter();
	prompter.mode = 'auto';
	prompter.decision = {kind: 'deny'};
	const bridge: CommandBridge = {
		list: () => info,
		run: async req => {
			confirms.push(req.confirm);
			return ok('');
		},
	};
	const server = createConsoleServer({
		bridge,
		sdk,
		prompter,
		redact: s => s,
		cwd: '/app',
		log: noopLog,
		flags,
		holdTurn: () => {
			events.push('hold');
			return () => events.push('release');
		},
	}) as unknown as {tools: Def[]};
	flags.flag('mod remove b');
	await server.tools.find(t => t.name === 'run_command')!.handler({commands: ['mod remove a', 'mod remove b']}, {});
	assert.deepEqual(events, ['hold', 'release']);
	assert.equal(await confirms[0]!({line: 'mod remove a', command: 'mod', subcommand: 'remove', caller: 'yena'}), true);
	assert.equal(await confirms[1]!({line: 'mod remove b', command: 'mod', subcommand: 'remove', caller: 'yena'}), false);
});

test('a line declined inside a batch stops it by default and is skipped over with stopOnError false', async () => {
	const make = () => {
		const seen: string[] = [];
		const s = setup(async req => {
			seen.push(req.line);
			const allowed = await req.confirm!({line: req.line, command: 'mod', subcommand: 'remove', caller: 'yena'});
			return allowed ? ok('done') : {status: 'declined', output: '', truncated: false, ms: 1};
		});
		s.prompter.decision = {kind: 'deny'};
		return {seen, ...s};
	};
	const stop = make();
	const r = await stop.runTool.handler({commands: ['mod remove a', 'mod remove b']}, {});
	assert.deepEqual(stop.seen, ['mod remove a']);
	assert.equal(r.isError, true);
	assert.ok(r.content[0]!.text.includes('[1/2 declined] mod remove a'));
	assert.ok(r.content[0]!.text.endsWith('[2/2 skipped] mod remove b\nnot run: an earlier line failed'));
	const go = make();
	await go.runTool.handler({commands: ['mod remove a', 'mod remove b'], stopOnError: false}, {});
	assert.deepEqual(go.seen, ['mod remove a', 'mod remove b']);
	assert.equal(go.prompter.requests.length, 2);
});

test('an already aborted call runs nothing and a batch with under a second left skips every line', async () => {
	const ac = new AbortController();
	ac.abort();
	let ran = 0;
	const first = setup(async () => {
		ran++;
		return ok('x');
	});
	const r = await first.runTool.handler({commands: ['a', 'b']}, {signal: ac.signal});
	assert.equal(ran, 0);
	assert.ok(r.content[0]!.text.includes('[1/2 skipped] a\nnot run: the call was aborted'));
	let clock = 0;
	const late = setup(
		async () => {
			ran++;
			return ok('x');
		},
		s => s,
		undefined,
		{now: () => (clock += 599_500)},
	);
	const t = await late.runTool.handler({commands: ['a', 'b']}, {});
	assert.equal(ran, 0);
	assert.ok(t.content[0]!.text.includes('[2/2 skipped] b\nnot run: the batch ran out of time'));
});

test('an aborted line ends the batch even with stopOnError false', async () => {
	const seen: string[] = [];
	const {runTool} = setup(async req => {
		seen.push(req.line);
		return {status: 'aborted', output: '', truncated: false, ms: 1};
	});
	const r = await runTool.handler({commands: ['a', 'b'], stopOnError: false}, {});
	assert.deepEqual(seen, ['a']);
	assert.ok(r.content[0]!.text.includes('[2/2 skipped] b\nnot run: the call was aborted'));
});

test('an id from another store never resolves and read_output pages and greps through the tool', async () => {
	const other = createOutputStore({tag: 'oth'});
	const foreign = other.put(lines(200, 'foreign'))!;
	const mine = createOutputStore({tag: 'tst'});
	const {runTool, readTool} = setup(async () => ok(lines(200, 'mine')), s => s, undefined, {outputs: mine});
	await runTool.handler({command: 'big'}, {});
	const miss = await readTool.handler({id: foreign.id}, {});
	assert.equal(miss.isError, true);
	assert.ok(miss.content[0]!.text.includes('is no longer kept'));
	assert.equal(miss.content[0]!.text.includes('foreign'), false);
	const grepMiss = await readTool.handler({id: foreign.id, grep: 'foreign'}, {});
	assert.equal(grepMiss.isError, true);
	const tail = await readTool.handler({id: 'tst-1', from: 200, lines: 50}, {});
	assert.equal(tail.content[0]!.text, '[output tst-1: lines 200-200 of 200]\n200: mine 200');
	const beyond = await readTool.handler({id: 'tst-1', from: 201}, {});
	assert.equal(beyond.isError, true);
	assert.equal(beyond.content[0]!.text, 'Output tst-1 has 200 lines.');
	const paged = await readTool.handler({id: 'tst-1', grep: 'mine 1', lines: 2}, {});
	assert.equal(paged.content[0]!.text, '[output tst-1: 2 matching lines from line 1]\n1: mine 1\n10: mine 10\n[more: from=11]');
	const next = await readTool.handler({id: 'tst-1', grep: 'mine 1', lines: 2, from: 11}, {});
	assert.ok(next.content[0]!.text.startsWith('[output tst-1: 2 matching lines from line 11]\n11: mine 11\n12: mine 12'));
});

test('a secret split by the redactor is not retrievable from the store through a range or a grep', async () => {
	const outputs = createOutputStore({tag: 'tst'});
	const body = `${lines(100)}\ntoken TOPSECRET-123\n${lines(10)}`;
	const {runTool, readTool} = setup(async () => ok(body), s => s.replace(/TOPSECRET-\d+/g, '[redacted]'), undefined, {outputs});
	const shown = await runTool.handler({command: 'x'}, {});
	assert.equal(shown.content[0]!.text.includes('TOPSECRET'), false);
	const range = await readTool.handler({id: 'tst-1', from: 100, lines: 5}, {});
	assert.equal(range.content[0]!.text.includes('TOPSECRET'), false);
	assert.ok(range.content[0]!.text.includes('token [redacted]'));
	const grep = await readTool.handler({id: 'tst-1', grep: 'TOPSECRET'}, {});
	assert.ok(grep.content[0]!.text.includes('0 matching lines'));
});

test('an output over the old 24 KB cap still reaches the preview, with the truncation wording only when the console capped it', async () => {
	const outputs = createOutputStore({tag: 'tst'});
	const big = Array.from({length: 600}, (_, i) => `row ${i} ${'y'.repeat(60)}`).join('\n');
	assert.ok(big.length > 24 * 1024);
	const {runTool, readTool} = setup(async () => ok(big), s => s, undefined, {outputs});
	const plain = (await runTool.handler({command: 'x'}, {})).content[0]!.text;
	assert.ok(plain.includes('… [output tst-1: 600 lines'));
	assert.equal(plain.includes('the console kept only'), false);
	assert.ok(plain.length < 4000);
	assert.ok((await readTool.handler({id: 'tst-1', from: 300, lines: 1}, {})).content[0]!.text.includes('300: row 299'));
	const capped = setup(async () => ({status: 'ok', output: big, truncated: true, ms: 1}), s => s, undefined, {outputs});
	assert.ok((await capped.runTool.handler({command: 'x'}, {})).content[0]!.text.includes('the console kept only the start and the end'));
});
