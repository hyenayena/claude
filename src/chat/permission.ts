import type {AuditEntry, ChatMode, PermissionDecision, PermissionRequest} from '../deps/chat.js';
import {sanitizeText} from '../deps/core.js';
import type {RulesVerdict} from '../deps/rules.js';

export const sdkPermissionMode = (mode: ChatMode): 'auto' | 'plan' | 'default' =>
	mode === 'auto' || mode === 'plan' ? mode : 'default';

export interface PermissionPrompter {
	readonly mode: ChatMode;
	request(req: PermissionRequest, signal: AbortSignal): Promise<PermissionDecision>;
	hasApproved(key: string): boolean;
	remember(key: string): void;
	audit(entry: AuditEntry): void;
	setMode?(mode: ChatMode): void;
}

// A question or permission waits for the user without a time limit (until the chat ends): the service keeps it while
// no window shows the chat, and the next window that opens the chat asks it.
export const MAX_QUEUE = 16;

export const BASH_TEXT_NOTE =
	'This Bash check matches the command text, so it also refuses commands that only mention the name. To write or change a file whose content mentions it (source, tests, docs), use Edit or Write; to search for it, use Grep. Do not read the protected files themselves.';
export const POLICY_DENY = {
	outside: 'Access to that path is not allowed (outside the project).',
	guard: 'Access to that path is not allowed (protected Claude configuration file).',
	secret: 'Access to that path is not allowed (secret or credential file).',
	readonly:
		'Writing there is not allowed: that project is read-only in this work session. Ask the user which projects the change touches, then run the console command "project isolate <name>" (it asks the user).',
	projectState: `The project module's data (its state decides which projects are writable) is not to be touched. ${BASH_TEXT_NOTE}`,
	image:
		'Writing there is not allowed: this is the read-only yenapi image. A module is changed in a clone of its own and brought in with "mod install <folder>"; yenapi itself in the working copy /workplace/yenapi (ask the user, then "project isolate yenapi"), which runs after "mode dev" and "restart".',
	hostState: `yena's host state (the module overlay, the start mode) is not to be touched from the chat; use the console commands mod and mode. Only its logs folder is readable, with Read or Grep. ${BASH_TEXT_NOTE}`,
	locked: "Writing there is not allowed (yena's Claude data dir). Instructions, agents and skills are edited in the md hub, at its own path.",
	authFiles: `Access to authentication files is blocked. ${BASH_TEXT_NOTE}`,
	procEnv: `Reading process environments is blocked: they hold credentials. ${BASH_TEXT_NOTE}`,
	sshAgent: `Using the host's ssh-agent is blocked. Git in yena repositories goes out through the account set with "account use". ${BASH_TEXT_NOTE}`,
	accountSecrets: `Access to the account module's secrets and keys is blocked. Use the account console commands; they never show secret values. ${BASH_TEXT_NOTE}`,
	privileged:
		'Adding or changing allowed-tools, hooks, permissionMode or mcpServers in a skill, agent or command is not allowed in the chat: it would let tool calls skip the approval prompts. Tell the user the exact change so they can make it by hand.',
	background: 'Background execution is not available in the chat.',
	noSandbox: 'Bash is off in this chat: its sandbox cannot start, and commands never run without it. Tell the user; the file tools still work',
	sandbox: 'The Bash sandbox could not be updated to the current project isolation, so the command was not run. Try again.',
	isolation: 'Running an agent in a worktree or remotely is not available in the chat; make a separate copy with the console command "project worktree add <project> <branch>" and give the agent its path.',
	invalidInput: 'The tool input is invalid.',
	unknownTool: 'That tool is not available in the chat.',
	rulesBash: `That command names a path the rules close. Only the paths listed are closed, not the folders around them: leave that path out and go on (a command that works in its folder runs). ${BASH_TEXT_NOTE}`,
	rulesBashAsk: 'That file is changed only through Edit/Write, which ask the user; Bash cannot write it.',
	notGiven: 'That project or knowledge folder was not given to you with the work. Do not look for a way around: if the work needs it, name the folder in your report and say why.',
	rulesFile: '.yenarules and project rules files are changed only by the user, by hand; tell the user the exact change.',
} as const;

const SHOWN_MAX = 300;

export function rulesDenied(v: RulesVerdict | undefined, op: 'read' | 'write'): string {
	if (v?.malformed) {
		const m = v.malformed;
		const at = m.line === undefined ? '' : ` line ${m.line}`;
		return `Access to that path is not allowed: ${sanitizeText(m.file, SHOWN_MAX)}${at}: ${sanitizeText(m.problem, SHOWN_MAX)}; everything in its folder is closed until the user fixes it.`;
	}
	if (v?.kind === 'rules-file') return POLICY_DENY.rulesFile;
	if (v?.kind === 'not-given') return POLICY_DENY.notGiven;
	const label = sanitizeText(v?.label ?? 'A rules file', SHOWN_MAX);
	const section = v?.section ?? (op === 'read' ? 'deny read' : 'deny write');
	return `Access to that path is not allowed: ${label} lists it under [${section}]. Do not work around the refusal; tell the user what you needed.`;
}
export const scratchDenied = (scratch: string): string =>
	`Access to that path is not allowed: Claude Code's temporary folder and /tmp are shared by every chat. Put scratch files and script outputs in this chat's scratch folder, ${scratch} (also $YENA_SCRATCH); Read, Edit and Write work there.`;
export const POLICY_ASK = {
	rulesRead: 'A rules file asks the user before this path is read.',
	rulesWrite: 'A rules file asks the user before this path is changed.',
	projectInstructions: "A project's CLAUDE.md is what every assistant there is told, so the user is asked before each change.",
	rulesBash: 'A rules file asks the user before a path this command names is read or changed.',
} as const;
export const toolUnavailableMessage = (name: string): string =>
	`Tool "${name}" is not available in the chat`;
