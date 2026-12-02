// A recursive search whose output nothing limits fills the context, and every later call rereads it.
const LIMITING_STAGE = /^(head|tail|wc|grep|sort|uniq|cut|awk|sed|less|more|jq|xargs)$/;
const LIMITING_FLAG = /^-(?:[A-Za-z]*[lLcqm][A-Za-z]*|m\d+)$|^--(?:files-with(?:out)?-match(?:es)?|count|quiet|max-count(?:=\d+)?|files)$/;
const RECURSIVE_FLAG = /^-[A-Za-z]*[rR][A-Za-z]*$|^--recursive$|^--dereference-recursive$/;

const words = (stage: string): string[] => stage.trim().split(/\s+/).filter(w => w !== '');

const commandOf = (ws: string[]): {name: string; args: string[]} | undefined => {
	let i = 0;
	while (i < ws.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(ws[i]!)) i++;
	if (ws[i] === 'env' || ws[i] === 'command' || ws[i] === 'nice') i++;
	const name = ws[i]?.split('/').at(-1);
	return name === undefined ? undefined : {name, args: ws.slice(i + 1)};
};

function unboundedStage(stage: string): boolean {
	const cmd = commandOf(words(stage));
	if (!cmd) return false;
	const flags = cmd.args.filter(a => a.startsWith('-'));
	if (flags.some(f => LIMITING_FLAG.test(f))) return false;
	if (cmd.name === 'rg') return !flags.includes('--files') && !flags.includes('-l');
	if (cmd.name === 'grep' || cmd.name === 'egrep' || cmd.name === 'fgrep') return flags.some(f => RECURSIVE_FLAG.test(f));
	return false;
}

// Quoted text is blanked first, so a "|" or ";" inside a pattern does not split the command.
export function unboundedSearch(command: string): boolean {
	const plain = command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, 'Q');
	if (/[<>]/.test(plain.replace(/2>&1|2>\/dev\/null/g, ''))) return false;
	for (const chain of plain.split(/&&|\|\||;|\n/)) {
		const stages = chain.split(/\|(?!\|)/);
		for (let i = 0; i < stages.length; i++) {
			if (!unboundedStage(stages[i]!)) continue;
			const rest = stages.slice(i + 1).map(s => commandOf(words(s))?.name ?? '');
			if (!rest.some(n => LIMITING_STAGE.test(n))) return true;
		}
	}
	return false;
}
