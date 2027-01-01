/** Copy the private DSH plugin into this package. The published tarball is the only install target. */
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const PLUGIN_FILES = ['index.js', 'session-auth.js', 'service-process.js', 'service-worker.js', 'row-config.js', 'acp-mcp-stdio.js'];
// Subpath adapters exported by @1agents/dreammate-node and referenced by
// package subpath in cordis.patch.yml so DSH displays clean module names
// instead of absolute file:// URLs.
const SUBPATH_ADAPTERS = [
  { subpath: './yima-tailnet-trust', file: 'yima-tailnet-trust.mjs' },
  { subpath: './yima-shared-loopback', file: 'yima-shared-loopback.mjs' },
  { subpath: './host-switcher', file: 'src/host-switcher.js', source: 'src/host-switcher.js' },
];
const EXTRA_EMBED_FILES = ['src/session-lock-owner.js'];
const PATCH_MODULES = [...SUBPATH_ADAPTERS.map(item => item.file), ...EXTRA_EMBED_FILES, 'client.js'];
const DISPLAY_FILES = ['locale/zh.json', 'locale/en.json', 'host-switcher-icon.svg'];
const DOC_FILES = ['cordis.patch.yml', 'README.md', 'LICENSE'];

export function embedDsh(root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))) {
  const pluginRoot = join(root, 'packages/dsh-plugin');
  const source = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'));
  const target = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(source.private, true, 'DSH source package must not be published');
  assert.equal(source.name, '@1agents/dsh-dreammate-node');
  assert.equal(target.name, '@1agents/dreammate-node');
  assert.equal(target.dependencies?.['@1agents/dsh-dreammate-node'], undefined, 'DSH plugin must be embedded, not depended on');
  assert.equal(target.dsh?.bundle?.patch, './vendor/dsh/cordis.patch.yml');
  assert.equal(target.exports?.['./client']?.default, './vendor/dsh/client.js',
    'package exports["./client"].default must point to the embedded DSH browser client');
  const patch = readFileSync(join(pluginRoot, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /name: '@1agents\/dreammate-node'/, 'DSH patch must load the package root');
  for (const { subpath, file } of SUBPATH_ADAPTERS) {
    const spec = `${target.name}${subpath.slice(1)}`;
    assert.equal(target.exports?.[subpath], `./vendor/dsh/${file}`,
      `package exports["${subpath}"] must map to ./vendor/dsh/${file}`);
    assert.match(patch, new RegExp(`name: '${spec.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`),
      `DSH patch must load ${spec} via package subpath export`);
  }
  assert.equal(target.exports?.['./host-switcher/locale/*.json'], './vendor/dsh/locale/*.json');
  assert.equal(target.exports?.['./host-switcher/icon'], './vendor/dsh/host-switcher-icon.svg');
  assert.doesNotMatch(patch, /dsh-dreammate-node/);
  const destination = join(root, 'vendor/dsh');
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const name of PLUGIN_FILES) cpSync(join(pluginRoot, 'src', name), join(destination, name));
  for (const { file, source } of SUBPATH_ADAPTERS) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(pluginRoot, source ?? file), target);
  }
  for (const file of EXTRA_EMBED_FILES) {
    const target = join(destination, file);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(pluginRoot, file), target);
  }
  cpSync(join(pluginRoot, 'client.js'), join(destination, 'client.js'));
  for (const name of DISPLAY_FILES) {
    const target = join(destination, name);
    mkdirSync(dirname(target), { recursive: true });
    cpSync(join(pluginRoot, name), target);
  }
  for (const name of DOC_FILES) cpSync(join(pluginRoot, name), join(destination, name));
  verifyEmbedded(root);
  return destination;
}

export function verifyEmbedded(root = dirname(fileURLToPath(new URL('../package.json', import.meta.url)))) {
  const target = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const destination = join(root, 'vendor/dsh');
  for (const name of [...PLUGIN_FILES, ...PATCH_MODULES, ...DISPLAY_FILES, ...DOC_FILES]) {
    readFileSync(join(destination, name));
  }
  const patch = readFileSync(join(destination, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, new RegExp(`name: '${target.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`));
  assert.equal(target.dsh.bundle.patch, './vendor/dsh/cordis.patch.yml');
  const listed = target.files ?? [];
  assert.ok(listed.includes('vendor/dsh'), 'package files must include the embedded plugin');
}

function main() {
  const destination = embedDsh();
  console.log(`Embedded DSH plugin in ${destination}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
