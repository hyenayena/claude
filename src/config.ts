import {accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, symlinkSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {CanUseTool, McpServerConfig, Options} from '@anthropic-ai/claude-agent-sdk';
import {
	ALLOWED_TOOLS,
	buildAskSettings,
	buildChatSettings,
	buildScope,
	CHAT_DISALLOWED_TOOLS,
	CHAT_TOOLS,
	createCanUseTool,
	DISALLOWED_TOOLS,
	GUARD_DENY,
	MAX_TURNS,
	scopedTools,
	type Given,
} from './policy.js';
import {CONSOLE_SERVER_NAME, type ChatProfile} from './deps/chat.js';
import {currentTimeZone} from './deps/core.js';
import {ROUTER_SYSTEM} from './chat/router.js';
import type {Logger} from '../../../src/api.js';
import {noopLog} from './deps/host.js';
import type {AutoMode} from './chat/auto-mode.js';
import type {SandboxSettings} from './chat/sandbox.js';
import {cliTmpOf} from './chat/shell-tmp.js';
import {moduleSkillNames, moduleSkillsDir} from './module-skills.js';
import {ensureHub, HUB_DIRS, hubDirFor} from './deps/md.js';
import {adoptHubInstructions, instructionsSection} from './instructions.js';
import {loadAccountSecretPaths, type AccountSecretPaths} from './deps/account.js';
import {loadProjectAccess, PLAN_RULE, type ProjectAccessReader} from './deps/connector.js';
import {rulesInstalled, sharedDenied} from './deps/rules.js';
import {applyTuning, type ChatTuning} from './chat-prefs.js';
import type {Credential} from './types.js';

export {GUARD_DENY};

export type ClaudePaths = {
	moduleDir: string;
	projectDir: string;
	dataDir: string;
	hubDir: string;
	mdDir: string;
	configDir: string;
	runtimeBin: string;
	stateFile: string;
	credentialsFile: string;
	loginFile: string;
	projects?: ProjectAccessReader;
	accountSecrets?: AccountSecretPaths;
	// What every chat keeps closed (other modules' secrets, other chats' run folders), from the rules module.
	sharedDenied?: string[];
	imageReadOnly?: boolean;
	hostState?: string;
};

export function isReadOnlyDir(dir: string): boolean {
	try {
		accessSync(dir, constants.W_OK);
		return false;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EROFS';
	}
}

export type RuntimeInfo = {
	cli?: string;
	sdk: string;
	binary: 'runtime' | 'bundled';
};

export function resolvePaths(dataDir: string, moduleDir?: string): ClaudePaths {
	const mod = moduleDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
	return {
		moduleDir: mod,
		projectDir: path.resolve(mod, '..', '..'),
		dataDir,
		hubDir: hubDirFor(dataDir),
		mdDir: path.join(dataDir, 'md'),
		configDir: path.join(dataDir, 'config'),
		runtimeBin: path.join(mod, '.runtime', 'node_modules', '.bin', 'claude'),
		stateFile: path.join(dataDir, 'state.json'),
		credentialsFile: path.join(dataDir, 'credentials.json'),
		loginFile: path.join(dataDir, 'config', '.credentials.json'),
	};
}

export const MD_LINKED_DIRS = ['agents', 'skills', 'commands', 'output-styles'] as const;

export async function withProjects(
	paths: ClaudePaths,
	env: NodeJS.ProcessEnv = process.env,
	readOnly: (dir: string) => boolean = isReadOnlyDir,
): Promise<ClaudePaths> {
	const projects = await loadProjectAccess(paths.dataDir, paths.hubDir);
	const accountSecrets = await loadAccountSecretPaths(paths.dataDir);
	const shared = rulesInstalled() ? await sharedDenied({provider: 'claude', dataDir: paths.dataDir, projectDir: paths.projectDir}) : undefined;
	const hostState = env.YENA_HOST_STATE;
	return {
		...paths,
		...(projects && {projects}),
		...(accountSecrets && {accountSecrets}),
		...(shared && {sharedDenied: shared}),
		...(readOnly(paths.projectDir) && {imageReadOnly: true}),
		...(hostState && path.isAbsolute(hostState) && {hostState}),
	};
}

const lexists = (p: string): boolean => {
	try {
		lstatSync(p);
		return true;
	} catch {
		return false;
	}
};

const isEmptyDir = (p: string): boolean => {
	try {
		return readdirSync(p).length === 0;
	} catch {
		return false;
	}
};

function hubIsBlank(hub: string): boolean {
	if (!lexists(hub)) return true;
	try {
		return readdirSync(hub).every(
			n => (HUB_DIRS as readonly string[]).includes(n) && isEmptyDir(path.join(hub, n)),
		);
	} catch {
		return false;
	}
}

function removeBlankHub(hub: string): void {
	if (!lexists(hub)) return;
	for (const n of readdirSync(hub)) rmdirSync(path.join(hub, n));
	rmdirSync(hub);
}

export function ensureMdLinks(paths: Pick<ClaudePaths, 'hubDir' | 'mdDir' | 'configDir'>, log: Logger = noopLog): void {
	try {
		const md = lstatSync(paths.mdDir, {throwIfNoEntry: false});
		if (md?.isDirectory() && hubIsBlank(paths.hubDir)) {
			removeBlankHub(paths.hubDir);
			renameSync(paths.mdDir, paths.hubDir);
		}
		ensureHub(paths.hubDir);
		adoptHubInstructions(paths.hubDir);
		if (!lexists(paths.mdDir)) {
			mkdirSync(path.dirname(paths.mdDir), {recursive: true});
			symlinkSync(path.relative(path.dirname(paths.mdDir), paths.hubDir), paths.mdDir, 'dir');
		}
	} catch (err) {
		log?.warn('md hub not linked', {err});
	}
	for (const name of MD_LINKED_DIRS) {
		try {
			const hubSub = path.join(paths.mdDir, name);
			const link = path.join(paths.configDir, name);
			const own = lstatSync(link, {throwIfNoEntry: false});
			if (own?.isDirectory() && (!lexists(hubSub) || isEmptyDir(hubSub))) {
				if (lexists(hubSub)) rmdirSync(hubSub);
				renameSync(link, hubSub);
			}
			mkdirSync(hubSub, {recursive: true});
			if (lexists(link)) continue;
			mkdirSync(paths.configDir, {recursive: true});
			symlinkSync(path.relative(paths.configDir, hubSub), link, 'dir');
		} catch (err) {
			log?.warn('md folder not linked', {err});
		}
	}
}

export function restrictDataDirs(paths: Pick<ClaudePaths, 'dataDir' | 'configDir'>, log: Logger = noopLog): void {
	for (const dir of [paths.dataDir, paths.configDir]) {
		try {
			const st = lstatSync(dir, {throwIfNoEntry: false});
			if (st?.isDirectory() && (st.mode & 0o077) !== 0) chmodSync(dir, st.mode & 0o700);
		} catch (err) {
			log?.warn('data folder not closed to others', {err});
		}
	}
}

function isExecutable(file: string): boolean {
	try {
		accessSync(file, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function onPath(name: string, envPath: string | undefined): boolean {
	return (envPath ?? '')
		.split(path.delimiter)
		.some(dir => dir !== '' && isExecutable(path.join(dir, name)));
}

// Tool output stays in the context and is reread on every later call: smaller caps than Claude Code's own (30000 chars, 25000 tokens).
// Bash output past the cap is saved to a file under config/projects/<project>/<session>/tool-results, which Read may open.
export const BASH_OUTPUT_CAP = 15_000;
const BASH_OUTPUT_RANGE = [4_000, 128_000] as const;
const READ_TOKEN_CAP = '12000';

// Only the bashOutputMaxChars setting caps what Claude Code puts into the context; BASH_MAX_OUTPUT_LENGTH alone sizes the read-back window.
export function bashOutputCap(env: Record<string, string | undefined> = {}): number {
	const n = Number(env.BASH_MAX_OUTPUT_LENGTH);
	if (!Number.isInteger(n) || n <= 0) return BASH_OUTPUT_CAP;
	return Math.min(Math.max(n, BASH_OUTPUT_RANGE[0]), BASH_OUTPUT_RANGE[1]);
}

export type CacheTtl = '5m' | '1h';

// Claude Code caches a subscription chat for an hour but an API-key chat for 5 minutes, so any pause over 5 minutes
// would write the whole history again. The main chat asks for an hour on every account; CLAUDE_CODE_PROMPT_CACHE_TTL overrides it.
export function mainCacheTtl(env: Record<string, string | undefined> = {}): CacheTtl {
	const v = env.CLAUDE_CODE_PROMPT_CACHE_TTL;
	return v === '5m' ? '5m' : '1h';
}

export function buildEnv(
	base: NodeJS.ProcessEnv,
	paths: ClaudePaths,
	cred: Credential,
	shellTmp?: string,
	scratch?: string,
): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = {...base};
	env.CLAUDE_CONFIG_DIR = paths.configDir;
	env.CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD = '1';
	env.TZ = currentTimeZone();
	env.DISABLE_AUTOUPDATER = '1';
	env.CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS = '1';
	env.BASH_MAX_OUTPUT_LENGTH = String(bashOutputCap(base));
	env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = base.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS ?? READ_TOKEN_CAP;
	if (onPath('rg', base.PATH)) {
		env.USE_BUILTIN_RIPGREP = '0';
	}
	delete env.ANTHROPIC_AUTH_TOKEN;
	env.NODE_USE_ENV_PROXY = '1';
	if (shellTmp !== undefined) {
		env.CLAUDE_CODE_TMPDIR = shellTmp;
		env.npm_config_cache = path.join(cliTmpOf(shellTmp, process.getuid?.() ?? 0), 'npm-cache');
	}
	if (scratch !== undefined) env.YENA_SCRATCH = scratch;
	if (cred.source === 'claude-login') {
		delete env.ANTHROPIC_API_KEY;
		delete env.CLAUDE_CODE_OAUTH_TOKEN;
	} else if (cred.passthrough) {
		delete env.ANTHROPIC_API_KEY;
	} else if (cred.kind === 'api-key') {
		env.ANTHROPIC_API_KEY = cred.value;
		delete env.CLAUDE_CODE_OAUTH_TOKEN;
	}
	return env;
}

export function buildHint(paths: ClaudePaths): string {
	return (
		`This project's Claude files live outside the project, in ${paths.dataDir}: ` +
		`instructions (CLAUDE.md, SOUL.md), agents and skills in the md hub ${paths.hubDir} (use the hub's CLAUDE.md wherever you would use ./CLAUDE.md, e.g. for /init or remembering things; edit hub files at this path) ` +
		`and Claude config (settings, agents, commands, skills) in ${paths.configDir} (instead of ./.claude). ` +
		`The hub's CLAUDE.md is loaded into every session. That is your name for it: yena shares the file with its other models, and on disk it is ${paths.hubDir}/YENA.md, so give Edit, Write and Bash that path, and never create a CLAUDE.md in the hub; never create CLAUDE.md, CLAUDE.local.md or .claude/ inside ${paths.projectDir}.`
	);
}

export function buildOptions(p: {
	paths: ClaudePaths;
	cred: Credential;
	abortController: AbortController;
	resume?: string;
	model?: string;
	env?: Record<string, string | undefined>;
	runtimeBin?: string;
	rulesDenyRead?: string[];
}): Options {
	const {paths} = p;
	const runtimeBin = p.runtimeBin ?? paths.runtimeBin;
	const options: Options = {
		cwd: paths.projectDir,
		env: p.env ?? buildEnv(process.env, paths, p.cred),
		additionalDirectories: additionalDirsOf(paths),
		settingSources: ['user', 'project', 'local'],
		abortController: p.abortController,
		systemPrompt: {type: 'preset', preset: 'claude_code', append: buildHint(paths) + instructionsSection(paths)},
		settings: buildAskSettings(paths, p.rulesDenyRead ?? []),
		tools: [...ALLOWED_TOOLS],
		disallowedTools: [...DISALLOWED_TOOLS],
		permissionMode: 'default',
		canUseTool: createCanUseTool(buildScope(paths), {refuseAsk: true}),
		strictMcpConfig: true,
		mcpServers: {},
		maxTurns: MAX_TURNS,
	};
	if (isExecutable(runtimeBin)) {
		options.pathToClaudeCodeExecutable = runtimeBin;
	}
	if (p.resume !== undefined) {
		options.resume = p.resume;
	}
	if (p.model !== undefined) {
		options.model = p.model;
	}
	return rulesInstalled() ? options : withoutTools(options);
}

export const NO_TOOLS_MESSAGE = 'This chat has no tools: the rules module is not installed';

const NO_TOOLS_HINT =
	'\n\nThis chat has no tools at all (the rules module, which decides what the assistant may touch, is not installed): ' +
	'no files, no shell, no web, no console commands, no agents. Answer from the conversation alone; if the user wants ' +
	'something done, tell them it needs the rules module (mod install rules).';

// Without the rules module nothing decides what a tool may touch, so no tool runs: the chat only talks. Applied last,
// over everything the chat or the ask would otherwise get.
export function withoutTools(options: Options): Options {
	const {hooks: _hooks, agents: _agents, plugins: _plugins, skills: _skills, sandbox: _sandbox, ...rest} = options;
	const prompt = rest.systemPrompt;
	return {
		...rest,
		...(typeof prompt === 'string' && {systemPrompt: prompt + NO_TOOLS_HINT}),
		...(typeof prompt === 'object' && !Array.isArray(prompt) && prompt.type === 'preset' && {systemPrompt: {...prompt, append: (prompt.append ?? '') + NO_TOOLS_HINT}}),
		additionalDirectories: [],
		tools: [],
		disallowedTools: [],
		mcpServers: {},
		strictMcpConfig: true,
		settings: {disableAllHooks: true},
		enableFileCheckpointing: false,
		canUseTool: async () => ({behavior: 'deny', message: NO_TOOLS_MESSAGE}),
	};
}

const SECRET_ENV_NAMES = [
	/^AWS_|TOKEN|SECRET|PASSW|API_?KEY|CREDENTIAL/i,
	/PRIVATE|COOKIE|AUTH/i,
	/.PWD$/i,
	/^DATABASE_URL$|_DSN$|_URI$|_CONNECTION_STRING$/i,
	/(ACCESS|SIGNING)_?KEY/i,
	/_SK$/i,
	/(^|_)DEPLOY_?KEY/i,
	/WEBHOOK|SIGNING|BEARER/i,
	/ENCRYPTION_?KEY|MASTER_?KEY|SESSION_?(KEY|SECRET)/i,
];

const VALUE_SCAN_MAX = 8192;

function hasUrlUserinfo(value: string): boolean {
	const v = value.length > VALUE_SCAN_MAX ? value.slice(0, VALUE_SCAN_MAX) : value;
	let i = v.indexOf('://');
	while (i !== -1) {
		let j = i + 3;
		while (j < v.length && !/[\s/@?#]/.test(v[j] as string)) j++;
		if (j > i + 3 && v[j] === '@') return true;
		i = v.indexOf('://', i + 3);
	}
	return false;
}

const SAFE_ENV_NAME =
	/^(PATH|HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|TERM|COLORTERM|LANG|LANGUAGE|TZ|TMPDIR|TEMP|TMP|NO_COLOR|FORCE_COLOR|HOSTNAME|NODE_ENV|EDITOR|PAGER|SHLVL|BASH_MAX_OUTPUT_LENGTH|CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS|_)$|^LC_/;

export function scrubChatEnv(
	env: Record<string, string | undefined>,
	keep: readonly string[] = [],
): Record<string, string | undefined> {
	const out: Record<string, string | undefined> = {};
	for (const [name, value] of Object.entries(env)) {
		if (keep.includes(name) || SAFE_ENV_NAME.test(name)) {
			out[name] = value;
		} else if (
			name === 'SSH_AUTH_SOCK' ||
			name === 'SSH_AGENT_PID' ||
			SECRET_ENV_NAMES.some(re => re.test(name)) ||
			(typeof value === 'string' && hasUrlUserinfo(value))
		) {
			continue;
		} else {
			out[name] = value;
		}
	}
	return out;
}

export function cliEnv(
	base: NodeJS.ProcessEnv,
	paths: Pick<ClaudePaths, 'configDir'>,
): Record<string, string | undefined> {
	return {...scrubChatEnv(base), CLAUDE_CONFIG_DIR: paths.configDir, DISABLE_AUTOUPDATER: '1'};
}

// The skill listing goes into every call: account and bundled skills yena has no use for cost about 4k tokens each time.
export const KEPT_BUILTIN_SKILLS = ['code-review', 'simplify', 'security-review', 'claude-api'] as const;
const SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function yenaSkills(paths: Pick<ClaudePaths, 'hubDir'> & Partial<Pick<ClaudePaths, 'dataDir'>>): string[] {
	const names = new Set<string>([...KEPT_BUILTIN_SKILLS, ...(paths.dataDir ? moduleSkillNames(paths.dataDir) : [])]);
	const list = (dir: string): string[] => {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	};
	for (const n of list(path.join(paths.hubDir, 'skills'))) {
		if (SKILL_NAME.test(n) && lexists(path.join(paths.hubDir, 'skills', n, 'SKILL.md'))) names.add(n);
	}
	for (const n of list(path.join(paths.hubDir, 'commands'))) {
		const stem = n.endsWith('.md') ? n.slice(0, -3) : '';
		if (SKILL_NAME.test(stem)) names.add(stem);
	}
	return [...names].sort();
}

export function additionalDirsOf(paths: ClaudePaths): string[] {
	return [paths.hubDir, paths.configDir, ...projectRoots(paths)];
}

function projectRoots(paths: Pick<ClaudePaths, 'projects'>): string[] {
	const access = paths.projects?.readSync();
	return (access?.roots ?? []).filter(dir => lexists(dir));
}

function projectHint(paths: ClaudePaths): string {
	const access = paths.projects?.readSync();
	if (!access || access.roots.length === 0) return '';
	const [workplace, stage] = access.roots as [string, string];
	return (
		` Projects to work on are mounted in ${workplace}/<name>, their docs live in ${access.docs}/<name>, stage copies in ${stage}.` +
		' Every project, its docs and its stages are read-only until the console command "project isolate <name>" makes them writable for the work session;' +
		' "project list" shows them, "project stage make|apply" copies a project for parallel work and moves the changes back, "project worktree add <name> <branch>" makes a git worktree of an isolated one for a branch of its own, "project finish" ends the session.'
	);
}

export function buildChatHint(paths: ClaudePaths, scratch?: string): string {
	return (
		buildHint(paths) +
		projectHint(paths) +
		(scratch === undefined
			? ''
			: ` Scratch files, one-off scripts and command outputs you want to read back go to this chat's scratch folder ${scratch} (also $YENA_SCRATCH; Read, Edit and Write work there without asking; it is removed when the chat ends), never into the md hub or a project; the rest of $TMPDIR and /tmp is shared with other chats and closed to Read, Edit and Write.`) +
		" Tool calls that run commands or change files (Bash, Edit, Write) need the user's approval in this interface." +
		' Paths a .yenarules file or the project\'s rules list under deny are closed; under ask, the user approves each read or change; .yenarules and project rules files are only changed by the user.' +
		' Bash runs as root in the project directory.' +
		' If the user denies a call, do not retry it or work around the denial; explain what you needed and ask.' +
		" When a check of yena's (not the user) refuses a call, finish the task yourself another way: another form of the command, a yena console command, another tool; never reach a closed path itself. Do not ask the user to run something you can run; hand over only what needs them (a rules change, a restart, a login)." +
		' In auto mode what would ask the user (a call that needs approval, AskUserQuestion, a console command\'s confirmation) is deferred instead: go on with the work that does not depend on it, and when you cannot go on without the user, or before ending your turn while anything is deferred, call mcp__yena__resolve_deferred once to put the whole batch to them.' +
		' The tools mcp__yena__list_commands, mcp__yena__run_command and mcp__yena__read_output list, run (one line or a batch) and page through yena console commands and their long outputs; commands that change state ask the user first.' +
		` ${PLAN_RULE} TaskCreate and TaskUpdate (or TodoWrite) keep it, and the user sees its steps.` +
		' If a task is stuck or keeps failing on the current model tier, you may ask for a stronger model with the console line "claude tier max"; the user confirms it.'
	);
}

export function buildRouterOptions(p: {
	paths: ClaudePaths;
	cred: Credential;
	abortController: AbortController;
	model: string;
	env: NodeJS.ProcessEnv;
	/** What it is told to do; without it, to rate a message for the router. */
	system?: string;
}): Options {
	const base = buildOptions({
		paths: p.paths,
		cred: p.cred,
		abortController: p.abortController,
		model: p.model,
		env: buildEnv(p.env, p.paths, p.cred),
	});
	return {
		...base,
		systemPrompt: p.system ?? ROUTER_SYSTEM,
		additionalDirectories: [],
		tools: [],
		disallowedTools: [],
		settingSources: [],
		mcpServers: {},
		strictMcpConfig: true,
		settings: {disableAllHooks: true},
		persistSession: false,
		maxTurns: 1,
		effort: 'low',
		thinking: {type: 'disabled'},
		canUseTool: async () => ({behavior: 'deny', message: 'No tools are available here'}),
	};
}

const SOUL_MAX_BYTES = 16 * 1024;

export function soulSection(paths: Pick<ClaudePaths, 'mdDir'>): string {
	let text: string;
	try {
		text = readFileSync(path.join(paths.mdDir, 'SOUL.md'), 'utf8');
	} catch {
		return '';
	}
	if (Buffer.byteLength(text) > SOUL_MAX_BYTES) text = Buffer.from(text).subarray(0, SOUL_MAX_BYTES).toString('utf8');
	text = text.trim();
	return text ? `\n\nPersona and tone (SOUL.md from the md hub, already loaded; do not read it again):\n${text}` : '';
}

// Claude Code reads the instructions of the additional directories whatever the setting sources are, and adds its own
// memory: a module chat without instructions must close all three, or its agents are told how to write code.
function withoutInstructions(options: Options): Options {
	const {CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: _hub, ...env} = options.env ?? {};
	return {settingSources: [], additionalDirectories: [], env: {...env, CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1'}};
}

export function buildChatOptions(p: {
	paths: ClaudePaths;
	cred: Credential;
	abortController: AbortController;
	canUseTool: CanUseTool;
	consoleServer?: McpServerConfig;
	resume?: string;
	model?: string;
	tuning?: ChatTuning;
	env?: Record<string, string | undefined>;
	runtimeBin?: string;
	sandbox?: SandboxSettings;
	scratch?: string;
	profile?: ChatProfile;
	rulesDenyRead?: string[];
	autoMode?: AutoMode;
	phantomHint?: string;
	/** What the chat was given, when it works for another. */
	given?: Given;
	/** Agents it does not see. */
	hiddenAgents?: readonly string[];
}): Options {
	const {canUseTool, tuning, consoleServer, sandbox, scratch, profile, rulesDenyRead, autoMode, phantomHint, given, hiddenAgents = [], ...rest} = p;
	const {maxTurns: _askLimit, ...base} = buildOptions(rest);
	const full = base.env ?? {};
	const keep = p.cred.passthrough ? ['CLAUDE_CODE_OAUTH_TOKEN'] : Object.keys(full).filter(k => full[k] === p.cred.value && p.cred.value !== '');
	const tuned = applyTuning(
		{
			...base,
			env: scrubChatEnv(full, keep),
			systemPrompt: {
				type: 'preset',
				preset: 'claude_code',
				append: profile
					? profile.appendSystemPrompt + (profile.loadInstructions === false ? '' : instructionsSection(p.paths))
					: buildChatHint(p.paths, scratch) + (phantomHint === undefined ? '' : ` ${phantomHint}`) + instructionsSection(p.paths) + soulSection(p.paths),
			},
			settings: {
				...buildChatSettings(p.paths, rulesDenyRead ?? []),
				...(autoMode && {autoMode}),
				bashOutputMaxChars: bashOutputCap(full),
				...(!profile && p.cred.kind === 'api-key' && {promptCacheTtl: '1h' as const}),
			},
			...(sandbox && {sandbox}),
			tools: scopedTools(CHAT_TOOLS, given ?? {}).filter(t => !profile || profile.mainTools.includes(t)),
			disallowedTools: [...CHAT_DISALLOWED_TOOLS, ...hiddenAgents.map(a => `Agent(${a})`)],
			permissionMode: 'default',
			canUseTool,
			...(consoleServer && !profile && {mcpServers: {...base.mcpServers, [CONSOLE_SERVER_NAME]: consoleServer}}),
			enableFileCheckpointing: true,
		},
		tuning,
	);
	if (!profile) {
		const plugin = moduleSkillNames(p.paths.dataDir).length > 0 ? [{type: 'local' as const, path: moduleSkillsDir(p.paths.dataDir)}] : [];
		const withPlugin = plugin.length > 0 ? {...tuned, plugins: [...(tuned.plugins ?? []), ...plugin]} : tuned;
		const chat = tuning?.allSkills ? withPlugin : {...withPlugin, skills: yenaSkills(p.paths)};
		return rulesInstalled() ? chat : withoutTools(chat);
	}
	const forProfile: Options = {
		...tuned,
		mcpServers: {},
		strictMcpConfig: true,
		...(profile.loadInstructions === false && withoutInstructions(tuned)),
	};
	return rulesInstalled() ? forProfile : withoutTools(forProfile);
}

function readJson(file: string): Record<string, unknown> | undefined {
	try {
		return JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
	} catch {
		return undefined;
	}
}

export function runtimeInfo(paths: ClaudePaths): RuntimeInfo {
	const cli = readJson(
		path.join(paths.moduleDir, '.runtime', 'node_modules', '@anthropic-ai', 'claude-code', 'package.json'),
	)?.version;
	const deps = readJson(path.join(paths.moduleDir, 'package.json'))?.dependencies as
		| Record<string, string>
		| undefined;
	return {
		...(typeof cli === 'string' ? {cli} : {}),
		sdk: deps?.['@anthropic-ai/claude-agent-sdk'] ?? 'unknown',
		binary: isExecutable(paths.runtimeBin) ? 'runtime' : 'bundled',
	};
}
