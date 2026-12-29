import {randomUUID} from 'node:crypto';
import type {SDKUserMessage} from '@anthropic-ai/claude-agent-sdk';
import type {ChatImage} from '../../deps/chat.js';

export type Message = {text: string; command: boolean; session: string; lead: readonly string[]; images: readonly ChatImage[]; priority?: 'next'};

/** What the user wrote as Claude Code takes it: the context first, then pictures, then the text. */
export function userMessage({text, command, session, lead, images, priority}: Message): SDKUserMessage {
	const blocks = [
		...lead.map(t => ({type: 'text' as const, text: t})),
		...images.map(i => ({type: 'image' as const, source: {type: 'base64' as const, media_type: i.mediaType, data: i.data}})),
		{type: 'text' as const, text},
	];
	return {
		...(priority && {priority}),
		type: 'user',
		message: {role: 'user', content: blocks.length > 1 ? blocks : text},
		parent_tool_use_id: null,
		uuid: randomUUID(),
		session_id: session,
		origin: {kind: 'human'},
		...(!command && text.startsWith('/') && {client_composed: true as const}),
	};
}
