import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStringRecord } from './schemas';
import type { BindingTarget, NativeBinding } from './types/common';

const { createRequire } = process.getBuiltinModule('node:module');

const CHAMDOM_MANIFEST = 'chamdom/package.json';

const currentFile = (): string | undefined => {
  try {
    if (typeof import.meta.url === 'string' && import.meta.url.startsWith('file:')) {
      return fileURLToPath(import.meta.url);
    }
  } catch {}
  return typeof __filename === 'string' && isAbsolute(__filename) ? __filename : undefined;
};

const entryFile = (): string | undefined => {
  const arg = process.argv[1];
  if (!arg) {
    return undefined;
  }
  const full = resolve(arg);
  try {
    return statSync(full).isDirectory() ? join(full, 'index.js') : full;
  } catch {
    return full;
  }
};

const muslFirst = (): boolean => {
  try {
    return readFileSync('/usr/bin/ldd', 'latin1').includes('musl');
  } catch {
    return false;
  }
};

const triples = (): string[] => {
  const { platform, arch } = process;
  switch (platform) {
    case 'darwin':
      return ['darwin-universal', `darwin-${arch}`];
    case 'win32':
      return [`win32-${arch}-msvc`, `win32-${arch}-gnu`];
    case 'linux':
      return (muslFirst() ? ['musl', 'gnu'] : ['gnu', 'musl']).map((abi) =>
        arch === 'arm' ? `linux-arm-${abi}eabihf` : `linux-${arch}-${abi}`,
      );
    case 'android':
      return [arch === 'arm' ? 'android-arm-eabi' : `android-${arch}`];
    default:
      return [`${platform}-${arch}`];
  }
};

export const loadBinding = (): { binding: NativeBinding; target: BindingTarget } => {
  const here = currentFile();
  const entry = entryFile();
  const bases = [...new Set([here, entry, join(process.cwd(), 'index.js')].filter((base) => base !== undefined))];
  const requires = bases.map((base) => createRequire(base));
  const failures: string[] = [];
  const attempt = (label: string, load: () => unknown): NativeBinding | undefined => {
    try {
      const loaded = load();
      return isStringRecord(loaded) ? (loaded as NativeBinding) : undefined;
    } catch (error) {
      failures.push(`${label} (${(error as Error).message.split('\n')[0]})`);
      return undefined;
    }
  };
  const packageRoots = [
    ...new Set(
      requires.flatMap((req) => {
        try {
          const manifest = req.resolve(CHAMDOM_MANIFEST);
          const root = dirname(manifest);
          try {
            const real = realpathSync(manifest);
            return real === manifest ? [root] : [root, dirname(real)];
          } catch {
            return [root];
          }
        } catch {
          return [];
        }
      }),
    ),
  ];
  const packageRequires = packageRoots.map((root) => ({
    root,
    req: createRequire(join(root, 'package.json')),
  }));
  const local = [here, entry].filter((file) => file !== undefined).map(dirname);
  const directories = [
    ...new Set([...(here === undefined ? [] : [dirname(dirname(here))]), ...local, ...packageRoots]),
  ];
  const find = (files: string[], packages: string[]): NativeBinding | undefined => {
    for (const directory of directories) {
      for (const name of files) {
        const file = join(directory, name);
        if (existsSync(file)) {
          const binding = attempt(file, () => requires[0](file));
          if (binding !== undefined) {
            return binding;
          }
        }
      }
    }
    for (const name of packages) {
      for (const req of requires) {
        const binding = attempt(name, () => req(name));
        if (binding !== undefined) {
          return binding;
        }
      }
      for (const { root, req } of packageRequires) {
        const binding = attempt(`${name} from ${root}`, () => req(name));
        if (binding !== undefined) {
          return binding;
        }
      }
    }
    return undefined;
  };
  const native = (): NativeBinding | undefined => {
    const override = process.env.NAPI_RS_NATIVE_LIBRARY_PATH;
    if (override) {
      return attempt(override, () => requires[0](resolve(override)));
    }
    const names = triples();
    return find(
      names.map((triple) => `chamdom.${triple}.node`),
      names.map((triple) => `@chamdom/binding-${triple}`),
    );
  };
  const wasi = (): NativeBinding | undefined => find(['chamdom.wasi.cjs'], ['@chamdom/binding-wasm32-wasi']);
  const order: [BindingTarget, () => NativeBinding | undefined][] =
    process.env.NAPI_RS_FORCE_WASI === 'error'
      ? [['wasm32-wasi', wasi]]
      : process.env.NAPI_RS_FORCE_WASI === 'true'
        ? [
            ['wasm32-wasi', wasi],
            ['native', native],
          ]
        : [
            ['native', native],
            ['wasm32-wasi', wasi],
          ];
  for (const [target, load] of order) {
    const binding = load();
    if (binding !== undefined) {
      return { binding, target };
    }
  }
  throw new Error(
    `chamdom could not load its native addon for ${triples().join(' or ')}. Install the matching @chamdom/binding-<platform> package, put chamdom.<platform>.node next to the bundle, or set NAPI_RS_NATIVE_LIBRARY_PATH.${failures.length > 0 ? ` Tried: ${failures.join('; ')}` : ''}`,
  );
};
