import { type ChildProcess, fork } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseExpectations } from './schemas';
import { startServer, workerEnv } from './server';
import type { Expectation, Expectations, TestResult, WorkerMessage } from './types';

const ROOT = fileURLToPath(new URL('../third_party/wpt/', import.meta.url));
const DEFAULT_DIRECTORIES = [
  'dom',
  'domparsing',
  'html/dom',
  'html/syntax',
  'html/semantics',
  'shadow-dom',
  'custom-elements',
  'xhr/formdata',
  'FileAPI',
  'css/cssom',
  'css/cssom-view',
  'css/css-cascade',
  'css/css-nesting',
  'css/css-variables',
  'css/selectors',
  'css/css-conditional',
  'css/mediaqueries',
  'resize-observer',
  'intersection-observer',
  'html/canvas',
];
const SKIPPED_DIRECTORIES = new Set([
  'resources',
  'support',
  'tools',
  'common',
  'crashtests',
  'reference',
  'references',
]);

const args = process.argv.slice(2);
const update = args.includes('--update');
const verbose = args.includes('--verbose');
const engine = args.find((arg) => arg.startsWith('--engine='))?.slice('--engine='.length) ?? 'chamdom';
const multiplier = Number(
  args.find((arg) => arg.startsWith('--timeout-multiplier='))?.slice('--timeout-multiplier='.length) ?? 1,
);
const EXPECTATIONS = fileURLToPath(
  new URL(engine === 'chamdom' ? './expectations.json' : `./expectations-${engine}.json`, import.meta.url),
);
const filters = args.filter((arg) => !arg.startsWith('--'));

if (!existsSync(ROOT)) {
  console.error('run scripts/fetch-wpt.sh to download the web-platform-tests checkout');
  process.exit(1);
}

const CSS_PARSING_DIRECTORIES = readdirSync(join(ROOT, 'css'))
  .map((spec) => `css/${spec}/parsing`)
  .filter(
    (directory) =>
      existsSync(join(ROOT, directory)) && !DEFAULT_DIRECTORIES.some((covered) => directory.startsWith(`${covered}/`)),
  );

const isTestFile = (path: string, source: () => string): boolean => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (/-(ref|notref|manual)\.|\.(svg|xml)$|-crash\.(html|xhtml)$/.test(name) || name.startsWith('.')) {
    return false;
  }
  if (name.endsWith('.any.js')) {
    const globals = /^\/\/ META: global=(.+)$/m.exec(source());
    return globals === null || globals[1].split(',').some((global) => ['window', 'all'].includes(global.trim()));
  }
  if (name.endsWith('.window.js')) {
    return true;
  }
  if (/\.(html?|xhtml|xht)$/.test(name)) {
    return /<script[^>]+src=["']?\/resources\/testharness\.js/.test(source());
  }
  return false;
};

const variantsOf = (path: string, source: string): string[] => {
  const pattern = path.endsWith('.js')
    ? /^\/\/ META: variant=(.*)$/gm
    : /<meta\s+name=["']?variant["']?\s+content=["']?([^"'>]*)["']?/gi;
  const variants = [...source.matchAll(pattern)].map((match) => match[1].trim());
  return variants.length === 0 ? [''] : variants;
};

const discover = (directory: string, found: string[]): void => {
  if (/[?#]/.test(directory)) {
    found.push(directory);
    return;
  }
  const absolute = join(ROOT, directory);
  if (!existsSync(absolute)) {
    return;
  }
  if (statSync(absolute).isFile()) {
    found.push(...variantsOf(directory, readFileSync(absolute, 'utf8')).map((variant) => directory + variant));
    return;
  }
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRECTORIES.has(entry.name)) {
        discover(path, found);
      }
      continue;
    }
    let source: string | undefined;
    const read = (): string => (source ??= readFileSync(join(ROOT, path), 'utf8'));
    if (isTestFile(path, read)) {
      found.push(...variantsOf(path, read()).map((variant) => path + variant));
    }
  }
};

const tests: string[] = [];
for (const directory of filters.length > 0 ? filters : [...DEFAULT_DIRECTORIES, ...CSS_PARSING_DIRECTORIES]) {
  discover(directory, tests);
}
tests.sort();

const workers = Math.min(availableParallelism(), Math.max(1, Math.ceil(tests.length / 20)));
const BATCH = 25;
const spread = (path: string): number => {
  let hash = 2166136261;
  for (let index = 0; index < path.length; index++) {
    hash = Math.imul(hash ^ path.charCodeAt(index), 16777619);
  }
  return hash >>> 0;
};
const queue = [...tests].sort((a, b) => spread(a) - spread(b));
const results = new Map<string, TestResult>();
const uncaught: string[] = [];

const children = new Set<ChildProcess>();
let stopServer = (): void => {};

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGALRM'] as const) {
  process.on(signal, () => {
    for (const child of children) {
      child.kill('SIGKILL');
    }
    stopServer();
    process.exit(1);
  });
}

