import {lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';

export const MODULE_SKILLS_DIR = 'module-skills';
export const MODULE_SKILLS_PLUGIN = 'yena-modules';
const NAME = /^[a-z0-9][a-z0-9._-]*$/;

/** The plugin folder that carries the installed modules' skills (manifest "skill"), in claude's data dir. */
export const moduleSkillsDir = (dataDir: string): string => path.join(dataDir, MODULE_SKILLS_DIR);

/**
 * Rebuilds the plugin: one link per module skill folder, `skills/<module>` -> the folder of its SKILL.md.
 * Returns the module names; nothing outside this folder is touched.
 */
export function syncModuleSkills(dataDir: string, modules: readonly {name: string; skill?: string}[]): string[] {
	const root = moduleSkillsDir(dataDir);
	const skills = path.join(root, 'skills');
	rmSync(root, {recursive: true, force: true});
	const wanted = modules.filter(m => m.skill !== undefined && NAME.test(m.name) && path.basename(m.skill) === 'SKILL.md');
	if (wanted.length === 0) return [];
	mkdirSync(path.join(root, '.claude-plugin'), {recursive: true, mode: 0o700});
	mkdirSync(skills, {recursive: true, mode: 0o700});
	writeFileSync(path.join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({name: MODULE_SKILLS_PLUGIN, description: "Skills of yena's installed modules", version: '1.0.0'}));
	const names: string[] = [];
	for (const m of wanted) {
		try {
			symlinkSync(path.dirname(m.skill as string), path.join(skills, m.name), 'dir');
			names.push(m.name);
		} catch {
			// A module whose skill cannot be linked is left out.
		}
	}
	return names.sort();
}

/** The linked module skills, as the names the chat's skill filter uses (`yena-modules:<module>`). */
export function moduleSkillNames(dataDir: string): string[] {
	const skills = path.join(moduleSkillsDir(dataDir), 'skills');
	try {
		return readdirSync(skills)
			.filter(n => NAME.test(n) && lstatSync(path.join(skills, n)).isSymbolicLink())
			.map(n => `${MODULE_SKILLS_PLUGIN}:${n}`)
			.sort();
	} catch {
		return [];
	}
}
