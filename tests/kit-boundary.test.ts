import assert from 'node:assert/strict';
import {readFileSync, statSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';

const srcDir = fileURLToPath(new URL('../src/', import.meta.url));

function staticSpecifiers(source: string): string[] {
	const out: string[] = [];
	const pattern = /(?:^|\n)\s*(?:import|export)\b(?!\s+type\b)[^'";]*?\bfrom\s*['"]([^'"]+)['"]|(?:^|\n)\s*import\s*['"]([^'"]+)['"]/g;
	for (const m of source.matchAll(pattern)) out.push((m[1] ?? m[2]) as string);
	return out;
}

function resolveLocal(from: string, spec: string): string | undefined {
	if (!spec.startsWith('.')) return undefined;
	const base = path.resolve(path.dirname(from), spec.replace(/\.js$/, ''));
	for (const ext of ['.ts', '.tsx']) {
		try {
			if (statSync(base + ext).isFile()) return base + ext;
		} catch {
		}
	}
	return undefined;
}

for (const entry of ['index.ts', path.join('runner', 'main.ts')]) {
	test(`the static import graph of ${entry} never reaches react, ink or the core UI kit`, () => {
		const seen = new Set<string>();
		const queue = [path.join(srcDir, entry)];
		const bad: string[] = [];
		while (queue.length > 0) {
			const file = queue.pop() as string;
			if (seen.has(file)) continue;
			seen.add(file);
			for (const spec of staticSpecifiers(readFileSync(file, 'utf8'))) {
				if (/^(react|ink)(\/|$)/.test(spec) || /kit\/ui(\.js)?$/.test(spec)) {
					bad.push(`${path.relative(srcDir, file)} -> ${spec}`);
					continue;
				}
				if (file === path.join(srcDir, 'deps', 'core-ui.ts')) continue;
				const next = resolveLocal(file, spec);
				if (next) queue.push(next);
			}
		}
		assert.ok(seen.size > 5, 'the walk found the module graph');
		assert.deepEqual(bad, []);
	});
}
