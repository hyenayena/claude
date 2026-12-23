import type {HookCallback, HookJSONOutput} from '@anthropic-ai/claude-agent-sdk';
import {ALIAS_TEXT, aliasTarget, hubInstructions, type Alias} from '../instructions.js';
import {agentFiles, readAgentFile} from './agent-defs.js';

// Claude Code checks the file of an Edit or Write (that it is there, that no rule closes CLAUDE.md) before any hook could
// turn the path, so the call fails; this names the file.
export function editHint(alias: Alias, cwd: string): HookCallback {
	return async input => {
		if (input.hook_event_name !== 'PostToolBatch') return {continue: true};
		for (const call of input.tool_calls) {
			if (call.tool_name !== 'Edit' && call.tool_name !== 'Write') continue;
			const target = aliasTarget(alias, cwd, (call.tool_input as {file_path?: unknown} | undefined)?.file_path);
			if (target === undefined || !JSON.stringify(call.tool_response ?? '').includes('tool_use_error')) continue;
			return {hookSpecificOutput: {hookEventName: 'PostToolBatch', additionalContext: ALIAS_TEXT.edit(target)}};
		}
		return {continue: true};
	};
}

// Claude Code gives these none of the instruction files.
const BARE_AGENTS = new Set(['Explore', 'Plan']);

async function omits(type: string, dirs: readonly string[]): Promise<boolean> {
	if (BARE_AGENTS.has(type)) return true;
	for (const dir of dirs) {
		for (const file of await agentFiles(dir)) {
			const r = await readAgentFile(file);
			if ('file' in r && r.file.name === type) return r.file.omitClaudeMd === true;
		}
	}
	return false;
}

// Claude Code cuts what one hook adds at about 10,000 characters, so the text goes in parts, a hook for each.
const PART = 9_000;
const PARTS = 8;

// The system prompt reaches only the main chat; its subagents get the instructions here.
export function subagentInstructions(hub: string, agentDirs: readonly string[]): HookCallback[] {
	return Array.from({length: PARTS}, (_, n): HookCallback => async (input): Promise<HookJSONOutput> => {
		if (input.hook_event_name !== 'SubagentStart') return {continue: true};
		const text = hubInstructions(hub);
		if (text === undefined || text.length <= n * PART || (await omits(input.agent_type, agentDirs))) return {continue: true};
		const count = Math.min(PARTS, Math.ceil(text.length / PART));
		const part = text.slice(n * PART, (n + 1) * PART);
		return {hookSpecificOutput: {hookEventName: 'SubagentStart', additionalContext: count === 1 ? part : `(instructions, part ${n + 1} of ${count})\n${part}`}};
	});
}
