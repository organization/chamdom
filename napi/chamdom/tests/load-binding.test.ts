import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Rolldown } from 'tsdown';

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(packageDir, 'dist');

const muslFirst = (): boolean => {
  try {
    return readFileSync('/usr/bin/ldd', 'latin1').includes('musl');
  } catch {
    return false;
  }
};

const currentTriple = (): string => {
  const { platform, arch } = process;
  let candidates: string[];
  switch (platform) {
    case 'darwin':
      candidates = ['darwin-universal', `darwin-${arch}`];
      break;
    case 'win32':
      candidates = [`win32-${arch}-msvc`, `win32-${arch}-gnu`];
      break;
    case 'linux':
      candidates = (muslFirst() ? ['musl', 'gnu'] : ['gnu', 'musl']).map((abi) =>
        arch === 'arm' ? `linux-arm-${abi}eabihf` : `linux-${arch}-${abi}`,
      );
      break;
    default:
      candidates = [`${platform}-${arch}`];
      break;
  }
  const found = candidates.find((triple) => existsSync(join(packageDir, `chamdom.${triple}.node`)));
  assert.ok(found !== undefined, `Expected built .node addon in ${packageDir} for ${candidates.join(' or ')}`);
  return found;
};

const triple = currentTriple();
const addonFile = join(packageDir, `chamdom.${triple}.node`);
const bindingPackage = `@chamdom/binding-${triple}`;

const writeJson = (path: string, value: unknown): void => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
};

const copyChamdomPackage = (targetDir: string): void => {
  mkdirSync(targetDir, { recursive: true });
  cpSync(distDir, join(targetDir, 'dist'), { recursive: true });
  writeJson(join(targetDir, 'package.json'), {
    name: 'chamdom',
    version: '0.1.4',
    type: 'module',
    main: './dist/index.js',
    types: './dist/index.d.ts',
    exports: {
      '.': {
        types: './dist/index.d.ts',
        default: './dist/index.js',
      },
      './package.json': './package.json',
    },
  });
};

const writeBindingPackage = (targetDir: string, name: string): void => {
  mkdirSync(targetDir, { recursive: true });
  const filename = `chamdom.${triple}.node`;
  cpSync(addonFile, join(targetDir, filename));
  writeJson(join(targetDir, 'package.json'), {
    name,
    version: '0.1.4',
    main: filename,
  });
};

const writeWasiStub = (targetDir: string): void => {
  mkdirSync(targetDir, { recursive: true });
  writeFileSync(
    join(targetDir, 'chamdom.wasi.cjs'),
    "module.exports = { header() { throw new Error('WASI_BINDING_LOADED'); } };\n",
  );
  writeJson(join(targetDir, 'package.json'), {
    name: '@chamdom/binding-wasm32-wasi',
    version: '0.1.4',
    main: 'chamdom.wasi.cjs',
  });
};

const createIsolatedPnpmFixture = (options: {
  withNative: boolean;
  withWasiStub?: boolean;
  withBundled?: boolean;
}): { root: string; pnpmChamdomDir: string } => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'chamdom-loader-')));
  writeJson(join(root, 'package.json'), { name: 'repro', private: true, type: 'module' });
  const pnpmChamdomDir = join(root, 'node_modules', '.pnpm', 'chamdom@0.1.4', 'node_modules', 'chamdom');
  copyChamdomPackage(pnpmChamdomDir);
  if (options.withNative) {
    writeBindingPackage(
      join(root, 'node_modules', '.pnpm', 'chamdom@0.1.4', 'node_modules', '@chamdom', `binding-${triple}`),
      bindingPackage,
    );
  }
  if (options.withWasiStub) {
    writeWasiStub(
      join(root, 'node_modules', '.pnpm', 'chamdom@0.1.4', 'node_modules', '@chamdom', 'binding-wasm32-wasi'),
    );
  }
  mkdirSync(join(root, 'node_modules'), { recursive: true });
  symlinkSync(pnpmChamdomDir, join(root, 'node_modules', 'chamdom'), 'junction');
  if (options.withBundled) {
    cpSync(distDir, join(root, 'bundled'), { recursive: true });
  }
  return { root, pnpmChamdomDir };
};

