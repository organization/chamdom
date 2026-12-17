import { execFileSync } from 'node:child_process';

import { parseStartupTiming } from './schemas';
import type { StartupTiming } from './types';

const RUNS = 10;
const HTML = '<!doctype html><html><head></head><body><p>hello</p></body></html>';

const scripts: Record<string, string> = {
  chamdom: `const { createWindow } = await import('chamdom'); mark(); createWindow({ html: ${JSON.stringify(HTML)} });`,
  linkedom: `const { parseHTML } = await import('linkedom'); mark(); parseHTML(${JSON.stringify(HTML)});`,
  'happy-dom': `const { Window } = await import('happy-dom'); mark(); const window = new Window(); window.document.write(${JSON.stringify(HTML)});`,
  jsdom: `const { JSDOM } = await import('jsdom'); mark(); new JSDOM(${JSON.stringify(HTML)});`,
};

const measure = (body: string): StartupTiming => {
  const source = `
    const start = performance.now();
    let imported = 0;
    const mark = () => { imported = performance.now(); };
    ${body}
    const done = performance.now();
    console.log(JSON.stringify({ importMs: imported - start, windowMs: done - imported }));
  `;
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
  });
  return parseStartupTiming(output);
};

const median = (values: number[]): number => {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

for (const [library, body] of Object.entries(scripts)) {
  const runs = Array.from({ length: RUNS }, () => measure(body));
  console.log(
    `${library.padEnd(10)} import ${median(runs.map((run) => run.importMs)).toFixed(1)} ms, first window ${median(runs.map((run) => run.windowMs)).toFixed(1)} ms (median of ${RUNS} processes)`,
  );
}
