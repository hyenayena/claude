import {AGENT_TOOLS, SPAWN_TOOLS} from '../deps/chat.js';
import {CHAT_TOOLS} from '../policy.js';
import {POLICY_DENY} from './permission.js';

export type AgentGuard = (tool: string, input: Record<string, unknown>, agentId?: string) => string | undefined;

/** A chat that has a list of agents calls only those, and they get no tool it does not have itself. */
export function createAgentGuard(agents: readonly string[], tools: readonly string[]): AgentGuard {
	const closed = new Set(CHAT_TOOLS.filter(t => !tools.includes(t)));
	return (tool, input, agentId) => {
		if (SPAWN_TOOLS.has(tool)) {
			if (agents.length === 0) return 'This chat calls no agents; do the work yourself or give it through yena';
			const type = input.subagent_type;
			return typeof type === 'string' && agents.includes(type) ? undefined : `This chat may call only these agents: ${agents.join(', ')}`;
		}
		return agentId !== undefined && closed.has(tool) ? `${tool} is not among the tools this work was given` : undefined;
	};
}

export function agentDenial(toolName: string, input: Record<string, unknown>): string | undefined {
	if (!AGENT_TOOLS.has(toolName)) return undefined;
	if (input.isolation !== undefined && input.isolation !== null && input.isolation !== '') return POLICY_DENY.isolation;
	return undefined;
}
