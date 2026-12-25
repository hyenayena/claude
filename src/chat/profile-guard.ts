import type {AgentDefinition} from '@anthropic-ai/claude-agent-sdk';
import type {Logger} from '../../../../src/api.js';
import {AGENT_TOOLS, SPAWN_TOOLS, createTableLog, dropCalls, newTracker, trackEvent, type ChatEvent, type ChatProfile, type TableEntry} from '../deps/chat.js';
import type {TierMap} from './tiers.js';

export const DEFAULT_TURN_AGENT_CALLS = 3;
export const PERSONAS_HAVE_NO_TOOLS = 'Personas have no tools';
const PERSONA_MAX_TURNS = 3;
const STRIPPED_OPTIONS = ['model', 'effort', 'mode', 'isolation'];
export const WAIT_FOR_USER = "Wait for the user's message";

export type GuardVerdict =
	| {kind: 'allow'}
	| {kind: 'deny'; reason: string}
	| {kind: 'rewrite'; input: Record<string, unknown>};

export type ProfileGuard = {
	observe: (event: ChatEvent) => void;
	inputFor: (tool: string, input: Record<string, unknown>) => Record<string, unknown> | undefined;
	preToolUse: (tool: string, input: Record<string, unknown>, agentId?: string) => GuardVerdict;
	canUse: (tool: string, input: Record<string, unknown>, agentId?: string) => string | undefined;
};

export const profileAgents = (profile: ChatProfile, map: TierMap): Record<string, AgentDefinition> =>
	Object.fromEntries(
		Object.entries(profile.agents).map(([name, agent]) => [
			name,
			{
				description: agent.description,
				prompt: agent.prompt,
				tools: [],
				disallowedTools: ['mcp__*'],
				model: map[agent.tier ?? 'light'].model,
				maxTurns: PERSONA_MAX_TURNS,
			},
		]),
	);

export const createProfileGuard = (profile: ChatProfile, log?: Logger, earlier?: readonly TableEntry[]): ProfileGuard => {
	const names = Object.keys(profile.agents);
	const limit = profile.turnAgentCalls ?? DEFAULT_TURN_AGENT_CALLS;
	const labels = Object.fromEntries(Object.entries(profile.agents).map(([name, a]) => [name, a.label]));
	let calls = 0;
	let tracker = newTracker(profile);
	const table = createTableLog(profile, earlier);
	let asked = false;
	// Personas called since the user message and those whose line came back: with the same input a second call only repeats the line.
	let called = new Set<string>();
	let answered = new Set<string>();

	const addressee = (tool: string, input: Record<string, unknown>): string | undefined => {
		const key = SPAWN_TOOLS.has(tool) ? input.subagent_type : tool === 'SendMessage' ? input.to : undefined;
		return typeof key === 'string' && names.includes(key) ? key : undefined;
	};

	const compose = (tool: string, input: Record<string, unknown>): Record<string, string> | undefined => {
		if (profile.agentInput !== 'turn') return undefined;
		const to = addressee(tool, input);
		if (to === undefined) return undefined;
		// Agent starts a new subagent, which remembers nothing; SendMessage goes to the one that heard the earlier calls.
		const text = table.input(to, SPAWN_TOOLS.has(tool));
		if (text === undefined) return undefined;
		log?.debug('profile agent input', {tool, chars: text.length});
		return {[SPAWN_TOOLS.has(tool) ? 'prompt' : 'message']: text};
	};

	const staticDenial = (tool: string, input: Record<string, unknown>, agentId: string | undefined): string | undefined => {
		if (agentId !== undefined) return PERSONAS_HAVE_NO_TOOLS;
		const listed = profile.mainTools.includes(tool) || (SPAWN_TOOLS.has(tool) && profile.mainTools.some(t => SPAWN_TOOLS.has(t)));
		if (!listed) return `This chat's tools are limited to ${profile.mainTools.join(', ')}`;
		if (SPAWN_TOOLS.has(tool) && !(typeof input.subagent_type === 'string' && names.includes(input.subagent_type))) {
			return `Only these agents are available: ${names.join(', ')}`;
		}
		if (tool === 'SendMessage' && !(typeof input.to === 'string' && names.includes(input.to))) {
			return `Only these agents are available: ${names.join(', ')}`;
		}
		return undefined;
	};

	return {
		observe: event => {
			if (event.type === 'sent') {
				calls = 0;
				asked = true;
				table.sent(event.text, event.context);
				called = new Set();
				answered = new Set();
			} else if (event.type === 'ui') {
				const failed = event.event.kind === 'tool-result' && event.event.isError ? tracker.calls.get(event.event.toolUseId)?.persona : undefined;
				if (failed !== undefined) table.forget(failed);
				const step = trackEvent(tracker, event.event);
				tracker = step.t;
				for (const line of step.lines) table.line(line.agent, line.text);
				for (const line of step.lines) if (called.has(line.agent)) answered.add(line.agent);
			} else if (event.type === 'turn-end' && event.outcome === 'interrupted') {
				tracker = dropCalls(tracker);
			}
		},
		inputFor: (tool, input) => {
			const patch = compose(tool, input);
			return patch && {...input, ...patch};
		},
		preToolUse: (tool, input, agentId) => {
			const denial = staticDenial(tool, input, agentId);
			if (denial !== undefined) return {kind: 'deny', reason: denial};
			if (!AGENT_TOOLS.has(tool)) return {kind: 'allow'};
			if (profile.agentInput === 'turn' && !asked) return {kind: 'deny', reason: WAIT_FOR_USER};
			const to = addressee(tool, input);
			if (profile.agentInput === 'turn' && to !== undefined && answered.has(to)) {
				return {kind: 'deny', reason: `${labels[to]} already answered this message; do not call them again before the user writes`};
			}
			if (calls >= limit) {
				return {kind: 'deny', reason: `The limit of ${limit} agent calls for this message is reached; answer the user now`};
			}
			calls++;
			if (to !== undefined) called.add(to);
			if (!SPAWN_TOOLS.has(tool)) {
				const patch = compose(tool, input);
				return patch ? {kind: 'rewrite', input: {...input, ...patch}} : {kind: 'allow'};
			}
			const next: Record<string, unknown> = {...input, name: input.subagent_type, run_in_background: false};
			for (const key of STRIPPED_OPTIONS) delete next[key];
			return {kind: 'rewrite', input: {...next, ...compose(tool, input)}};
		},
		canUse: staticDenial,
	};
};
