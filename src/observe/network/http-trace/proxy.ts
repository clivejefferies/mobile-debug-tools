import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { Duplex, PassThrough } from 'node:stream'
import tls from 'node:tls'
import type { HttpTraceCaMode } from '../../../contracts/http-trace.js'
import { createEphemeralCa, createOrLoadPersistentCa, type EphemeralCa, type IssuedCert } from './ca.js'
import type { HttpTraceSession } from './session.js'

interface TunnelContext {
  targetHost: string
  targetPort: number
}

export interface EmbeddedHttpProxy {
  readonly port: number
  readonly ca: EphemeralCa
  readonly session: HttpTraceSession
  connectInMemory(): net.Socket
  close(): Promise<void>
}

export interface StartEmbeddedHttpProxyOptions {
  session: HttpTraceSession
  caMode?: HttpTraceCaMode
  rotateCa?: boolean
  caDir?: string
  upstreamCaPem?: string
  hostOverrides?: Record<string, string>
  listenTcp?: boolean
  validityMinutes?: number
  inMemoryOriginConnect?: () => net.Socket
}

interface ProxyRuntimeState {
  closed: boolean
  activeUpstream: Set<http.ClientRequest>
  hostOverrides: Map<string, string>
}

/** Node 22.0-compatible in-memory bidirectional stream pair with backpressure propagation. */
export function createCompatibleDuplexPair(): [Duplex, Duplex] {
  const aToB = new PassThrough()
  const bToA = new PassThrough()
  const makeEnd = (input: PassThrough, output: PassThrough) => {
    const side = new Duplex({
      read() { input.resume() },
      write(chunk, encoding, cb) { output.write(chunk, encoding, cb) },
      final(cb) { output.end(cb) },
      destroy(err, cb) {
        input.destroy()
        output.destroy()
        cb(err)
      }
    })
    input.on('data', (chunk) => {
      if (!side.push(chunk)) input.pause()
    })
    input.on('end', () => side.push(null))
    input.on('error', (err) => side.destroy(err))
    return side
  }
  const left = makeEnd(bToA, aToB)
  const right = makeEnd(aToB, bToA)
  left.on('close', () => right.destroy())
  right.on('close', () => left.destroy())
  return [left, right]
}

function decorateDuplexAsSocket(stream: Duplex): net.Socket {
  return Object.assign(stream, {
    setTimeout: () => stream,
    setNoDelay: () => stream,
    setKeepAlive: () => stream,
    ref: () => stream,
    unref: () => stream,
    remoteAddress: '127.0.0.1',
    remotePort: 0
  }) as unknown as net.Socket
}

export function parseConnectAuthority(rawAuthority: string | undefined): { host: string; port: number } {
  const authority = (rawAuthority ?? '').trim()
  if (authority.startsWith('[')) {
    const closeIdx = authority.indexOf(']')
    if (closeIdx !== -1) {
      const host = authority.slice(1, closeIdx) || '::1'
      const rest = authority.slice(closeIdx + 1)
      const port = rest.startsWith(':') && Number(rest.slice(1)) > 0 ? Number(rest.slice(1)) : 443
      return { host, port }
    }
  }
  const lastColon = authority.lastIndexOf(':')
  if (lastColon > 0 && !authority.includes(']')) {
    const parsedPort = Number(authority.slice(lastColon + 1))
    if (Number.isInteger(parsedPort) && parsedPort > 0) {
      return { host: authority.slice(0, lastColon), port: parsedPort }
    }
  }
  return { host: authority || 'localhost', port: 443 }
}

function normalizeHostname(rawHost: string): string {
  return rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
}

function buildSanHosts(targetHost: string): string[] {
  const normalized = normalizeHostname(targetHost)
  const sanHosts = new Set<string>([normalized])
  if (normalized === '10.0.2.2' || normalized === '127.0.0.1' || normalized === 'localhost') {
    sanHosts.add('10.0.2.2')
    sanHosts.add('127.0.0.1')
    sanHosts.add('localhost')
  }
  return [...sanHosts]
}

interface BoundedCapture {
  chunks: Buffer[]
  capturedBytes: number
  totalBytes: number
  push(chunk: Buffer): void
  toBuffer(): Buffer | null
}

