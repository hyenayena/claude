import type {CommandContext, Logger} from '../../../src/api.js';
import type {ClaudeDeps} from './commands.js';
import type {LivePatch} from './chat-prefs.js';
import {clockTime} from './clock-time.js';
import {isSubscription, vaultOf, type CredentialOpts} from './credentials.js';
import {errClass} from './log.js';
import {runnerSocketPath} from './runner/spawn.js';
import {makeScrub, type ChatSession, type Tier} from './deps/chat.js';
import {loadRetiredCredentials} from './deps/account.js';
import type {ChatRoute, ChatRouteRequest, ChatRunDeps} from './chat/open.js';
import type {ClaudeChatHandle} from './chat/handle.js';
import {queryStatus, serveControl, type ControlServer, type ControlStatus} from './sessions/control.js';
import {acquireLock, isSessionId, readHolder, type LockInfo, type LockKind, type SessionLock} from './sessions/lock.js';
import {createTurnLock, type TurnLock} from './sessions/turn-lock.js';
import type {createStore} from './store.js';
import type {CredentialInfo} from './types.js';

const SUBSCRIPTION_NOTICE_VERSION = 2;
/** Chats of this process working at once, and open at once (the service holds several; the user chose four working). */
export const MAX_WORKING = 4;
export const MAX_OPEN = 8;
const SUBSCRIPTION_NOTICE =
	"Notice: you are using your own Claude subscription through Claude Code's own sign-in (or CLAUDE_CODE_OAUTH_TOKEN from your environment). Anthropic allows this for ordinary, individual use of Claude Code and the Agent SDK by the plan's purchaser; yena does not store or pass on Claude.ai credentials and does not switch accounts at a usage limit. Use only accounts that are your own (Anthropic's Consumer Terms do not allow sharing accounts). Do not share this setup or run it for others; see README \"Policy caveat\". API keys are recommended for everyone and for anything else (\"claude auth add\" or ANTHROPIC_API_KEY).";

export const isMissingModule = (err: unknown): boolean => {
	const code = (err as {code?: unknown} | null)?.code;
	return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
};

export type OpenEntry = {applyLive: (patch: LivePatch) => void; setTier: (tier: Tier | 'auto') => void; forget: (rule: string) => void; refreshPin: () => void; keyOnly: boolean};

type Acquired = {ok: true; release: () => void} | {ok: false; holder?: LockInfo; unknown?: true};

export type SessionHub = {
	readonly store: ReturnType<typeof createStore>;
	readonly credOpts: CredentialOpts;
	readonly log: Logger;
	/** Any chat open in this process (the service holds several at once). */
	readonly chatOpen: boolean;
	askRunning: boolean;
	askAbort: (() => void) | undefined;
	/** The chat opened last in this process (the service holds several: `open` has them all). */
	openSession: ClaudeChatHandle | undefined;
	/** Every chat open in this process, with what changes it while it runs. */
	readonly open: Map<ChatSession, OpenEntry>;
	// The chat of yena's service that this window shows (chat's host): live settings go there.
	hostedSession: ChatSession | undefined;
	forgetOpenRule: ((rule: string) => void) | undefined;
	applyOpenChat: ((patch: LivePatch) => void) | undefined;
	setOpenTier: ((tier: Tier | 'auto') => void) | undefined;
	refreshOpenPin: (() => void) | undefined;
	openKeyOnly: boolean;
	onRulesChanged: (() => void) | undefined;
	sessionsDir(): string | undefined;
	busyMessage(holder: LockInfo | undefined): string;
	localStatus(kind: LockKind, startedAt: number): ControlStatus;
	claimBusy(kind: LockKind): () => void;
	tryAcquire(kind: LockKind): Acquired;
	acquireShared(kind: LockKind): () => void;
	acquireAsk(): Promise<() => void>;
	routeChat(req: ChatRouteRequest): ChatRoute;
	turnBusy(holder: LockInfo | undefined): string;
	chatTurnLock(session?: () => ChatSession | undefined): TurnLock;
	/** The chats of this process working right now (a turn, a pending question or permission). */
	readonly working: number;
	peekLock(): Promise<{free: boolean; title?: string}>;
	showRetiredOnce(ctx: Pick<CommandContext, 'print'>): Promise<void>;
	showNoticeOnce(cred: CredentialInfo, ctx: Pick<CommandContext, 'print'>): Promise<void>;
	runDeps(): ChatRunDeps;
};

