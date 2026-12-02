import { expect, it } from 'vitest'
import { PROJECT_AVATAR_SLOTS, projectAvatarSlot } from './projectAvatar'

it('同名（忽略大小写）项目颜色一致，且槽位在配色范围内', () => {
  expect(projectAvatarSlot('nem-panel')).toBe(projectAvatarSlot('nem-panel'))
  expect(projectAvatarSlot('QingCode')).toBe(projectAvatarSlot('qingcode'))
  for (const name of ['qingcode-next', 'django', '项目', '', '😀']) {
    expect(PROJECT_AVATAR_SLOTS).toContain(projectAvatarSlot(name))
  }
})

it('项目头像不使用与 3 号近似的 7 号色', () => {
  expect(PROJECT_AVATAR_SLOTS).not.toContain(7)
})

it('qingcode-next 和 QingCode 的 Q 头像使用不同颜色', () => {
  expect(projectAvatarSlot('qingcode-next')).not.toBe(projectAvatarSlot('QingCode'))
})

it('常见项目名分散到多种颜色', () => {
  const names = ['qingcode-next', 'QingCode', 'django', 'nem-panel', 'paseo', 'web', 'api', 'docs', 'infra', 'mobile']
  expect(new Set(names.map(projectAvatarSlot)).size).toBeGreaterThanOrEqual(6)
})
