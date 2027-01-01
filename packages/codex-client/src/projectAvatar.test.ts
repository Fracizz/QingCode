import { expect, it } from 'vitest'
import { PROJECT_AVATAR_COLORS, projectAvatarSlot, projectInitials } from './projectAvatar'

it('同名（忽略大小写）项目颜色一致，且槽位在配色范围内', () => {
  expect(projectAvatarSlot('nem-panel')).toBe(projectAvatarSlot('nem-panel'))
  expect(projectAvatarSlot('QingCode')).toBe(projectAvatarSlot('qingcode'))
  for (const name of ['qingcode-next', 'django', '项目', '', '😀']) {
    expect(projectAvatarSlot(name)).toBeGreaterThanOrEqual(1)
    expect(projectAvatarSlot(name)).toBeLessThanOrEqual(PROJECT_AVATAR_COLORS)
  }
})

it('qingcode-next 和 QingCode 的头像使用不同颜色', () => {
  expect(projectAvatarSlot('qingcode-next')).not.toBe(projectAvatarSlot('QingCode'))
})

it('常见项目名分散到多种颜色', () => {
  const names = ['qingcode-next', 'QingCode', 'django', 'nem-panel', 'paseo', 'web', 'api', 'docs', 'infra', 'mobile']
  expect(new Set(names.map(projectAvatarSlot)).size).toBeGreaterThanOrEqual(6)
})

it.each([
  ['QingCode', 'QC'],
  ['qingcode-next', 'QN'],
  ['my_cool.app', 'MA'],
  ['HTTPServer', 'HS'],
  ['app-v2', 'AV'],
  ['django', 'DO'],
  ['API', 'AI'],
  ['web2', 'W2'],
  ['.dotfiles_', 'DS'],
  ['x', 'X'],
  ['项目', '项'],
  ['web项目', 'W'],
  ['web-项目', 'W'],
  ['项目web', '项'],
  ['😀', '😀'],
  ['', '?'],
])('%s 的头像文字为 %s', (name, text) => {
  expect(projectInitials(name)).toBe(text)
})
