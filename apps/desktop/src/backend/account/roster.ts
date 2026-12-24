// 名单的合并、签发与摘要，只做计算。
import { createHash } from 'node:crypto'
import {
  mergeStatements, nextAccountSeq,
  type AccountMember, type AccountRoster, type AccountStatement,
} from '@qn/protocol'
import { accountIdOf, signAccountStatement, statementVerifier } from '../../../../../packages/server/src/account/crypto'
import type { NodeEndpoint } from './route'

export function mergeAccount(
  publicKey: string, ...lists: (readonly AccountStatement[])[]
): { statements: AccountStatement[]; roster: AccountRoster } {
  return mergeStatements(accountIdOf(publicKey), lists, statementVerifier(publicKey))
}

export function statementsDigest(statements: readonly AccountStatement[]): string {
  return createHash('sha256').update(JSON.stringify(statements.map(({ payload, sig }) => [payload, sig]))).digest('hex')
}

export function signMember(
  privateKey: string, publicKey: string, member: Omit<AccountMember, 'seq' | 'addedAt'>, now: number,
): AccountStatement {
  return signAccountStatement(privateKey, {
    v: 1, account: accountIdOf(publicKey), type: 'member',
    member: { ...member, seq: nextAccountSeq(undefined, now), addedAt: now },
  })
}

export function renameMember(
  privateKey: string, publicKey: string, member: AccountMember, name: string, now: number,
): AccountStatement {
  return signAccountStatement(privateKey, {
    v: 1, account: accountIdOf(publicKey), type: 'member', member: { ...member, name, seq: nextAccountSeq(member.seq, now) },
  })
}

export function signRevoke(privateKey: string, publicKey: string, member: AccountMember, now: number): AccountStatement {
  return signAccountStatement(privateKey, {
    v: 1, account: accountIdOf(publicKey), type: 'revoke', id: member.id, seq: nextAccountSeq(member.seq, now),
  })
}

export function nodeEndpoint(member: AccountMember, lan?: readonly string[]): NodeEndpoint | null {
  if (member.kind !== 'node' || !member.fingerprint) return null
  if (!member.routes?.length && !lan?.length) return null
  return { fingerprint: member.fingerprint, routes: member.routes ?? [], ...(lan ? { lan } : {}) }
}
