import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { duplexPair, type Duplex } from 'node:stream'
import tls from 'node:tls'
import { createEphemeralCa, type EphemeralCa, type IssuedCert } from './ca.js'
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
  upstreamCaPem?: string
  hostOverrides?: Record<string, string>
  listenTcp?: boolean
  validityMinutes?: number
  inMemoryOriginConnect?: () => net.Socket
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

function buildSanHosts(targetHost: string): string[] {
  const sanHosts = new Set<string>([targetHost])
  if (targetHost === '10.0.2.2' || targetHost === '127.0.0.1' || targetHost === 'localhost') {
    sanHosts.add('10.0.2.2')
    sanHosts.add('127.0.0.1')
    sanHosts.add('localhost')
  }
  return [...sanHosts]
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

function dispatchUpstreamRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  fullUrl: string,
  parsedUrl: URL,
  reqBody: Buffer,
  startedAtMs: number,
  options: StartEmbeddedHttpProxyOptions,
  hostOverrides: Record<string, string>
): void {
  const logicalHost = parsedUrl.hostname
  const isHttps = parsedUrl.protocol === 'https:'
  const connectHost = hostOverrides[logicalHost] ?? logicalHost
  const connectPort = parsedUrl.port ? Number(parsedUrl.port) : (isHttps ? 443 : 80)
  const forwardHeaders: http.OutgoingHttpHeaders = { ...req.headers }
  delete forwardHeaders['proxy-connection']
  delete forwardHeaders['proxy-authorization']

  const transport = isHttps ? https : http
  const createConnection = buildUpstreamConnectionFactory(logicalHost, isHttps, options)
  const upstreamReq = transport.request(
    {
      host: connectHost,
      port: connectPort,
      servername: net.isIP(logicalHost) ? undefined : logicalHost,
      method: req.method ?? 'GET',
      path: `${parsedUrl.pathname}${parsedUrl.search}`,
      headers: forwardHeaders,
      ca: options.upstreamCaPem ? [options.upstreamCaPem] : undefined,
      ...(createConnection ? { createConnection } : {})
    },
    (upstreamRes) => {
      const resChunks: Buffer[] = []
      upstreamRes.on('data', (c: Buffer) => resChunks.push(c))
      upstreamRes.on('end', () => {
        const resBody = Buffer.concat(resChunks)
        options.session.record({
          method: req.method ?? 'GET',
          url: fullUrl,
          statusCode: upstreamRes.statusCode ?? 502,
          startedAtMs,
          completedAtMs: Date.now(),
          requestHeaders: req.headers,
          responseHeaders: upstreamRes.headers,
          requestBody: reqBody,
          responseBody: resBody
        })
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
        res.end(resBody)
      })
    }
  )

  upstreamReq.on('error', (err) => {
    options.session.record({
      method: req.method ?? 'GET',
      url: fullUrl,
      statusCode: null,
      networkError: 'upstream_connection_error',
      errorDetail: err.message,
      startedAtMs,
      completedAtMs: Date.now(),
      requestHeaders: req.headers,
      requestBody: reqBody
    })
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain' })
    res.end('Upstream connection error')
  })

  if (reqBody.byteLength > 0) upstreamReq.write(reqBody)
  upstreamReq.end()
}

function forwardRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  isTls: boolean,
  tunnelContexts: WeakMap<net.Socket, TunnelContext>,
  options: StartEmbeddedHttpProxyOptions,
  hostOverrides: Record<string, string>
): void {
  const startedAtMs = Date.now()
  const ctx = tunnelContexts.get(req.socket)
  const rawHostHeader = req.headers.host ?? (ctx ? `${ctx.targetHost}:${ctx.targetPort}` : 'localhost')
  const fullUrl = req.url?.startsWith('http://') || req.url?.startsWith('https://')
    ? req.url
    : `${isTls ? 'https' : 'http'}://${rawHostHeader}${req.url ?? '/'}`

  let parsedUrl: URL
  try {
    parsedUrl = new URL(fullUrl)
  } catch {
    res.writeHead(400)
    res.end('Bad URL')
    return
  }

  const reqChunks: Buffer[] = []
  req.on('data', (c: Buffer) => reqChunks.push(c))
  req.on('end', () => {
    dispatchUpstreamRequest(req, res, fullUrl, parsedUrl, Buffer.concat(reqChunks), startedAtMs, options, hostOverrides)
  })
}

function attachConnectHandler(
  proxyServer: http.Server,
  decryptedHttpsServer: http.Server,
  ca: EphemeralCa,
  session: HttpTraceSession,
  sockets: Set<net.Socket>,
  tunnelContexts: WeakMap<net.Socket, TunnelContext>
): void {
  proxyServer.on('connect', (req, clientSocket, head) => {
    const startedAtMs = Date.now()
    const [rawHost, rawPort] = (req.url ?? '').split(':')
    const targetHost = rawHost || 'localhost'
    const targetPort = rawPort ? Number(rawPort) : 443

    let leaf: IssuedCert
    try {
      leaf = ca.issueLeafCert(buildSanHosts(targetHost))
    } catch (err) {
      clientSocket.end('HTTP/1.1 500 Internal Server Error\r\n\r\n')
      session.record({
        method: 'CONNECT',
        url: `https://${targetHost}:${targetPort}`,
        statusCode: null,
        networkError: 'cert_issue_failed',
        errorDetail: err instanceof Error ? err.message : String(err),
        startedAtMs,
        completedAtMs: Date.now()
      })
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
      if (handshakeDone || handshakeRecorded) return
      handshakeRecorded = true
      session.record({
        method: 'CONNECT',
        url: `https://${targetHost}:${targetPort}`,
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
  const hostOverrides: Record<string, string> = { '10.0.2.2': '127.0.0.1', ...(options.hostOverrides ?? {}) }
  const ca = createEphemeralCa(`MCP Proxy Root CA ${options.session.sessionId}`, options.validityMinutes ?? 15)
  const sockets = new Set<net.Socket>()
  const tunnelContexts = new WeakMap<net.Socket, TunnelContext>()

  const decryptedHttpsServer = http.createServer((req, res) => forwardRequest(req, res, true, tunnelContexts, options, hostOverrides))
  const proxyServer = http.createServer((req, res) => forwardRequest(req, res, false, tunnelContexts, options, hostOverrides))
  proxyServer.on('connection', (sock) => {
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })
  attachConnectHandler(proxyServer, decryptedHttpsServer, ca, options.session, sockets, tunnelContexts)

  const port = listenTcp
    ? await new Promise<number>((resolve, reject) => {
        proxyServer.once('error', reject)
        proxyServer.listen(0, '127.0.0.1', () => {
          const addr = proxyServer.address()
          if (!addr || typeof addr === 'string') reject(new Error('Failed to bind proxy port'))
          else resolve(addr.port)
        })
      })
    : 8888

  function connectInMemory(): net.Socket {
    const [clientSide, serverSide] = duplexPair()
    clientSide.on('close', () => serverSide.destroy())
    serverSide.on('close', () => clientSide.destroy())
    proxyServer.emit('connection', decorateDuplexAsSocket(serverSide))
    return decorateDuplexAsSocket(clientSide)
  }

  return {
    port,
    ca,
    session: options.session,
    connectInMemory,
    async close() {
      for (const s of sockets) s.destroy()
      if (listenTcp) {
        await new Promise<void>((resolve) => decryptedHttpsServer.close(() => resolve()))
        await new Promise<void>((resolve) => proxyServer.close(() => resolve()))
      }
      ca.destroy()
    }
  }
}
