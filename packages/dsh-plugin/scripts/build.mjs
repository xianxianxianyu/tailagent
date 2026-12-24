import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const libDir = join(pkgDir, 'lib');

rmSync(libDir, { recursive: true, force: true });

await esbuild.build({
  entryPoints: [join(pkgDir, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  outfile: join(libDir, 'index.js'),
  external: [
    '@deepseek-ai/*',
    'ws',
    'node:*',
  ],
  logLevel: 'info',
});

const tscBin = join(pkgDir, 'node_modules/.bin/tsc');
execFileSync(tscBin, ['-p', join(pkgDir, 'tsconfig.json')], { stdio: 'inherit' });