export const createSessionHub = (
	deps: ClaudeDeps,
	store: ReturnType<typeof createStore>,
	credOpts: CredentialOpts,
	log: Logger,
): SessionHub => {
	const {dataDir, env} = deps;

	let chatsOpen = 0;
	// The turns of this process's chats: the file lock and the control socket are held while any of them works, so
	// another yena sees this one busy, while the chats of the service work side by side (at most MAX_WORKING).
	const turns = new Set<{session: () => ChatSession | undefined}>();
	let shared: TurnLock | undefined;
	const workingSessions = (): ChatSession[] => [...turns].flatMap(t => {
		const s = t.session();
		return s && s.state !== 'closed' ? [s] : [];
	});

	const hub: SessionHub = {
		store,
		credOpts,
		log,
		get chatOpen() {
			return chatsOpen > 0;
		},
		get working() {
			return turns.size;
		},
		askRunning: false,
		askAbort: undefined,
		openSession: undefined,
		open: new Map(),
		hostedSession: undefined,
		forgetOpenRule: undefined,
		applyOpenChat: undefined,
		setOpenTier: undefined,
		refreshOpenPin: undefined,
		openKeyOnly: false,
		onRulesChanged: undefined,

		sessionsDir: () => {
			if (!deps.sessionDir) return undefined;
			try {
				return deps.sessionDir();
			} catch (err) {
				log.warn('session directory unavailable', {error: errClass(err)});
				return undefined;
			}
		},

		busyMessage: holder => {
			if (!holder) return 'A session is starting. Wait a moment or run "chat sessions".';
			const what = holder.sessionId ? `${holder.kind} ${holder.sessionId.slice(0, 8)}` : holder.kind;
			return `A session is running (${what} since ${clockTime(holder.startedAt)}). Wait for it or run "chat stop".`;
		},

		localStatus: (kind, startedAt) => {
			const open = hub.openSession;
			const s = kind === 'chat' && open && open.state !== 'closed' ? open : undefined;
			const pending = s?.pendingPermissions.length ?? 0;
			const id = s?.sessionId;
			return {
				kind,
				where: 'local',
				state: pending > 0 ? 'waiting-permission' : kind === 'ask' || s?.state === 'running' ? 'running' : 'idle',
				startedAt,
				pending,
				queued: 0,
				attached: true,
				...(s?.title && {title: s.title}),
				...(id && {sessionId8: id.slice(0, 8)}),
			};
		},

		claimBusy: kind => {
			if (kind === 'chat') chatsOpen++;
			else hub.askRunning = true;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				if (kind === 'chat') chatsOpen = Math.max(0, chatsOpen - 1);
				else hub.askRunning = false;
			};
		},

		tryAcquire: kind => {
			if (hub.askRunning) throw new Error('An ask is already running');
			if (kind === 'chat' && hub.chatOpen) throw new Error('A chat is already open');
			const dir = hub.sessionsDir();
			let lock: SessionLock | undefined;
			if (dir) {
				try {
					const got = acquireLock({dir, kind, where: 'local', log});
					if (!got.ok) return {ok: false, ...(got.holder && {holder: got.holder}), ...(got.unknown && {unknown: true as const})};
					lock = got.lock;
				} catch (err) {
					log.warn('session lock unavailable', {error: errClass(err)});
				}
			}
			const unbusy = hub.claimBusy(kind);
			let released = false;
			let server: ControlServer | undefined;
			if (dir && lock) {
				const held = lock;
				const syncId = (): void => {
					const id = kind === 'chat' ? hub.openSession?.sessionId : undefined;
					if (id && isSessionId(id) && id !== held.info.sessionId) held.update({sessionId: id});
				};
				void serveControl({
					dir,
					log,
					handlers: {
						status: () => {
							syncId();
							return hub.localStatus(kind, held.info.startedAt);
						},
						stop: async () => {
							if (kind === 'ask') return hub.askAbort?.();
							await hub.openSession?.interrupt().catch(() => {});
							// Closing the session ends the chat view, which watches for it.
							hub.openSession?.close();
						},
					},
				}).then(
					s => {
						if (released) void s.close();
						else {
							server = s;
							held.update({socket: s.path});
						}
					},
					err => log.warn('control socket unavailable', {error: errClass(err)}),
				);
			}
			return {
				ok: true,
				release: () => {
					if (released) return;
					released = true;
					unbusy();
					void server?.close();
					lock?.release();
				},
			};
		},

		acquireShared: kind => {
			const got = hub.tryAcquire(kind);
			if (!got.ok) throw new Error(hub.busyMessage(got.holder));
			return got.release;
		},

		acquireAsk: async () => {
			const got = hub.tryAcquire('ask');
			if (got.ok) return got.release;
			const dir = hub.sessionsDir();
			const status = dir && got.holder ? await queryStatus(dir, 500).catch(() => undefined) : undefined;
			const title = status?.title ? makeScrub(s => s)(status.title).slice(0, 80) : '';
			throw new Error(title ? `A session is running (${title}). Wait for it or run "chat stop".` : hub.busyMessage(got.holder));
		},

		routeChat: req => {
			if (hub.askRunning) throw new Error('An ask is already running');
			if (chatsOpen >= MAX_OPEN) throw new Error(`${MAX_OPEN} chats are open here, the most at once; end one first`);
			const dir = hub.sessionsDir();
			if (dir) {
				let seen: ReturnType<typeof readHolder> = {};
				try {
					seen = readHolder(dir);
				} catch (err) {
					log.warn('session lock unreadable', {error: errClass(err)});
				}
				// The lock of this process's own working chats: another chat opens beside them.
				const h = seen.holder && !(seen.holder.where === 'local' && seen.holder.pid === process.pid && turns.size > 0) ? seen.holder : undefined;
				if (h) {
					if (req.attach && h.where === 'runner' && h.kind === 'chat' && h.socket) {
						return {kind: 'attach', socketPath: runnerSocketPath(dir), release: hub.claimBusy('chat')};
					}
					return {kind: 'wait', message: hub.busyMessage(h)};
				}
				if (seen.unknown) return {kind: 'wait', message: hub.busyMessage(undefined)};
				if (req.keep && deps.spawnRunner) return {kind: 'spawn', sessionDir: dir, release: hub.claimBusy('chat')};
			}
			return {kind: 'local', release: hub.claimBusy('chat')};
		},

		turnBusy: holder =>
			`${hub.busyMessage(holder).replace(/ Wait for it or run "chat stop"\.$/, '')} Your message stays in the input; send it when that session is done.`,

		chatTurnLock: session => {
			const entry = {session: session ?? (() => hub.openSession)};
			let held = false;
			return {
				get held() {
					return held;
				},
				acquire() {
					if (held) return;
					if (turns.size >= MAX_WORKING) throw new Error(`${MAX_WORKING} chats are working right now, the most at once. Your message stays in the input; send it when one of them is done.`);
					if (turns.size === 0) {
						const lock = createTurnLock({
							dir: hub.sessionsDir(),
							kind: 'chat',
							where: 'local',
							sessionId: () => workingSessions()[0]?.sessionId,
							status: startedAt => {
								const all = workingSessions();
								const pending = all.reduce((n, s) => n + s.pendingPermissions.length, 0);
								const first = all[0];
								const id = first?.sessionId;
								return {
									kind: 'chat',
									where: 'local',
									state: pending > 0 ? 'waiting-permission' : all.some(s => s.state === 'running') ? 'running' : 'idle',
									startedAt,
									pending,
									queued: 0,
									attached: true,
									...(first?.title && {title: all.length > 1 ? `${first.title} (+${all.length - 1})` : first.title}),
									...(id && {sessionId8: id.slice(0, 8)}),
								};
							},
							stop: async () => {
								await Promise.all(workingSessions().map(s => s.interrupt().catch(() => {})));
							},
							busy: hub.turnBusy,
							log,
						});
						lock.acquire();
						shared = lock;
					}
					turns.add(entry);
					held = true;
				},
				release() {
					if (!held) return;
					held = false;
					turns.delete(entry);
					if (turns.size === 0) {
						shared?.release();
						shared = undefined;
					}
				},
			};
		},

		peekLock: async () => {
			const dir = hub.sessionsDir();
			if (!dir) return {free: true};
			let seen: ReturnType<typeof readHolder>;
			try {
				seen = readHolder(dir);
			} catch {
				return {free: false};
			}
			const h = seen.holder;
			if (!h) return seen.unknown ? {free: false} : {free: true};
			const status = await queryStatus(dir, 500).catch(() => undefined);
			const title = status?.title ?? (h.sessionId ? `${h.kind} ${h.sessionId.slice(0, 8)}` : h.kind);
			return {free: false, title: makeScrub(s => s)(title).slice(0, 80)};
		},

		showRetiredOnce: async ctx => {
			let record;
			try {
				record = await (deps.loadRetired ?? loadRetiredCredentials)(dataDir);
			} catch (err) {
				log.warn('retired credentials record unavailable', {errClass: errClass(err)});
				return;
			}
			if (!record || (await store.read()).retiredNoticeAt === record.at) return;
			ctx.print(
				`yena no longer stores Claude logins or subscription tokens (Anthropic's rules: sign-in to a Claude account must complete through Claude Code's own flow). Removed from the account module: ${record.logins} login(s), ${record.tokens} token(s). The Claude Code login in use stays; "claude auth login" signs in to another account. A usage limit now ends the turn; yena no longer switches accounts on its own ("claude auth use <account>" picks one).`,
			);
			await store.update({retiredNoticeAt: record.at});
		},

		showNoticeOnce: async (cred, ctx) => {
			await hub.showRetiredOnce(ctx);
			if (!isSubscription(cred)) return;
			if (((await store.read()).subscriptionNotice ?? 0) >= SUBSCRIPTION_NOTICE_VERSION) return;
			ctx.print(SUBSCRIPTION_NOTICE);
			await store.update({subscriptionNotice: SUBSCRIPTION_NOTICE_VERSION});
		},

		runDeps: () => ({
			dataDir,
			env,
			moduleDir: deps.moduleDir,
			log,
			loadChatQuery:
				deps.loadChatQuery ??
				(async () => {
					throw new Error('The chat is not available in this build');
				}),
			...(deps.loadConsoleSdk && {loadConsoleSdk: deps.loadConsoleSdk}),
			...(deps.shellTmp && {shellTmp: deps.shellTmp}),
			registerAbort: deps.registerAbort,
			store,
			showNoticeOnce: hub.showNoticeOnce,
			...(credOpts.probeLogin && {probeLogin: credOpts.probeLogin}),
			isMissingModule,
			vault: vaultOf(credOpts),
			...(deps.redactExtra && {redactExtra: deps.redactExtra}),
			route: hub.routeChat,
			turnLock: hub.chatTurnLock,
			peek: hub.peekLock,
			...(deps.spawnRunner && {spawnRunner: deps.spawnRunner}),
			...deps.chatTiming,
			onRulesChanged: () => hub.onRulesChanged?.(),
			acquire: () => hub.acquireShared('chat'),
		}),
	};

	return hub;
};
