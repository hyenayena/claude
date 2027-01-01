import type {CommandBridge, Logger} from '../../../../src/api.js';
import {withPatch, type ChatTuning, type LivePatch} from '../chat-prefs.js';
import path from 'node:path';
import type {AgentDefinition, Options} from '@anthropic-ai/claude-agent-sdk';
import {additionalDirsOf, buildChatOptions, buildEnv, buildRouterOptions, ensureMdLinks, mainCacheTtl, resolvePaths, restrictDataDirs, withoutTools, withProjects, type ClaudePaths} from '../config.js';
import type {LoginProbe} from '../claude-login.js';
import {bindSession, chooseForSession, sessionSubscription, type SessionSub} from '../session-accounts.js';
import {accountOfCredential, accountsCtx, isSignedOut, liveSecrets, makeRedactor, prepareCredential, registerLogRedaction, requireCredential, SIGNED_OUT_NOTICE, vaultOf, type CredentialOpts} from '../credentials.js';
import {type ChooseOpts, pinnedAccount} from '../accounts.js';
import {degradedReason, type ClaudeVault} from '../vault.js';
import {noopLog} from '../deps/host.js';
import {clip, errClass} from '../log.js';
import {buildScope, CHAT_TOOLS, CLI_AGENTS, scopedTools, type Given} from '../policy.js';
import {createAgentGuard} from './agent-policy.js';
import {type Expansion, INDEX_MAX_AGE_MS, rulesInstalled, rulesLists} from '../deps/rules.js';
import {createOutputStore, sanitizeText} from '../deps/core.js';
import {buildAutoMode} from './auto-mode.js';
import type {ChatQueryFn, ClaudeState, Credential} from '../types.js';
import {ChatSession, type RouteResult} from './chat-session.js';
import {NO_RULES_NOTICE} from '../deps/connector.js';
import {createConsoleFlags, createConsoleServer, type ConsoleSdk} from './console-tools.js';
import {createChatCanUseTool} from './permission-bridge.js';
import {createDeferred} from './deferred.js';
import {sdkPermissionMode} from './permission.js';
import {policyHooks} from './policy-hook.js';
import {createChatSegments, createSegmentsServer, SEGMENTS_SERVER, type Load} from './segments.js';
import {joinHooks, phantomHooks} from './phantom-hook.js';
import {loadPhantom} from '../deps/phantom.js';
import {buildPreview} from './preview.js';
import {makeReveal} from '../deps/chat.js';
import {bashHighlights} from './risk.js';
import {makeScrub} from '../deps/chat.js';
import {createScratch} from './scratch.js';
import {cliTmpOf, ensureShellTmp, sessionDirOf, shellTmpRoot} from './shell-tmp.js';
import {createProcessStatus, statusLine} from './process-status.js';
import {buildSandbox, createSandboxSync, sandboxProblem} from './sandbox.js';
import {createLeftoverSweeper} from './sandbox-leftovers.js';
import {adoptTranscripts} from './adopt.js';
import {projectSlug, readSessionTitle, titleFromPrompt, transcriptFile} from './title.js';
import {agentNames, buildAgentDefinitions} from './agent-defs.js';
import {routeAgentInput} from './agent-route.js';
import {createClassifier} from './classifier.js';
import type {ChatMode, RouteInfo} from '../deps/chat.js';
import {applyVerdict, classifierPrompt, decideMain, noteContinuing, Router} from './router.js';
import {tierMapFromState, type TierMap} from './tiers.js';
import {narrowReader, noteUsage, PROFILE_LIMITS, usageRefusal, type ChatProfile, type TableEntry, type Tier, type ToolScope, type Workspace} from '../deps/chat.js';
import {createProfileGuard, profileAgents} from './profile-guard.js';

const NO_SANDBOX_MODE = 'Sandbox mode is not available because the Bash sandbox cannot start';
const TITLE_RETRY_MS = [3_000, 10_000];

