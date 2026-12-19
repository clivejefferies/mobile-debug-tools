import { execFileSync } from 'node:child_process'
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { HTTP_TRACE_DEFAULTS, type HttpTraceCaMode } from '../../../contracts/http-trace.js'

const PERSISTENT_MIN_REMAINING_MS = 24 * 60 * 60 * 1000
const PERSISTENT_CA_COMMON_NAME = 'MCP Proxy Local Dev Root CA'

function resolveOpenssl(): string {
  if (existsSync('/opt/homebrew/bin/openssl')) return '/opt/homebrew/bin/openssl'
  return 'openssl'
}

export function isOpensslAvailable(): boolean {
  try {
    execFileSync(resolveOpenssl(), ['version'], { timeout: 5_000, stdio: 'pipe' })
    return true
  } catch {
    return false
  }
}

export function resolvePersistentCaDir(overrideDir?: string): string {
  if (overrideDir && overrideDir.trim().length > 0) return overrideDir.trim()
  const envDir = process.env.MOBILE_DEBUG_MCP_CA_DIR?.trim()
  if (envDir && envDir.length > 0) return envDir
  return path.join(homedir(), '.mobile-debug-mcp', 'dev-ca')
}

function asn1UtcTime(date: Date): string {
  const iso = date.toISOString()
  return `${iso.slice(2, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`
}

export function computeSpkiSha256Base64(certPem: string): string {
  const x509 = new X509Certificate(certPem)
  const spkiDer = x509.publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(spkiDer).digest('base64')
}

export interface IssuedCert {
  keyPem: string
  certPem: string
  spkiSha256Base64: string
  certSha256Hex: string
}

export interface EphemeralCa {
  readonly mode: HttpTraceCaMode
  readonly reused: boolean
  readonly directory: string
  readonly leafWorkDir: string
  readonly certPem: string
  readonly certPath: string
  readonly spkiSha256Base64: string
  readonly certSha256Hex: string
  readonly validFromIso: string
  readonly validUntilIso: string
  issueLeafCert(hosts: string[]): IssuedCert
  isDestroyed(): boolean
  isSessionCleanedUp(): boolean
  destroy(): void
}

export interface PersistentCaOptions {
  caDir?: string
  rotate?: boolean
  validityDays?: number
  leafValidityMinutes?: number
}

function buildCaConfig(workDir: string, certsDir: string, certPath: string, caKeyPath: string, commonName: string): string {
  return [
    '[ ca ]', 'default_ca = CA_default',
    '[ CA_default ]',
    `dir = ${workDir}`,
    `database = ${path.join(workDir, 'index.txt')}`,
    `new_certs_dir = ${certsDir}`,
    `certificate = ${certPath}`,
    `serial = ${path.join(workDir, 'serial')}`,
    `private_key = ${caKeyPath}`,
    'default_md = sha256', 'policy = policy_any', 'copy_extensions = copy',
    '[ policy_any ]', 'commonName = supplied',
    '[ req ]', 'distinguished_name = req_dn', 'prompt = no',
    '[ req_dn ]', `CN = ${commonName}`,
    '[ v3_ca ]', 'subjectKeyIdentifier = hash', 'authorityKeyIdentifier = keyid:always,issuer',
    'basicConstraints = critical, CA:true',
    'keyUsage = critical, digitalSignature, cRLSign, keyCertSign'
  ].join('\n')
}

function initOpensslWorkDir(workDir: string): string {
  const certsDir = path.join(workDir, 'newcerts')
  mkdirSync(certsDir, { recursive: true })
  writeFileSync(path.join(workDir, 'index.txt'), '')
  writeFileSync(path.join(workDir, 'index.txt.attr'), 'unique_subject = no\n')
  writeFileSync(path.join(workDir, 'serial'), '1000\n')
  return certsDir
}

function shredFile(filePath: string): void {
  try {
    if (existsSync(filePath)) writeFileSync(filePath, randomBytes(2048))
  } catch {
    // best-effort overwrite before removal
  }
  rmSync(filePath, { force: true })
}

