import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const distEntry = path.join(rootDir, 'dist', 'index.js');
const distSchema = path.join(rootDir, 'dist', 'db', 'schema.sql');
const srcDir = path.join(rootDir, 'src');
const srcSchema = path.join(srcDir, 'db', 'schema.sql');
const tscBin = path.join(rootDir, 'node_modules', 'typescript', 'bin', 'tsc');

function newestMtimeMs(dir) {
  let latest = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      latest = Math.max(latest, newestMtimeMs(full));
    } else {
      latest = Math.max(latest, statSync(full).mtimeMs);
    }
  }
  return latest;
}

const distMissing = !existsSync(distEntry) || !existsSync(distSchema);
const srcExists = existsSync(srcDir);
const distStale =
  !distMissing &&
  srcExists &&
  newestMtimeMs(srcDir) > statSync(distEntry).mtimeMs;

if (distMissing || distStale) {
  if (!srcExists) {
    console.error(
      'Missing dist/index.js or dist/db/schema.sql and src/ is not present. Run "npm run build" locally and upload dist/.',
    );
    process.exit(1);
  }

  if (!existsSync(tscBin)) {
    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const install = spawnSync(npmCmd, ['install', '--include=dev'], {
      cwd: rootDir,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    if (install.status !== 0) {
      process.exit(install.status ?? 1);
    }
  }

  const compile = spawnSync(process.execPath, [tscBin], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  if (compile.status !== 0) {
    process.exit(compile.status ?? 1);
  }

  mkdirSync(path.dirname(distSchema), { recursive: true });
  cpSync(srcSchema, distSchema);
}

await import('./dist/index.js');
