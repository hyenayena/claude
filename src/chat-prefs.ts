import type {Options} from '@anthropic-ai/claude-agent-sdk';
import type {Logger, Setting, SettingInline, SettingOption} from '../../../src/api.js';
import {DEFAULT_TIERS, TIER_MODELS, TIER_STATE_KEYS, type TierModel} from './chat/tiers.js';
import {TIERS, type Tier} from './deps/chat.js';
import type {ClaudeState} from './types.js';

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const OUTPUT_STYLES = ['Explanatory', 'Learning'] as const;

export type Effort = (typeof EFFORTS)[number];
export type OutputStyle = (typeof OUTPUT_STYLES)[number];

// Claude Code compacts only near the model's window (1M on Opus), so long chats reread up to 800K tokens on every call.
export const COMPACT_AT_DEFAULT = 160_000;
export const COMPACT_AT_VALUES = [100_000, 160_000, 200_000, 300_000, 500_000] as const;
export const isCompactAt = (v: unknown): v is number => COMPACT_AT_VALUES.includes(v as (typeof COMPACT_AT_VALUES)[number]);

export type ChatTuning = {
	effort?: Effort;
	compactAt?: number;
	allSkills?: true;
	thinking?: 'disabled';
	fastMode?: true;
	outputStyle?: OutputStyle;
	noMcp?: true;
	hooks?: true;
};

export type LivePatch = {
	model?: string | null;
	effort?: Effort | null;
	thinking?: 'disabled' | null;
	fastMode?: boolean;
	outputStyle?: OutputStyle | null;
};

export function livePatch(key: string, value: string): LivePatch | undefined {
	switch (key) {
		case 'chatModel':
			return {model: value === '' ? null : value};
		case 'chatEffort':
			return {effort: isEffort(value) ? value : null};
		case 'chatThinking':
			return {thinking: value === 'disabled' ? 'disabled' : null};
		case 'chatFastMode':
			return {fastMode: value === 'on'};
		case 'chatOutputStyle':
			return {outputStyle: isOutputStyle(value) ? value : null};
		default:
			return undefined;
	}
}

export function withPatch(cur: {model?: string; tuning: ChatTuning}, patch: LivePatch): {model?: string; tuning: ChatTuning} {
	const tuning: ChatTuning = {...cur.tuning};
	let model = cur.model;
	if (patch.model !== undefined) model = patch.model ?? undefined;
	if (patch.effort !== undefined) {
		if (patch.effort) tuning.effort = patch.effort;
		else delete tuning.effort;
	}
	if (patch.thinking !== undefined) {
		if (patch.thinking) tuning.thinking = patch.thinking;
		else delete tuning.thinking;
	}
	if (patch.fastMode !== undefined) {
		if (patch.fastMode) tuning.fastMode = true;
		else delete tuning.fastMode;
	}
	if (patch.outputStyle !== undefined) {
		if (patch.outputStyle) tuning.outputStyle = patch.outputStyle;
		else delete tuning.outputStyle;
	}
	return {...(model !== undefined && {model}), tuning};
}

export const isEffort = (v: unknown): v is Effort => EFFORTS.includes(v as Effort);
export const isOutputStyle = (v: unknown): v is OutputStyle => OUTPUT_STYLES.includes(v as OutputStyle);

export function tuningFromState(state: ClaudeState): ChatTuning {
	return {
		...(state.chatEffort && {effort: state.chatEffort}),
		...(state.chatThinking && {thinking: state.chatThinking}),
		...(state.chatFastMode && {fastMode: true as const}),
		...(state.chatOutputStyle && {outputStyle: state.chatOutputStyle}),
		...(state.chatMcp === 'off' && {noMcp: true as const}),
		...(state.chatHooks === 'on' && {hooks: true as const}),
		...(state.chatCompactAt !== 'auto' && {compactAt: state.chatCompactAt ?? COMPACT_AT_DEFAULT}),
		...(state.chatSkills === 'all' && {allSkills: true as const}),
	};
}