function createBoundedCapture(capBytes: number): BoundedCapture {
  const chunks: Buffer[] = []
  let capturedBytes = 0
  let totalBytes = 0
  return {
    chunks,
    get capturedBytes() { return capturedBytes },
    get totalBytes() { return totalBytes },
    push(chunk: Buffer) {
      totalBytes += chunk.byteLength
      if (capBytes <= 0 || capturedBytes >= capBytes) return
      const remaining = capBytes - capturedBytes
      const slice = chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining)
      chunks.push(slice)
      capturedBytes += slice.byteLength
    },
    toBuffer() {
      return chunks.length > 0 ? Buffer.concat(chunks) : null
    }
  }
}

function buildUpstreamConnectionFactory(
  logicalHost: string,
  isHttps: boolean,
  options: StartEmbeddedHttpProxyOptions
): (() => net.Socket) | undefined {
  if (!options.inMemoryOriginConnect) return undefined
  return () => {
    const rawSock = options.inMemoryOriginConnect!()
    if (!isHttps) return rawSock
    return tls.connect({
      socket: rawSock,
      servername: net.isIP(logicalHost) ? undefined : logicalHost,
      ca: options.upstreamCaPem ? [options.upstreamCaPem] : undefined
    })
  }
}

function wireUpstreamResponse(
  upstreamReq: http.ClientRequest,
  upstreamRes: http.IncomingMessage,
  res: http.ServerResponse,
  resCapture: BoundedCapture,
  state: ProxyRuntimeState,
  onMeta: (status: number, headers: http.IncomingHttpHeaders) => void,
  finishRecord: (networkError: string | null, errorDetail: string | null) => void
): void {
  const status = upstreamRes.statusCode ?? 502
  onMeta(status, upstreamRes.headers)
  res.writeHead(status, upstreamRes.headers)
  upstreamRes.on('data', (chunk: Buffer) => {
    resCapture.push(chunk)
    if (!res.destroyed) res.write(chunk)
  })
  upstreamRes.on('end', () => {
    state.activeUpstream.delete(upstreamReq)
    finishRecord(null, null)
    if (!res.writableEnded) res.end()
  })
  upstreamRes.on('aborted', () => {
    state.activeUpstream.delete(upstreamReq)
    finishRecord('upstream_response_aborted', 'Upstream closed response before completion')
    if (!res.destroyed) res.destroy()
  })
  upstreamRes.on('error', (err) => {
    state.activeUpstream.delete(upstreamReq)
    finishRecord('upstream_response_error', err.message)
    if (!res.destroyed) res.destroy()
  })
}

function resolveIncomingUrl(
  req: http.IncomingMessage,
  isTls: boolean,
  tunnelContexts: WeakMap<net.Socket, TunnelContext>
): { fullUrl: string; parsedUrl: URL } | null {
  const ctx = tunnelContexts.get(req.socket)
  const ctxHost = ctx ? (ctx.targetHost.includes(':') ? `[${ctx.targetHost}]` : ctx.targetHost) : 'localhost'
  const rawHostHeader = req.headers.host ?? (ctx ? `${ctxHost}:${ctx.targetPort}` : 'localhost')
  const fullUrl = req.url?.startsWith('http://') || req.url?.startsWith('https://')
    ? req.url
    : `${isTls ? 'https' : 'http'}://${rawHostHeader}${req.url ?? '/'}`
  try {
    return { fullUrl, parsedUrl: new URL(fullUrl) }
  } catch {
    return null
  }
}

function wireClientStream(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  upstreamReq: http.ClientRequest,
  reqCapture: BoundedCapture,
  state: ProxyRuntimeState,
  finishRecord: (networkError: string | null, errorDetail: string | null) => void
): void {
  state.activeUpstream.add(upstreamReq)
  upstreamReq.on('error', (err) => {
    state.activeUpstream.delete(upstreamReq)
    finishRecord('upstream_connection_error', err.message)
    if (!res.headersSent) { res.writeHead(502, { 'Content-Type': 'text/plain' }); res.end('Upstream connection error') }
    else if (!res.destroyed) res.destroy()
  })
  req.on('data', (chunk: Buffer) => { reqCapture.push(chunk); if (!upstreamReq.destroyed) upstreamReq.write(chunk) })
  req.on('end', () => { if (!upstreamReq.writableEnded) upstreamReq.end() })
  req.on('aborted', () => { state.activeUpstream.delete(upstreamReq); upstreamReq.destroy(); finishRecord('client_request_aborted', 'Client aborted request') })
  res.on('close', () => {
    if (!res.writableEnded) {
      state.activeUpstream.delete(upstreamReq)
      upstreamReq.destroy()
      finishRecord('client_response_closed', 'Client closed connection before response completed')
    }
  })
}

function forwardRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  isTls: boolean,
  tunnelContexts: WeakMap<net.Socket, TunnelContext>,
  options: StartEmbeddedHttpProxyOptions,
  state: ProxyRuntimeState
): void {
  const startedAtMs = Date.now()
  const resolved = resolveIncomingUrl(req, isTls, tunnelContexts)
  if (!resolved) {
    res.writeHead(400)
    res.end('Bad URL')
    return
  }
  const { fullUrl, parsedUrl } = resolved
  const logicalHost = normalizeHostname(parsedUrl.hostname)
  const isHttps = parsedUrl.protocol === 'https:'
  const connectHost = state.hostOverrides.get(logicalHost) ?? logicalHost
  const connectPort = parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80)
  const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers }
  delete forwardHeaders['proxy-connection']
  delete forwardHeaders['proxy-authorization']

  const captureCap = options.session.includeBodies ? options.session.maxBodyBytes * 2 : 0
  const reqCapture = createBoundedCapture(captureCap)
  const resCapture = createBoundedCapture(captureCap)
  let settled = false
  let responseStatus: number | null = null
  let responseHeaders: http.IncomingHttpHeaders | undefined

  const finishRecord = (networkError: string | null, errorDetail: string | null) => {
    if (settled || state.closed) return
    settled = true
    options.session.record({
      method: req.method ?? 'GET', url: fullUrl, statusCode: responseStatus,
      networkError, errorDetail, startedAtMs, completedAtMs: Date.now(),
      requestHeaders: req.headers, responseHeaders,
      requestBody: reqCapture.toBuffer(), requestBodyByteLength: reqCapture.totalBytes,
      responseBody: resCapture.toBuffer(), responseBodyByteLength: resCapture.totalBytes
    })
  }

  const transport = isHttps ? https : http
  const createConnection = buildUpstreamConnectionFactory(logicalHost, isHttps, options)
  let upstreamReq: http.ClientRequest
  try {
    upstreamReq = transport.request(
      {
        host: connectHost, port: connectPort,
        servername: net.isIP(logicalHost) ? undefined : logicalHost,
        method: req.method ?? 'GET', path: `${parsedUrl.pathname}${parsedUrl.search}`,
        headers: forwardHeaders, ca: options.upstreamCaPem ? [options.upstreamCaPem] : undefined,
        ...(createConnection ? { createConnection } : {})
      },
      (upstreamRes) => wireUpstreamResponse(upstreamReq, upstreamRes, res, resCapture, state, (st, hdrs) => {
        responseStatus = st
        responseHeaders = hdrs
      }, finishRecord)
    )
  } catch (err) {
    finishRecord('upstream_request_error', err instanceof Error ? err.message : String(err))
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
    res.end('Upstream request construction failed')
    return
  }

  wireClientStream(req, res, upstreamReq, reqCapture, state, finishRecord)
}

