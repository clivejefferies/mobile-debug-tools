import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, randomBytes, X509Certificate } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'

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
  readonly directory: string
  readonly certPem: string
  readonly certPath: string
  readonly spkiSha256Base64: string
  readonly certSha256Hex: string
  readonly validFromIso: string
  readonly validUntilIso: string
  issueLeafCert(hosts: string[]): IssuedCert
  isDestroyed(): boolean
  destroy(): void
}

function buildCaConfig(directory: string, certsDir: string, certPath: string, caKeyPath: string, commonName: string): string {
  return [
    '[ ca ]', 'default_ca = CA_default',
    '[ CA_default ]',
    `dir = ${directory}`,
    `database = ${path.join(directory, 'index.txt')}`,
    `new_certs_dir = ${certsDir}`,
    `certificate = ${certPath}`,
    `serial = ${path.join(directory, 'serial')}`,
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

function issueLeafWithOpenssl(
  openssl: string,
  directory: string,
  baseCnf: string,
  startDate: string,
  endDate: string,
  uniqueHosts: string[],
  leafId: number
): IssuedCert {
  const sanParts = uniqueHosts.map((h) => (net.isIP(h) ? `IP:${h}` : `DNS:${h}`))
  const leafKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const leafKeyPem = leafKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const leafKeyPath = path.join(directory, `leaf-${leafId}.key.pem`)
  const leafCsrPath = path.join(directory, `leaf-${leafId}.csr.pem`)
  const leafCertPath = path.join(directory, `leaf-${leafId}.cert.pem`)
  const leafExtPath = path.join(directory, `leaf-${leafId}.ext.cnf`)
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

export function createEphemeralCa(commonName: string, validityMinutes = 15): EphemeralCa {
  const openssl = resolveOpenssl()
  const directory = mkdtempSync(path.join(tmpdir(), 'mcp-http-ca-'))
  const certsDir = path.join(directory, 'newcerts')
  mkdirSync(certsDir)
  writeFileSync(path.join(directory, 'index.txt'), '')
  writeFileSync(path.join(directory, 'index.txt.attr'), 'unique_subject = no\n')
  writeFileSync(path.join(directory, 'serial'), '1000\n')

  const now = Date.now()
  const validFrom = new Date(now - 5 * 60 * 1000)
  const validUntil = new Date(now + validityMinutes * 60 * 1000)
  const startDate = asn1UtcTime(validFrom)
  const endDate = asn1UtcTime(validUntil)

  const caKeyPair = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const caKeyPath = path.join(directory, 'ca.key.pem')
  const caCsrPath = path.join(directory, 'ca.csr.pem')
  const certPath = path.join(directory, 'ca.cert.pem')
  writeFileSync(caKeyPath, caKeyPair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), { mode: 0o600 })

  const baseCnf = buildCaConfig(directory, certsDir, certPath, caKeyPath, commonName)
  const cnfPath = path.join(directory, 'ca.cnf')
  writeFileSync(cnfPath, baseCnf)
  execFileSync(openssl, ['req', '-new', '-key', caKeyPath, '-subj', `/CN=${commonName}`, '-out', caCsrPath], { timeout: 15_000, stdio: 'pipe' })
  execFileSync(openssl, [
    'ca', '-batch', '-config', cnfPath, '-selfsign', '-extensions', 'v3_ca',
    '-startdate', startDate, '-enddate', endDate, '-notext', '-in', caCsrPath, '-out', certPath
  ], { timeout: 15_000, stdio: 'pipe' })

  const certPem = readFileSync(certPath, 'utf8')
  const spkiSha256Base64 = computeSpkiSha256Base64(certPem)
  const certSha256Hex = createHash('sha256').update(new X509Certificate(certPem).raw).digest('hex')
  const leafCache = new Map<string, IssuedCert>()
  let leafCounter = 0
  let issuanceStopped = false
  let directoryRemoved = false

  function issueLeafCert(hosts: string[]): IssuedCert {
    if (issuanceStopped) throw new Error('CA_DESTROYED')
    const unique = [...new Set(hosts.map((h) => h.trim()).filter(Boolean))].sort()
    const key = unique.join(',')
    const cached = leafCache.get(key)
    if (cached) return cached
    const issued = issueLeafWithOpenssl(openssl, directory, baseCnf, startDate, endDate, unique, ++leafCounter)
    leafCache.set(key, issued)
    return issued
  }

  function destroy(): void {
    issuanceStopped = true
    leafCache.clear()
    if (directoryRemoved) return
    try {
      if (existsSync(caKeyPath)) writeFileSync(caKeyPath, randomBytes(2048))
    } catch {
      // best-effort overwrite before directory removal
    }
    rmSync(directory, { recursive: true, force: true })
    directoryRemoved = !existsSync(directory)
  }

  return {
    directory, certPem, certPath, spkiSha256Base64, certSha256Hex,
    validFromIso: validFrom.toISOString(),
    validUntilIso: validUntil.toISOString(),
    issueLeafCert,
    isDestroyed: () => issuanceStopped && directoryRemoved,
    destroy
  }
}
