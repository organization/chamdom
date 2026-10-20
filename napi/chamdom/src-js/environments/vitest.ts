import { type EnvironmentOptions, closeTestWindow, createTestWindow } from './common.ts'

interface PopulateResult {
  keys: Set<string>
  originals: Map<string | symbol, PropertyDescriptor>
}

type Populate = (
  global: object,
  window: object,
  options: { bindFunctions: boolean; additionalKeys: string[] },
) => PopulateResult

const ADDITIONAL_KEYS = [
  'AbortController',
  'AbortSignal',
  'CustomElementRegistry',
  'customElements',
  'ShadowRoot',
  'MutationObserver',
]

export default {
  name: 'chamdom',
  viteEnvironment: 'client',
  async setupVM({ chamdom = {} }: { chamdom?: EnvironmentOptions }) {
    let window: (Window & typeof globalThis) | undefined = createTestWindow(chamdom, true)
    return {
      getVmContext() {
        return window
      },
      teardown() {
        if (window !== undefined) {
          closeTestWindow(window)
          window = undefined
        }
      },
    }
  },
  async setup(global: Record<string, unknown>, { chamdom = {} }: { chamdom?: EnvironmentOptions }) {
    const { populateGlobal } = (await import('vitest/runtime' as string)) as { populateGlobal: Populate }
    const window = createTestWindow(chamdom, false)
    const { keys, originals } = populateGlobal(global, window, { bindFunctions: true, additionalKeys: ADDITIONAL_KEYS })
    return {
      teardown(target: Record<string, unknown>) {
        closeTestWindow(window)
        for (const key of keys) {
          delete target[key]
        }
        for (const [key, descriptor] of originals) {
          Object.defineProperty(target, key, descriptor)
        }
      },
    }
  },
}