export function applyTuning(options: Options, tuning: ChatTuning | undefined): Options {
	const next: Options = {...options};
	if (!tuning?.noMcp) next.strictMcpConfig = false;
	if (tuning?.hooks) {
		const base = typeof next.settings === 'object' && next.settings !== null ? next.settings : {};
		next.settings = {...base, disableAllHooks: false};
	}
	if (!tuning) return next;
	if (tuning.effort) next.effort = tuning.effort;
	if (tuning.thinking === 'disabled') next.thinking = {type: 'disabled'};
	if (tuning.fastMode || tuning.outputStyle || tuning.compactAt !== undefined) {
		const base = typeof next.settings === 'object' && next.settings !== null ? next.settings : {};
		next.settings = {
			...base,
			...(tuning.fastMode && {fastMode: true}),
			...(tuning.outputStyle && {outputStyle: tuning.outputStyle}),
			...(tuning.compactAt !== undefined && {autoCompactWindow: tuning.compactAt}),
		};
	}
	return next;
}

export const MODEL_OPTIONS: SettingOption[] = [
	{value: '', label: 'Default', description: 'the account default'},
	{value: 'claude-fable-5-1', label: 'Fable 5.1'},
	{value: 'opus', label: 'Opus', description: 'latest Opus'},
	{value: 'sonnet', label: 'Sonnet', description: 'latest Sonnet'},
	{value: 'haiku', label: 'Haiku', description: 'latest Haiku'},
];

type PrefKey =
	| 'chatModel'
	| 'chatEffort'
	| 'chatThinking'
	| 'chatFastMode'
	| 'chatOutputStyle'
	| 'chatMcp'
	| 'chatHooks'
	| 'chatSandbox'
	| 'chatCompactAt'
	| 'chatSkills'
	| 'chatRouter'
	| 'chatClassifier'
	| (typeof TIER_STATE_KEYS)[Tier]['model']
	| (typeof TIER_STATE_KEYS)[Tier]['effort'];

type Store = {read: () => Promise<ClaudeState>; update: (patch: Partial<ClaudeState>) => Promise<unknown>};

type PrefSpec = {
	key: PrefKey;
	label: string;
	description: string;
	options: SettingOption[];
	inline?: SettingInline;
	parse: (value: string) => ClaudeState[PrefKey];
	show: (state: ClaudeState) => string;
	newChatsOnly?: true;
};

const fromOptions = <T extends string>(options: SettingOption[], value: string): T | undefined => {
	if (!options.some(o => o.value === value)) throw new Error('Unknown option');
	return value === '' ? undefined : (value as T);
};

const EFFORT_OPTIONS: SettingOption[] = [
	{value: '', label: 'Default', description: 'the model default'},
	...EFFORTS.map(e => ({value: e, label: e[0]!.toUpperCase() + e.slice(1)})),
];
const THINKING_OPTIONS: SettingOption[] = [
	{value: '', label: 'Adaptive', description: 'yena decides when to think'},
	{value: 'disabled', label: 'Off'},
];
const FAST_OPTIONS: SettingOption[] = [
	{value: '', label: 'Off'},
	{value: 'on', label: 'On', description: 'faster output on supported models'},
];
const MCP_OPTIONS: SettingOption[] = [
	{value: '', label: 'On', description: 'servers from the Claude Code config; each call asks'},
	{value: 'off', label: 'Off'},
];
const HOOK_OPTIONS: SettingOption[] = [
	{value: '', label: 'Off'},
	{value: 'on', label: 'On', description: 'hooks from settings files run (yena\'s path policy stays)'},
];
const SANDBOX_OPTIONS: SettingOption[] = [
	{value: '', label: 'On', description: 'Bash runs in bubblewrap; with no working sandbox Bash is off'},
	{value: 'off', label: 'Off', description: 'Bash runs directly: it can reach yena\'s secrets and act as you'},
];
const COMPACT_OPTIONS: SettingOption[] = [
	{value: '', label: `${COMPACT_AT_DEFAULT / 1000}k`, description: 'default'},
	...COMPACT_AT_VALUES.filter(v => v !== COMPACT_AT_DEFAULT).map(v => ({value: String(v), label: `${v / 1000}k`})),
	{value: 'auto', label: 'Model window', description: "Claude Code's own point, near the model's window"},
];
const SKILL_OPTIONS: SettingOption[] = [
	{value: '', label: 'yena', description: 'the md hub skills and commands plus code-review, simplify, security-review and claude-api'},
	{value: 'all', label: 'All', description: 'every skill Claude Code finds, account and bundled ones included'},
];
const ROUTER_OPTIONS: SettingOption[] = [
	{value: '', label: 'Off'},
	{value: 'on', label: 'On', description: 'light work on cheaper models, hard work on stronger ones'},
];
const CLASSIFIER_OPTIONS: SettingOption[] = [
	{value: '', label: 'On', description: 'a light model rates every message'},
	{value: 'off', label: 'Off', description: 'tiers change only with "claude tier"'},
];
const TIER_MODEL_OPTIONS: SettingOption[] = TIER_MODELS.map(m => ({value: m, label: m}));
const TIER_EFFORT_OPTIONS: SettingOption[] = EFFORTS.map(e => ({value: e, label: e}));
const unlessDefault = <T>(value: T | undefined, fallback: T | undefined): T | undefined => (value === fallback ? undefined : value);
const tierLabel = (t: Tier): string => t[0]!.toUpperCase() + t.slice(1);

