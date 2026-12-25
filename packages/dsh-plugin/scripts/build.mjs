import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
const libDir = join(pkgDir, 'lib');
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));

/** Verified module IDs provided by dsh's browser shell & immediately-loaded rows. */
const MODULE_TABLE = new Set([
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/dsh-client-store',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-slots/client',
]);

const dshModuleTablePlugin = {
  name: 'dsh-module-table',
  setup(build) {
    build.onResolve({ filter: /^[^./]/ }, ({ path }) => {
      if (MODULE_TABLE.has(path)) {
        return { path, external: true };
      }
      if (
        isBuiltin(path) ||
        path.startsWith('node:') ||
        path.startsWith('@deepseek-ai/') ||
        path.startsWith('@tailagent/') ||
        /^react(?:-dom)?(?:\/|$)/.test(path)
      ) {
        throw new Error(`Unsupported browser runtime import in dsh-tailagent client bundle: ${path}`);
      }
      return undefined;
    });
  },
};

rmSync(libDir, { recursive: true, force: true });

await esbuild.build({
  entryPoints: [join(pkgDir, 'src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: true,
  define: {
    __TAILAGENT_PLUGIN_VERSION__: JSON.stringify(pkg.version),
  },
  outfile: join(libDir, 'index.js'),
  external: [
    '@deepseek-ai/*',
    'ws',
    'node:*',
  ],
  logLevel: 'info',
});

const clientEntry = join(pkgDir, 'src/client/index.tsx');
if (existsSync(clientEntry)) {
  const result = await esbuild.build({
    entryPoints: [clientEntry],
    outfile: join(libDir, 'client.js'),
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'es2023',
    jsx: 'automatic',
    splitting: false,
    write: false,
    metafile: true,
    minify: true,
    sourcemap: false,
    logLevel: 'info',
    mainFields: ['browser', 'module', 'main'],
    conditions: ['browser', 'production'],
    define: { 'process.env.NODE_ENV': '"production"' },
    loader: { '.css': 'css' },
    plugins: [dshModuleTablePlugin],
  });

  const forbiddenHostInputs = Object.keys(result.metafile.inputs).filter((input) =>
    /(?:^|[/\\])packages[/\\]core[/\\]src[/\\]/.test(input) ||
    /(?:^|[/\\])src[/\\](?:index|tools|wake|api-routes|web-ui)\.ts$/.test(input),
  );
  if (forbiddenHostInputs.length > 0) {
    throw new Error(`Client bundle must not include host/core runtime code:\n${forbiddenHostInputs.join('\n')}`);
  }

  const jsFile = result.outputFiles.find((f) => f.path.endsWith('.js'));
  const cssText = result.outputFiles.find((f) => f.path.endsWith('.css'))?.text ?? '';
  if (!jsFile) {
    throw new Error('Client build produced no JS output');
  }

  const metaProp = cssText
    ? `,meta:()=>({stylesheets:{"client.css":{text:()=>${JSON.stringify(cssText)}}}})`
    : '';
  const wrapped =
    `window.__ModuleLoader__.load({id:${JSON.stringify(pkg.name)},factory:(require)=>{` +
    `var module={exports:{}};var exports=module.exports;\n` +
    `${jsFile.text}\n` +
    `return module.exports;}${metaProp}});\n`;
  writeFileSync(join(libDir, 'client.js'), wrapped, 'utf8');
}

const tscBin = join(pkgDir, 'node_modules/.bin/tsc');
execFileSync(tscBin, ['-p', join(pkgDir, 'tsconfig.json')], { stdio: 'inherit' });