function bestEffortChmod(filePath: string, mode: number): void {
  try {
    chmodSync(filePath, mode)
  } catch {
    // ignore on platforms/filesystems without POSIX mode bits
  }
}

function issueLeafWithOpenssl(
  openssl: string,
  workDir: string,
  baseCnf: string,
  startDate: string,
  endDate: string,
  uniqueHosts: string[],
  leafId: number
): IssuedCert {
  const sanParts = uniqueHosts.map((h) => (net.isIP(h) ? `IP:${h}` : `DNS:${h}`))
  const leafKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const leafKeyPem = leafKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const leafKeyPath = path.join(workDir, `leaf-${leafId}.key.pem`)
  const leafCsrPath = path.join(workDir, `leaf-${leafId}.csr.pem`)
  const leafCertPath = path.join(workDir, `leaf-${leafId}.cert.pem`)
  const leafExtPath = path.join(workDir, `leaf-${leafId}.ext.cnf`)
  writeFileSync(leafKeyPath, leafKeyPem, { mode: 0o600 })
  writeFileSync(leafExtPath, [
    baseCnf,
    '[ v3_leaf ]', 'basicConstraints = critical, CA:false',
    'keyUsage = critical, digitalSignature, keyEncipherment',
    'extendedKeyUsage = serverAuth', 'subjectKeyIdentifier = hash',
    'authorityKeyIdentifier = keyid,issuer',
    `subjectAltName = ${sanParts.join(', ')}`
  ].join('\n'))
  const cn = uniqueHosts[0] ?? 'localhost'
  execFileSync(openssl, ['req', '-new', '-key', leafKeyPath, '-subj', `/CN=${cn}`, '-out', leafCsrPath], { timeout: 15_000, stdio: 'pipe' })
  execFileSync(openssl, [
    'ca', '-batch', '-config', leafExtPath, '-extensions', 'v3_leaf',
    '-startdate', startDate, '-enddate', endDate, '-notext', '-in', leafCsrPath, '-out', leafCertPath
  ], { timeout: 15_000, stdio: 'pipe' })
  const leafCertPem = readFileSync(leafCertPath, 'utf8')
  rmSync(leafKeyPath, { force: true })
  return {
    keyPem: leafKeyPem,
    certPem: leafCertPem,
    spkiSha256Base64: computeSpkiSha256Base64(leafCertPem),
    certSha256Hex: createHash('sha256').update(new X509Certificate(leafCertPem).raw).digest('hex')
  }
}

function mintRootCaFiles(
  openssl: string,
  workDir: string,
  baseCnf: string,
  caKeyPath: string,
  certPath: string,
  commonName: string,
  validFrom: Date,
  validUntil: Date
): string {
  const caKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const caCsrPath = path.join(workDir, 'ca.csr.pem')
  const cnfPath = path.join(workDir, 'ca.cnf')
  writeFileSync(caKeyPath, caKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })
  bestEffortChmod(caKeyPath, 0o600)
  writeFileSync(cnfPath, baseCnf)
  execFileSync(openssl, ['req', '-new', '-key', caKeyPath, '-subj', `/CN=${commonName}`, '-out', caCsrPath], { timeout: 15_000, stdio: 'pipe' })
  execFileSync(openssl, [
    'ca', '-batch', '-config', cnfPath, '-selfsign', '-extensions', 'v3_ca',
    '-startdate', asn1UtcTime(validFrom), '-enddate', asn1UtcTime(validUntil), '-notext', '-in', caCsrPath, '-out', certPath
  ], { timeout: 15_000, stdio: 'pipe' })
  bestEffortChmod(certPath, 0o644)
  return readFileSync(certPath, 'utf8')
}

interface LoadedCa {
  certPem: string
  validFrom: Date
  validUntil: Date
}

