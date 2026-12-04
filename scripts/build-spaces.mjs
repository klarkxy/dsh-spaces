import { build } from 'esbuild';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const at = path => resolve(root, path);
const distribution = process.argv.includes('--distribution') || process.env.DSH_SPACES_BUILD_TARGET === 'distribution';
const common = { bundle: true, format: 'esm', target: 'es2022', logLevel: 'info', absWorkingDir: root };
const diagnosticBuild = { define: { __DSH_SPACES_LOG_LEVEL__: JSON.stringify(distribution ? 'info' : 'debug') } };
const nodeRequire = 'import { createRequire as __spacesCreateRequire } from "node:module"; const require = __spacesCreateRequire(import.meta.url);';

async function buildNodeCli(entryPoint, outfile, extra = {}) {
  const source = await readFile(at(entryPoint), 'utf8');
  const banner = source.startsWith('#!') ? nodeRequire : `#!/usr/bin/env node\n${nodeRequire}`;
  await build({ ...common, ...diagnosticBuild, platform: 'node', banner: { js: banner }, entryPoints: [entryPoint], outfile, ...extra });
  const check = spawnSync(process.execPath, ['--check', at(outfile)], { cwd: root, stdio: 'inherit', windowsHide: true });
  if (check.status !== 0) throw new Error(`Invalid bundled CLI: ${outfile}`);
}

async function buildClient(packageName, entryPoint, outfile, { extraExternal = [], define, chunk, maxBytes } = {}) {
  const client = await build({ ...common, platform: 'browser', format: 'cjs', jsx: 'automatic', minify: distribution, external: ['@deepseek-ai/*', 'react', 'react/*', ...extraExternal], define, entryPoints: [entryPoint], write: false, metafile: true });
  const clientJs = client.outputFiles.find(file => file.path.endsWith('.js') || file.path === '<stdout>');
  if (!clientJs || client.outputFiles.length !== 1) throw new Error('Each client entry must bundle its styles and code into one host module');
  for (const path of Object.keys(client.metafile.inputs)) {
    if (/node_modules[\\/]react(?:-dom)?[\\/]/.test(path)) throw new Error('Client bundled a second React runtime');
    if (/src[\\/](?:adapters|shared[\\/]node)[\\/]/.test(path)) throw new Error('Client imported Node-only code');
  }
  const registration = chunk ? `id:${JSON.stringify(packageName)},chunk:${JSON.stringify(chunk)}` : `id:${JSON.stringify(packageName)}`;
  const revision = chunk && createHash('sha256').update(clientJs.contents).digest('hex');
  const exported = revision ? `Object.assign(module.exports,{revision:${JSON.stringify(revision)}})` : 'module.exports';
  const output = `window.__ModuleLoader__.load({${registration},factory:(require)=>{const module={exports:{}};const exports=module.exports;\n${clientJs.text}\nreturn ${exported};}});\n`;
  const size = Buffer.byteLength(output);
  if (maxBytes !== undefined && size >= maxBytes) throw new Error(`${outfile} is ${size} bytes; expected less than ${maxBytes}`);
  await writeFile(at(outfile), output);
  return revision;
}


async function buildStandaloneWorkbench(outfile) {
  const result = await build({
    bundle: true,
    platform: 'browser',
    format: 'iife',
    jsx: 'automatic',
    target: 'es2022',
    logLevel: 'info',
    absWorkingDir: root,
    minify: distribution,
    define: { 'process.env.NODE_ENV': JSON.stringify(distribution ? 'production' : 'development') },
    entryPoints: ['packages/plugin/src/workbench/standalone.tsx'],
    outfile,
    write: false,
    metafile: true,
  });
  if (!result.outputFiles?.length) throw new Error('The standalone workbench bundle produced no output');
  for (const path of Object.keys(result.metafile.inputs)) {
    if (/node_modules[\/]@deepseek-ai[\/]/.test(path)) throw new Error('Standalone workbench imported a DSH host package');
    if (/src[\/](?:adapters|shared[\/]node)[\/]/.test(path)) throw new Error('Standalone workbench imported Node-only code');
  }
  await mkdir(dirname(at(outfile)), { recursive: true });
  await writeFile(at(outfile), result.outputFiles.find(file => file.path.endsWith('.js'))?.contents ?? result.outputFiles[0].contents);
}

