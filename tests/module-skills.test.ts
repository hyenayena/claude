import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import {moduleSkillNames, moduleSkillsDir, syncModuleSkills} from '../src/module-skills.js';
import {yenaSkills} from '../src/config.js';

const root = mkdtempSync(path.join(tmpdir(), 'claude-module-skills-'));
after(() => rmSync(root, {recursive: true, force: true}));

test('module skills become the yena-modules plugin and join the chat skill list', () => {
	const data = path.join(root, 'data');
	const doer = path.join(root, 'modules', 'doer');
	mkdirSync(doer, {recursive: true});
	writeFileSync(path.join(doer, 'SKILL.md'), '---\nname: doer\ndescription: d\n---\n');
	const linked = syncModuleSkills(data, [{name: 'doer', skill: path.join(doer, 'SKILL.md')}, {name: 'core'}, {name: 'Bad Name', skill: '/x/SKILL.md'}]);
	assert.deepEqual(linked, ['doer']);
	assert.deepEqual(moduleSkillNames(data), ['yena-modules:doer']);
	assert.equal(JSON.parse(readFileSync(path.join(moduleSkillsDir(data), '.claude-plugin', 'plugin.json'), 'utf8')).name, 'yena-modules');
	assert.ok(readFileSync(path.join(moduleSkillsDir(data), 'skills', 'doer', 'SKILL.md'), 'utf8').includes('name: doer'));
	assert.ok(yenaSkills({hubDir: path.join(root, 'nohub'), dataDir: data}).includes('yena-modules:doer'));
	assert.deepEqual(syncModuleSkills(data, []), []);
	assert.deepEqual(moduleSkillNames(data), [], 'a resync drops skills of removed modules');
});
