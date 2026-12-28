import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { mergeStatements, type AccountStatementBody } from '@qn/protocol'
import {
  accountIdOf, accountPublicKeyOf, decodeRecoveryCode, encodeRecoveryCode, generateAccountKeyPair, isAccountPublicKey,
  newAccountMemberId, signAccountData, signAccountStatement, statementVerifier, verifyAccountSignature,
} from './crypto'

const keys = generateAccountKeyPair()

describe('账户签名', () => {
  it('签名可验，内容、签名或公钥不对时拒绝', () => {
    const signature = signAccountData(keys.privateKey, '中文内容\n第二行')
    expect(verifyAccountSignature(keys.publicKey, '中文内容\n第二行', signature)).toBe(true)
    expect(verifyAccountSignature(keys.publicKey, '中文内容', signature)).toBe(false)
    expect(verifyAccountSignature(generateAccountKeyPair().publicKey, '中文内容\n第二行', signature)).toBe(false)
    expect(verifyAccountSignature(keys.publicKey, '中文内容\n第二行', 'AAAA')).toBe(false)
    expect(verifyAccountSignature('not-a-key', 'x', signature)).toBe(false)
    expect(isAccountPublicKey(keys.publicKey)).toBe(true)
    expect(isAccountPublicKey('AAAA')).toBe(false)
  })

  it('accountId 取公钥 DER 摘要前 32 位', () => {
    const der = Buffer.from(keys.publicKey, 'base64url')
    expect(accountIdOf(keys.publicKey)).toBe(createHash('sha256').update(der).digest('hex').slice(0, 32))
    expect(accountPublicKeyOf(keys.privateKey)).toBe(keys.publicKey)
    expect(newAccountMemberId()).toMatch(/^[0-9a-f]{32}$/)
  })

  it('签出的声明能通过合并，改动后被丢弃', () => {
    const account = accountIdOf(keys.publicKey)
    const body: AccountStatementBody = { v: 1, account, type: 'revoke', id: newAccountMemberId(), seq: 1 }
    const statement = signAccountStatement(keys.privateKey, body)
    const verify = statementVerifier(keys.publicKey)
    expect(mergeStatements(account, [[statement]], verify).statements).toEqual([statement])
    const tampered = { ...statement, payload: statement.payload.replace('"seq":1', '"seq":2') }
    expect(mergeStatements(account, [[tampered]], verify).statements).toEqual([])
  })

  it('恢复码能还原同一对密钥并识别抄错', () => {
    for (let index = 0; index < 20; index++) {
      const pair = generateAccountKeyPair()
      const code = encodeRecoveryCode(pair.privateKey)
      expect(code).toMatch(/^qnacct1-[A-Za-z0-9_-]{48}$/)
      const restored = decodeRecoveryCode(` ${code.slice(0, 20)}\n${code.slice(20)} `)
      expect(restored?.publicKey).toBe(pair.publicKey)
      expect(verifyAccountSignature(pair.publicKey, 'x', signAccountData(restored!.privateKey, 'x'))).toBe(true)
    }
    const code = encodeRecoveryCode(keys.privateKey)
    const swapped = code.slice(0, 12) + (code[12] === 'A' ? 'B' : 'A') + code.slice(13)
    expect(decodeRecoveryCode(swapped)).toBeNull()
    expect(decodeRecoveryCode(code.slice(0, -1))).toBeNull()
    expect(decodeRecoveryCode('qnacct2-' + code.slice(8))).toBeNull()
  })
})
