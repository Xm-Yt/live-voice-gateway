import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const TARGET_DIRS = ['gateway', 'web-client', 'tests', 'scripts'];
const EXTS = new Set(['.mjs', '.js']);

function collectScripts(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectScripts(full, out);
    } else if (stat.isFile() && EXTS.has(extname(entry).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

const files = TARGET_DIRS.flatMap((dir) => collectScripts(join(ROOT, dir)));
for (const file of files) {
  const res = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error(`Syntax check failed: ${relative(ROOT, file)}`);
    process.exit(res.status ?? 1);
  }
}

console.log(`Syntax check passed (${files.length} files).`);
