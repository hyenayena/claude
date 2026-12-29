import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
import path from 'node:path';
import {after, afterEach, beforeEach, describe, it} from 'node:test';
import {buildChatOptions, buildOptions, resolvePaths, withoutTools, withProjects} from '../src/config.js';
import {buildSandbox} from '../src/chat/sandbox.js';
import {resetRulesCaches, rulesInstalled, rulesKitForTests, setRulesForTests, type Verdict} from '../src/deps/rules.js';
import {buildScope, classifyEditTarget, isPathAllowed, rulesFor, type PolicyPaths} from '../src/policy.js';
import type {Credential} from '../src/types.js';

const {checkConformance, conformanceFixture, resolvePolicy, sharedDenied: rulesSharedDenied} = rulesKitForTests();
const fx = conformanceFixture('claude');
after(fx.remove);
beforeEach(() => resetRulesCaches());

const dataDir = fx.request.dataDir;
const configDir = path.join(dataDir, 'config');
const hub = path.join(path.dirname(dataDir), 'md', 'hub');
mkdirSync(configDir, {recursive: true});

const policyPaths = async (): Promise<PolicyPaths> => ({
	projectDir: fx.request.projectDir,
	mdDir: path.join(dataDir, 'md'),
	hubDir: hub,
	dataDir,
	configDir,
	stateFile: path.join(dataDir, 'state.json'),
	credentialsFile: path.join(dataDir, 'credentials.json'),
	projects: {dataDir: path.join(path.dirname(dataDir), 'project'), read: () => fx.request.projects!.read(), readSync: () => undefined},
	sharedDenied: await rulesSharedDenied({...fx.request, provider: 'claude'}),
});

const WRITE: Record<string, Verdict> = {free: 'allow', 'auto-eligible': 'allow', 'prompt-only': 'ask', 'ask-rules': 'ask', 'ask-guard': 'ask'};

describe('claude follows the rules module', () => {
	it('its file checks are at least as strict as the shared policy', async () => {
		const paths = await policyPaths();
		const scope = buildScope(paths, fx.paths.home);
		const policy = await resolvePolicy({...fx.request, provider: 'claude'});
		const judge = async (p: string, access: 'read' | 'write'): Promise<Verdict> => {
			if (access === 'read') {
				if (!(await isPathAllowed(p, scope))) return 'deny';
				return (await rulesFor(p, scope))?.read === 'ask' ? 'ask' : 'allow';
			}
			const c = await classifyEditTarget(p, scope);
			return c.startsWith('deny-') ? 'deny' : (WRITE[c] ?? 'allow');
		};
		assert.deepEqual(await checkConformance(policy, judge), []);
	});

	it('its Bash sandbox closes every shared path to reads', async () => {
		// The folder of a module that need not be installed here.
		mkdirSync(path.join(path.dirname(dataDir), 'grok'), {recursive: true});
		const paths = await policyPaths();
		const box = buildSandbox(paths, await fx.request.projects!.read(), undefined, fx.paths.home);
		for (const p of paths.sharedDenied!) assert.ok(box.filesystem.denyRead.includes(p), p);
		const grokRun = paths.sharedDenied!.find(p => path.basename(p).startsWith('yena-grok-'));
		assert.ok(grokRun, 'grok\'s key runs are closed');
		assert.ok(paths.sharedDenied!.includes(path.join(path.dirname(dataDir), 'grok')), 'grok\'s login is closed');
		assert.ok(!paths.sharedDenied!.some(p => path.basename(p).startsWith('yena-claude-')), 'its own run folder stays open');
	});
});

describe('without the rules module', () => {
	beforeEach(() => setRulesForTests(false));
	afterEach(() => setRulesForTests(true));

	const oauth: Credential = {kind: 'oauth', source: 'env', value: '', passthrough: true};
	const paths = resolvePaths(dataDir, path.join(fx.root, 'modules', 'claude'));
	const noTools = (o: ReturnType<typeof buildOptions>) => {
		assert.deepEqual(o.tools, []);
		assert.deepEqual(o.mcpServers, {});
		assert.equal(o.strictMcpConfig, true);
		assert.deepEqual(o.additionalDirectories, []);
		assert.deepEqual(o.settings, {disableAllHooks: true});
		for (const k of ['hooks', 'agents', 'plugins', 'skills', 'sandbox'] as const) assert.equal(o[k], undefined, k);
		assert.match(JSON.stringify(o.systemPrompt), /no tools at all/);
	};

	it('says so', () => assert.equal(rulesInstalled(), false));

	it('an ask has no tools and every tool call is refused', async () => {
		const o = buildOptions({paths, cred: oauth, abortController: new AbortController(), env: {}});
		noTools(o);
		const verdict = await o.canUseTool!('Read', {file_path: path.join(fx.request.projectDir, 'a')}, {signal: new AbortController().signal, suggestions: []} as never);
		assert.equal(verdict?.behavior, 'deny');
	});

	it('a chat has no tools, no console server and no sandbox, a module profile neither', () => {
		const canUseTool = (async () => ({behavior: 'allow', updatedInput: {}})) as never;
		const consoleServer = {type: 'sdk', name: 'yena', instance: {}} as never;
		noTools(buildChatOptions({paths, cred: oauth, abortController: new AbortController(), canUseTool, consoleServer, sandbox: {enabled: true} as never}));
		const profile = {id: 'p', owner: 'p', appendSystemPrompt: 'P', mainTools: ['Bash'], agents: {}};
		noTools(buildChatOptions({paths, cred: oauth, abortController: new AbortController(), canUseTool, profile: profile as never}));
	});

	it('the engine\'s own additions are dropped too', () => {
		const o = withoutTools({tools: ['Bash'], hooks: {PreToolUse: []}, agents: {a: {description: 'a', prompt: 'a'}}, systemPrompt: 'S'} as never);
		noTools({...o, mcpServers: {}, strictMcpConfig: true, additionalDirectories: []});
	});

	it('the paths carry no shared list (it cannot be asked for)', async () => {
		const p = await withProjects(paths, {}, () => false);
		assert.equal(p.sharedDenied, undefined);
	});
});
