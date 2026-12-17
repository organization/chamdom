import { bench, group, run, summary } from 'mitata';

import { libraries, workloads } from './workloads';

const only = process.env.LIBRARIES?.split(',');
const filter = process.env.FILTER === undefined ? undefined : new RegExp(process.env.FILTER);

for (const { name, body, skip } of workloads) {
  if (filter !== undefined && !filter.test(name)) {
    continue;
  }
  summary(() => {
    group(name, () => {
      for (const [library, parse] of libraries) {
        if ((only === undefined || only.includes(library)) && !skip.includes(library)) {
          bench(library, function* () {
            yield* body(parse);
          }).gc('inner');
        }
      }
    });
  });
}

await run();
