// Builds everything the desk serves: the app, the page behind public links,
// the service worker, the passphrase worker and the WebAssembly module.
//
//   npm run build            (needs Rust; see README, "Building it yourself")

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';

const ui = resolve(new URL('..', import.meta.url).pathname);
const rust = join(ui, '../rust');
const web = join(ui, '../desk/web');
const run = (cmd, args, env = {}, cwd = ui) => execFileSync(cmd, args, { cwd, stdio: 'inherit', env: { ...process.env, ...env } });

const cargo = process.env.CARGO || (process.env.HOME && join(process.env.HOME, '.cargo/bin/cargo'));
run(cargo, ['build', '--release', '--locked', '-p', 'sovwasm', '--target', 'wasm32-unknown-unknown'],
  { RUSTFLAGS: `-C target-feature=+simd128 --remap-path-prefix=${process.env.HOME}=~`, PATH: `${process.env.HOME}/.cargo/bin:${process.env.PATH}` }, rust);
mkdirSync(join(ui, 'public/assets'), { recursive: true });
copyFileSync(join(rust, 'target/wasm32-unknown-unknown/release/sovwasm.wasm'), join(ui, 'public/assets/sovcrypt.wasm'));

const walk = (d) => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
// one version for everything, so a page never mixes builds
const h = createHash('sha256');
for (const f of [...walk(join(ui, 'src')), ...walk(join(ui, 'public')), join(ui, 'package-lock.json')].sort()) h.update(f.slice(ui.length)).update(readFileSync(f));
const V = h.digest('hex').slice(0, 10);

run('node_modules/.bin/tsc', []);
for (const PAGE of ['index', 'pub']) run('node_modules/.bin/vite', ['build', '--logLevel', 'warn'], { PAGE, V });
await build({
  entryPoints: { sw: join(ui, 'src/crypto/sw.ts'), 'assets/stretch': join(ui, 'src/crypto/stretch.ts') },
  outdir: web, bundle: true, minify: true, format: 'iife', target: 'es2021', define: { __V__: JSON.stringify(V) }, logLevel: 'warning',
});
for (const p of ['index', 'pub']) {
  const f = join(web, `${p}.html`);
  writeFileSync(f, readFileSync(f, 'utf8').replace(/(\/apps\/sovnas\/assets\/[a-z0-9._-]+\.(?:js|css))/g, `$1?v=${V}`));
}
const files = walk(web).map((f) => f.slice(web.length + 1));
const bad = files.filter((f) => !/^[a-z0-9._~/-]+$/.test(f));
if (bad.length) { console.error('files clay cannot hold (paths must be lowercase knots):', bad); process.exit(1); }
for (const f of files) console.log(String(statSync(join(web, f)).size).padStart(8), f);
