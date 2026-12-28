import { describe, expect, it } from 'vitest'
import {
  accountLoginMessage, encodeAccountInvite, mergeStatements, nextAccountSeq, parseAccountInvite, parseAccountStatements,
  parseStatementBody, type AccountMember, type AccountStatement,
} from './account'

const account = 'a'.repeat(32)
const phoneId = '1'.repeat(32)
const nodeId = '2'.repeat(32)
const phone: AccountMember = { id: phoneId, kind: 'phone', name: 'Pixel', seq: 10, addedAt: 10, publicKey: 'AAAA' }
const node: AccountMember = {
  id: nodeId, kind: 'node', name: '工作站', seq: 10, addedAt: 10, fingerprint: 'f'.repeat(64),
  routes: [{ host: 'abc.1.2.3.4.qnhub.invalid', port: 16003 }],
}
const member = (value: AccountMember, owner = account): AccountStatement =>
  ({ payload: JSON.stringify({ v: 1, account: owner, type: 'member', member: value }), sig: 'good' })
const revoke = (id: string, seq: number): AccountStatement =>
  ({ payload: JSON.stringify({ v: 1, account, type: 'revoke', id, seq }), sig: 'good' })
const verify = (statement: AccountStatement) => statement.sig === 'good'

describe('账户声明', () => {
  it('解析成员与撤销，只保留已知字段', () => {
    expect(parseStatementBody(member({ ...node, extra: 1 } as AccountMember).payload))
      .toEqual({ v: 1, account, type: 'member', member: node })
    expect(parseStatementBody(revoke(phoneId, 3).payload)).toEqual({ v: 1, account, type: 'revoke', id: phoneId, seq: 3 })
  })

  it('保留 SSH 名称来源和手动改名标记', () => {
    for (const nameSource of ['manual' as const, { sshDesktopId: '3'.repeat(32) }]) {
      expect(parseStatementBody(member({ ...node, nameSource }).payload)).toMatchObject({ member: { nameSource } })
    }
  })

  it.each([
    ['root 不是可声明的成员', { ...phone, id: 'root' }],
    ['客户端必须带公钥', { ...phone, publicKey: undefined }],
    ['节点必须带指纹', { ...node, fingerprint: undefined }],
    ['指纹需小写十六进制', { ...node, fingerprint: 'F'.repeat(64) }],
    ['名称不能带控制字符', { ...phone, name: 'a\nb' }],
    ['SSH 名称来源必须是有效的电脑成员 ID', { ...node, nameSource: { sshDesktopId: 'root' } }],
    ['seq 需为非负整数', { ...phone, seq: 1.5 }],
    ['端口越界', { ...node, routes: [{ host: 'x', port: 70000 }] }],
  ])('拒绝：%s', (_title, value) => {
    expect(parseStatementBody(member(value as AccountMember).payload)).toBeNull()
  })

  it('拒绝超长、过多与形状错误的声明', () => {
    expect(parseStatementBody(member({ ...phone, name: 'n'.repeat(5000) }).payload)).toBeNull()
    expect(parseStatementBody('{')).toBeNull()
    expect(parseAccountStatements(Array.from({ length: 513 }, () => member(phone)))).toBeNull()
    expect(parseAccountStatements([{ payload: 'x', sig: '带中文' }])).toBeNull()
    expect(parseAccountStatements([{ payload: '中'.repeat(1400), sig: 'a' }])).toBeNull()
    expect(parseAccountStatements([member(phone)])).toHaveLength(1)
  })

  it('同一 id 取最大 seq，撤销后永久失效，结果与顺序无关', () => {
    const older = member(phone)
    const renamed = member({ ...phone, name: '新名字', seq: 20 })
    const merged = mergeStatements(account, [[renamed, member(node)], [older]], verify)
    expect(merged.roster.members.map((item) => item.name)).toEqual(['新名字', '工作站'])
    expect(merged.statements).toEqual([renamed, member(node)])

    const revoked = mergeStatements(account, [merged.statements, [revoke(phoneId, 5)]], verify)
    // 撤销不看 seq 先后：之后再签发的成员声明也不能复活。
    const again = mergeStatements(account, [revoked.statements, [member({ ...phone, seq: 99 })]], verify)
    expect(again.roster).toEqual({ members: [node], revoked: [phoneId] })
    expect(again.statements).toHaveLength(3)
    expect(mergeStatements(account, [[...again.statements].reverse()], verify)).toEqual(again)
  })

  it('丢弃验签失败和其他账户的声明', () => {
    const merged = mergeStatements(account, [[
      { ...member(phone), sig: 'bad' },
      member(node, 'b'.repeat(32)),
      { ...revoke(phoneId, 1), sig: 'bad' },
    ]], verify)
    expect(merged).toEqual({ statements: [], roster: { members: [], revoked: [] } })
  })

  it('合并结果超过上限时拒绝', () => {
    const many = Array.from({ length: 513 }, (_, index) => revoke(index.toString(16).padStart(32, '0'), 1))
    expect(() => mergeStatements(account, [many], verify)).toThrow(RangeError)
  })

  it('seq 在时钟回拨时仍递增', () => {
    expect(nextAccountSeq(undefined, 5)).toBe(5)
    expect(nextAccountSeq(10, 5)).toBe(11)
    expect(nextAccountSeq(10, 20)).toBe(20)
  })

  it('登录签名原文按固定顺序连接', () => {
    expect(accountLoginMessage({ accountId: 'a', fingerprint: 'f', memberId: 'm', nonce: 'n' }))
      .toBe('qn-account-login-v1\na\nf\nm\nn')
  })
})

describe('加入链接', () => {
  const invite = { host: 'abc.1.2.3.4.qnhub.invalid', port: 16003, fp: 'a'.repeat(64), name: '我的 电脑.', code: 'X_y-9.' }

  it('往返并能从转发文本中提取', () => {
    const link = encodeAccountInvite({ ...invite, lan: '192.168.1.2:47391' })
    expect(link.startsWith('qingcode-next://account?v=1&')).toBe(true)
    expect(parseAccountInvite(`加入信息：${link}。请在 5 分钟内使用`)).toEqual({ ...invite, lan: '192.168.1.2:47391' })
    expect(parseAccountInvite(encodeAccountInvite(invite))).toEqual(invite)
  })

  it('拒绝错误版本、坏字段和无链接文本', () => {
    const link = encodeAccountInvite(invite)
    expect(parseAccountInvite(link.replace('v=1', 'v=2'))).toBeNull()
    expect(parseAccountInvite(link.replace('port=16003', 'port=0'))).toBeNull()
    expect(parseAccountInvite(link.replace('a'.repeat(64), 'zz'))).toBeNull()
    expect(parseAccountInvite(link.replace(/code=[^&]+/, 'code='))).toBeNull()
    expect(parseAccountInvite('没有链接')).toBeNull()
  })
})