const sdkExternal = ['@deepseek-ai/*'];
await build({ ...common, ...diagnosticBuild, platform: 'node', banner: { js: nodeRequire }, external: sdkExternal, entryPoints: {
  index: 'packages/plugin/src/index.ts',
  'space-control': 'packages/plugin/src/space-control/index.ts',
  'typert.host': 'packages/plugin/src/typert.host.ts',
  'typert.remote-client': 'packages/plugin/src/typert.remote-client.ts',
}, outdir: 'packages/plugin/lib' });
const hostChunk = 'client.host.js';
const hostRevision = await buildClient('dsh-spaces', 'packages/plugin/src/client/host-view.tsx', `packages/plugin/lib/${hostChunk}`, { extraExternal: ['zod'], chunk: hostChunk });
await buildClient('dsh-spaces', 'packages/plugin/src/client/index.tsx', 'packages/plugin/lib/client.js', {
  maxBytes: 16_000,
  define: {
    __DSH_SPACES_CLIENT_CHUNK__: JSON.stringify(`./${hostChunk}`),
    __DSH_SPACES_CLIENT_CHUNK_REVISION__: JSON.stringify(hostRevision),
  },
});
await copyFile(at('LICENSE'), at('packages/plugin/LICENSE'));

await build({ ...common, ...diagnosticBuild, platform: 'node', banner: { js: nodeRequire }, external: sdkExternal,
  entryPoints: ['packages/view-bridge/src/index.ts'], outfile: 'packages/view-bridge/lib/index.js' });
await build({ ...common, ...diagnosticBuild, platform: 'node', external: sdkExternal,
  entryPoints: ['packages/view-bridge/src/settings.ts'], outfile: 'packages/view-bridge/lib/settings.js' });
await build({ ...common, ...diagnosticBuild, platform: 'node', external: sdkExternal,
  entryPoints: ['packages/view-bridge/src/typert.host.ts'], outfile: 'packages/view-bridge/lib/typert.host.js' });
await buildClient('@dsh-spaces/view-bridge', 'packages/view-bridge/src/client.ts', 'packages/view-bridge/lib/client.js');
await copyFile(at('LICENSE'), at('packages/view-bridge/LICENSE'));

// The retired LLM bridge payload and main-image entry are no longer built;
// drop their outputs from earlier builds so the plugin package stays exact.
await rm(at('packages/plugin/lib/llm-bridge'), { recursive: true, force: true });
await rm(at('packages/plugin/lib/llm-images.js'), { force: true });

// Remove the retired UI automation engine copied by older builds.
await rm(at('packages/supervisor/lib/ui-engine'), { recursive: true, force: true });

// Build the supervisor bundle and its directly hosted workbench page.
await buildNodeCli('packages/supervisor/src/index.ts', 'packages/supervisor/lib/index.js');
await buildStandaloneWorkbench('packages/supervisor/lib/workbench-app.js');
await build({ ...common, ...diagnosticBuild, platform: 'node', banner: { js: nodeRequire },
  entryPoints: ['src/adapters/node/runtime/runtime-install-worker.ts'], outfile: 'packages/supervisor/lib/runtime-install-worker.mjs' });
await copyFile(at('LICENSE'), at('packages/supervisor/LICENSE'));

// Immutable static image assets: names carry the first 12 hex of their SHA-1,
// and the build refuses a resource whose bytes no longer match that hash. The
// host serves the plugin copy at /plugins/dsh-spaces/assets/; the Supervisor
// serves its own copy at /assets/.
await copyStaticAssets();