function tierSpecs(): PrefSpec[] {
	return TIERS.flatMap((t): PrefSpec[] => [
		{
			key: TIER_STATE_KEYS[t].model,
			label: `${tierLabel(t)} tier: model`,
			description: `The model of the ${t} tier when the model router is on`,
			options: TIER_MODEL_OPTIONS,
			inline: {row: t, section: 'Model tiers'},
			parse: v => unlessDefault(fromOptions<TierModel>(TIER_MODEL_OPTIONS, v), DEFAULT_TIERS[t].model),
			show: s => s[TIER_STATE_KEYS[t].model] ?? DEFAULT_TIERS[t].model,
		},
		{
			key: TIER_STATE_KEYS[t].effort,
			label: `${tierLabel(t)} tier: effort`,
			description: `The effort of the ${t} tier when the model router is on`,
			options: TIER_EFFORT_OPTIONS,
			inline: {row: t, section: 'Model tiers'},
			parse: v => (v === '' ? undefined : unlessDefault(fromOptions<Effort>(TIER_EFFORT_OPTIONS, v), DEFAULT_TIERS[t].effort)),
			show: s => s[TIER_STATE_KEYS[t].effort] ?? DEFAULT_TIERS[t].effort ?? '',
		},
	]);
}

const STYLE_OPTIONS: SettingOption[] = [
	{value: '', label: 'Default'},
	{value: 'Explanatory', label: 'Explanatory', description: 'explains its choices'},
	{value: 'Learning', label: 'Learning', description: 'leaves parts for you to write'},
];

export type ChatSettingsHooks = {
	applyLive?: (patch: LivePatch) => void;
};

