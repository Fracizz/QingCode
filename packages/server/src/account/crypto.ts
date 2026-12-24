// T60 账户签名的 Node 实现：daemon、节点网关和桌面 backend 共用。
// 公钥为 SPKI DER、私钥为 PKCS8 DER、签名为 DER，三者都编码成 base64url。
import { createECDH, createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto'
import { ACCOUNT_RECOVERY_PREFIX, type AccountStatement, type AccountStatementBody } from '@qn/protocol'

export type AccountKeyPair = { publicKey: string; privateKey: string }

const CURVE = 'prime256v1'
const BASE64URL = /^[A-Za-z0-9_-]+$/
const SCALAR_BYTES = 32
const CHECKSUM_BYTES = 4

function decode(value: unknown, max: number): Buffer | null {
  if (typeof value !== 'string' || !value || value.length > max || !BASE64URL.test(value)) return null
  return Buffer.from(value, 'base64url')
}

function isP256(key: KeyObject): boolean {
  return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === CURVE
}

function publicKeyObject(publicKey: string): KeyObject | null {
  const der = decode(publicKey, 200)
  if (!der) return null
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    return isP256(key) ? key : null
  } catch {
    return null
  }
}

function privateKeyObject(privateKey: string): KeyObject {
  const der = decode(privateKey, 400)
  const key = der ? createPrivateKey({ key: der, format: 'der', type: 'pkcs8' }) : null
  // 不带出原始解析错误，避免密钥片段进日志。
  if (!key || !isP256(key)) throw new Error('invalid account private key')
  return key
}

const exportPublic = (key: KeyObject): string => key.export({ format: 'der', type: 'spki' }).toString('base64url')
const exportPrivate = (key: KeyObject): string => key.export({ format: 'der', type: 'pkcs8' }).toString('base64url')

export function generateAccountKeyPair(): AccountKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: CURVE })
  return { publicKey: exportPublic(publicKey), privateKey: exportPrivate(privateKey) }
}

export function accountPublicKeyOf(privateKey: string): string {
  return exportPublic(createPublicKey(privateKeyObject(privateKey)))
}

export function isAccountPublicKey(value: unknown): value is string {
  return typeof value === 'string' && publicKeyObject(value) !== null
}

/** SHA256withECDSA，签名对象是 UTF-8 原文。 */
export function signAccountData(privateKey: string, data: string): string {
  return sign('sha256', Buffer.from(data, 'utf8'), privateKeyObject(privateKey)).toString('base64url')
}

export function verifyAccountSignature(publicKey: string, data: string, signature: string): boolean {
  const key = publicKeyObject(publicKey)
  const bytes = decode(signature, 128)
  if (!key || !bytes) return false
  try {
    return verify('sha256', Buffer.from(data, 'utf8'), key, bytes)
  } catch {
    return false
  }
}

export function accountIdOf(publicKey: string): string {
  const der = decode(publicKey, 200)
  if (!der) throw new Error('invalid account public key')
  return createHash('sha256').update(der).digest('hex').slice(0, 32)
}

export function newAccountMemberId(): string {
  return randomBytes(16).toString('hex')
}

export function signAccountStatement(privateKey: string, body: AccountStatementBody): AccountStatement {
  const payload = JSON.stringify(body)
  return { payload, sig: signAccountData(privateKey, payload) }
}

/** 供 mergeStatements 使用。 */
export function statementVerifier(accountPublicKey: string): (statement: AccountStatement) => boolean {
  return (statement) => verifyAccountSignature(accountPublicKey, statement.payload, statement.sig)
}

const checksum = (scalar: Buffer): Buffer =>
  createHash('sha256').update(ACCOUNT_RECOVERY_PREFIX).update(scalar).digest().subarray(0, CHECKSUM_BYTES)

/** 恢复码只保存私钥标量加校验和，公钥可由它算出，便于抄写。 */
export function encodeRecoveryCode(privateKey: string): string {
  const jwk = privateKeyObject(privateKey).export({ format: 'jwk' })
  const scalar = Buffer.alloc(SCALAR_BYTES)
  const d = Buffer.from(jwk.d ?? '', 'base64url')
  d.copy(scalar, SCALAR_BYTES - d.length)
  return ACCOUNT_RECOVERY_PREFIX + Buffer.concat([scalar, checksum(scalar)]).toString('base64url')
}

export function decodeRecoveryCode(code: string): AccountKeyPair | null {
  if (typeof code !== 'string' || code.length > 512) return null
  const text = code.replace(/\s+/g, '')
  if (!text.startsWith(ACCOUNT_RECOVERY_PREFIX)) return null
  const body = text.slice(ACCOUNT_RECOVERY_PREFIX.length)
  const bytes = decode(body, 64)
  // 末位多余比特不同的写法会解出同样的字节，一并按抄错处理。
  if (!bytes || bytes.length !== SCALAR_BYTES + CHECKSUM_BYTES || bytes.toString('base64url') !== body) return null
  const scalar = bytes.subarray(0, SCALAR_BYTES)
  if (!timingSafeEqual(bytes.subarray(SCALAR_BYTES), checksum(scalar))) return null
  try {
    const ecdh = createECDH(CURVE)
    ecdh.setPrivateKey(scalar)
    const point = ecdh.getPublicKey()
    const key = createPrivateKey({
      format: 'jwk',
      key: {
        kty: 'EC', crv: 'P-256', d: scalar.toString('base64url'),
        x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33, 65).toString('base64url'),
      },
    })
    return { publicKey: exportPublic(createPublicKey(key)), privateKey: exportPrivate(key) }
  } catch {
    return null
  }
}
