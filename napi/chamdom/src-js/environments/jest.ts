import type { Context } from 'node:vm';

import { LegacyFakeTimers, ModernFakeTimers } from '@jest/fake-timers';
import { ModuleMocker } from 'jest-mock';
import { installCommonGlobals } from 'jest-util';

import { closeTestWindow, createTestWindow } from './common';
import { getProperty, setProperty } from '../schemas';
import type { ErrorEventLike, JestConfig, JestContext } from '../types/compat';

export default class ChamdomEnvironment {
  global: (Window & typeof globalThis) | null;
  fakeTimers: LegacyFakeTimers<number> | null;
  fakeTimersModern: ModernFakeTimers | null;
  moduleMocker: ModuleMocker | null;
  customExportConditions: string[];
  #errorListener: ((event: ErrorEventLike) => void) | null;

  constructor(config: JestConfig, context: JestContext) {
    const { projectConfig } = config;
    const options = projectConfig.testEnvironmentOptions;
    const global = createTestWindow({ url: 'http://localhost/', ...options }, true, { console: context.console });
    this.global = global;
    setProperty(global, 'global', global);
    const errorConstructor = getProperty(global, 'Error');
    if (typeof errorConstructor === 'function') {
      setProperty(errorConstructor, 'stackTraceLimit', 100);
    }
    installCommonGlobals(global, projectConfig.globals);
    let userErrorListeners = 0;
    this.#errorListener = (event) => {
      if (userErrorListeners === 0 && event.error != null) {
        process.emit('uncaughtException', event.error as Error);
      }
    };
    global.addEventListener('error', this.#errorListener);
    const addEventListener = global.addEventListener.bind(global);
    const removeEventListener = global.removeEventListener.bind(global);
    setProperty(global, 'addEventListener', (...args: Parameters<typeof addEventListener>) => {
      if (args[0] === 'error') {
        userErrorListeners++;
      }
      return addEventListener(...args);
    });
    setProperty(global, 'removeEventListener', (...args: Parameters<typeof removeEventListener>) => {
      if (args[0] === 'error') {
        userErrorListeners--;
      }
      return removeEventListener(...args);
    });
    this.customExportConditions = options.customExportConditions ?? ['browser'];
    this.moduleMocker = new ModuleMocker(global);
    this.fakeTimers = new LegacyFakeTimers({
      config: projectConfig,
      global,
      moduleMocker: this.moduleMocker,
      timerConfig: { idToRef: (id: number) => id, refToId: (ref: number) => ref },
    });
    this.fakeTimersModern = new ModernFakeTimers({ config: projectConfig, global });
  }

  setup(): Promise<void> {
    return Promise.resolve();
  }

  teardown(): Promise<void> {
    this.fakeTimers?.dispose();
    this.fakeTimersModern?.dispose();
    if (this.global !== null) {
      if (this.#errorListener !== null) {
        this.global.removeEventListener('error', this.#errorListener);
      }
      closeTestWindow(this.global);
    }
    this.#errorListener = null;
    this.global = null;
    this.fakeTimers = null;
    this.fakeTimersModern = null;
    this.moduleMocker = null;
    return Promise.resolve();
  }

  exportConditions(): string[] {
    return this.customExportConditions;
  }

  getVmContext(): Context | null {
    return this.global;
  }
}

export const TestEnvironment = ChamdomEnvironment;