export type EngineOpen = {
	fresh: boolean;
	model?: string;
	tuning?: ChatTuning;
	resume?: string;
	fork?: boolean;
	resumeAt?: string;
	apiKeyOnly?: boolean;
	mode?: ChatMode;
	profile?: ChatProfile;
	// A module chat opened again: what was said at its table.
	table?: readonly TableEntry[];
	workspace?: Workspace;
	tools?: ToolScope;
	/** The only agents it may call; none given: all of them. */
	agents?: readonly string[];
	asksUp?: boolean;
};

export type EngineDeps = {
	dataDir: string;
	env: NodeJS.ProcessEnv;
	moduleDir?: string;
	log?: Logger;
	loadChatQuery: () => Promise<ChatQueryFn>;
	loadConsoleSdk?: () => Promise<ConsoleSdk>;
	store: {read: () => Promise<ClaudeState>};
	probeLogin?: LoginProbe;
	isMissingModule: (err: unknown) => boolean;
	onRulesChanged?: () => void;
	shellTmp?: () => string;
	sandboxProblem?: (pathVar: string | undefined) => string | undefined;
	onCredential?: (cred: Credential) => Promise<void>;
	turnLock?: (session: () => ChatSession | undefined) => {acquire(): void; release(): void};
	idleCloseMs?: number;
	idleCompact?: {minTokens: number; afterMs: number} | false;
	vault?: ClaudeVault;
	redactExtra?: (text: string) => string;
};

// Every respawn resumes the session and appends the sandbox, skill and MCP notes to its history again.
export const IDLE_CLOSE_MS = 5 * 60_000;
// Before the main chat's one-hour prompt cache expires (Claude Code's own idle compaction fires at 90% of it).
export const IDLE_COMPACT = {minTokens: 100_000, afterMs: 50 * 60_000};

export type EngineIo = {
	commandBridge?: CommandBridge;
	stateUpdate: (patch: Partial<ClaudeState>) => Promise<unknown>;
	warn: (text: string) => void;
};

export type ChatEngine = {
	session: ChatSession;
	cred: Credential;
	redact: (s: string) => string;
	scrub: (s: string) => string;
	reveal: ReturnType<typeof makeReveal>;
	paths: ClaudePaths;
	state: ClaudeState;
	resume: string | undefined;
	shellRoot: string | undefined;
	applyLive: (patch: LivePatch) => void;
	setTier: (tier: Tier | 'auto') => void;
	close: () => void;
	flush: () => Promise<void>;
};

