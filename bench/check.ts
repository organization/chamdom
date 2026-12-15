import { readFileSync, writeFileSync } from 'node:fs'

import { measure } from 'mitata'

import { libraries, workloads, type Parse } from './workloads.ts'

const RATIOS = new URL('ratios.json', import.meta.url)
const TOLERANCE = 1.5
const MIN_CPU_TIME = 200e6

const update = process.argv.includes('--update')
const recorded: Record<string, number> = update ? {} : JSON.parse(readFileSync(RATIOS, 'utf8'))
const parsers = new Map(libraries)

const settle = async (): Promise<void> => {
  for (let i = 0; i < 2; i++) {
    globalThis.gc?.()
    await new Promise((resolve) => setImmediate(resolve))
  }
}

const time = async (body: (parse: Parse) => Generator<unknown>, library: string): Promise<number> => {
  const parse = parsers.get(library)!
  await settle()
  const stats = await measure(
    function* () {
      yield* body(parse)
    },
    { inner_gc: true, min_cpu_time: MIN_CPU_TIME },
  )
  return stats.p50
}

const format = (nanoseconds: number): string =>
  nanoseconds >= 1e6 ? `${(nanoseconds / 1e6).toFixed(2)} ms` : `${(nanoseconds / 1e3).toFixed(1)} µs`

const ratios: Record<string, number> = {}
const failures: string[] = []
const rows: string[][] = [['workload', 'chamdom', 'jsdom', 'ratio', 'recorded', 'change']]

for (const { name, body, skip } of workloads) {
  if (skip.includes('chamdom') || skip.includes('jsdom')) {
    continue
  }
  const chamdom = await time(body, 'chamdom')
  const jsdom = await time(body, 'jsdom')
  const ratio = chamdom / jsdom
  ratios[name] = Number(ratio.toPrecision(4))
  const expected = recorded[name]
  const change = expected === undefined ? undefined : ratio / expected
  if (change !== undefined && change > TOLERANCE) {
    failures.push(name)
  }
  rows.push([
    name,
    format(chamdom),
    format(jsdom),
    ratio.toFixed(3),
    expected === undefined ? '-' : expected.toFixed(3),
    change === undefined ? '-' : `${change.toFixed(2)}x${change > TOLERANCE ? ' FAIL' : ''}`,
  ])
}

const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => row[column].length)))
for (const row of rows) {
  console.log(
    row.map((cell, column) => (column === 0 ? cell.padEnd(widths[column]) : cell.padStart(widths[column]))).join('  '),
  )
}

if (update) {
  writeFileSync(RATIOS, `${JSON.stringify(ratios, null, 2)}\n`)
  console.log(`\nWrote ${Object.keys(ratios).length} ratios to bench/ratios.json`)
} else if (failures.length > 0) {
  console.log(`\n${failures.length} workload(s) are more than ${TOLERANCE}x slower relative to jsdom than recorded:`)
  for (const name of failures) {
    console.log(`  ${name}`)
  }
  process.exitCode = 1
} else {
  console.log(`\nEvery chamdom/jsdom ratio is within ${TOLERANCE}x of bench/ratios.json`)
}
