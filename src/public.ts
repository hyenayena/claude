import path from 'node:path';

// Claude Code's data (its logins, settings and transcripts) for another chat provider to keep its model away from.
export const deniedPathsFor = (moduleDataDir: string): string[] => [path.join(path.dirname(moduleDataDir), 'claude')];