function tryLoadValidPersistentCa(caDir: string, caKeyPath: string, certPath: string): LoadedCa | null {
  if (!existsSync(caKeyPath) || !existsSync(certPath)) return null
  bestEffortChmod(caDir, 0o700)
  bestEffortChmod(caKeyPath, 0o600)
  try {
    const certPem = readFileSync(certPath, 'utf8')
    const keyPem = readFileSync(caKeyPath, 'utf8')
    const x509 = new X509Certificate(certPem)
    const validFrom = new Date(x509.validFrom)
    const validUntil = new Date(x509.validTo)
    if (!Number.isFinite(validUntil.getTime()) || validUntil.getTime() - Date.now() <= PERSISTENT_MIN_REMAINING_MS) {
      return null
    }
    const certPubDer = x509.publicKey.export({ type: 'spki', format: 'der' })
    const keyPubDer = createPublicKey(createPrivateKey(keyPem)).export({ type: 'spki', format: 'der' })
    if (!certPubDer.equals(keyPubDer)) return null
    return { certPem, validFrom, validUntil }
  } catch {
    return null
  }
}

interface BuildHandleOptions {
  mode: HttpTraceCaMode
  reused: boolean
  openssl: string
  directory: string
  leafWorkDir: string
  caKeyPath: string
  signingKeyPath: string
  certPath: string
  certPem: string
  baseCnf: string
  validFrom: Date
  validUntil: Date
  leafValidityMinutes: number
}

function buildCaHandle(opts: BuildHandleOptions): EphemeralCa {
  const spkiSha256Base64 = computeSpkiSha256Base64(opts.certPem)
  const certSha256Hex = createHash('sha256').update(new X509Certificate(opts.certPem).raw).digest('hex')
  const leafCache = new Map<string, { cert: IssuedCert; expiresAtMs: number }>()
  let leafCounter = 0
  let issuanceStopped = false
  let workDirRemoved = false

  function issueLeafCert(hosts: string[]): IssuedCert {
    if (issuanceStopped) throw new Error('CA_DESTROYED')
    const unique = [...new Set(hosts.map((h) => h.trim()).filter(Boolean))].sort()
    const key = unique.join(',')
    const now = Date.now()
    const cached = leafCache.get(key)
    const refreshMarginMs = Math.min(60_000, Math.floor((opts.leafValidityMinutes * 60_000) / 4))
    if (cached && now < cached.expiresAtMs - refreshMarginMs) return cached.cert
    const backdateMs = Math.min(5 * 60 * 1000, Math.floor((opts.leafValidityMinutes * 60 * 1000) / 3))
    const leafStart = new Date(Math.max(opts.validFrom.getTime(), now - backdateMs))
    const leafEnd = new Date(Math.min(opts.validUntil.getTime(), leafStart.getTime() + opts.leafValidityMinutes * 60 * 1000))
    const issued = issueLeafWithOpenssl(
      opts.openssl, opts.leafWorkDir, opts.baseCnf,
      asn1UtcTime(leafStart), asn1UtcTime(leafEnd), unique, ++leafCounter
    )
    leafCache.set(key, { cert: issued, expiresAtMs: leafEnd.getTime() })
    return issued
  }

  function destroy(): void {
    issuanceStopped = true
    leafCache.clear()
    if (workDirRemoved) return
    shredFile(opts.signingKeyPath)
    if (opts.mode === 'ephemeral' && opts.caKeyPath !== opts.signingKeyPath) {
      shredFile(opts.caKeyPath)
    }
    rmSync(opts.leafWorkDir, { recursive: true, force: true })
    workDirRemoved = !existsSync(opts.leafWorkDir)
  }

  return {
    mode: opts.mode,
    reused: opts.reused,
    directory: opts.directory,
    leafWorkDir: opts.leafWorkDir,
    certPem: opts.certPem,
    certPath: opts.certPath,
    spkiSha256Base64,
    certSha256Hex,
    validFromIso: opts.validFrom.toISOString(),
    validUntilIso: opts.validUntil.toISOString(),
    issueLeafCert,
    isDestroyed: () => opts.mode === 'ephemeral' && issuanceStopped && workDirRemoved,
    isSessionCleanedUp: () => issuanceStopped && workDirRemoved,
    destroy
  }
}

