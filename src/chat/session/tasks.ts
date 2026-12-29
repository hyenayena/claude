import type {TaskInfo, UiEvent} from '../../deps/chat.js';

const MAX_TASKS = 100;

/** The background tasks of a chat, as Claude Code tells about them piece by piece. */
export class TaskList {
	readonly #tasks = new Map<string, TaskInfo>();

	/** The newest first. */
	get items(): readonly TaskInfo[] {
		return [...this.#tasks.values()].reverse();
	}

	get running(): boolean {
		for (const t of this.#tasks.values()) if (t.status === 'running') return true;
		return false;
	}

	/** Notes the event and completes it with what is known of the task. */
	update(ev: Extract<UiEvent, {kind: 'task'}>): UiEvent {
		const known = this.#tasks.get(ev.id);
		this.#tasks.set(ev.id, {
			id: ev.id,
			status: ev.status,
			description: ev.description ?? known?.description ?? 'task',
			background: ev.background ?? known?.background ?? false,
			startedAt: known?.startedAt ?? Date.now(),
			...((ev.summary ?? known?.summary) !== undefined && {summary: ev.summary ?? known?.summary}),
			...((ev.taskType ?? known?.taskType) !== undefined && {taskType: ev.taskType ?? known?.taskType}),
			...((ev.toolUseId ?? known?.toolUseId) !== undefined && {toolUseId: ev.toolUseId ?? known?.toolUseId}),
			...((ev.subagentType ?? known?.subagentType) !== undefined && {subagentType: ev.subagentType ?? known?.subagentType}),
		});
		if (this.#tasks.size > MAX_TASKS) this.#tasks.delete(this.#tasks.keys().next().value!);
		const t = this.#tasks.get(ev.id)!;
		return {...ev, background: t.background, description: t.description};
	}
}
