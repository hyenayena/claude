import type {Options} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../../src/api.js';
import type {Effort} from '../../chat-prefs.js';
import type {ChatMode, Clock, RouteInfo, Tier} from '../../deps/chat.js';
import type {ChatQueryFn} from '../../types.js';
import type {PermissionPrompter} from '../permission.js';
import type {CacheInfo} from '../router.js';

export type ChatSessionOptions = {
	query: ChatQueryFn;
	buildOptions: (abortController: AbortController, resume: string | undefined, prompter: PermissionPrompter) => Options;
	redact: (s: string) => string;
	timeoutMs?: number;
	graceMs?: number;
	initialResume?: string;
	initialMode?: ChatMode;
	savedApprovals?: readonly string[];
	onRemember?: (key: string) => void;
	log?: Logger;
	clock?: Clock;
	turnLock?: {acquire(): void; release(): void};
	idleCloseMs?: number;
	// `leaving`: tokens that leave the context anyway once the cache is cold; a chat small enough without them is not compacted.
	idleCompact?: {minTokens: number; afterMs: number; leaving?: () => number};
	preferAccount?: () => boolean;
	// The next message needs a new Claude Code process: what the mode asks for and the history it has are fixed when a process starts.
	respawn?: () => boolean;
	modeProblem?: (mode: ChatMode) => string | undefined;
	spawnedAccount?: () => {account: string; previous: string; reason: 'changed' | 'pinned'} | undefined;
	route?: (p: {text: string; signal: AbortSignal; cache: CacheInfo; started: () => void}) => Promise<RouteResult | undefined>;
	routeGuardMs?: number;
	onReset?: () => void;
	// Runs once on a fresh Claude Code process before its first message goes in; the messages wait for it (at most PREPARE_MS).
	prepare?: () => Promise<void>;
};

export type RouteApply = {model?: string | null; effort?: Effort | null};
export type RouteResult = {apply?: RouteApply; info?: RouteInfo; previous?: Tier; settled?: (applied: boolean) => void};
