import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = dirname(dirname(fileURLToPath(import.meta.url)));
const pluginDir = join(rootDir, 'packages/dsh-plugin');
const distDir = join(rootDir, 'dist');

execFileSync('pnpm', ['run', 'build'], { cwd: rootDir, stdio: 'inherit' });

mkdirSync(distDir, { recursive: true });
for (const entry of readdirSync(distDir)) {
  if (entry.endsWith('.tgz')) {
    rmSync(join(distDir, entry), { force: true });
  }
}

execFileSync('pnpm', ['pack', '--pack-destination', distDir], {
  cwd: pluginDir,
  stdio: 'inherit',
});

const tgzFiles = readdirSync(distDir).filter((f) => f.endsWith('.tgz'));
if (tgzFiles.length !== 1 || !tgzFiles[0]) {
  throw new Error(`Expected exactly 1 packed .tgz in dist/, found: ${JSON.stringify(tgzFiles)}`);
}
const tgzPath = resolve(distDir, tgzFiles[0]);
console.log(`Packed: ${tgzPath}`);

// 1. Inspect archive contents for required entries and banned binaries/paths.
const tarEntries = execFileSync('tar', ['-tzf', tgzPath], { encoding: 'utf8' })
  .split('\n')
  .map((line) => line.trim())
  .filter(Boolean);

const requiredEntries = [
  'package/package.json',
  'package/lib/index.js',
  'package/lib/client.js',
  'package/cordis.patch.yml',
  'package/locale/en.json',
  'package/icon.svg',
];
for (const req of requiredEntries) {
  if (!tarEntries.includes(req)) {
    throw new Error(`Tarball missing required entry: ${req}`);
  }
}

const forbiddenExtensions = ['.node', '.dylib', '.so', '.dll', '.exe'];
for (const entry of tarEntries) {
  for (const ext of forbiddenExtensions) {
    if (entry.endsWith(ext) || entry.includes(`${ext}.`)) {
      throw new Error(`Tarball contains forbidden native binary: ${entry}`);
    }
  }
}

const extractDir = mkdtempSync(join(tmpdir(), 'tailagent-hygiene-'));
try {
  execFileSync('tar', ['-xzf', tgzPath, '-C', extractDir], { stdio: 'inherit' });
  const pkgRoot = join(extractDir, 'package');
  const pkgJsonText = readFileSync(join(pkgRoot, 'package.json'), 'utf8');
  if (pkgJsonText.includes('workspace:')) {
    throw new Error('Tarball package.json contains workspace: protocol leak');
  }
  const pkgJson = JSON.parse(pkgJsonText);
  if (pkgJson.dependencies?.['@tailagent/core']) {
    throw new Error('Tarball package.json must not depend on unpublished @tailagent/core');
  }
  if (!pkgJson.dsh?.bundle?.patch) {
    throw new Error('Tarball package.json missing dsh.bundle.patch');
  }
  if (pkgJson.dsh?.client?.platform !== 'web') {
    throw new Error('Tarball package.json missing dsh.client.platform = "web"');
  }
  if (!pkgJson.exports?.['./client']) {
    throw new Error('Tarball package.json missing exports["./client"]');
  }
  if (!pkgJson.engines?.dsh) {
    throw new Error('Tarball package.json missing engines.dsh');
  }

  // Scan all packed text files for macOS-specific absolute paths.
  const bannedPrefixes = ['/Users/', '/opt/homebrew/', '/Volumes/'];
  const scanDir = (dir) => {
    for (const item of readdirSync(dir)) {
      const full = join(dir, item);
      const st = statSync(full);
      if (st.isDirectory()) {
        scanDir(full);
        continue;
      }
      if (full.endsWith('.map')) continue;
      const content = readFileSync(full, 'utf8');
      for (const prefix of bannedPrefixes) {
        if (content.includes(prefix)) {
          throw new Error(`Tarball file ${full} contains macOS-specific path (${prefix})`);
        }
      }
    }
  };
  scanDir(pkgRoot);

  // 2. Verify clean isolated install matching dsh profile pnpm settings (no auto-install peers, hoisted).
  const installDir = join(extractDir, 'install-check');
  mkdirSync(installDir, { recursive: true });
  writeFileSync(
    join(installDir, 'package.json'),
    JSON.stringify({ name: 'tailagent-install-check', private: true, type: 'module' }, null, 2) + '\n',
  );
  writeFileSync(
    join(installDir, 'pnpm-workspace.yaml'),
    'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n',
  );
  execFileSync('pnpm', ['add', tgzPath], { cwd: installDir, stdio: 'inherit' });

  const installedBundle = join(installDir, 'node_modules/dsh-tailagent/lib/index.js');
  const installedClientBundle = join(installDir, 'node_modules/dsh-tailagent/lib/client.js');
  if (!existsSync(installedBundle)) {
    throw new Error('Isolated install did not produce node_modules/dsh-tailagent/lib/index.js');
  }
  if (!existsSync(installedClientBundle)) {
    throw new Error('Isolated install did not produce node_modules/dsh-tailagent/lib/client.js');
  }
  console.log('Hygiene check passed: zero native binaries, zero workspace leaks, zero macOS paths, clean hoisted install (host + client).');
} finally {
  rmSync(extractDir, { recursive: true, force: true });
}
