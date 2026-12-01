import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function encodeLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len])
  if (len <= 0xff) return Buffer.from([0x81, len])
  return Buffer.from([0x82, (len >> 8) & 0xff, len & 0xff])
}

function der(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), encodeLength(content.length), content])
}

function derSeq(...items: Buffer[]): Buffer {
  return der(0x30, Buffer.concat(items))
}

function derSet(...items: Buffer[]): Buffer {
  return der(0x31, Buffer.concat(items))
}

function derOid(bytes: readonly number[]): Buffer {
  return der(0x06, Buffer.from(bytes))
}

function derNull(): Buffer {
  return Buffer.from([0x05, 0x00])
}

function derInt(bytes: Buffer): Buffer {
  const prefixed = (bytes[0] ?? 0) >= 0x80 ? Buffer.concat([Buffer.from([0x00]), bytes]) : bytes
  return der(0x02, prefixed)
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return der(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]))
}

function derUtf8(text: string): Buffer {
  return der(0x0c, Buffer.from(text, 'utf8'))
}

function derOctet(bytes: Buffer): Buffer {
  return der(0x04, bytes)
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0')
  const yy = pad(date.getUTCFullYear() % 100)
  const mm = pad(date.getUTCMonth() + 1)
  const dd = pad(date.getUTCDate())
  const hh = pad(date.getUTCHours())
  const mi = pad(date.getUTCMinutes())
  const ss = pad(date.getUTCSeconds())
  return der(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'))
}

function pemWrap(label: string, bytes: Buffer): string {
  const b64 = bytes.toString('base64')
  const lines = b64.match(/.{1,64}/g) ?? []
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`
}

// OIDs
const OID_SHA256_WITH_RSA = [0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b] as const
const OID_COMMON_NAME = [0x55, 0x04, 0x03] as const
const OID_KEY_USAGE = [0x55, 0x1d, 0x0f] as const
const OID_SAN = [0x55, 0x1d, 0x11] as const
const OID_BASIC_CONSTRAINTS = [0x55, 0x1d, 0x13] as const

export interface SelfSignedCertBundle {
  readonly keyPem: string
  readonly certPem: string
  readonly caCertPath: string
  cleanup(): void
}

/**
 * Generates an ephemeral RSA-2048 X.509 v3 self-signed certificate with SAN
 * `DNS:localhost` + `IP:127.0.0.1` and `CA:TRUE` using pure `node:crypto` + DER,
 * requiring no external `openssl` binary.
 */
export function generateSelfSignedCert(commonName = '127.0.0.1'): SelfSignedCertBundle {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
  })

  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer

  const now = Date.now()
  const notBefore = new Date(now - 60 * 60 * 1000)
  const notAfter = new Date(now + 7 * 24 * 60 * 60 * 1000)

  const sigAlg = derSeq(derOid(OID_SHA256_WITH_RSA), derNull())
  const name = derSeq(derSet(derSeq(derOid(OID_COMMON_NAME), derUtf8(commonName))))

  const basicConstraintsExt = derSeq(
    derOid(OID_BASIC_CONSTRAINTS),
    Buffer.from([0x01, 0x01, 0xff]), // critical = TRUE
    derOctet(derSeq(Buffer.from([0x01, 0x01, 0xff]))), // cA = TRUE
  )

  // digitalSignature (bit 0 = 0x80) | keyEncipherment (bit 2 = 0x20) | keyCertSign (bit 5 = 0x04) => 0xa4
  const keyUsageExt = derSeq(
    derOid(OID_KEY_USAGE),
    Buffer.from([0x01, 0x01, 0xff]),
    derOctet(derBitString(Buffer.from([0xa4]), 2)),
  )

  const sanExt = derSeq(
    derOid(OID_SAN),
    derOctet(
      derSeq(
        der(0x82, Buffer.from('localhost', 'ascii')),
        der(0x87, Buffer.from([127, 0, 0, 1])),
      ),
    ),
  )

  const tbsCertificate = derSeq(
    der(0xa0, derInt(Buffer.from([0x02]))), // version v3
    derInt(Buffer.from([0x01, 0x02, 0x03, 0x04])),
    sigAlg,
    name,
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    name,
    spkiDer,
    der(0xa3, derSeq(basicConstraintsExt, keyUsageExt, sanExt)),
  )

  const signer = createSign('RSA-SHA256')
  signer.update(tbsCertificate)
  const signature = signer.sign(privateKey)

  const certDer = derSeq(tbsCertificate, sigAlg, derBitString(signature, 0))
  const certPem = pemWrap('CERTIFICATE', certDer)

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'rebilder-mcp-e2e-'))
  const caCertPath = path.join(tmpDir, 'ca.pem')
  writeFileSync(caCertPath, certPem, 'utf8')

  return {
    keyPem,
    certPem,
    caCertPath,
    cleanup() {
      rmSync(tmpDir, { recursive: true, force: true })
    },
  }
}
