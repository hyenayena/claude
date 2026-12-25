/**
 * What the sandbox mode still asks about: a command that sends work out of the container (a push, a published package,
 * GitHub's own tool) or that names the instructions and settings an assistant is run with. A check of the text, not a
 * barrier: a script that pushes by itself is not seen here. The sandbox and the rules hold whatever this says.
 */

const PUBLISHERS = /\b(?:npm|pnpm|yarn|bun|cargo|gem|poetry|twine|vsce)\b[^\n;&|]*\s(?:publish|push|upload)\b/;
const IMAGES = /\b(?:docker|podman|buildah|skopeo)\b[^\n;&|]*\s(?:push|copy)\b/;
const GH = /(?:^|[\s;&|(`/])(?:gh|glab)\s/;
// "git stash push" stays here; a subcommand that is a variable could be anything.
const GIT = /\bgit\b(?:\s+-{1,2}\S+(?:\s+[^\s-]\S*)?)*?\s+(?:push|send-pack|send-email|svn|\$)/;
const GIT_LATER = /\bgit\b[^\n;&|]*?(?<!\bstash)\s+(?:push|send-pack)\b/;
const INSTRUCTIONS = /\bCLAUDE(?:\.local)?\.md\b|(?:^|[\s"'=/])\.claude(?:\/|\b)/;

export function asksInSandbox(command: string): boolean {
	// Quotes, backslashes and a line continued on the next one do not hide a word.
	const text = command.replace(/\\\n/g, ' ').replace(/["'\\]/g, '');
	return [GIT, GIT_LATER, PUBLISHERS, IMAGES, GH, INSTRUCTIONS].some(re => re.test(text));
}
