import {randomBytes} from 'node:crypto';
import {lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export const MODULE_SKILLS_DIR = 'module-skills';
export const MODULE_SKILLS_PLUGIN = 'yena-modules';
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** The plugin folder that carries the installed modules' skills (manifest "skills"), in claude's data dir. */
export const moduleSkillsDir = (dataDir: string): string => path.join(dataDir, MODULE_SKILLS_DIR);

const attempt = <T>(read: () => T): T | undefined => {
	try {
		return read();
	} catch {
		return undefined;
	}
};

const TEMP = /^\.new-[0-9a-f]{12}$/;

// Makes the folder if need be and takes out all but the named entries.
function onlyIn(dir: string, keep: readonly string[]): void {
	if (attempt(() => lstatSync(dir).isDirectory()) === false) rmSync(dir, {recursive: true, force: true});
	mkdirSync(dir, {recursive: true, mode: 0o700});
	for (const n of readdirSync(dir)) if (!keep.includes(n) && !TEMP.test(n)) rmSync(path.join(dir, n), {recursive: true, force: true});
}

// Puts an entry in place whole: made beside the folders and moved over what is there.
function place(root: string, file: string, make: (temp: string) => void): void {
	const temp = path.join(root, `.new-${randomBytes(6).toString('hex')}`);
	try {
		make(temp);
		if (attempt(() => lstatSync(file).isDirectory())) rmSync(file, {recursive: true, force: true});
		renameSync(temp, file);
	} finally {
		rmSync(temp, {force: true});
	}
}

export type SkilledModule = {skills?: readonly {name: string; file: string}[]};

/**
 * Brings the plugin up to date: one link per module skill folder, `skills/<skill>` -> the folder of its SKILL.md.
 * Returns the skill names; nothing outside this folder is touched. Several yena commands may start at once and open
 * chats read the folder, so what is right already stays as it is and nothing is missing for a moment.
 */
export function syncModuleSkills(dataDir: string, modules: readonly SkilledModule[]): string[] {
	const root = moduleSkillsDir(dataDir);
	const skills = path.join(root, 'skills');
	const named = new Map(modules.flatMap(m => m.skills ?? []).filter(s => NAME.test(s.name) && path.basename(s.file) === 'SKILL.md').map(s => [s.name, s]));
	const wanted = [...named.values()];
	if (wanted.length === 0) {
		rmSync(root, {recursive: true, force: true});
		return [];
	}
	const about = path.join(root, '.claude-plugin');
	onlyIn(root, ['.claude-plugin', 'skills']);
	onlyIn(about, ['plugin.json']);
	onlyIn(skills, wanted.map(m => m.name));
	const manifest = path.join(about, 'plugin.json');
	const text = JSON.stringify({name: MODULE_SKILLS_PLUGIN, description: "Skills of yena's installed modules", version: '1.0.0'});
	if (attempt(() => readFileSync(manifest, 'utf8')) !== text) place(root, manifest, temp => writeFileSync(temp, text));
	const names: string[] = [];
	for (const m of wanted) {
		const link = path.join(skills, m.name);
		const target = path.dirname(m.file);
		try {
			if (attempt(() => readlinkSync(link)) !== target) place(root, link, temp => symlinkSync(target, temp, 'dir'));
			names.push(m.name);
		} catch {
			// quiet: a module whose skill cannot be linked is left out of the list this returns
		}
	}
	return names.sort();
}

let installed: (() => readonly SkilledModule[]) | undefined;

/** Where the installed modules are asked for: one installed while claude runs has its skills in the next chat. */
export const setSkilledModules = (get: typeof installed): void => void (installed = get);

/** The linked module skills, as the names the chat's skill filter uses (`yena-modules:<skill>`). */
export function moduleSkillNames(dataDir: string): string[] {
	const skills = path.join(moduleSkillsDir(dataDir), 'skills');
	try {
		if (installed) syncModuleSkills(dataDir, installed());
		return readdirSync(skills)
			.filter(n => NAME.test(n) && lstatSync(path.join(skills, n)).isSymbolicLink())
			.map(n => `${MODULE_SKILLS_PLUGIN}:${n}`)
			.sort();
	} catch {
		return [];
	}
}
