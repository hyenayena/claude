import assert from 'node:assert/strict';
import {cp, mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import {registerHooks} from 'node:module';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

// yena's image holds rules, the data folder holds this module: only the host's import hooks lead from one to the other.
async function apart(rules?: string) {
	const dir = await mkdtemp(path.join(tmpdir(), 'claude-rules-'));
	const deps = path.join(dir, 'data', 'modules', 'claude', 'src', 'deps');
	await mkdir(deps, {recursive: true});
	await writeFile(path.join(dir, 'package.json'), '{"type": "module"}');
	await cp(fileURLToPath(new URL('../src/deps/rules.ts', import.meta.url)), path.join(deps, 'rules.ts'));
	const image = path.join(dir, 'image', 'rules', 'src');
	await mkdir(image, {recursive: true});
	if (rules !== undefined) await writeFile(path.join(image, 'public.ts'), rules);
	const from = pathToFileURL(path.join(dir, 'data', 'modules', 'rules')).href;
	const to = pathToFileURL(path.join(dir, 'image', 'rules')).href;
	const hooks = registerHooks({
		resolve: (specifier, context, next) => next(rules !== undefined && specifier.startsWith(from) ? to + specifier.slice(from.length) : specifier, context),
	});
	return {load: () => import(pathToFileURL(path.join(deps, 'rules.ts')).href), done: () => hooks.deregister()};
}

test('rules in another folder than claude is found, a missing one means no tools, a broken one stops claude', async () => {
	const there = await apart('export const sharedDenied = () => {}; export const rulesVerdict = () => {};');
	assert.equal((await there.load()).rulesInstalled(), true);
	there.done();
	const none = await apart();
	assert.equal((await none.load()).rulesInstalled(), false);
	none.done();
	const broken = await apart("import './gone.js';");
	await assert.rejects(broken.load());
	broken.done();
	const old = await apart('export const other = 1;');
	await assert.rejects(old.load(), /cannot say what the chat may touch/);
	old.done();
});
