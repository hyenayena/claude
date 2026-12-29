import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {moduleSkillNames, setSkilledModules, moduleSkillsDir, syncModuleSkills} from '../src/module-skills.js';
import {yenaSkills} from '../src/config.js';

const root = mkdtempSync(path.join(tmpdir(), 'claude-module-skills-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('module skills become the yena-modules plugin and join the chat skill list', () => {
	const data = path.join(root, 'data');
	const doer = path.join(root, 'modules', 'doer');
	mkdirSync(doer, {recursive: true});
	writeFileSync(path.join(doer, 'SKILL.md'), '---\nname: doer\ndescription: d\n---\n');
	const linked = syncModuleSkills(data, [{skills: [{name: 'doer', file: path.join(doer, 'SKILL.md')}]}, {}, {skills: [{name: 'Bad Name', file: '/x/SKILL.md'}]}]);
	assert.deepEqual(linked, ['doer']);
	assert.deepEqual(moduleSkillNames(data), ['yena-modules:doer']);
	assert.equal(JSON.parse(readFileSync(path.join(moduleSkillsDir(data), '.claude-plugin', 'plugin.json'), 'utf8')).name, 'yena-modules');
	assert.ok(readFileSync(path.join(moduleSkillsDir(data), 'skills', 'doer', 'SKILL.md'), 'utf8').includes('name: doer'));
	assert.ok(yenaSkills({hubDir: path.join(root, 'nohub'), dataDir: data}).includes('yena-modules:doer'));
	assert.deepEqual(syncModuleSkills(data, []), []);
	assert.deepEqual(moduleSkillNames(data), [], 'a resync drops skills of removed modules');
});

const moduleList = (names: string[], base = 'modules'): {skills: {name: string; file: string}[]}[] =>
	names.map(name => {
		const dir = path.join(root, base, name);
		mkdirSync(dir, {recursive: true});
		writeFileSync(path.join(dir, 'SKILL.md'), name);
		return {skills: [{name, file: path.join(dir, 'SKILL.md')}]};
	});

test('a resync leaves what is right and mends the rest', () => {
	const data = path.join(root, 'mend');
	const dir = moduleSkillsDir(data);
	const at = (...p: string[]) => path.join(dir, ...p);
	syncModuleSkills(data, moduleList(['a', 'b', 'c']));
	const before = lstatSync(at('skills', 'a')).ino;
	rmSync(at('skills', 'b'));
	mkdirSync(at('skills', 'b', 'x'), {recursive: true});
	symlinkSync(root, at('skills', 'stray'));
	mkdirSync(at('hooks'));
	writeFileSync(at('.claude-plugin', 'plugin.json'), '{');
	const moved = moduleList(['c'], 'moved');
	assert.deepEqual(syncModuleSkills(data, [...moduleList(['a', 'b']), ...moved]), ['a', 'b', 'c']);
	assert.equal(lstatSync(at('skills', 'a')).ino, before);
	assert.equal(readFileSync(at('skills', 'b', 'SKILL.md'), 'utf8'), 'b');
	assert.equal(readlinkSync(at('skills', 'c')), path.dirname(moved[0]!.skills[0]!.file));
	assert.deepEqual(readdirSync(dir).sort(), ['.claude-plugin', 'skills']);
	assert.deepEqual(readdirSync(at('skills')).sort(), ['a', 'b', 'c']);
	assert.equal(JSON.parse(readFileSync(at('.claude-plugin', 'plugin.json'), 'utf8')).name, 'yena-modules');
});

test('commands that start at once do not get in each other\'s way', async () => {
	const modules = moduleList(['a', 'b', 'c', 'd']);
	const code = `import {moduleSkillNames, syncModuleSkills} from ${JSON.stringify(new URL('../src/module-skills.ts', import.meta.url).href)};
const modules = ${JSON.stringify(modules)};
for (const at = Number(process.argv[1]); Date.now() < at;);
for (let i = 0; i < 100; i++) {
	const data = process.argv[2] + (i < 50 ? i : '');
	const linked = syncModuleSkills(data, modules);
	if (linked.length !== 4 || moduleSkillNames(data).length !== 4) throw new Error('missing at ' + i);
}`;
	const start = String(Date.now() + 1500);
	const runs = Array.from({length: 4}, () => new Promise<string>(resolve => {
		const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, start, path.join(root, 'race')], {stdio: ['ignore', 'ignore', 'pipe']});
		let err = '';
		child.stderr.on('data', d => (err += d));
		child.on('close', status => resolve(status === 0 ? '' : err.slice(-500) || String(status)));
	}));
	assert.deepEqual(await Promise.all(runs), ['', '', '', '']);
});

test('a module installed while claude runs has its skills in the next chat, one removed loses them', () => {
	const data = path.join(root, 'live');
	let modules = moduleList(['a']);
	setSkilledModules(() => modules);
	try {
		assert.deepEqual(moduleSkillNames(data), ['yena-modules:a']);
		modules = moduleList(['a', 'b']);
		assert.deepEqual(moduleSkillNames(data), ['yena-modules:a', 'yena-modules:b']);
		modules = [];
		assert.deepEqual(moduleSkillNames(data), []);
	} finally {
		setSkilledModules(undefined);
	}
});
