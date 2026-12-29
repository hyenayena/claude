import {existsSync, mkdirSync, readdirSync, renameSync, rmdirSync} from 'node:fs';
import path from 'node:path';
import {projectSlug} from './title.js';

// A session's transcript (<id>.jsonl) and its folder (<id>/: subagents, tool results).
const SESSION_ENTRY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\.jsonl)?$/i;

// Claude Code keeps a chat under the slug of its cwd, and yena's chats run in the yena root, which moves: the image (/app), the
// host's module overlay (/data/host) or a working copy in dev mode (/workplace/yenapi). Every folder of yena's own config dir is
// such a root, so the chats another root left are moved under the current one and stay listed and resumable; a session already
// there is kept. Symlinked folders are left alone.
export function adoptTranscripts(configDir: string, projectDir: string): number {
	const root = path.join(configDir, 'projects');
	const slug = projectSlug(projectDir);
	let others: string[];
	try {
		others = readdirSync(root, {withFileTypes: true})
			.filter(d => d.isDirectory() && d.name !== slug)
			.map(d => d.name);
	} catch {
		return 0;
	}
	const here = path.join(root, slug);
	let moved = 0;
	for (const name of others) {
		const from = path.join(root, name);
		let entries: string[];
		try {
			entries = readdirSync(from).filter(n => SESSION_ENTRY.test(n));
		} catch {
			continue;
		}
		if (entries.length === 0) continue;
		mkdirSync(here, {recursive: true, mode: 0o700});
		for (const n of entries) {
			const to = path.join(here, n);
			if (existsSync(to)) continue;
			try {
				renameSync(path.join(from, n), to);
				moved++;
			} catch {
				// quiet: left where it is; the next call tries again
			}
		}
		try {
			rmdirSync(from);
		} catch {
			// quiet: not empty, something other than sessions is kept there
		}
	}
	return moved;
}
