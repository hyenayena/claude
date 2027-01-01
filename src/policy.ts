import {realpath} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import type {CanUseTool} from '@anthropic-ai/claude-agent-sdk';
import type {ModuleDirs} from '../../../src/api.js';
import {HUB_SHARED} from './deps/md.js';
import type {AccountSecretPaths} from './deps/account.js';
import type {ProjectAccess, ProjectAccessReader} from './deps/connector.js';
import {withoutTools, type ModelTool, type ToolScope} from './deps/chat.js';
import {ALIAS, type Alias} from './instructions.js';
import {rulesIndex, rulesInstalled, reachOf, rulesVerdict, type RulesIndexReader, type RulesScope, type RulesVerdict} from './deps/rules.js';

export const ALLOWED_TOOLS = ['Read', 'Glob', 'Grep'];

export const DISALLOWED_TOOLS = [
	'Bash',
	'BashOutput',
	'KillShell',
	'Edit',
	'Write',
	'NotebookEdit',
	'WebFetch',
	'WebSearch',
	'Agent',
	'Task',
	'Skill',
	'SlashCommand',
	'TodoWrite',
	'TaskCreate',
	'TaskUpdate',
	'TaskGet',
	'TaskList',
	'ExitPlanMode',
	'mcp__*',
];

export const CHAT_TOOLS = [
	'Read',
	'Glob',
	'Grep',
	'Bash',
	'Edit',
	'Write',
	'AskUserQuestion',
	'Agent',
	'SendMessage',
	'Skill',
	'ToolSearch',
	'TodoWrite',
	'WebFetch',
	'WebSearch',
	'ExitPlanMode',
	'TaskStop',
	'TaskCreate',
	'TaskUpdate',
	'TaskGet',
	'TaskList',
	'TaskOutput',
	'BashOutput',
	'KillShell',
];

const KINDS: Record<ModelTool, readonly string[]> = {
	read: ['Read', 'Glob', 'Grep'],
	write: ['Edit', 'Write'],
	bash: ['Bash', 'BashOutput', 'KillShell'],
	web: ['WebFetch', 'WebSearch'],
};
// Agents of the CLI's own: a chat that works for another gives work through yena, as every model does, so that it is
// counted and shown like the rest.
const AGENTS: readonly string[] = ['Agent', 'SendMessage', 'TaskStop', 'TaskOutput'];

/** What a chat that works for another was given; nothing: a chat of the user, with everything. */
export type Given = {
	tools?: ToolScope;
	/** The only agents of the CLI it may call; an empty list: none. */
	agents?: readonly string[];
	/** Its questions go to who gave it the work, so it has no tool that asks the user. */
	asksUp?: boolean;
};

/** The built-in tools of a chat that was given only some kinds of them; no scope leaves them all. */
export function scopedTools(tools: readonly string[], {tools: scope, agents, asksUp}: Given): string[] {
	const closed = new Set([
		...(scope === undefined && agents === undefined ? [] : AGENTS.filter(t => !agents?.length || (t !== 'Agent' && t !== 'TaskOutput'))),
		...withoutTools(scope).flatMap(k => KINDS[k]),
		...(asksUp ? ['AskUserQuestion'] : []),
	]);
	return tools.filter(t => !closed.has(t));
}

/** Agents the CLI has by itself. */
export const CLI_AGENTS = ['general-purpose', 'Explore', 'Plan', 'statusline-setup', 'claude-code-guide'];

export const CHAT_DISALLOWED_TOOLS = [
	'NotebookEdit',
	'SlashCommand',
	'EnterPlanMode',
	'Monitor',
];

export const MAX_TURNS = 20;

export const GUARD_DENY = [
	'Edit(./CLAUDE.md)',
	'Edit(./CLAUDE.local.md)',
	'Edit(./.claude/**)',
];

export const PLANS_DIR = 'plans';

export type Scope = {
	roots: string[];
	// The hub's instructions under Claude's name for them.
	alias?: Alias;
	readRoots?: string[];
	denied: string[];
	image?: string;
	hostStateDenied?: string[];
	hostStateReadable?: string[];
	free?: string[];
	transcriptDirs?: string[];
	locked?: string[];
	lockedExcept?: string[];
	projects?: () => Promise<ProjectAccess | undefined>;
	projectDataDir?: string;
	rulesFile?: (name: string) => string | undefined;
	modules?: () => Promise<ModuleDirs[]>;
	index?: RulesIndexReader;
	// What was given to this chat of the projects and the knowledge (rules module).
	reach?: RulesScope['reach'];
	shellDenied?: string[];
	agentSocket?: string;
	sessionTmp?: string;
	scratch?: string;
	sessionRead?: () => string[];
};

