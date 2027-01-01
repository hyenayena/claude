import {appendFile} from 'node:fs/promises';
import type {ClaudeDeps} from './commands.js';
import {tuningFromState} from './chat-prefs.js';
import {BUILTIN_COMMANDS, diskCommands} from './disk-commands.js';
import {
	accountOfCredential,
	allSecrets,
	API_KEY_ONLY,
	isSubscription,
	loadBundle,
	makeRedactor,
	prepareCredential,
	registerLogRedaction,
	requireCredential,
	resolveCredential,
} from './credentials.js';
import {buildEnv, buildOptions, buildRouterOptions, ensureMdLinks, resolvePaths, restrictDataDirs, runtimeInfo, withProjects} from './config.js';
import {bindSession, sessionSubscription} from './session-accounts.js';
import {runTurn, TurnFailure} from './session.js';
import {clip, errClass} from './log.js';
import {buildScope} from './policy.js';
import {INDEX_MAX_AGE_MS, rulesInstalled, rulesLists} from './deps/rules.js';
import {isModelId, NO_RULES_NOTICE} from './deps/connector.js';
import {isMissingModule, type SessionHub} from './session-hub.js';
import {queryStatus, type SessionState} from './sessions/control.js';
import {readHolder} from './sessions/lock.js';
import {stopHolder} from './sessions/stop.js';
import {listPrompts, listSessions, readHistory, readTranscriptDetail} from './chat/history.js';
import {askOnce} from './chat/one-shot.js';
import {createChatSegments} from './chat/segments.js';
import {tierMapFromState} from './chat/tiers.js';
import {adoptTranscripts} from './chat/adopt.js';
import {readSessionTitle, transcriptFile} from './chat/title.js';
import {openSource, type ChatOpen, type ClaudeSource} from './chat/open.js';
import {hostCall, hostedExtras, hostFeeds} from './chat/hosted.js';
import type {ClaudeChatHandle} from './chat/handle.js';
import {CARRY_MAX, carryRequest, isFollowUp, isInteractive, noteUsage, makeScrub, type AskEnv, type ChatProvider, type ChatSession, type Origin, type OpenedChat, type OpenEnv, type OpenRequest, type RunningInfo} from './deps/chat.js';
import type {Credential, CredentialInfo, QueryFn} from './types.js';

const SUMMARY_TIMEOUT_MS = 2 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const STOP_USAGE = 'Usage: chat stop [session]';

const LIMIT_KINDS = new Set(['usage-limit', 'rate-limit', 'billing', 'context']);

const limitKind = (err: unknown): string | undefined =>
	err instanceof TurnFailure && err.kind !== undefined && LIMIT_KINDS.has(err.kind) ? err.kind : undefined;

const kindLabel = (info: CredentialInfo): string => {
	if (info.source === 'claude-login') return isSubscription(info) ? 'subscription login' : 'API key (login)';
	return isSubscription(info) ? 'subscription token' : 'API key';
};

// Fails closed: whatever is not known to be interactive (a missing or unexpected value included) is key-only.
const keyOnlyFor = (origin: Origin): boolean => !isInteractive(origin);

