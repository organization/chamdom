import type { Context } from 'node:vm'

import { LegacyFakeTimers, ModernFakeTimers } from '@jest/fake-timers'
import { ModuleMocker } from 'jest-mock'
import { installCommonGlobals } from 'jest-util'

import { closeTestWindow, createTestWindow, type EnvironmentOptions } from './common.ts'

interface JestConfig {
  projectConfig: {
    testEnvironmentOptions: EnvironmentOptions & { customExportConditions?: string[] }
    globals: Record<string, unknown>
    fakeTimers: Record<string, unknown>
  }
}

interface JestContext {
  console: Console
}

type ErrorEventLike = Event & { error?: unknown }

export default class ChamdomEnvironment {
  global: (Window & typeof globalThis) | null
  fakeTimers: LegacyFakeTimers<number> | null
  fakeTimersModern: ModernFakeTimers | null
  moduleMocker: ModuleMocker | null
  customExportConditions: string[]
  #errorListener: ((event: ErrorEventLike) => void) | null

  constructor(config: JestConfig, context: JestContext) {
    const { projectConfig } = config
    const options = projectConfig.testEnvironmentOptions
    const global = createTestWindow({ url: 'http://localhost/', ...options }, true, { console: context.console })
    this.global = global
    const target = global as unknown as Record<string, unknown>
    target.global = global
    ;(target.Error as ErrorConstructor).stackTraceLimit = 100
    installCommonGlobals(global as never, projectConfig.globals as never)
    let userErrorListeners = 0
    this.#errorListener = (event) => {
      if (userErrorListeners === 0 && event.error != null) {
        process.emit('uncaughtException', event.error as Error)
      }
    }
    global.addEventListener('error', this.#errorListener as EventListener)
    const addEventListener = global.addEventListener.bind(global)
    const removeEventListener = global.removeEventListener.bind(global)
    target.addEventListener = function (...args: Parameters<typeof addEventListener>) {
      if (args[0] === 'error') {
        userErrorListeners++
      }
      return addEventListener(...args)
    }
    target.removeEventListener = function (...args: Parameters<typeof removeEventListener>) {
      if (args[0] === 'error') {
        userErrorListeners--
      }
      return removeEventListener(...args)
    }
    this.customExportConditions = options.customExportConditions ?? ['browser']
    this.moduleMocker = new ModuleMocker(global as never)
    this.fakeTimers = new LegacyFakeTimers({
      config: projectConfig as never,
      global: global as never,
      moduleMocker: this.moduleMocker,
      timerConfig: { idToRef: (id: number) => id, refToId: (ref: number) => ref },
    })
    this.fakeTimersModern = new ModernFakeTimers({ config: projectConfig as never, global: global as never })
  }

  async setup(): Promise<void> {}

  async teardown(): Promise<void> {
    this.fakeTimers?.dispose()
    this.fakeTimersModern?.dispose()
    if (this.global !== null) {
      if (this.#errorListener !== null) {
        this.global.removeEventListener('error', this.#errorListener as EventListener)
      }
      closeTestWindow(this.global)
    }
    this.#errorListener = null
    this.global = null
    this.fakeTimers = null
    this.fakeTimersModern = null
    this.moduleMocker = null
  }

  exportConditions(): string[] {
    return this.customExportConditions
  }

  getVmContext(): Context | null {
    return this.global as Context | null
  }
}

export const TestEnvironment = ChamdomEnvironment
