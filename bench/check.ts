import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { measure } from 'mitata';

import { parseSavedRatios } from './schemas';
import type { SavedRatios } from './types';
import { libraries, workloads, type Parse } from './workloads';

const RATIOS = new URL('ratios.json', import.meta.url);
const CheckConfig = {
  TOLERANCE: 1.5,
  MIN_CPU_TIME: 150e6,
  ROUNDS: 3,
  RETRIES: 2,
} as const;

const update = process.argv.includes('--update');
const only = !update && process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : undefined;
const PLATFORM = `${process.platform}-${process.arch}`;
const saved: SavedRatios = parseSavedRatios(readFileSync(RATIOS, 'utf8'));
const recorded: Record<string, number> = update ? {} : (saved[PLATFORM] ?? {});
const parsers = new Map(libraries);

const settle = async (): Promise<void> => {
  for (let i = 0; i < 2; i++) {
    globalThis.gc?.();
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const time = async (body: (parse: Parse) => Generator<unknown>, library: string): Promise<number> => {
  const parse = parsers.get(library)!;
  await settle();
  const stats = await measure(
    function* () {
      yield* body(parse);
    },
    { inner_gc: true, min_cpu_time: CheckConfig.MIN_CPU_TIME },
  );
  return stats.p50;
};

const format = (nanoseconds: number): string =>
  nanoseconds >= 1e6 ? `${(nanoseconds / 1e6).toFixed(2)} ms` : `${(nanoseconds / 1e3).toFixed(1)} µs`;

const ratios: Record<string, number> = {};
const failures: string[] = [];
const rows: string[][] = [['workload', 'chamdom', 'jsdom', 'ratio', 'recorded', 'change']];

for (const { name, body, skip } of workloads) {
  if (skip.includes('chamdom') || skip.includes('jsdom') || (only !== undefined && name !== only)) {
    continue;
  }
  let chamdom = Infinity;
  let jsdom = Infinity;
  for (let round = 0; round < CheckConfig.ROUNDS; round++) {
    chamdom = Math.min(chamdom, await time(body, 'chamdom'));
    jsdom = Math.min(jsdom, await time(body, 'jsdom'));
  }
  const ratio = chamdom / jsdom;
  ratios[name] = Number(ratio.toPrecision(4));
  const expected = recorded[name];
  const change = expected === undefined ? undefined : ratio / expected;
  if (change !== undefined && change > CheckConfig.TOLERANCE) {
    failures.push(name);
  }
  rows.push([
    name,
    format(chamdom),
    format(jsdom),
    ratio.toFixed(3),
    expected === undefined ? '-' : expected.toFixed(3),
    change === undefined ? '-' : `${change.toFixed(2)}x${change > CheckConfig.TOLERANCE ? ' FAIL' : ''}`,
  ]);
}

const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)));
for (const row of rows) {
  console.log(
    row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  '),
  );
}

if (update) {
  writeFileSync(RATIOS, `${JSON.stringify({ ...saved, [PLATFORM]: ratios }, null, 2)}\n`);
  console.log(`\nWrote ${Object.keys(ratios).length} ratios for ${PLATFORM} to bench/ratios.json`);
} else if (saved[PLATFORM] === undefined) {
  console.log(`\nbench/ratios.json has no ratios for ${PLATFORM}; record them with --update`);
  process.exitCode = 1;
} else if (only !== undefined) {
  process.exitCode = failures.length > 0 ? 1 : 0;
} else if (failures.length > 0) {
  const confirmed = failures.filter((name) =>
    Array.from({ length: CheckConfig.RETRIES }).every(() => {
      console.log(`\nMeasuring ${name} again in a new process`);
      const retry = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), '--only', name], {
        stdio: 'inherit',
      });
      return retry.status !== 0;
    }),
  );
  if (confirmed.length > 0) {
    console.log(
      `\n${confirmed.length} workload(s) are more than ${CheckConfig.TOLERANCE}x slower relative to jsdom than recorded:`,
    );
    for (const name of confirmed) {
      console.log(`  ${name}`);
    }
    process.exitCode = 1;
  } else {
    console.log(`\nEvery ratio over ${CheckConfig.TOLERANCE}x of bench/ratios.json was within it when measured again`);
  }
} else {
  console.log(`\nEvery chamdom/jsdom ratio is within ${CheckConfig.TOLERANCE}x of bench/ratios.json`);
}