export const createClaudeProvider = (hub: SessionHub, deps: ClaudeDeps): ChatProvider => {
	const {dataDir, env} = deps;
	const {store, credOpts, log} = hub;
	let active: Credential | undefined;
	const redactor = (cred?: Credential) => makeRedactor(cred, allSecrets(credOpts), deps.redactExtra);
	const paths = () => resolvePaths(dataDir, deps.moduleDir);
	const transcriptOf = (sessionId: string): string => {
		const p = paths();
		adoptTranscripts(p.configDir, p.projectDir);
		return transcriptFile(p.configDir, p.projectDir, sessionId);
	};

	const runAsk = async (text: string, fresh: boolean, keyOnly: boolean, env_: AskEnv): Promise<void> => {
		const print = env_.print;
		const resume = fresh ? undefined : (await store.read()).lastSessionId;
		let cred: Credential;
		try {
			await loadBundle(credOpts);
			cred = prepareCredential(credOpts, keyOnly ? {apiKeyOnly: true} : {}, sessionSubscription(dataDir, resume));
		} catch (err) {
			log.warn('no credential');
			throw err;
		}
		active = cred;
		registerLogRedaction(log, cred);
		log.info('credential resolved', {kind: cred.kind, source: cred.source});
		const redact = redactor(cred);
		const scrub = makeScrub(redact);
		await hub.showNoticeOnce(cred, {print});
		print('Asking yena…');
		log.info('ask started', {fresh, promptChars: text.length});

		let query: QueryFn;
		try {
			query = await deps.loadQuery();
		} catch (err) {
			const reason = scrub(err instanceof Error ? err.message : String(err));
			if (isMissingModule(err)) {
				log.error('sdk load failed', {missingModule: true, err: clip(reason)});
				throw new Error('The Claude Agent SDK is not installed. Run modules/claude/bin/install.');
			}
			log.error('sdk load failed', {missingModule: false, err: clip(reason)});
			throw new Error(`Claude request failed: ${reason}`);
		}

		const controller = new AbortController();
		const unregister = deps.registerAbort?.(controller);
		const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		let timedOut = false;
		hub.askAbort = () => controller.abort();
		const stopOnSignal = (): void => controller.abort();
		if (env_.signal?.aborted) controller.abort();
		else env_.signal?.addEventListener('abort', stopOnSignal, {once: true});
		const timer = setTimeout(() => {
			timedOut = true;
			log.warn('ask timed out', {timeoutMs});
			controller.abort();
		}, timeoutMs);
		timer.unref();
		const startedAt = Date.now();

		const bindAsk = (sessionId: string): void => {
			const account = accountOfCredential(credOpts, cred);
			if (account === undefined) return;
			try {
				if (!bindSession(dataDir, sessionId, account)) log.warn('session subscription mismatch');
			} catch (err) {
				log.warn('session account not saved', {errClass: errClass(err)});
			}
		};

		try {
			const p = await withProjects(resolvePaths(dataDir, deps.moduleDir));
			ensureMdLinks(p, log);
			restrictDataDirs(p, log);
			let result;
			if (!rulesInstalled()) print(`Note: ${NO_RULES_NOTICE}`);
			const rules = !rulesInstalled() ? undefined : await rulesLists(buildScope(p), {maxAgeMs: INDEX_MAX_AGE_MS}).catch(err => {
				log.warn('rules expansion failed', {errClass: errClass(err)});
				return undefined;
			});
			const options = buildOptions({paths: p, cred, abortController: controller, resume, env: buildEnv(env, p, cred), ...(rules && {rulesDenyRead: rules.denyRead})});
			try {
				result = await runTurn({query, prompt: text, options, signal: controller.signal, redact, log});
			} catch (err) {
				const failure = timedOut ? new Error(`Request timed out after ${Math.round(timeoutMs / 1000)} seconds`) : err;
				if (err instanceof TurnFailure && err.sessionId && err.kind !== 'resume') {
					bindAsk(err.sessionId);
					await store
						.update({lastSessionId: err.sessionId, ...(err.model && {lastModel: err.model})})
						.catch(e => log.warn('ask state save failed', {errClass: errClass(e)}));
				}
				log.warn('ask failed', {
					outcome: timedOut ? 'timeout' : 'error',
					ms: Date.now() - startedAt,
					errClass: errClass(failure),
					...(limitKind(err) !== undefined
						? {failure: limitKind(err)}
						: {reason: clip(scrub(failure instanceof Error ? failure.message : String(failure)))}),
				});
				throw failure;
			}
			bindAsk(result.sessionId);
			await store.update({lastSessionId: result.sessionId, ...(result.model && {lastModel: result.model})});
			print(scrub(result.text));
			const model = result.model ?? 'unknown';
			print(scrub(`[session ${result.sessionId.slice(0, 8)} · model ${model} · ${kindLabel(cred)}]`));
			log.info('ask finished', {
				outcome: 'ok',
				ms: Date.now() - startedAt,
				model,
				numTurns: result.numTurns,
				session8: result.sessionId.slice(0, 8),
			});
		} finally {
			hub.askAbort = undefined;
			clearTimeout(timer);
			env_.signal?.removeEventListener('abort', stopOnSignal);
			unregister?.();
		}
	};

	/** The chat in short, by the light model, without tools. */
	const summarize: NonNullable<ChatProvider['summarize']> = async (id, {origin, signal}) => {
		const p = paths();
		transcriptOf(id);
		const ask = carryRequest(createChatSegments({dataDir, configDir: p.configDir, projectDir: p.projectDir, log}).said(id));
		if (!ask || !deps.loadChatQuery) return undefined;
		await loadBundle(credOpts);
		const cred = prepareCredential(credOpts, keyOnlyFor(origin) ? {apiKeyOnly: true} : {}, sessionSubscription(dataDir, id));
		registerLogRedaction(log, cred);
		const {model} = tierMapFromState(await store.read()).light;
		const abortController = new AbortController();
		const unregister = deps.registerAbort?.(abortController);
		try {
			const r = await askOnce({
				query: await deps.loadChatQuery(),
				options: () => buildRouterOptions({paths: p, cred, abortController, model, env, system: ask.system}),
				prompt: ask.prompt,
				timeoutMs: SUMMARY_TIMEOUT_MS,
				maxChars: CARRY_MAX,
				log,
				signal: signal ? AbortSignal.any([signal, abortController.signal]) : abortController.signal,
			});
			log.info('chat summarized', {ok: r.ok, ms: r.ms, ...(!r.ok && {reason: r.reason})});
			if (!r.ok) throw new Error(`The summary was not written (${r.reason})`);
			noteUsage({provider: 'claude', purpose: 'carry', model, calls: 1, input: r.tokens.in, cacheRead: 0, cacheWrite: 0, output: r.tokens.out, session: id});
			return makeScrub(redactor(cred))(r.text);
		} finally {
			unregister?.();
		}
	};

	const provider: ChatProvider = {
		id: 'claude',
		label: 'Claude Code',
		abilities: {tools: true, images: true},
		modes: ['default', 'acceptEdits', 'sandbox', 'plan', 'auto'],
		profiles: true,
		workspaces: true,
		closesReads: true,
		redact: text => redactor(active)(text),

		hostCall: (op, arg, session) => hostCall(hub, op, arg, session),
		hostedExtras: session => hostedExtras(session, hub, {credOpts, redact: text => redactor(active)(text), log, ...(deps.shellTmp && {shellTmp: deps.shellTmp})}),
		hostFeeds: session => hostFeeds(session, {credOpts, redact: text => redactor(active)(text), log, ...(deps.shellTmp && {shellTmp: deps.shellTmp})}),

		admit: async origin => {
			if (hub.askRunning) throw new Error('An ask is already running');
			if (keyOnlyFor(origin)) await requireCredential(credOpts, {apiKeyOnly: true});
		},

		openingModel: async req => {
			const state = await store.read();
			// Shown until Claude Code names the model: the chosen one, else the one it named last (a fresh chat too).
			return req.model ?? state.chatModel ?? state.lastModel;
		},

		open: async (req: OpenRequest, io: OpenEnv): Promise<OpenedChat | undefined> => {
			const keyOnly = keyOnlyFor(req.origin);
			const state = await store.read();
			const model = req.model ?? state.chatModel;
			const open: ChatOpen = {
				fresh: req.fresh,
				// A key-only open never attaches to a background runner; a busy one is refused, not waited for.
				...(req.attach !== undefined && {attach: req.attach && !keyOnly}),
				...(keyOnly && req.attach === true && {noWait: true}),
				...(model !== undefined && {model}),
				tuning: tuningFromState(state),
				...(req.resume && {resume: req.resume}),
				...(req.fork && {fork: true}),
				...(req.resumeAt && {resumeAt: req.resumeAt}),
				...(req.historyUntil && {historyUntil: req.historyUntil}),
				...(req.draft && {draft: req.draft}),
				...(req.mode && {mode: req.mode}),
				...(req.keep !== undefined && {keep: req.keep}),
				...(keyOnly && {apiKeyOnly: true}),
				...(req.profile && {profile: req.profile, ...(req.table && {table: req.table}), attach: false, keep: false}),
				...(req.workspace && {workspace: req.workspace, attach: false, keep: false}),
				...(req.tools && {tools: req.tools}),
				...(req.agents && {agents: req.agents}),
				...(req.asksUp && {asksUp: true}),
			};
			const source = await openSource(open, io, hub.runDeps());
			if (!source) return undefined;
			return track(source, keyOnly);
		},

		lastSession: async () => (await store.read()).lastSessionId,
		sessions: limit => {
			const p = paths();
			return listSessions(p.configDir, p.projectDir, limit);
		},
		history: (id, opts) => readHistory(transcriptOf(id), opts?.limit, opts?.until),
		prompts: id => listPrompts(transcriptOf(id)),
		detail: id => readTranscriptDetail(transcriptOf(id)),
		title: id => readSessionTitle(transcriptOf(id)),
		rename: async (id, name) => {
			await appendFile(transcriptOf(id), `${JSON.stringify({type: 'custom-title', customTitle: name, sessionId: id})}\n`);
			for (const open of hub.open.keys()) if (open.sessionId === id) (open as ClaudeChatHandle).setTitle(name);
		},
		projectDir: () => paths().projectDir,

		running: async () => {
			const dir = hub.sessionsDir();
			if (!dir) throw new Error('Session control is not available (no private run directory)');
			const {holder, unknown} = readHolder(dir);
			if (!holder) return {sessions: [], starting: unknown === true};
			const scrub = makeScrub(s => s);
			const status = await queryStatus(dir).catch((err: unknown) => void log.warn('session status not answered', {err}));
			const id8 = status?.sessionId8 ?? holder.sessionId?.slice(0, 8);
			const state: SessionState | undefined = status?.state;
			const info: RunningInfo = {
				kind: holder.kind,
				where: holder.where === 'runner' ? 'background' : 'local',
				...(state && {state}),
				...(status?.title && {title: scrub(status.title).slice(0, 80)}),
				...(id8 && {session8: id8}),
				startedAt: holder.startedAt,
				pid: holder.pid,
				pending: status?.pending ?? 0,
				queued: status?.queued ?? 0,
				...(status && holder.where === 'runner' && {attached: status.attached === true}),
			};
			return {sessions: [info], starting: false};
		},

		stop: async id => {
			const dir = hub.sessionsDir();
			if (!dir) throw new Error('Session control is not available (no private run directory)');
			const {holder} = readHolder(dir);
			if (!holder) return undefined;
			const wanted = id?.toLowerCase();
			if (wanted !== undefined && !(holder.sessionId ?? '').startsWith(wanted)) {
				throw new Error(`No running session matches "${makeScrub(s => s)(id!).slice(0, 40)}". ${STOP_USAGE}`);
			}
			const result = await stopHolder(dir, holder, {log});
			if (result.ok) return {kind: holder.kind, via: result.via};
			if (holder.where === 'local') throw new Error(`The ${holder.kind} runs in another yena (pid ${holder.pid}) and did not stop; close that yena.`);
			throw new Error(`The background ${holder.kind} (pid ${holder.pid}) did not stop.`);
		},

		commandHints: () =>
			hub.openSession && hub.openSession.state !== 'closed' && hub.openSession.commands.length > 0
				? [...hub.openSession.commands]
				: [...BUILTIN_COMMANDS, ...diskCommands(paths().configDir)],

		describe: async (_session?: ChatSession) => {
			const state = await store.read();
			const rt = runtimeInfo(paths());
			const cred = await resolveCredential(credOpts);
			const scrub = makeScrub(redactor(cred));
			return [
				{label: 'Session', value: scrub(state.lastSessionId ?? '(none)')},
				{label: 'Model', value: scrub(state.lastModel ?? '(unknown)')},
				{label: 'Chat model', value: scrub(state.chatModel ?? 'default')},
				{label: 'Claude Code runtime', value: scrub(rt.cli ?? '(not installed)')},
				{label: 'Agent SDK', value: scrub(rt.sdk)},
				{label: 'Binary in use', value: scrub(rt.binary)},
			];
		},

		ask: async (req, io) => {
			const release = await hub.acquireAsk();
			try {
				await runAsk(req.text, req.fresh, keyOnlyFor(req.origin), io);
			} finally {
				release();
			}
		},

		summarize,

		validModel: isModelId,

		legacyPrefs: async () => {
			const s = await store.read();
			return {
				...(s.chatPermissionMode && {permissionMode: s.chatPermissionMode}),
				...(s.chatInputMode === 'vim' && {inputMode: 'vim' as const}),
				...(s.chatKeepRunning === 'on' && {keepRunning: true}),
			};
		},

		clearLegacyPrefs: async () => {
			await store.update({chatPermissionMode: undefined, chatInputMode: undefined, chatKeepRunning: undefined});
		},
	};

	/** The hub's "open chat" is the one opened last; live settings and the account pin reach every open chat. */
	const pointHub = (): void => {
		const last = [...hub.open.entries()].at(-1);
		if (!last) {
			hub.openKeyOnly = false;
			hub.openSession = undefined;
			hub.applyOpenChat = undefined;
			hub.setOpenTier = undefined;
			hub.refreshOpenPin = undefined;
			return;
		}
		hub.openSession = last[0] as ClaudeChatHandle;
		hub.openKeyOnly = last[1].keyOnly;
		hub.applyOpenChat = patch => {
			for (const e of hub.open.values()) e.applyLive(patch);
		};
		hub.setOpenTier = last[1].setTier;
		hub.refreshOpenPin = () => {
			for (const e of hub.open.values()) e.refreshPin();
		};
	};

	const track = (source: ClaudeSource, keyOnly: boolean): OpenedChat => {
		const {session} = source;
		active = source.cred;
		const lifetime = new AbortController();
		const unregister = deps.registerAbort?.(lifetime);
		lifetime.signal.addEventListener('abort', () => session.close());
		hub.open.set(session, {applyLive: source.applyLive, setTier: source.setTier, forget: rule => session.forget(rule), refreshPin: source.pin.refresh, keyOnly});
		pointHub();
		return {
			session,
			scrub: source.scrub,
			reveal: source.reveal,
			projectDir: source.paths.projectDir,
			...(source.initialModel !== undefined && {model: source.initialModel}),
			...(source.cred.account !== undefined && {account: source.cred.account}),
			...(source.resume && {resume: source.resume}),
			...(source.remote?.reattached && {reattached: {startedAt: source.remote.startedAt}}),
			detachedWhileRunning: () => source.remote?.detachedWhileRunning === true,
			shell: {feed: source.watch, hasTmp: source.shellRoot !== undefined},
			pin: {current: source.pin.current, subscribe: source.pin.subscribe},
			admitSend: origin => {
				// A follow-up is the outcome of work the user started from this chat; the chat module bounds what it may start.
				if (keyOnlyFor(origin) && !isFollowUp(origin) && !keyOnly) throw new Error(API_KEY_ONLY);
			},
			close: () => source.close(),
			flush: async () => {
				unregister?.();
				try {
					await source.flush();
				} finally {
					hub.open.delete(session);
					pointHub();
				}
			},
		};
	};

	return provider;
};