export type PolicyPaths = {
	projectDir: string;
	mdDir: string;
	hubDir?: string;
	dataDir?: string;
	configDir: string;
	stateFile: string;
	credentialsFile: string;
	projects?: ProjectAccessReader;
	// The only projects and knowledge a chat that works for another sees; undefined: all.
	given?: readonly string[];
	accountSecrets?: AccountSecretPaths;
	sharedDenied?: string[];
	agentSocket?: string;
	imageReadOnly?: boolean;
	hostState?: string;
	sessionTmp?: string;
	scratch?: string;
	sessionTasks?: () => string[];
};

export const SESSION_TMP_DENIED = ['bash-edit-diff'];
export const SESSION_TMP_READ = ['bundled-skills'];

export const hostLogsDir = (hostState: string): string => path.join(path.resolve(hostState), 'logs');

export const CONFIG_TRANSCRIPTS = 'projects';
export const CONFIG_HISTORY = 'history.jsonl';

export const CONFIG_SECRET = ['.credentials.json', '.claude.json', 'backups'];

const SECRET_BASENAMES = [
	/^\.env(rc)?$/,
	/^\.env[.\-_]/,
	/\.(pem|key|p12|pfx)$/i,
	/^id_(rsa|dsa|ecdsa|ed25519)/,
	/^\.(netrc|npmrc|pgpass)$/,
];
export const ENV_TEMPLATE = /^\.env(\.[\w-]+)*\.(example|sample|template|dist)$/i;
const NOT_SECRET = [ENV_TEMPLATE, /\.d\.ts$/, /^id_\w+\.pub$/];

export const isSecretName = (name: string): boolean =>
	SECRET_BASENAMES.some(re => re.test(name)) && !NOT_SECRET.some(re => re.test(name));

export const accountPaths = (paths: PolicyPaths): [string, string] => {
	const dir = path.dirname(paths.credentialsFile);
	return [path.join(dir, 'accounts.json'), path.join(dir, 'accounts')];
};

export const authStatePath = (paths: PolicyPaths): string => path.join(path.dirname(paths.credentialsFile), 'auth.json');

export function accountShellDenied(secrets: AccountSecretPaths | undefined): string[] {
	if (!secrets) return [];
	const tails = secrets.secretDirs.map(d => path.join(path.basename(path.dirname(d)), path.basename(d)));
	return [path.resolve(secrets.dataDir), ...tails];
}

const accountSecretRules = (paths: PolicyPaths, tool: 'Read' | 'Edit'): string[] =>
	(paths.accountSecrets?.secretDirs ?? []).flatMap(d => [`${tool}(${absRule(d)})`, `${tool}(${absRule(d)}/**)`]);

const absRule = (p: string) => `/${p}`;