const createFlatFixture = (withBundled: boolean): string => {
  const root = mkdtempSync(join(tmpdir(), 'chamdom-loader-flat-'));
  writeJson(join(root, 'package.json'), { name: 'repro-flat', private: true, type: 'module' });
  copyChamdomPackage(join(root, 'node_modules', 'chamdom'));
  writeBindingPackage(join(root, 'node_modules', '@chamdom', `binding-${triple}`), bindingPackage);
  if (withBundled) {
    cpSync(distDir, join(root, 'bundled'), { recursive: true });
  }
  return root;
};

const runNode = (
  cwd: string,
  specifier: string,
  options?: { extraEnv?: Record<string, string>; nodeArgs?: string[] },
): { status: number | null; stdout: string; stderr: string } => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_PATH;
  delete env.NAPI_RS_NATIVE_LIBRARY_PATH;
  delete env.NAPI_RS_FORCE_WASI;
  if (options?.extraEnv !== undefined) {
    Object.assign(env, options.extraEnv);
  }
  const code = `import(${JSON.stringify(specifier)}).then((m) => { const w = m.createWindow({}); m.closeWindow(w); console.log('OK'); })`;
  const result = spawnSync(process.execPath, [...(options?.nodeArgs ?? []), '-e', code], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

test('bundled copy loads native binding from isolated pnpm layout without NODE_PATH', () => {
  const { root } = createIsolatedPnpmFixture({ withNative: true, withBundled: true });
  try {
    const result = runNode(root, './bundled/index.js');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('bundled copy loads native binding from isolated pnpm layout with --preserve-symlinks', () => {
  const { root } = createIsolatedPnpmFixture({ withNative: true, withBundled: true });
  try {
    const result = runNode(root, './bundled/index.js', { nodeArgs: ['--preserve-symlinks'] });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('direct package import loads native binding from isolated pnpm layout', () => {
  const { root } = createIsolatedPnpmFixture({ withNative: true });
  try {
    const result = runNode(root, 'chamdom');
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('flat node_modules layout loads native binding via bundle and direct import', () => {
  const root = createFlatFixture(true);
  try {
    const bundled = runNode(root, './bundled/index.js');
    assert.equal(bundled.status, 0, bundled.stderr);
    assert.equal(bundled.stdout.trim(), 'OK');

    const direct = runNode(root, 'chamdom');
    assert.equal(direct.status, 0, direct.stderr);
    assert.equal(direct.stdout.trim(), 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('NAPI_RS_NATIVE_LIBRARY_PATH loads addon without node_modules', () => {
  const root = mkdtempSync(join(tmpdir(), 'chamdom-loader-override-'));
  try {
    writeJson(join(root, 'package.json'), { name: 'repro-override', private: true, type: 'module' });
    cpSync(distDir, join(root, 'bundled'), { recursive: true });
    const result = runNode(root, './bundled/index.js', {
      extraEnv: { NAPI_RS_NATIVE_LIBRARY_PATH: addonFile },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'OK');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('WASI fallback package resolves from chamdom package root in isolated pnpm layout', () => {
  const { root } = createIsolatedPnpmFixture({ withNative: false, withWasiStub: true, withBundled: true });
  try {
    const result = runNode(root, './bundled/index.js', {
      extraEnv: { NAPI_RS_FORCE_WASI: 'error' },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /WASI_BINDING_LOADED/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('missing binary error lists attempted locations including chamdom package root', () => {
  const { root, pnpmChamdomDir } = createIsolatedPnpmFixture({ withNative: false, withBundled: true });
  try {
    const result = runNode(root, './bundled/index.js');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /chamdom could not load its native addon/);
    assert.ok(result.stderr.includes(`${bindingPackage} (`), result.stderr);
    assert.ok(result.stderr.includes(`${bindingPackage} from ${pnpmChamdomDir}`), result.stderr);
    assert.ok(result.stderr.includes(`@chamdom/binding-wasm32-wasi from ${pnpmChamdomDir}`), result.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const bundleEntry = async (
  entry: string,
  outfile: string,
  format: 'esm' | 'cjs',
  define?: Record<string, string>,
): Promise<void> => {
  const bundle = await Rolldown.rolldown({
    input: entry,
    platform: 'node',
    transform: define === undefined ? undefined : { define },
  });
  try {
    await bundle.write({ file: outfile, format });
  } finally {
    await bundle.close();
  }
};

const writeBundleEntry = (root: string): string => {
  const entry = join(root, 'src-entry.js');
  writeFileSync(
    entry,
    "import { createWindow, closeWindow } from 'chamdom';\nconst w = createWindow({ html: '<p>ok</p>' });\nconsole.log(w.document.querySelector('p').textContent);\ncloseWindow(w);\n",
  );
  return entry;
};

const runBundleDynamic = (
  cwd: string,
  bundleFile: string,
  extraArgs?: string[],
): { status: number | null; stdout: string; stderr: string } => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_PATH;
  delete env.NAPI_RS_NATIVE_LIBRARY_PATH;
  delete env.NAPI_RS_FORCE_WASI;
  const result = spawnSync(process.execPath, ['-e', `import(${JSON.stringify(bundleFile)})`, ...(extraArgs ?? [])], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

test('rolldown ESM and CJS bundles load native binding from isolated pnpm layout with different cwd and no argv[1]', async () => {
  const { root } = createIsolatedPnpmFixture({ withNative: true });
  try {
    const entry = writeBundleEntry(root);
    const outDir = join(root, 'dist', 'main');
    mkdirSync(outDir, { recursive: true });
    const esmFile = join(outDir, 'bundle.mjs');
    const cjsFile = join(outDir, 'bundle.cjs');
    await bundleEntry(entry, esmFile, 'esm');
    await bundleEntry(entry, cjsFile, 'cjs');

    const esm = runBundleDynamic(tmpdir(), esmFile);
    assert.equal(esm.status, 0, esm.stderr);
    assert.equal(esm.stdout.trim(), 'ok');

    const cjs = runBundleDynamic(tmpdir(), cjsFile);
    assert.equal(cjs.status, 0, cjs.stderr);
    assert.equal(cjs.stdout.trim(), 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('CJS bundle without import.meta.url falls back to __filename for pnpm layout and colocated .node', async () => {
  const { root } = createIsolatedPnpmFixture({ withNative: true });
  const colocatedRoot = realpathSync(mkdtempSync(join(tmpdir(), 'chamdom-loader-colocated-')));
  try {
    const entry = writeBundleEntry(root);
    const cjsFile = join(root, 'dist', 'main', 'esbuild-style.cjs');
    mkdirSync(dirname(cjsFile), { recursive: true });
    await bundleEntry(entry, cjsFile, 'cjs', { 'import.meta.url': 'undefined' });

    const pnpmResult = runBundleDynamic(tmpdir(), cjsFile);
    assert.equal(pnpmResult.status, 0, pnpmResult.stderr);
    assert.equal(pnpmResult.stdout.trim(), 'ok');

    const colocatedBundle = join(colocatedRoot, 'bundle.cjs');
    cpSync(cjsFile, colocatedBundle);
    cpSync(addonFile, join(colocatedRoot, `chamdom.${triple}.node`));

    const colocatedResult = runBundleDynamic(tmpdir(), colocatedBundle);
    assert.equal(colocatedResult.status, 0, colocatedResult.stderr);
    assert.equal(colocatedResult.stdout.trim(), 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(colocatedRoot, { recursive: true, force: true });
  }
});

test('directory process.argv[1] resolves chamdom inside that directory', async () => {
  const { root } = createIsolatedPnpmFixture({ withNative: true });
  const holder = realpathSync(mkdtempSync(join(tmpdir(), 'chamdom-loader-argv-')));
  try {
    const entry = writeBundleEntry(root);
    const esmFile = join(holder, 'bundle.mjs');
    await bundleEntry(entry, esmFile, 'esm', { 'import.meta.url': 'undefined' });

    const result = runBundleDynamic(tmpdir(), esmFile, [root]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(holder, { recursive: true, force: true });
  }
});