export function createEphemeralCa(commonName: string, validityMinutes: number = HTTP_TRACE_DEFAULTS.caValidityMinutes): EphemeralCa {
  const openssl = resolveOpenssl()
  const directory = mkdtempSync(path.join(tmpdir(), 'mcp-http-ca-'))
  try {
    const certsDir = initOpensslWorkDir(directory)
    const now = Date.now()
    const validFrom = new Date(now - 5 * 60 * 1000)
    const validUntil = new Date(now + validityMinutes * 60 * 1000)
    const caKeyPath = path.join(directory, 'ca.key.pem')
    const certPath = path.join(directory, 'ca.cert.pem')
    const baseCnf = buildCaConfig(directory, certsDir, certPath, caKeyPath, commonName)
    const certPem = mintRootCaFiles(openssl, directory, baseCnf, caKeyPath, certPath, commonName, validFrom, validUntil)
    return buildCaHandle({
      mode: 'ephemeral', reused: false, openssl, directory, leafWorkDir: directory,
      caKeyPath, signingKeyPath: caKeyPath, certPath, certPem, baseCnf, validFrom, validUntil, leafValidityMinutes: validityMinutes
    })
  } catch (err) {
    rmSync(directory, { recursive: true, force: true })
    throw err
  }
}

export function createOrLoadPersistentCa(options: PersistentCaOptions = {}): EphemeralCa {
  const openssl = resolveOpenssl()
  const caDir = resolvePersistentCaDir(options.caDir)
  mkdirSync(caDir, { recursive: true, mode: 0o700 })
  bestEffortChmod(caDir, 0o700)

  const leafWorkDir = mkdtempSync(path.join(tmpdir(), 'mcp-http-leaf-'))
  try {
    const certsDir = initOpensslWorkDir(leafWorkDir)
    const caKeyPath = path.join(caDir, 'ca.key.pem')
    const certPath = path.join(caDir, 'ca.cert.pem')
    const leafValidityMinutes = options.leafValidityMinutes ?? HTTP_TRACE_DEFAULTS.caValidityMinutes

    let reused = false
    let certPem: string
    let validFrom: Date
    let validUntil: Date
    const loaded = options.rotate ? null : tryLoadValidPersistentCa(caDir, caKeyPath, certPath)
    if (loaded) {
      reused = true
      certPem = loaded.certPem
      validFrom = loaded.validFrom
      validUntil = loaded.validUntil
    } else {
      shredFile(caKeyPath)
      rmSync(certPath, { force: true })
      const validityDays = options.validityDays ?? HTTP_TRACE_DEFAULTS.persistentCaValidityDays
      const now = Date.now()
      validFrom = new Date(now - 5 * 60 * 1000)
      validUntil = new Date(now + validityDays * 24 * 60 * 60 * 1000)
      const mintCnf = buildCaConfig(leafWorkDir, certsDir, certPath, caKeyPath, PERSISTENT_CA_COMMON_NAME)
      certPem = mintRootCaFiles(openssl, leafWorkDir, mintCnf, caKeyPath, certPath, PERSISTENT_CA_COMMON_NAME, validFrom, validUntil)
    }

    // Snapshot key and cert into this session's isolated leaf workspace so concurrent
    // rotation on another session cannot change this handle's signing identity.
    const snapshotKeyPath = path.join(leafWorkDir, 'session-ca.key.pem')
    const snapshotCertPath = path.join(leafWorkDir, 'session-ca.cert.pem')
    writeFileSync(snapshotKeyPath, readFileSync(caKeyPath), { mode: 0o600 })
    bestEffortChmod(snapshotKeyPath, 0o600)
    writeFileSync(snapshotCertPath, certPem, { mode: 0o644 })
    const snapshotCnf = buildCaConfig(leafWorkDir, certsDir, snapshotCertPath, snapshotKeyPath, PERSISTENT_CA_COMMON_NAME)

    return buildCaHandle({
      mode: 'persistent', reused, openssl, directory: caDir, leafWorkDir,
      caKeyPath, signingKeyPath: snapshotKeyPath, certPath, certPem, baseCnf: snapshotCnf,
      validFrom, validUntil, leafValidityMinutes
    })
  } catch (err) {
    rmSync(leafWorkDir, { recursive: true, force: true })
    throw err
  }
}
