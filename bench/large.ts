import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { closeWindow, createWindow } from 'chamdom';
import { Window } from 'happy-dom';
import { JSDOM } from 'jsdom';
import { parseHTML } from 'linkedom';

import { article } from './fixtures';

const RUNS = 3;
const HEAP_LIMIT_MB = 8192;

let chamdomWindow: ReturnType<typeof createWindow> | undefined;

const parsers: Record<string, (html: string) => unknown> = {
  chamdom: (html) => {
    if (chamdomWindow !== undefined) {
      closeWindow(chamdomWindow);
    }
    chamdomWindow = createWindow({ html });
    return chamdomWindow.document;
  },
  linkedom: (html) => parseHTML(html).document,
  'happy-dom': (html) => {
    const window = new Window();
    window.document.write(html);
    return window.document;
  },
  jsdom: (html) => new JSDOM(html).window.document,
};

const settle = async (): Promise<number> => {
  for (let i = 0; i < 4; i++) {
    globalThis.gc?.();
    await new Promise((resolve) => setImmediate(resolve));
  }
  return process.memoryUsage().heapUsed;
};

let retained: unknown = null;

const measure = async (library: string): Promise<void> => {
  const html = article(12_000_000);
  const times: number[] = [];
  let heap = 0;
  await settle();
  const rss = process.memoryUsage().rss;
  for (let run = 0; run < RUNS; run++) {
    retained = null;
    const before = await settle();
    const start = performance.now();
    retained = parsers[library](html);
    times.push(performance.now() - start);
    heap = (await settle()) - before;
  }
  const rssGrowth = process.memoryUsage().rss - rss;
  console.assert(retained !== null);
  const median = times.toSorted((a, b) => a - b)[Math.floor(RUNS / 2)];
  console.log(
    `${library.padEnd(10)} ${(html.length / 2 ** 20).toFixed(1)} MB: parse ${median.toFixed(0)} ms (median of ${RUNS}), heap after parse ${(heap / 2 ** 20).toFixed(0)} MB, RSS growth ${(rssGrowth / 2 ** 20).toFixed(0)} MB`,
  );
};

const [library] = process.argv.slice(2);
if (library === undefined) {
  for (const name of Object.keys(parsers)) {
    try {
      process.stdout.write(
        execFileSync(
          process.execPath,
          [
            ...process.execArgv,
            `--max-old-space-size=${HEAP_LIMIT_MB}`,
            '--expose-gc',
            fileURLToPath(import.meta.url),
            name,
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
        ),
      );
    } catch {
      console.log(`${name.padEnd(10)} failed (out of memory with a ${HEAP_LIMIT_MB} MB heap limit)`);
    }
  }
} else {
  await measure(library);
}