export function chatSettings(
	store: Store,
	isModelId: (v: string) => boolean,
	log: Logger,
	hooks: ChatSettingsHooks = {},
): Setting[] {
	const specs: PrefSpec[] = [
		{
			key: 'chatRouter',
			label: 'Model router',
			description: 'Picks the model of the chat and its agents by tier',
			options: ROUTER_OPTIONS,
			parse: v => fromOptions<'on'>(ROUTER_OPTIONS, v),
			show: s => s.chatRouter ?? '',
		},
		{
			key: 'chatClassifier',
			label: 'Task classifier',
			description: 'A light model rates each message; only with the model router on',
			options: CLASSIFIER_OPTIONS,
			parse: v => fromOptions<'off'>(CLASSIFIER_OPTIONS, v),
			show: s => s.chatClassifier ?? '',
		},
		...tierSpecs(),
		{
			key: 'chatModel',
			label: 'Chat model',
			description: 'The model yena answers with, used when the model router is off or the chat is not routed',
			options: MODEL_OPTIONS,
			parse: v => {
				if (v !== '' && !isModelId(v)) throw new Error('Invalid model id');
				return v === '' ? undefined : v;
			},
			show: s => s.chatModel ?? '',
		},
		{
			key: 'chatEffort',
			label: 'Effort',
			description: 'How much effort yena puts into answers, used when the model router is off or the chat is not routed',
			options: EFFORT_OPTIONS,
			parse: v => fromOptions<Effort>(EFFORT_OPTIONS, v),
			show: s => s.chatEffort ?? '',
		},
		{
			key: 'chatThinking',
			label: 'Thinking',
			description: 'Extended thinking',
			options: THINKING_OPTIONS,
			parse: v => fromOptions<'disabled'>(THINKING_OPTIONS, v),
			show: s => s.chatThinking ?? '',
		},
		{
			key: 'chatFastMode',
			label: 'Fast mode',
			description: 'Faster output at a higher price',
			options: FAST_OPTIONS,
			parse: v => (fromOptions(FAST_OPTIONS, v) ? true : undefined),
			show: s => (s.chatFastMode ? 'on' : ''),
		},
		{
			key: 'chatOutputStyle',
			label: 'Output style',
			description: 'How yena writes its answers',
			options: STYLE_OPTIONS,
			parse: v => fromOptions<OutputStyle>(STYLE_OPTIONS, v),
			show: s => s.chatOutputStyle ?? '',
		},
		{
			key: 'chatMcp',
			label: 'MCP servers',
			description: 'Tools from MCP servers configured for Claude Code',
			newChatsOnly: true,
			options: MCP_OPTIONS,
			parse: v => fromOptions<'off'>(MCP_OPTIONS, v),
			show: s => s.chatMcp ?? '',
		},
		{
			key: 'chatHooks',
			label: 'Settings hooks',
			description: 'Hooks from Claude Code settings files',
			newChatsOnly: true,
			options: HOOK_OPTIONS,
			parse: v => fromOptions<'on'>(HOOK_OPTIONS, v),
			show: s => s.chatHooks ?? '',
		},
		{
			key: 'chatSandbox',
			label: 'Bash sandbox',
			description: 'Runs Bash in bubblewrap: writes only to trusted places, no secrets and no way to yena\'s service',
			newChatsOnly: true,
			options: SANDBOX_OPTIONS,
			parse: v => fromOptions<'off'>(SANDBOX_OPTIONS, v),
			show: s => s.chatSandbox ?? '',
		},
		{
			key: 'chatCompactAt',
			label: 'Compact at',
			description: 'Context size in tokens at which the chat and its agents compact their history; a smaller one costs fewer tokens per call',
			newChatsOnly: true,
			options: COMPACT_OPTIONS,
			parse: v => {
				const picked = fromOptions<string>(COMPACT_OPTIONS, v);
				return picked === undefined || picked === 'auto' ? picked : Number(picked);
			},
			show: s => (s.chatCompactAt === undefined ? '' : String(s.chatCompactAt)),
		},
		{
			key: 'chatSkills',
			label: 'Skills',
			description: 'Which skills the chat lists to the model; every listed skill costs context on every call',
			newChatsOnly: true,
			options: SKILL_OPTIONS,
			parse: v => fromOptions<'all'>(SKILL_OPTIONS, v),
			show: s => s.chatSkills ?? '',
		},
	];
	return specs.map(spec => ({
		key: spec.key,
		label: spec.label,
		description: `${spec.description}; ${spec.newChatsOnly ? 'applies to new chats' : 'applies now and to new chats'}`,
		options: spec.options,
		...(spec.inline && {inline: spec.inline}),
		get: async () => spec.show(await store.read()),
		set: async value => {
			const stored = spec.parse(value);
			await store.update({[spec.key]: stored});
			log.info('chat setting set', {key: spec.key, value: value === '' ? 'default' : value});
			const patch = livePatch(spec.key, value);
			if (patch) hooks.applyLive?.(patch);
		},
	}));
}
