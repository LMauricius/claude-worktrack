// Bundles src/extension.ts -> dist/extension.js. Typechecking is tsc's job (`npm run check`).
// Flags: --production (minify, no sourcemap), --watch (rebuild on change).
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  outfile: 'dist/extension.js',
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  external: ['vscode'], // provided by the extension host at runtime
  minify: production,
  sourcemap: !production,
  logLevel: 'info',
});

if (watch) {
  await ctx.watch();
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