export function buildScope(paths: PolicyPaths, home = homedir()): Scope {
	const hub = paths.hubDir ?? paths.mdDir;
	const index = paths.dataDir && rulesInstalled() ? rulesIndex(paths.dataDir, {root: paths.projectDir}) : undefined;
	const readRoots = [
		...(paths.sessionTmp ? SESSION_TMP_READ.map(x => path.join(paths.sessionTmp!, x)) : []),
		...(paths.hostState ? [hostLogsDir(paths.hostState)] : []),
		// What chats pass to one another (the files module).
		...(paths.dataDir ? [path.join(path.dirname(path.resolve(paths.dataDir)), 'files', 'shared')] : []),
	];
	return {
		roots: [paths.projectDir, hub, paths.configDir],
		free: [hub],
		alias: {hub, dirs: [hub, paths.mdDir]},
		transcriptDirs: [path.join(paths.configDir, CONFIG_TRANSCRIPTS)],
		locked: paths.dataDir ? [paths.dataDir] : [],
		lockedExcept: [path.join(paths.configDir, PLANS_DIR)],
		denied: [
			paths.credentialsFile,
			...accountPaths(paths),
			authStatePath(paths),
			paths.stateFile,
			path.join(paths.projectDir, '.yena'),
			'/proc',
			path.join(home, '.ssh'),
			...CONFIG_SECRET.map(x => path.join(paths.configDir, x)),
			path.join(paths.configDir, CONFIG_HISTORY),
			...(paths.accountSecrets?.secretDirs ?? []),
			...(paths.sharedDenied ?? []),
			...(paths.sessionTmp ? SESSION_TMP_DENIED.map(x => path.join(paths.sessionTmp!, x)) : []),
		],
		...(readRoots.length > 0 && {readRoots}),
		...(paths.sessionTmp && {sessionTmp: paths.sessionTmp}),
		...(paths.scratch && {scratch: paths.scratch}),
		...(paths.sessionTasks && {sessionRead: paths.sessionTasks}),
		...(paths.accountSecrets && {shellDenied: accountShellDenied(paths.accountSecrets)}),
		...(paths.agentSocket && {agentSocket: paths.agentSocket}),
		...(paths.imageReadOnly && {image: paths.projectDir}),
		...(paths.hostState && {hostStateDenied: [path.resolve(paths.hostState)], hostStateReadable: [hostLogsDir(paths.hostState)]}),
		...(paths.projects && {projects: () => paths.projects!.read()}),
		...(paths.given && {reach: async () => reachOf([...paths.given!, paths.projectDir, ...HUB_SHARED.map(n => path.join(hub, n))], [...((await paths.projects?.read())?.roots ?? []), hub])}),
		...(paths.projects?.dataDir && {projectDataDir: paths.projects.dataDir}),
		...(paths.projects?.rulesFile && {rulesFile: (name: string) => paths.projects?.rulesFile?.(name)}),
		...(index && {index, modules: async () => (await index.layout())?.modules ?? []}),
	};
}

const RULE_UNSAFE = /[*?[\]{}()\\\0\n]/;
export const RULES_READ_DENY_MAX = 1000;

// Concrete paths only: Claude Code skips glob patterns on Linux and a name with a glob character would widen the rule.
export function rulesReadDeny(denyRead: string[]): string[] {
	const out: string[] = [];
	for (const p of denyRead) {
		if (!path.isAbsolute(p) || RULE_UNSAFE.test(p)) continue;
		out.push(`Read(${absRule(p)})`, `Read(${absRule(p)}/**)`);
		if (out.length >= RULES_READ_DENY_MAX) break;
	}
	return out.slice(0, RULES_READ_DENY_MAX);
}

export function buildAskSettings(paths: PolicyPaths, denyRead: string[] = []): {
	permissions: {deny: string[]};
	claudeMdExcludes: string[];
	disableAllHooks: true;
} {
	return {
		// yena loads the hub's instructions itself; a second file under the old name must not come in beside them.
		claudeMdExcludes: [path.join(paths.hubDir ?? paths.mdDir, ALIAS)],
		permissions: {
			deny: [
				...GUARD_DENY,
				`Read(${absRule(paths.credentialsFile)})`,
				`Read(${absRule(accountPaths(paths)[0])})`,
				`Read(${absRule(accountPaths(paths)[1])}/**)`,
				`Read(${absRule(authStatePath(paths))})`,
				`Read(${absRule(paths.stateFile)})`,
				`Read(${absRule(paths.configDir)}/.credentials.json)`,
				`Read(${absRule(paths.configDir)}/.claude.json)`,
				`Read(${absRule(paths.configDir)}/backups/**)`,
				`Read(${absRule(paths.configDir)}/${CONFIG_HISTORY})`,
				`Read(${absRule(paths.configDir)}/${CONFIG_TRANSCRIPTS}/**/*.jsonl)`,
				'Read(//proc/**)',
				'Read(~/.ssh/**)',
				'Read(**/.env*)',
				'Read(**/*.pem)',
				'Read(**/id_rsa*)',
				'Read(./.yena/**)',
				...accountSecretRules(paths, 'Read'),
				...rulesReadDeny([...(paths.sharedDenied ?? []), ...denyRead]),
			],
		},
		disableAllHooks: true,
	};
}

export const CONFIG_EDIT_DENY = [
	'*.json',
	'*.jsonl',
	'*.md',
	'plugins/**',
	'hooks/**',
	'projects/**',
	'file-history/**',
	'sessions/**',
	'session-env/**',
	'shell-snapshots/**',
	'backups/**',
	'cache/**',
	'todos/**',
	'statsig/**',
	'ide/**',
];

