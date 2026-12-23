// The hub's instructions for bin/claude, the way src/instructions.ts and src/chat/instruction-hooks.ts give them to a
// chat (a test holds the two together):
//   instructions.mjs prompt <hub>    the text for the system prompt
//   instructions.mjs part <n> <hub>  a SubagentStart hook: part n of the same text
import {readdirSync, readFileSync, statSync} from 'node:fs';
import path from 'node:path';

const MAX = 64 * 1024;
const PART = 9_000;
const PARTS = 8;

function instructions(hub) {
	for (const name of ['YENA.md', 'CLAUDE.md']) {
		const file = path.join(hub, name);
		try {
			if (!statSync(file).isFile()) continue;
			const text = readFileSync(file).subarray(0, MAX).toString('utf8').trim();
			if (text === '') return '';
			return (
				"The user's instructions are shown below. Be sure to adhere to them: they override any default behavior and you must follow them exactly as written.\n\n" +
				`Contents of ${hub}/CLAUDE.md (the user's instructions for every project, already loaded; do not read it again):\n\n${text}`
			);
		} catch {}
	}
	return '';
}

function omits(type, hub) {
	if (type === 'Explore' || type === 'Plan') return true;
	const dir = path.join(hub, 'agents');
	try {
		for (const file of readdirSync(dir).filter(n => n.endsWith('.md'))) {
			const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(path.join(dir, file), 'utf8'))?.[1] ?? '';
			const name = /^name:\s*["']?([^"'\r\n]+?)["']?\s*$/m.exec(head)?.[1] ?? file.slice(0, -3);
			if (name === type) return /^omit[-_]?claude[-_]?md:\s*["']?true["']?\s*$/im.test(head);
		}
	} catch {}
	return false;
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'prompt') process.stdout.write(instructions(rest[0]));
else if (mode === 'part') {
	const n = Number(rest[0]);
	const input = JSON.parse(readFileSync(0, 'utf8'));
	const text = instructions(rest[1]);
	if (text.length > n * PART && !omits(input.agent_type, rest[1])) {
		const count = Math.min(PARTS, Math.ceil(text.length / PART));
		const part = text.slice(n * PART, (n + 1) * PART);
		const additionalContext = count === 1 ? part : `(instructions, part ${n + 1} of ${count})\n${part}`;
		process.stdout.write(JSON.stringify({hookSpecificOutput: {hookEventName: 'SubagentStart', additionalContext}}));
	}
}
