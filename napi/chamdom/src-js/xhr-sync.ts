import { readFileSync } from 'node:fs'

interface SyncRequest {
  url: string
  method: string
  headers: [string, string][]
  body: string | null
  timeout: number
}

const request = JSON.parse(readFileSync(0, 'utf8')) as SyncRequest

try {
  const response = await fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body === null ? undefined : Buffer.from(request.body, 'base64'),
    signal: request.timeout > 0 ? AbortSignal.timeout(request.timeout) : undefined,
  })
  const body = Buffer.from(await response.arrayBuffer())
  process.stdout.write(
    JSON.stringify({
      status: response.status,
      statusText: response.statusText,
      url: response.url,
      headers: [...response.headers],
      cookies: response.headers.getSetCookie(),
      body: body.toString('base64'),
    }),
  )
} catch (error) {
  process.stdout.write(JSON.stringify({ error: (error as Error).name === 'TimeoutError' ? 'timeout' : 'network' }))
}
