import { randomUUID } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import type { TreeMetric } from '../latency/end-to-end-report.js'

interface Element { resourceId?: string; text?: string }

function elements(tree: Record<string, unknown>): Element[] {
  return Array.isArray(tree.elements) ? tree.elements : []
}

export function loadingOnly(tree: Record<string, unknown>) {
  const ids = new Set(elements(tree).map(element => element.resourceId))
  return ids.has('loading') && !ids.has('ready') && !ids.has('value')
}

export function readyAfterResponse(tree: Record<string, unknown>, value: string, reads: TreeMetric[], sent: bigint) {
  const nodes = elements(tree)
  if (!nodes.some(element => element.resourceId === 'ready') ||
      !nodes.some(element => element.resourceId === 'value' && element.text === value)) return false
  const starts = reads.filter(event => event.type === 'physical_read_started')
  const observed = reads.filter(event => event.type === 'acquisition_completed')
  if (observed.length !== 1 || !starts.length || starts.some(event =>
    event.acquisition_id !== observed[0].acquisition_id ||
    !event.host_monotonic_ns || BigInt(event.host_monotonic_ns) <= sent)) {
    throw new Error('NETWORK_ACQUISITION_NOT_FRESH')
  }
  return true
}

export async function startFixtureServer() {
  const value = randomUUID()
  let pending: ServerResponse | undefined
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== `/fixture/${value}` || pending) {
      response.writeHead(404).end()
      return
    }
    pending = response
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('LOOPBACK_ADDRESS_UNAVAILABLE')
  return {
    url: `http://127.0.0.1:${address.port}/fixture/${value}`,
    value,
    async release(delayMs: number, signal: AbortSignal) {
      const deadline = performance.now() + 10000
      while (!pending && performance.now() < deadline) await delay(10, undefined, { signal })
      if (!pending || pending.destroyed) throw new Error('FIXTURE_REQUEST_UNAVAILABLE')
      await delay(delayMs, undefined, { signal })
      const sent = process.hrtime.bigint()
      await new Promise<void>((resolve, reject) => {
        pending!.once('error', reject)
        pending!.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(value, resolve)
      })
      return sent
    },
    async close() {
      const closed = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
      server.closeAllConnections()
      await closed
    }
  }
}