function attachConnectHandler(
  proxyServer: http.Server,
  decryptedHttpsServer: http.Server,
  ca: EphemeralCa,
  session: HttpTraceSession,
  sockets: Set<net.Socket>,
  tunnelContexts: WeakMap<net.Socket, TunnelContext>,
  state: ProxyRuntimeState
): void {
  proxyServer.on('connect', (req, clientSocket, head) => {
    const startedAtMs = Date.now()
    const { host: targetHost, port: targetPort } = parseConnectAuthority(req.url)
    const displayHost = targetHost.includes(':') ? `[${targetHost}]` : targetHost

    let leaf: IssuedCert
    try {
      leaf = ca.issueLeafCert(buildSanHosts(targetHost))
    } catch (err) {
      clientSocket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n')
      if (!state.closed) {
        session.record({
          method: 'CONNECT',
          url: `https://${displayHost}:${targetPort}`,
          statusCode: null,
          networkError: 'cert_issue_failed',
          errorDetail: err instanceof Error ? err.message : String(err),
          startedAtMs,
          completedAtMs: Date.now()
        })
      }
      return
    }

    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: leaf.keyPem,
      cert: `${leaf.certPem}\n${ca.certPem}`
    })
    sockets.add(tlsSocket)
    tlsSocket.on('close', () => sockets.delete(tlsSocket))
    tunnelContexts.set(tlsSocket, { targetHost, targetPort })

    let handshakeDone = false
    let handshakeRecorded = false
    const recordFailure = (detail: string) => {
      if (handshakeDone || handshakeRecorded || state.closed) return
      handshakeRecorded = true
      session.record({
        method: 'CONNECT',
        url: `https://${displayHost}:${targetPort}`,
        statusCode: null,
        networkError: 'tls_handshake_failed',
        errorDetail: detail,
        startedAtMs,
        completedAtMs: Date.now()
      })
    }

    tlsSocket.once('secure', () => { handshakeDone = true })
    tlsSocket.on('tlsClientError', (err) => recordFailure(err.message))
    tlsSocket.on('error', (err) => recordFailure(err.message))
    tlsSocket.on('close', () => recordFailure('Client closed tunnel before completing TLS handshake'))
    clientSocket.on('end', () => recordFailure('Client ended tunnel before completing TLS handshake'))
    clientSocket.on('close', () => recordFailure('Client closed tunnel before completing TLS handshake'))

    if (head && head.byteLength > 0) tlsSocket.unshift(head)
    decryptedHttpsServer.emit('connection', tlsSocket)
  })
}

export async function startEmbeddedHttpProxy(options: StartEmbeddedHttpProxyOptions): Promise<EmbeddedHttpProxy> {
  const listenTcp = options.listenTcp ?? true
  const hostOverrides = new Map<string, string>([['10.0.2.2', '127.0.0.1']])
  if (options.hostOverrides) {
    for (const [k, v] of Object.entries(options.hostOverrides)) {
      hostOverrides.set(normalizeHostname(k), v)
    }
  }
  const state: ProxyRuntimeState = { closed: false, activeUpstream: new Set(), hostOverrides }
  const ca = options.caMode === 'persistent'
    ? createOrLoadPersistentCa({
        caDir: options.caDir,
        rotate: options.rotateCa,
        leafValidityMinutes: options.validityMinutes ?? 15
      })
    : createEphemeralCa(`MCP Proxy Root CA ${options.session.sessionId}`, options.validityMinutes ?? 15)
  const sockets = new Set<net.Socket>()
  const tunnelContexts = new WeakMap<net.Socket, TunnelContext>()

  const decryptedHttpsServer = http.createServer((req, res) => forwardRequest(req, res, true, tunnelContexts, options, state))
  const proxyServer = http.createServer((req, res) => forwardRequest(req, res, false, tunnelContexts, options, state))
  proxyServer.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })
  attachConnectHandler(proxyServer, decryptedHttpsServer, ca, options.session, sockets, tunnelContexts, state)

  let port: number
  try {
    port = listenTcp
      ? await new Promise<number>((resolve, reject) => {
          proxyServer.once('error', reject)
          proxyServer.listen(0, '127.0.0.1', () => {
            const addr = proxyServer.address()
            if (!addr || typeof addr === 'string') reject(new Error('Failed to bind proxy port'))
            else resolve(addr.port)
          })
        })
      : 8888
  } catch (err) {
    ca.destroy()
    throw err
  }

  function connectInMemory(): net.Socket {
    const [clientSide, serverSide] = createCompatibleDuplexPair()
    proxyServer.emit('connection', decorateDuplexAsSocket(serverSide))
    return decorateDuplexAsSocket(clientSide)
  }

  return {
    port,
    ca,
    session: options.session,
    connectInMemory,
    async close() {
      state.closed = true
      for (const req of state.activeUpstream) req.destroy()
      state.activeUpstream.clear()
      for (const s of sockets) s.destroy()
      if (listenTcp) {
        await new Promise<void>((resolve) => decryptedHttpsServer.close(() => resolve()))
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()))
      }
      ca.destroy()
    }
  }
}