export const freeEditAllow = (paths: PolicyPaths): string[] => [`Edit(${absRule(paths.hubDir ?? paths.mdDir)}/**)`];

const CHAT_NARROWED: Record<string, string> = {'Read(**/.env*)': 'Read(**/.env)', 'Read(**/id_rsa*)': 'Read(**/id_rsa)'};

export function buildChatSettings(paths: PolicyPaths, denyRead: string[] = []): {
	permissions: {allow: string[]; ask: string[]; deny: string[]};
	claudeMdExcludes: string[];
	disableAllHooks: true;
} {
	const editDeny = [
		`Edit(${absRule(paths.credentialsFile)})`,
		`Edit(${absRule(accountPaths(paths)[0])})`,
		`Edit(${absRule(accountPaths(paths)[1])}/**)`,
		`Edit(${absRule(authStatePath(paths))})`,
		`Edit(${absRule(paths.stateFile)})`,
		...CONFIG_EDIT_DENY.map(p => `Edit(${absRule(paths.configDir)}/${p})`),
		`Edit(${absRule(paths.configDir)}/.credentials.json)`,
		`Edit(${absRule(paths.configDir)}/.claude.json)`,
		'Edit(//proc/**)',
		'Edit(~/.ssh/**)',
		'Edit(**/.env)',
		'Edit(**/*.pem)',
		'Edit(**/id_rsa)',
		'Edit(./.yena/**)',
		...accountSecretRules(paths, 'Edit'),
		...(paths.projects?.dataDir ? [`Edit(${absRule(paths.projects.dataDir)}/**)`] : []),
	];
	const ask = buildAskSettings(paths, denyRead);
	return {
		claudeMdExcludes: ask.claudeMdExcludes,
		permissions: {
			allow: freeEditAllow(paths),
			ask: [],
			deny: [...ask.permissions.deny.map(r => CHAT_NARROWED[r] ?? r), ...editDeny],
		},
		disableAllHooks: true,
	};
}

export async function resolveReal(p: string): Promise<string> {
	const tail: string[] = [];
	let cur = path.resolve(p);
	for (;;) {
		try {
			return path.join(await realpath(cur), ...tail.reverse());
		} catch (error) {
			const parent = path.dirname(cur);
			if (parent === cur || (error as NodeJS.ErrnoException).code === 'EACCES') {
				throw error;
			}
			tail.push(path.basename(cur));
			cur = parent;
		}
	}
}

const within = (child: string, dir: string) =>
	child === dir || child.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

async function realList(list: string[]): Promise<string[]> {
	const out: string[] = [];
	for (const item of list) {
		try {
			out.push(await resolveReal(item));
		} catch {
			out.push(path.resolve(item));
		}
	}
	return out;
}

// Folders the chat's own Bash can create or replace count only while no symlink sits in their path.
async function selfRooted(list: string[]): Promise<string[]> {
	const out: string[] = [];
	for (const item of list) {
		const abs = path.resolve(item);
		// quiet: a folder that cannot be resolved is not allowed
		if ((await resolveReal(abs).catch(() => undefined)) === abs) out.push(abs);
	}
	return out;
}

export async function ownScratch(scope: Scope): Promise<string | undefined> {
	return scope.scratch === undefined ? undefined : (await selfRooted([scope.scratch]))[0];
}

export async function inSharedTmp(p: string, scope: Scope): Promise<boolean> {
	if (scope.scratch === undefined || typeof p !== 'string' || p === '' || p.includes('\0')) return false;
	const base = scope.roots[0] ?? '/';
	const lexical = path.resolve(base, p);
	const real = await resolveReal(lexical).catch(() => lexical);
	const own = await ownScratch(scope);
	if (own !== undefined && (within(lexical, own) || within(real, own))) return false;
	const shared = [...(scope.sessionTmp ? [path.resolve(scope.sessionTmp)] : []), '/tmp'];
	return shared.some(d => within(lexical, d) || within(real, d));
}

export async function rulesFor(p: string, scope: Scope, isDir?: boolean): Promise<RulesVerdict | undefined> {
	const base = scope.roots[0];
	if (base === undefined || typeof p !== 'string' || p === '' || p.includes('\0')) return undefined;
	// quiet: a path that cannot be resolved is refused by the path check
	const real = await resolveReal(path.resolve(base, p)).catch(() => undefined);
	return real === undefined ? undefined : rulesVerdict(real, scope, isDir);
}

