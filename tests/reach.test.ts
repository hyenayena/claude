import assert from 'node:assert/strict';
import {mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {analyzeBash, bashRulesVerdict} from '../src/chat/bash-paths.js';
import {buildSandbox} from '../src/chat/sandbox.js';
import {POLICY_DENY, rulesDenied} from '../src/chat/permission.js';
import {rulesKitForTests, rulesLists} from '../src/deps/rules.js';
import {buildScope, classifyEditTarget, isPathAllowed, rulesFor, type PolicyPaths} from '../src/policy.js';

const fx = rulesKitForTests().conformanceFixture('claude');
after(fx.remove);
const {dataDir, projectDir} = fx.request;
const hub = path.join(path.dirname(dataDir), 'md');
const access = (await fx.request.projects!.read())!;
const [mine, other] = ['mine', 'other'].map(n => path.join(access.roots[0]!, n)) as [string, string];
const [guides, skills] = ['guides', 'skills'].map(n => path.join(hub, n)) as [string, string];
for (const d of [mine, other, guides, skills]) {
	mkdirSync(d, {recursive: true});
	writeFileSync(path.join(d, 'a.txt'), 'x');
}
const pathsFor = (given?: string[]): PolicyPaths => ({
	projectDir,
	mdDir: path.join(dataDir, 'md'),
	hubDir: hub,
	dataDir,
	configDir: path.join(dataDir, 'config'),
	stateFile: path.join(dataDir, 'state.json'),
	credentialsFile: path.join(dataDir, 'credentials.json'),
	projects: {dataDir: path.join(path.dirname(dataDir), 'project'), read: async () => access, readSync: () => undefined},
	...(given && {given}),
});
const file = (d: string): string => path.join(d, 'a.txt');

test('a chat at work reads only what was given to it, with its tools and with commands', async () => {
	const scope = buildScope(pathsFor([mine]), fx.paths.home);
	const all = buildScope(pathsFor(), fx.paths.home);
	for (const d of [mine, other, guides, skills]) assert.equal(await isPathAllowed(file(d), all), true, `${d} for the user's own chat`);
	assert.deepEqual(await Promise.all([mine, other, guides, skills].map(d => isPathAllowed(file(d), scope))), [true, false, false, true]);
	assert.equal(rulesDenied(await rulesFor(file(other), scope), 'read'), POLICY_DENY.notGiven);
	const bash = (cmd: string) => bashRulesVerdict(analyzeBash(cmd, projectDir), scope, {sandboxed: false});
	assert.equal((await bash(`cat ${file(mine)}`)).decision, 'allow');
	const no = await bash(`cat ${file(other)}`);
	assert.deepEqual([no.decision, no.notGiven], ['deny', true]);
});

test('a chat at work does not change the hub, what was given to it neither', async () => {
	const scope = buildScope(pathsFor([mine, guides]), fx.paths.home);
	assert.equal(await isPathAllowed(file(guides), scope), true);
	for (const d of [guides, skills, other]) assert.match(await classifyEditTarget(file(d), scope), /^deny-/, d);
});

test('the sandbox of its commands closes the same', async () => {
	const paths = pathsFor([mine]);
	const box = buildSandbox(paths, access, undefined, fx.paths.home, {rules: await rulesLists(buildScope(paths, fx.paths.home))}).filesystem;
	for (const d of [other, guides]) assert.ok(box.denyRead.includes(d), d);
	for (const d of [mine, skills]) assert.ok(!box.denyRead.includes(d), d);
	assert.ok(box.denyWrite.some(d => d === hub || d === skills));
});