export const createChatEngine = async (open: EngineOpen, deps: EngineDeps, io: EngineIo): Promise<ChatEngine> => {
	const {fresh, model, tuning, resume: chosen, fork, resumeAt} = open;
	const sel: ChooseOpts = open.apiKeyOnly ? {apiKeyOnly: true} : {};
	const {dataDir, env, store} = deps;
	const log = deps.log ?? noopLog;
	const credOpts: CredentialOpts = {env, dataDir, log, ...(deps.vault && {vault: deps.vault})};
	const state = await store.read();
	const {profile} = open;
	const guard = profile && createProfileGuard(profile, log, open.table);
	const resume = chosen ?? (fresh || profile ? undefined : state.lastSessionId);
	const subs = new Map<string, SessionSub>();
	const subOf = (id: string | undefined): SessionSub | undefined => (id === undefined ? undefined : (subs.get(id) ?? sessionSubscription(dataDir, id)));
	let cred: Credential;
	try {
		cred = await requireCredential({...credOpts, ...(deps.probeLogin && {probeLogin: deps.probeLogin})}, sel, subOf(resume));
	} catch (err) {
		log.warn('no credential');
		throw err;
	}
	let shown = cred.account;
	registerLogRedaction(log, cred);
	const redact = makeRedactor(cred, liveSecrets(credOpts), deps.redactExtra);
	const scrub = makeScrub(redact);
	const reveal = makeReveal(redact);
	await deps.onCredential?.(cred);

	let query: ChatQueryFn;
	let consoleSdk: ConsoleSdk | undefined;
	try {
		query = await deps.loadChatQuery();
		if (!open.profile && io.commandBridge && deps.loadConsoleSdk) {
			consoleSdk = await deps.loadConsoleSdk().catch(err => {
				log.warn('console tools unavailable', {err});
				return undefined;
			});
		}
	} catch (err) {
		const missingModule = deps.isMissingModule(err);
		log.error('chat dependencies failed to load', {
			missingModule,
			err: clip(scrub(err instanceof Error ? err.message : String(err))),
		});
		if (missingModule) {
			const raw = err instanceof Error ? err.message : '';
			if (/ink|react/i.test(raw) && !/claude-agent-sdk/i.test(raw)) {
				throw new Error('The chat interface dependencies (ink, react) are not installed in yenapi. Run ./yenapi build and ./yenapi rebuild on the server.');
			}
			throw new Error('The Claude Agent SDK is not installed. Run modules/claude/bin/install.');
		}
		throw new Error(`Claude request failed: ${scrub(err instanceof Error ? err.message : String(err))}`);
	}

	const wide = await withProjects(resolvePaths(dataDir, deps.moduleDir));
	// A subchat writes only in its workspace: every reader of the projects below sees no more.
	const sees = open.workspace?.read;
	const paths = {...wide, ...(wide.projects && {projects: narrowReader(wide.projects, open.workspace)}), ...(sees && {given: sees})};
	ensureMdLinks(paths, log);
	restrictDataDirs(paths, log);
	const leftovers = createLeftoverSweeper({dirs: () => [paths.projectDir, ...additionalDirsOf(paths)], log});
	await leftovers.sweep();
	let shellRoot: string | undefined;
	try {
		shellRoot = (deps.shellTmp ?? ensureShellTmp)();
	} catch (err) {
		log.warn('shell tmp unavailable', {error: errClass(err)});
	}
	const uid = process.getuid?.() ?? 0;
	const sessionTmp = shellRoot !== undefined ? cliTmpOf(shellRoot, uid) : undefined;
	const scratch = sessionTmp !== undefined ? createScratch({sessionTmp, uid, log}) : undefined;
	const outputs = createOutputStore();
	// Auto mode's deferred decisions, kept across the chat's processes; only with the console server, whose tool
	// resolves them.
	const deferred = consoleSdk && io.commandBridge ? createDeferred() : undefined;
	const sessionIds = new Set<string>(resume ? [resume] : []);
	const scope = buildScope({
		...paths,
		...(env.SSH_AUTH_SOCK && {agentSocket: env.SSH_AUTH_SOCK}),
		...(sessionTmp !== undefined && {
			sessionTmp,
			sessionTasks: () => [...sessionIds].map(id => path.join(sessionTmp, projectSlug(paths.projectDir), id, 'tasks')),
		}),
		...(scratch && {scratch: scratch.dir}),
	});
	log.info('chat starting', {
		fresh,
		kind: cred.kind,
		source: cred.source,
		resuming: resume !== undefined,
		model: model ?? 'default',
	});
	const status = vaultOf(credOpts).current().status;
	if (status === 'no-grant' || status === 'error') io.warn(`Note: ${degradedReason(status)}`);
	if (isSignedOut(credOpts, cred)) {
		log.warn('login signed out');
		io.warn(`Note: ${SIGNED_OUT_NOTICE}`);
	}
	// Without the rules module nothing decides what a tool may touch: the chat only talks (no tools, no sandbox).
	const toolsOn = rulesInstalled();
	if (!toolsOn) {
		log.warn('rules module missing: tools off');
		io.warn(`Note: ${NO_RULES_NOTICE}`);
	}
	const phantom = toolsOn && !profile ? await loadPhantom(dataDir, log) : undefined;
	// The sandbox is on unless the chatSandbox setting turns it off; while on, Bash never runs without it. The sandbox mode turns it on
	// too, for as long as the chat is in it.
	const sandboxOn = toolsOn && state.chatSandbox !== 'off';
	let checked: {problem: string | undefined} | undefined;
	const problemNow = (): string | undefined => (checked ??= {problem: (deps.sandboxProblem ?? sandboxProblem)(env.PATH)}).problem;
	const problem = sandboxOn ? problemNow() : undefined;
	const boxedIn = (mode: ChatMode): boolean => toolsOn && (sandboxOn || mode === 'sandbox') && problemNow() === undefined;
	let boxed = false;
	if (problem !== undefined) {
		log.warn('bash sandbox unavailable');
		io.warn(`Warning: Bash is off in this chat because its sandbox cannot start: ${problem}.`);
	}
	if (!sandboxOn && toolsOn && open.mode === 'sandbox' && problemNow() !== undefined) io.warn(`Warning: ${NO_SANDBOX_MODE}: ${problemNow()}. Every Bash command asks.`);
	if (paths.projects && typeof paths.projects.rulesFile !== 'function') log.info('project rules unavailable');
	let rulesNow: Expansion | undefined;
	try {
		if (toolsOn) rulesNow = await rulesLists(scope, {maxAgeMs: INDEX_MAX_AGE_MS});
	} catch (err) {
		log.warn('rules expansion failed', {errClass: errClass(err)});
	}
	if (rulesNow && rulesNow.problems.length > 0) {
		log.warn('rules file malformed', {count: rulesNow.problems.length});
		for (const p of rulesNow.problems) {
			const at = p.line === undefined ? '' : ` line ${p.line}`;
			io.warn(`Warning: ${sanitizeText(p.file, 300)}${at}: ${sanitizeText(p.problem, 200)}. Everything in its folder is closed to the assistant until you fix it.`);
		}
	}
	let truncatedNoted = false;
	let keptNoted: string | undefined;
	const noteKept = (sub: SessionSub | undefined): void => {
		let kept: string | undefined;
		try {
			kept = chooseForSession(accountsCtx(credOpts), sub, sel)?.kept?.wanted;
		} catch {
			return;
		}
		if (kept === undefined || kept === keptNoted || sub === undefined) return;
		keptNoted = kept;
		log.info('session account kept');
		io.warn(`This chat stays on the Claude subscription "${sub.account}": a chat uses only one subscription. Start a new chat ("chat new") to use "${kept}".`);
	};
	let created: ChatSession | undefined;
	// The runner's sockets, and the background yena service's (host src/service.ts serviceDir): a sandboxed
	// command must not send the service commands past the chat's policy.
	const sandboxExtras = {socketDirs: [sessionDirOf(shellTmpRoot(uid)), `/tmp/yena-serve-${uid}`]};
	const sandbox = createSandboxSync(
		async () => {
			const rules = await rulesLists(scope, {maxAgeMs: INDEX_MAX_AGE_MS});
			rulesNow = rules;
			if (rules.truncated && !truncatedNoted) {
				truncatedNoted = true;
				log.warn('rules expansion truncated');
				io.warn('Warning: the project folders are too large to list every path the rules close, so the Bash sandbox covers only part of them; the file tools still follow the rules.');
			}
			return buildSandbox(paths, await paths.projects?.read(), undefined, undefined, {...sandboxExtras, rules});
		},
		async s => {
			await created?.applySandbox(s);
		},
	);
	let saving: Promise<void> = Promise.resolve();
	let spawned = false;
	const firstSpawn = (): boolean => {
		const first = !spawned;
		spawned = true;
		return first;
	};

	let live = {...(model !== undefined && {model}), tuning: {...tuning}};
	const applyLive = (patch: LivePatch): void => {
		live = withPatch(live, patch);
		if (router.main === undefined) return session.applyLive(patch);
		const {model: _model, effort: _effort, ...rest} = patch;
		if (Object.keys(rest).length > 0) session.applyLive(rest);
	};

	const segments = profile ? undefined : createChatSegments({dataDir, configDir: paths.configDir, projectDir: paths.projectDir, log});
	const load = (): Load => {
		const limit = created?.context?.limit;
		return {cacheTtlMs: mainCacheTtl(env) === '1h' ? 60 * 60_000 : 5 * 60_000, ...(limit !== undefined && {limit})};
	};
	// The chat a process starts with: its segments are taken over while no process has it. A divided chat is copied here, for
	// Claude Code copies only what the model sees.
	const startsWith = (id: string | undefined): {resume: string | undefined; first: Options} => {
		const first = firstSpawn();
		const copy = first && fork && id !== undefined ? segments?.copy(id, resumeAt) : undefined;
		const own = first && copy === undefined;
		if (id !== undefined && !(own && (fork || resumeAt))) segments?.apply(copy ?? id, load());
		return {resume: copy ?? id, first: own ? {...(fork && {forkSession: true}), ...(resumeAt && {resumeSessionAt: resumeAt})} : {}};
	};

	const router = new Router();
	const flags: {routerOn: boolean; classifierOn: boolean; map: TierMap} = {routerOn: false, classifierOn: true, map: tierMapFromState(state)};
	const readFlags = (s: ClaudeState): void => {
		// A chat given its work was given its model too.
		flags.routerOn = s.chatRouter === 'on' && open.tools === undefined;
		flags.classifierOn = s.chatClassifier !== 'off';
		flags.map = tierMapFromState(s);
	};
	readFlags(state);
	const agentDirs = [path.join(paths.projectDir, '.claude', 'agents'), path.join(paths.configDir, 'agents')];
	const given: Given = {...(open.tools && {tools: open.tools}), ...(open.agents && {agents: open.agents}), ...(open.asksUp && {asksUp: true})};
	const agentGuard = open.agents && createAgentGuard(open.agents, scopedTools(CHAT_TOOLS, given));
	// Agents that are there and not for this chat: it does not see them.
	const hiddenAgents = open.agents?.length ? (await agentNames(agentDirs)).concat(CLI_AGENTS).filter(a => !open.agents!.includes(a)) : [];
	let agentDefs: Record<string, AgentDefinition> | undefined;
	const refreshDefs = async (): Promise<void> => {
		try {
			const all = await buildAgentDefinitions({dirs: agentDirs, map: flags.map, log});
			agentDefs = open.agents ? Object.fromEntries(Object.entries(all).filter(([name]) => open.agents!.includes(name))) : all;
		} catch (err) {
			log.warn('agent definitions failed', {errClass: errClass(err)});
		}
	};
	if (profile) agentDefs = profileAgents(profile, flags.map);
	else await refreshDefs();
	const classifier = createClassifier({
		query,
		log,
		options: () => buildRouterOptions({paths, cred, abortController: new AbortController(), model: flags.map.light.model, env}),
	});
	const backToConfigured = (): {model: string | null; effort: ChatTuning['effort'] | null} => ({
		model: live.model ?? null,
		effort: live.tuning.effort ?? null,
	});
	const tierApply = (t: Tier): {model: string; effort: ChatTuning['effort'] | null} => ({
		model: flags.map[t].model,
		effort: flags.map[t].effort ?? null,
	});
	const routeOff: RouteInfo = {outcome: 'off'};
	const settleTo = (target: Tier | undefined) => (ok: boolean): void => {
		if (ok) router.main = target;
	};
	const switchTo = (target: Tier | undefined): Pick<RouteResult, 'apply' | 'settled'> =>
		target === router.main
			? {}
			: {apply: target === undefined ? backToConfigured() : tierApply(target), settled: settleTo(target)};
	const route: NonNullable<ConstructorParameters<typeof ChatSession>[0]['route']> = async ({text, signal, cache, started}) => {
		const stored = await store.read();
		if (signal.aborted) return undefined;
		readFlags(stored);
		void refreshDefs();
		if (!flags.routerOn) {
			if (router.main !== undefined) {
				log.info('route', {outcome: 'off'});
				return {...switchTo(undefined), info: routeOff};
			}
			return session.route && session.route.outcome !== 'off' ? {info: routeOff} : undefined;
		}
		const pinnedResult = (pinned: Tier): RouteResult => {
			const previous = router.main;
			if (pinned !== previous) log.info('route', {outcome: 'pinned', tier: pinned});
			return {
				...switchTo(pinned),
				info: {outcome: 'pinned', main: pinned, pinned},
				...(previous !== undefined && previous !== pinned && {previous}),
			};
		};
		if (router.pinned !== undefined) return pinnedResult(router.pinned);
		if (!flags.classifierOn || usageRefusal('router', 'claude') !== undefined) {
			if (router.main === undefined) return session.route && session.route.outcome !== 'off' ? {info: routeOff} : undefined;
			log.info('route', {outcome: 'off', reason: 'classifier-off'});
			return {...switchTo(undefined), info: routeOff};
		}
		started();
		const r = await classifier.classify(classifierPrompt(router, text), signal);
		if (r.tokens) noteUsage({provider: 'claude', purpose: 'router', calls: 1, input: r.tokens.in, cacheRead: 0, cacheWrite: 0, output: r.tokens.out, ...(session.sessionId !== undefined && {session: session.sessionId})});
		if (signal.aborted) return undefined;
		if (router.pinned !== undefined) return pinnedResult(router.pinned);
		if (!r.ok) {
			noteContinuing(router, text);
			log.info('route', {outcome: 'kept', reason: r.reason, tier: router.main, rated: router.rated, ms: r.ms});
			return {
				info: {outcome: 'kept', failed: true, ...(router.main !== undefined && {main: router.main}), ...(router.rated !== undefined && {rated: router.rated})},
			};
		}
		const {rated, newTask} = applyVerdict(router, r.verdict, text);
		const previous = router.main;
		const decided = decideMain({prev: previous, rated, cache, now: Date.now()});
		log.info('route', {
			outcome: 'rated',
			tier: decided.tier,
			rated,
			newTask,
			held: decided.held === true,
			ms: r.ms,
			inTokens: r.tokens.in,
			outTokens: r.tokens.out,
		});
		return {
			...switchTo(decided.tier),
			info: {outcome: 'rated', main: decided.tier, rated, newTask, ...(decided.held && {held: true})},
			...(previous !== undefined && {previous}),
		};
	};
	const setTier = (tier: Tier | 'auto'): void => {
		log.info('tier set', {tier});
		if (tier === 'auto') {
			router.pinned = undefined;
			session.applyRoute(
				{},
				{outcome: 'kept', ...(router.main !== undefined && {main: router.main}), ...(router.rated !== undefined && {rated: router.rated})},
			);
			return;
		}
		const previous = router.main;
		router.pinned = tier;
		session.applyRoute(tierApply(tier), {outcome: 'pinned', main: tier, pinned: tier}, previous, settleTo(tier));
	};
	const routedModel = (): {model?: string; tuning: ChatTuning} => {
		if (profile) {
			if (!profile.mainTier) return live;
			const {effort: _effort, ...rest} = live.tuning;
			const setting = flags.map[profile.mainTier];
			return {model: setting.model, tuning: {...rest, ...(setting.effort !== undefined && {effort: setting.effort})}};
		}
		if (router.main === undefined) return live;
		const setting = flags.map[router.main];
		const {effort: _effort, ...rest} = live.tuning;
		return {model: setting.model, tuning: {...rest, ...(setting.effort !== undefined && {effort: setting.effort})}};
	};

	const turnLock = deps.turnLock?.(() => created);
	const session = new ChatSession({
		query,
		redact,
		log,
		...(turnLock && {turnLock}),
		idleCloseMs:
			profile?.keepAliveMs !== undefined
				? Math.max(1_000, Math.min(profile.keepAliveMs, PROFILE_LIMITS.keepAliveMs))
				: (deps.idleCloseMs ?? IDLE_CLOSE_MS),
		...(!profile && deps.idleCompact !== false && mainCacheTtl(env) === '1h' && {
			idleCompact: {...(deps.idleCompact ?? IDLE_COMPACT), leaving: () => (created?.sessionId === undefined ? 0 : (segments?.leaves(created.sessionId) ?? 0))},
		}),
		initialResume: resume,
		...(state.allowedCommands && {savedApprovals: state.allowedCommands}),
		onRemember: key => {
			saving = saving
				.then(async () => {
					const now = (await store.read()).allowedCommands ?? [];
					if (!now.includes(key)) await io.stateUpdate({allowedCommands: [...now, key]});
					deps.onRulesChanged?.();
				})
				.catch(() => io.warn('Warning: could not save the permission rule'));
		},
		...(open.mode && {initialMode: open.mode}),
		buildOptions: (abortController, id, prompter) => {
			noteKept(subOf(id));
			if (id !== undefined) adoptTranscripts(paths.configDir, paths.projectDir);
			const start = startsWith(id);
			cred = prepareCredential(credOpts, sel, subOf(id));
			registerLogRedaction(log, cred);
			const consoleFlags = createConsoleFlags();
			const access = paths.projects?.readSync();
			const box = boxedIn(prompter.mode) ? buildSandbox(paths, access && {...access, managed: []}, undefined, undefined, sandboxExtras) : undefined;
			boxed = box !== undefined;
			if (box) sandbox.spawned(box);
			const routed = routedModel();
			const options: Options = {
			...buildChatOptions({
				paths,
				cred,
				abortController,
				resume: start.resume,
				...(routed.model !== undefined && {model: routed.model}),
				tuning: routed.tuning,
				...(profile && {profile}),
				given,
				hiddenAgents,
				env: buildEnv(env, paths, cred, shellRoot, scratch?.dir),
				...(scratch && {scratch: scratch.dir}),
				...(phantom && {phantomHint: phantom.hint}),
				...(box && {sandbox: box}),
				rulesDenyRead: rulesNow?.denyRead ?? [],
				autoMode: buildAutoMode({
					sandboxed: box !== undefined,
					hub: paths.hubDir,
					configDir: paths.configDir,
					...(scratch && {scratch: scratch.dir}),
					...(access && access.roots.length >= 2 && {workplace: access.roots[0] as string, stage: access.roots[1] as string}),
					...(paths.accountSecrets && {accountDir: paths.accountSecrets.dataDir}),
				}),
				...(consoleSdk && io.commandBridge && {
					consoleServer: createConsoleServer({
						bridge: io.commandBridge,
						sdk: consoleSdk,
						prompter,
						flags: consoleFlags,
						redact,
						cwd: paths.projectDir,
						log,
						holdTurn: () => session.holdTurnTimer(),
						outputs,
						...(deferred && {deferred}),
					}),
				}),
				canUseTool: createChatCanUseTool({
					...(guard && {profile: guard}),
					scope,
					projectDir: paths.projectDir,
					mdDir: paths.mdDir,
					prompter,
					consoleFlags,
					...(consoleSdk && io.commandBridge && deferred && {deferred}),
					preview: (tool, input, sc) => buildPreview(tool, input, sc),
					highlights: bashHighlights,
					...(box && {sandboxed: true}),
				}),
			}),
			includePartialMessages: true,
			...start.first,
			permissionMode: sdkPermissionMode(prompter.mode),
			hooks: joinHooks(policyHooks(scope, paths.configDir, {
				...(profile?.loadInstructions !== false && {instructAgents: agentDirs}),
				bashTracker: leftovers,
				...(box && {beforeBash: () => sandbox.refresh(), sandboxed: true}),
				...(problem !== undefined && {noSandbox: problem}),
				...(agentGuard && {agentGuard}),
				...(guard
					? {profile: guard}
					: {
							agentRoute: (input: Record<string, unknown>) =>
								routeAgentInput(input, {
									routerOn: flags.routerOn,
									rating: router.pinned ?? (flags.classifierOn ? router.rated : undefined),
									map: flags.map,
									dirs: agentDirs,
									log,
								}),
						}),
			}), phantom ? phantomHooks(phantom, scope, log) : {}),
			...(agentDefs && Object.keys(agentDefs).length > 0 && {agents: agentDefs}),
			};
			if (segments && consoleSdk && io.commandBridge) options.mcpServers = {...options.mcpServers, [SEGMENTS_SERVER]: createSegmentsServer({sdk: consoleSdk, segments, id: () => session.sessionId, log})};
			return toolsOn ? options : withoutTools(options);
		},
		...(!profile && {route}),
		// A process starts with the widest sandbox (Claude Code never widens past its start) and every change re-sends its
		// instructions, so narrowing it before the first message spares the model the wide copy.
		...(toolsOn && {
			prepare: async () => {
				if (boxed) await sandbox.refresh();
			},
			respawn: () => boxed !== boxedIn(session.mode) || (session.sessionId !== undefined && segments?.due(session.sessionId, load()) === true),
			modeProblem: (mode: ChatMode) => (mode === 'sandbox' && problemNow() !== undefined ? `${NO_SANDBOX_MODE}: ${problemNow()}` : undefined),
		}),
		onReset: () => router.reset(),
		preferAccount: () => {
			const current = cred.account;
			if (current === undefined) return false;
			let next;
			noteKept(subOf(created?.sessionId));
			try {
				next = chooseForSession(accountsCtx(credOpts), subOf(created?.sessionId), sel)?.account;
			} catch {
				return false;
			}
			return next !== undefined && next.name !== current;
		},
		spawnedAccount: () => {
			const now = cred.account;
			if (now === undefined || now === shown || shown === undefined) {
				shown = now ?? shown;
				return undefined;
			}
			const previous = shown;
			shown = now;
			const reason = pinnedAccount(accountsCtx(credOpts))?.name === now ? 'pinned' : 'changed';
			return {account: now, previous, reason};
		},
	});
	created = session;
	if (guard) {
		session.subscribe(e => guard.observe(e));
	}
	session.subscribe(e => {
		if (e.type === 'ui' && e.event.kind === 'session') sessionIds.add(e.event.sessionId);
	});
	session.subscribe(e => {
		if (e.type !== 'ui' || e.event.kind !== 'session') return;
		const id = e.event.sessionId;
		const account = accountOfCredential(credOpts, cred);
		if (account?.kind !== 'oauth') return;
		const sub: SessionSub = {account: account.name, ...(account.email !== undefined && {email: account.email})};
		try {
			if (bindSession(dataDir, id, account)) subs.set(id, sub);
			else log.warn('session subscription mismatch');
		} catch (err) {
			log.warn('session account not saved', {errClass: errClass(err)});
			if (!subs.has(id)) subs.set(id, sub);
		}
	});

	const titleTimers = new Set<NodeJS.Timeout>();
	const refreshTitle = async (): Promise<void> => {
		const id = session.sessionId;
		if (!id) return;
		const title = await readSessionTitle(transcriptFile(paths.configDir, paths.projectDir, id));
		if (title) session.setTitle(title);
	};
	const refreshTitleSoon = (): void => {
		void refreshTitle();
		for (const ms of TITLE_RETRY_MS) {
			const timer = setTimeout(() => {
				titleTimers.delete(timer);
				void refreshTitle();
			}, ms);
			timer.unref();
			titleTimers.add(timer);
		}
	};
	if (resume) void refreshTitle();
	session.subscribe(e => {
		if (e.type === 'ui' && e.event.kind === 'text') router.noteAnswer(e.event.text);
	});
	session.subscribe(e => {
		if (e.type === 'sent' && session.title === undefined && !e.text.startsWith('/')) {
			const stand = titleFromPrompt(e.text);
			if (stand) session.setTitle(stand);
		}
		if (e.type === 'turn-end' && (e.outcome === 'ok' || e.outcome === 'limit' || e.outcome === 'context')) refreshTitleSoon();
	});

	const procStatus = createProcessStatus(env.YENA_STATUS_DIR, log);
	const writeStatus = (): void => {
		if (session.state === 'closed') return procStatus.clear();
		procStatus.set(statusLine({state: session.state, sessionId: session.sessionId, tasks: session.tasks}));
	};
	writeStatus();
	session.subscribe(e => {
		if (e.type === 'state' || (e.type === 'ui' && (e.event.kind === 'task' || e.event.kind === 'session'))) writeStatus();
	});

	session.subscribe(e => {
		if (profile || e.type !== 'turn-end' || session.needsNewSession) return;
		const lastSessionId = session.sessionId;
		if (!lastSessionId) return;
		const lastModel = session.model;
		saving = saving
			.then(() => io.stateUpdate({lastSessionId, ...(lastModel && {lastModel})}))
			.then(
				() => undefined,
				() => io.warn('Warning: could not save the session state'),
			);
	});

	return {
		session,
		get cred() {
			return cred;
		},
		redact,
		scrub,
		reveal,
		paths,
		state,
		resume,
		shellRoot,
		applyLive,
		setTier,
		close: () => {
			for (const timer of titleTimers) clearTimeout(timer);
			titleTimers.clear();
			session.close();
			procStatus.clear();
			scratch?.remove();
			outputs.clear();
		},
		flush: () => saving,
	};
};