export async function isPathAllowed(p: string, scope: Scope): Promise<boolean> {
	if (typeof p !== 'string' || p === '' || p.includes('\0') || scope.roots.length === 0) {
		return false;
	}
	let real: string;
	try {
		real = await resolveReal(path.resolve(scope.roots[0] as string, p));
	} catch {
		return false;
	}
	const extra = (await scope.projects?.())?.roots ?? [];
	const roots = [
		...(await realList([...scope.roots, ...extra])),
		...(await selfRooted([...(scope.readRoots ?? []), ...(scope.scratch ? [scope.scratch] : []), ...(scope.sessionRead?.() ?? [])])),
	];
	const denied = await realList(scope.denied);
	for (const r of await realList(extra)) {
		if (!within(real, r)) continue;
		const segs = path.relative(r, real).split(path.sep);
		if (segs[0] === '.yena' || segs[1] === '.yena') return false;
	}
	const rootLen = Math.max(-1, ...roots.filter(r => within(real, r)).map(r => r.length));
	if (rootLen < 0) {
		return false;
	}
	const deniedLen = Math.max(-1, ...denied.filter(d => within(real, d)).map(d => d.length));
	if (deniedLen >= rootLen) {
		return false;
	}
	if ((await rulesVerdict(real, scope)).read === 'deny') return false;
	if (real.endsWith('.jsonl') && (await realList(scope.transcriptDirs ?? [])).some(d => within(real, d))) {
		return false;
	}
	return !path
		.relative('/', real)
		.split(path.sep)
		.some(isSecretName);
}

const isPlainRelative = (pattern: string) =>
	!path.isAbsolute(pattern) && !pattern.split(/[\\/]/).includes('..') && !pattern.startsWith('~');

const GLOB_CHARS = /[*?[\]{}!]/;

export function globBase(pattern: string, from: string): string | undefined {
	if (pattern.startsWith('~')) return undefined;
	const segs = pattern.split(/[\\/]/);
	const at = segs.findIndex(seg => GLOB_CHARS.test(seg));
	const fixed = at < 0 ? segs : segs.slice(0, at);
	if (at >= 0 && segs.slice(at).includes('..')) return undefined;
	const prefix = fixed.join('/');
	return path.resolve(from, prefix === '' && path.isAbsolute(pattern) ? '/' : prefix);
}

// "chat ask" has no prompt, so a path a rules file asks about is refused there.
export function createCanUseTool(scope: Scope, opts: {refuseAsk?: boolean} = {}): CanUseTool {
	const notAvailable = (name: string) => ({
		behavior: 'deny' as const,
		message: `Tool "${name}" is not available in "chat ask" (read-only mode).`,
	});
	const pathDenied = {
		behavior: 'deny' as const,
		message: 'Access to that path is not allowed.',
	};
	const optionalString = (v: unknown) => v === undefined || typeof v === 'string';

	return async (toolName, input) => {
		const cwd = scope.roots[0] as string;
		let paths: string[];
		switch (toolName) {
			case 'Read':
				if (typeof input.file_path !== 'string') return pathDenied;
				paths = [input.file_path];
				break;
			case 'Grep':
				if (!optionalString(input.path) || !optionalString(input.glob)) return pathDenied;
				paths = [(input.path as string | undefined) ?? cwd];
				if (typeof input.glob === 'string' && !isPlainRelative(input.glob)) {
					const base = globBase(input.glob, path.resolve(cwd, paths[0]!));
					if (base === undefined) return pathDenied;
					paths.push(base);
				}
				break;
			case 'Glob':
				if (!optionalString(input.path) || typeof input.pattern !== 'string') return pathDenied;
				paths = [(input.path as string | undefined) ?? cwd];
				if (!isPlainRelative(input.pattern)) {
					const base = globBase(input.pattern, path.resolve(cwd, paths[0]!));
					if (base === undefined) return pathDenied;
					paths.push(base);
				}
				break;
			default:
				return notAvailable(toolName);
		}
		for (const p of paths) {
			if (!(await isPathAllowed(p, scope))) return pathDenied;
			if (opts.refuseAsk && (await rulesFor(p, scope))?.read === 'ask') return pathDenied;
		}
		return {behavior: 'allow', updatedInput: input};
	};
}

