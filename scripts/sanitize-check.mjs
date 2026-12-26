import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const SCAN_EXTS = new Set(['.mjs', '.js', '.json', '.md', '.yml', '.yaml', '.html', '.example', '.py']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'assets']);
const SKIP_FILES = new Set(['package-lock.json']);

const RULES = [
  { name: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'github-token', re: /\bgh[po]_[A-Za-z0-9]{20,}\b/ },
  { name: 'google-api-key', re: /\bAIza[A-Za-z0-9_-]{20,}\b/ },
  { name: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._-]{20,}/ },
  { name: 'windows-local-path', re: new RegExp(`[A-Za-z]:\\\\(?:Users|${['Shi', 'Mo'].join('')}|OpenSource|Work|Projects)\\\\`, 'i') },
  { name: 'unix-home-path', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\// },
  { name: 'private-workspace-ref', re: new RegExp(['shi', 'mo'].join(''), 'i') },
  { name: 'private-ipv4-192', re: /\b192\.168\.\d{1,3}\.\d{1,3}\b/ },
  { name: 'private-ipv4-10', re: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/ },
  { name: 'private-ipv4-172', re: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}\b/ },
];

function collectFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || SKIP_FILES.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      collectFiles(full, out);
    } else if (stat.isFile()) {
      const ext = extname(entry).toLowerCase();
      if (SCAN_EXTS.has(ext) || entry === '.env.example') {
        out.push(full);
      }
    }
  }
  return out;
}

const files = collectFiles(ROOT);
const findings = [];

for (const file of files) {
  if (!existsSync(file)) continue;
  const rel = relative(ROOT, file).replace(/\\/g, '/');
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const rule of RULES) {
      if (rule.re.test(line)) {
        findings.push(`${rel}:${i + 1} [${rule.name}]`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error('Sanitization check failed:');
  for (const item of findings) console.error(`  - ${item}`);
  process.exit(1);
}

console.log(`Sanitization check passed (${files.length} files scanned, 0 findings).`);