async function copyStaticAssets() {
  const manifest = JSON.parse(await readFile(at('src/shared/static-assets.json'), 'utf8'));
  for (const file of manifest.files) {
    if (!/^(?:brand\.[-a-f0-9]{12}|space-avatars\/[-a-z0-9]+\.[-a-f0-9]{12})\.webp$/.test(file)) {
      throw new Error(`static asset manifest entry has an unexpected shape: ${file}`);
    }
    const source = file.startsWith('space-avatars/') ? `resources/space-avatars/${file.slice('space-avatars/'.length).replace(/\.[-a-f0-9]{12}\.webp$/, '.webp')}` : 'resources/brand.webp';
    const bytes = await readFile(at(source));
    const digest = createHash('sha1').update(bytes).digest('hex').slice(0, 12);
    if (!file.includes(`.${digest}.`)) throw new Error(`static asset ${file} does not match the SHA-1 of ${source}`);
    for (const target of [`packages/plugin/lib/assets/${file}`, `packages/supervisor/lib/assets/${file}`]) {
      await mkdir(dirname(at(target)), { recursive: true });
      await writeFile(at(target), bytes);
    }
  }
}

// These immutable program resources are copied out of profiles before launch.
await rm(at('packages/plugin/lib/supervisor'), { recursive: true, force: true });
await cp(at('packages/supervisor/lib'), at('packages/plugin/lib/supervisor'), { recursive: true });
await copyFile(at('packages/supervisor/package.json'), at('packages/plugin/lib/supervisor/package.json'));
await rm(at('packages/plugin/lib/view-bridge/lib'), { recursive: true, force: true });
await cp(at('packages/view-bridge/lib'), at('packages/plugin/lib/view-bridge/lib'), { recursive: true });
for (const file of ['package.json', 'cordis.patch.yml', 'LICENSE']) {
  await copyFile(at(`packages/view-bridge/${file}`), at(`packages/plugin/lib/view-bridge/${file}`));
}
await writeSpacesComponentPayload();
await copyFile(at('packages/plugin/lib/supervisor/manifest.json'), at('packages/supervisor/lib/manifest.json'));
await buildNodeCli('packages/doctor/src/index.ts', 'packages/doctor/lib/index.js');
await copyFile(at('LICENSE'), at('packages/doctor/LICENSE'));

async function writeSpacesComponentPayload() {
  const scratch = await mkdtemp(join(tmpdir(), 'dsh-spaces-component-payload-'));
  const outfile = join(scratch, 'component-payload.mjs');
  try {
    const bundle = await build({
      ...common,
      platform: 'node',
      bundle: true,
      format: 'esm',
      entryPoints: ['src/adapters/node/payload/component-payload.ts'],
      outfile,
      write: false,
    });
    // Keep temporary-file writes in the Node process that created the scratch
    // directory. A long-lived native build service may not have that access.
    if (bundle.outputFiles.length !== 1) throw new Error('Expected one component payload module');
    await writeFile(outfile, bundle.outputFiles[0].contents);
    const check = spawnSync(process.execPath, ['--check', outfile], { cwd: root, stdio: 'inherit', windowsHide: true });
    if (check.status !== 0) throw new Error('Invalid bundled component payload module');
    const mod = await import(pathToFileURL(outfile).href);
    if (typeof mod.writeViewBridgeArchive !== 'function' || typeof mod.writeComponentPayloadManifest !== 'function') {
      throw new Error('component-payload module did not export the payload writers');
    }
    const archive = mod.writeViewBridgeArchive(at('packages/plugin/lib'));
    if (typeof archive !== 'string' || !archive.replaceAll("\\", '/').endsWith('/lib/view-bridge.tgz')) {
      throw new Error('view-bridge archive write did not return lib/view-bridge.tgz');
    }
    const result = mod.writeComponentPayloadManifest(at('packages/plugin/lib'));
    if (!result?.manifest || typeof result.digest !== 'string' || !/^[a-f0-9]{64}$/.test(result.digest)) {
      throw new Error('component payload write did not return a validated manifest');
    }
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
