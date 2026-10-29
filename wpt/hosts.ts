import dns, { type LookupAddress, type LookupOptions } from 'node:dns'

type Callback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void

const lookup = dns.lookup
const LOOPBACK = /(^|\.)(not-)?web-platform\.test$/

Object.defineProperty(dns, 'lookup', {
  value(hostname: string, options: LookupOptions | number | Callback, callback?: Callback) {
    if (!LOOPBACK.test(hostname)) {
      return Reflect.apply(lookup, dns, [hostname, options, callback])
    }
    const done = (typeof options === 'function' ? options : callback)!
    if (hostname.startsWith('nonexistent.')) {
      const error: NodeJS.ErrnoException = new Error(`getaddrinfo ENOTFOUND ${hostname}`)
      error.code = 'ENOTFOUND'
      process.nextTick(() => done(error, ''))
      return
    }
    const all = typeof options === 'object' && options.all === true
    process.nextTick(() => (all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)))
  },
  writable: true,
  configurable: true,
})
