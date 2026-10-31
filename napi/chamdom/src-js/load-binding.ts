import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type * as Native from '../binding.js'

export type NativeBinding = typeof Native
export type BindingTarget = 'native' | 'wasm32-wasi'

const { createRequire } = process.getBuiltinModule('node:module')

const currentFile = (): string | undefined => {
  try {
    return import.meta.url.startsWith('file:') ? fileURLToPath(import.meta.url) : undefined
  } catch {
    return undefined
  }
}

const isMusl = (): boolean => {
  ;(process.report as { excludeNetwork?: boolean }).excludeNetwork = true
  const header = (process.report.getReport() as { header?: { glibcVersionRuntime?: string } }).header
  return header?.glibcVersionRuntime === undefined
}

function triples(): string[] {
  const { platform, arch } = process
  switch (platform) {
    case 'darwin':
      return ['darwin-universal', `darwin-${arch}`]
    case 'win32':
      return [`win32-${arch}-msvc`, `win32-${arch}-gnu`]
    case 'linux': {
      const abi = isMusl() ? 'musl' : 'gnu'
      return [arch === 'arm' ? `linux-arm-${abi}eabihf` : `linux-${arch}-${abi}`]
    }
    case 'android':
      return [arch === 'arm' ? 'android-arm-eabi' : `android-${arch}`]
    default:
      return [`${platform}-${arch}`]
  }
}

export function loadBinding(): { binding: NativeBinding; target: BindingTarget } {
  const here = currentFile()
  const entry = process.argv[1] === undefined ? undefined : resolve(process.argv[1])
  const bases = [...new Set([here, entry, join(process.cwd(), 'index.js')].filter((base) => base !== undefined))]
  const requires = bases.map((base) => createRequire(base))
  const failures: string[] = []
  const attempt = (label: string, load: () => NativeBinding): NativeBinding | undefined => {
    try {
      return load()
    } catch (error) {
      failures.push(`${label} (${(error as Error).message.split('\n')[0]})`)
      return undefined
    }
  }
  const directories = (): string[] => {
    const roots = requires.flatMap((require) => {
      try {
        return [dirname(require.resolve('chamdom/package.json'))]
      } catch {
        return []
      }
    })
    return [...new Set([...(here === undefined ? [] : [dirname(dirname(here))]), ...bases.map(dirname), ...roots])]
  }
  const find = (files: string[], packages: string[]): NativeBinding | undefined => {
    for (const directory of directories()) {
      for (const name of files) {
        const file = join(directory, name)
        if (existsSync(file)) {
          const binding = attempt(file, () => requires[0](file))
          if (binding !== undefined) {
            return binding
          }
        }
      }
    }
    for (const name of packages) {
      for (const require of requires) {
        const binding = attempt(name, () => require(name))
        if (binding !== undefined) {
          return binding
        }
      }
    }
    return undefined
  }
  const native = (): NativeBinding | undefined => {
    const override = process.env.NAPI_RS_NATIVE_LIBRARY_PATH
    if (override) {
      return attempt(override, () => requires[0](resolve(override)))
    }
    const names = triples()
    return find(
      names.map((triple) => `chamdom.${triple}.node`),
      names.map((triple) => `chamdom-${triple}`),
    )
  }
  const wasi = (): NativeBinding | undefined => find(['chamdom.wasi.cjs'], ['chamdom-wasm32-wasi'])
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
          ]
  for (const [target, load] of order) {
    const binding = load()
    if (binding !== undefined) {
      return { binding, target }
    }
  }
  throw new Error(
    `chamdom could not load its native addon for ${triples().join(' or ')}. Install the matching chamdom-<platform> package, put chamdom.<platform>.node next to the bundle, or set NAPI_RS_NATIVE_LIBRARY_PATH.${failures.length > 0 ? ` Tried: ${failures.join('; ')}` : ''}`,
  )
}
