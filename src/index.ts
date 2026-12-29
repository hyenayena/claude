import type {Logger, ModulePlugin} from '../../../src/api.js';
import {createClaude} from './commands.js';
import {attachProvider} from './deps/connector.js';
import type {ConsoleSdk} from './chat/console-tools.js';
import {ensureSessionDir} from './chat/shell-tmp.js';
import {noopLog} from './deps/host.js';
import {setSkilledModules, syncModuleSkills} from './module-skills.js';
import {spawnRunner} from './runner/spawn.js';
import type {ChatQueryFn, QueryFn} from './types.js';
import {hostVault} from './vault.js';

const active = new Set<AbortController>();
let exitLog: Logger = noopLog;

const abortAll = (): void => {
	if (active.size > 0) exitLog.warn('requests stopped with the module', {count: active.size});
	for (const c of active) c.abort();
	active.clear();
};

const registerAbort = (controller: AbortController): (() => void) => {
	active.add(controller);
	return () => {
		active.delete(controller);
	};
};

const loadQuery = async (): Promise<QueryFn> => {
	const sdk = await import('@anthropic-ai/claude-agent-sdk');
	return sdk.query as unknown as QueryFn;
};

const loadChatQuery = async (): Promise<ChatQueryFn> => {
	const sdk = await import('@anthropic-ai/claude-agent-sdk');
	return sdk.query as unknown as ChatQueryFn;
};

const loadConsoleSdk = async (): Promise<ConsoleSdk> => {
	const [sdk, {z}] = await Promise.all([import('@anthropic-ai/claude-agent-sdk'), import('zod')]);
	return {createSdkMcpServer: sdk.createSdkMcpServer, tool: sdk.tool, z};
};

let detach: (() => void) | undefined;

// For a reload of the module, and for tests: only the registration made here is removed.
export const releaseProvider = (): void => {
	detach?.();
	detach = undefined;
};

const plugin: ModulePlugin = host => {
	const log = host.log ?? noopLog;
	exitLog = log;
	log.debug('plugin loaded');
	try {
		const installed = () => host.build?.modules ?? [];
		setSkilledModules(installed);
		const linked = syncModuleSkills(host.dataDir, installed());
		if (linked.length > 0) log.info('module skills linked', {count: linked.length});
	} catch (err) {
		log.warn('module skills not linked', {err});
	}
	const vault = hostVault(host.credentials, log);
	const redactExtra = log.redact?.bind(log);
	const {commands, provider} = createClaude({dataDir: host.dataDir, env: process.env, log, vault, ...(redactExtra && {redactExtra}), loadQuery, loadChatQuery, loadConsoleSdk, registerAbort, spawnRunner, sessionDir: () => ensureSessionDir()});
	const off = attachProvider(host, provider, abortAll);
	detach ??= off;
	return commands;
};

export default plugin;