export function isGuardedPath(realPath: string, projectDir: string): boolean {
	const rel = path.relative(path.resolve(projectDir), path.resolve(realPath));
	if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
	const [first] = rel.split(path.sep);
	return rel === 'CLAUDE.md' || rel === 'CLAUDE.local.md' || first === '.claude';
}

/** An isolated project's own instructions: a change is shown and asked about each time. */
const INSTRUCTIONS = new Set(['CLAUDE.md', 'CLAUDE.local.md']);

export type EditTargetClass =
	| 'deny-outside'
	| 'deny-guard'
	| 'deny-secret'
	| 'prompt-only'
	| 'auto-eligible'
	| 'free'
	| 'deny-locked'
	| 'deny-readonly'
	| 'deny-image'
	| 'deny-rules'
	| 'ask-rules'
	| 'ask-guard';

async function projectTarget(real: string, access: ProjectAccess): Promise<'readonly' | {dir: string; docs: boolean} | undefined> {
	const managed = await realList(access.managed);
	if (!managed.some(d => within(real, d))) return undefined;
	const [docsRoot] = (await realList([access.docs])) as [string];
	const writable = await realList(access.writable);
	const dir = writable.filter(d => within(real, d)).sort((a, b) => b.length - a.length)[0];
	if (dir === undefined || dir === real) return 'readonly';
	return {dir, docs: within(dir, docsRoot)};
}

export async function classifyEditTarget(filePath: string, scope: Scope): Promise<EditTargetClass> {
	const projectDir = scope.roots[0];
	if (projectDir === undefined || typeof filePath !== 'string' || filePath === '' || filePath.includes('\0')) {
		return 'deny-outside';
	}
	let real: string;
	try {
		real = await resolveReal(path.resolve(projectDir, filePath));
	} catch {
		return 'deny-outside';
	}
	const lexical = path.resolve(projectDir, filePath);
	const locked = [...(scope.locked ?? []).map(d => path.resolve(d)), ...(await realList(scope.locked ?? []))];
	const except = await realList(scope.lockedExcept ?? []);
	if (locked.some(d => within(lexical, d) || within(real, d)) && !except.some(d => within(real, d))) return 'deny-locked';
	if (scope.image !== undefined) {
		const image = await resolveReal(scope.image).catch(() => path.resolve(scope.image as string));
		if (within(real, image) || within(lexical, path.resolve(scope.image))) return 'deny-image';
	}
	const access = await scope.projects?.();
	if (access) {
		const verdict = await projectTarget(real, access);
		if (verdict === 'readonly') return 'deny-readonly';
		if (verdict !== undefined) {
			const rules = await rulesVerdict(real, scope);
			if (rules.write === 'deny') return 'deny-rules';
			const guarded = !verdict.docs && isGuardedPath(real, verdict.dir);
			if (guarded && !INSTRUCTIONS.has(path.relative(verdict.dir, real))) return 'deny-guard';
			if (!(await isPathAllowed(real, scope))) return 'deny-secret';
			if (guarded) return 'ask-guard';
			if (rules.write === 'ask') return 'ask-rules';
			return verdict.docs ? 'free' : 'auto-eligible';
		}
	}
	// Who was given knowledge reads it; the hub is changed from the user's own chat.
	if (scope.reach && (await realList(scope.free ?? [])).some(r => within(real, r))) return 'deny-outside';
	const scratch = await ownScratch(scope);
	if (scratch !== undefined && within(real, scratch) && real !== scratch) {
		return (await isPathAllowed(real, scope)) ? 'free' : 'deny-secret';
	}
	const roots = await realList(scope.roots);
	const [realProject, ...promptRoots] = roots as [string, ...string[]];
	if (!within(real, realProject) && !promptRoots.some(r => within(real, r))) return 'deny-outside';
	const rules = await rulesVerdict(real, scope);
	if (rules.write === 'deny') return 'deny-rules';
	if (isGuardedPath(real, realProject)) return 'deny-guard';
	if (!(await isPathAllowed(real, scope))) return 'deny-secret';
	if (rules.write === 'ask') return 'ask-rules';
	if ((await realList(scope.free ?? [])).some(r => within(real, r))) return 'free';
	if (!within(real, realProject) || promptRoots.some(r => within(real, r))) return 'prompt-only';
	return 'auto-eligible';
}