const runBatch = (paths: string[]): Promise<void> => {
  return new Promise((resolve) => {
    const pending = [...paths];
    const child = fork(fileURLToPath(new URL('./worker.ts', import.meta.url)), [engine, String(multiplier)], {
      stdio: ['ignore', 'ignore', verbose ? 'inherit' : 'ignore', 'ipc'],
      execArgv: ['--max-old-space-size=4096'],
      env: workerEnv,
    });
    children.add(child);
    let watchdog = setTimeout(() => child.kill('SIGKILL'), 90_000 * multiplier);
    child.on('message', (message: WorkerMessage) => {
      if (message.uncaught === undefined) {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => child.kill('SIGKILL'), 90_000 * multiplier);
      }
      if (message.result !== undefined) {
        results.set(message.result.path, message.result);
        pending.splice(pending.indexOf(message.result.path), 1);
      } else if (message.done) {
        child.kill();
      } else if (message.uncaught !== undefined) {
        uncaught.push(`${message.path ?? '(unknown file)'}: ${message.uncaught.split('\n')[0]}`);
        if (verbose) {
          console.error(message.uncaught);
        }
      }
    });
    child.on('exit', (code, signal) => {
      children.delete(child);
      clearTimeout(watchdog);
      if (pending.length > 0) {
        if (verbose) {
          console.error(`worker exited with ${code ?? signal} during ${pending[0]}; batch: ${paths.join(' ')}`);
        }
        const [crashed, ...rest] = pending;
        results.set(crashed, { path: crashed, status: 'CRASH', message: `exit ${code ?? signal}`, subtests: [] });
        queue.unshift(...rest);
      }
      resolve();
    });
    child.send({ paths });
  });
};

stopServer = await startServer(verbose);
await Promise.all(
  Array.from({ length: workers }, async () => {
    for (let paths = queue.splice(0, BATCH); paths.length > 0; paths = queue.splice(0, BATCH)) {
      await runBatch(paths);
    }
  }),
);
stopServer();

const expectations: Expectations = existsSync(EXPECTATIONS)
  ? parseExpectations(readFileSync(EXPECTATIONS, 'utf8'))
  : {};
const next: Expectations = {};
let passed = 0;
let total = 0;
const regressions: string[] = [];
const improvements: string[] = [];

for (const path of tests) {
  const result = results.get(path) ?? { path, status: 'CRASH', message: 'no result', subtests: [] };
  const pass = result.subtests.filter((subtest) => subtest.status === 0).length;
  passed += pass;
  total += result.subtests.length;
  const expectation: Expectation = { pass, total: result.subtests.length };
  if (result.status !== 'OK') {
    expectation.status = result.status;
  }
  if (pass < result.subtests.length || result.status !== 'OK') {
    next[path] = expectation;
  }
  const previous = expectations[path] ?? { pass: result.subtests.length, total: result.subtests.length };
  if (pass < previous.pass || ((previous.status ?? 'OK') === 'OK' && result.status !== 'OK')) {
    regressions.push(
      `${path}: ${pass}/${result.subtests.length} (expected ${previous.pass}/${previous.total})${result.status === 'OK' ? '' : ` [${result.status}]`}${result.status === 'CRASH' ? ` ${result.message}` : ''}`,
    );
    if (verbose) {
      for (const subtest of result.subtests.filter((item) => item.status !== 0)) {
        console.log(`  FAIL ${subtest.name}: ${subtest.message}`);
      }
    }
  } else if (pass > previous.pass) {
    improvements.push(path);
  }
  if (verbose) {
    const status = result.status === 'OK' ? '' : ` [${result.status}]`;
    console.log(`${relative('.', path)}: ${pass}/${result.subtests.length}${status}`);
  }
}

console.log(`${passed} of ${total} subtests pass in ${tests.length} files`);

if (uncaught.length > 0) {
  console.log(`${uncaught.length} uncaught exceptions in workers:`);
  for (const line of uncaught.slice(0, 200)) {
    console.log(`  ${line}`);
  }
}

if (improvements.length > 0) {
  console.log(`${improvements.length} files improved${update ? '' : '; run with --update to record them'}`);
}
if (regressions.length > 0) {
  console.log(`${regressions.length} files regressed:`);
  for (const line of regressions.slice(0, 200)) {
    console.log(`  ${line}`);
  }
}

if (update) {
  const merged: Expectations = filters.length > 0 ? { ...expectations } : {};
  for (const path of tests) {
    delete merged[path];
  }
  Object.assign(merged, next);
  const sorted = Object.fromEntries(Object.entries(merged).sort(([a], [b]) => a.localeCompare(b)));
  writeFileSync(EXPECTATIONS, `${JSON.stringify(sorted, null, 2)}\n`);
  console.log(`wrote ${Object.keys(sorted).length} entries to ${relative('.', EXPECTATIONS)}`);
} else if (regressions.length > 0) {
  process.exitCode = 1;
}
