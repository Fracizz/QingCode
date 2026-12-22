import { expect, it } from 'vitest'
import { claudeTrustDeclined, claudeTrustMenu, claudeTrustMoved, claudeTrustPrompt } from './terminalTrust'

it('识别启动与 /cd 的目录信任菜单，普通输入框和空画面不算', () => {
  expect(claudeTrustPrompt([' Quick safety check: Is this a project you created or one you trust?', ' ❯ No, exit', '   Yes, I trust this folder'])).toBe(true)
  // 窄终端会把问句折成多行。
  expect(claudeTrustPrompt([' This session hasn\'t worked here before. Is this a directory you', ' created or one you trust?', ' ❯ No, stay put'])).toBe(true)
  expect(claudeTrustPrompt([' Do you trust the files in this folder?', ' ❯ 1. Yes, proceed'])).toBe(true)
  expect(claudeTrustPrompt([' Trust this repository?', ' ❯ No, exit', '   Yes, I trust this repository'])).toBe(true)
  expect(claudeTrustPrompt(['────', '❯ Try "fix lint errors"', '────'])).toBe(false)
  expect(claudeTrustPrompt(null)).toBe(false)
  expect(claudeTrustPrompt([])).toBe(false)
})

it('选择不信任后 CLI 退出，不再提示去选择；重新运行又询问时恢复提示', () => {
  const asked = [' Trust this repository?', ' ❯ No, exit', '   Yes, I trust this repository', ' enter to confirm · esc to cancel']
  const exited = [...asked, "Claude Code didn't start because this folder isn't", 'trusted.', 'PS D:\\code\\app>']
  expect([claudeTrustPrompt(asked), claudeTrustDeclined(asked)]).toEqual([true, false])
  expect([claudeTrustPrompt(exited), claudeTrustDeclined(exited)]).toEqual([false, true])
  expect([claudeTrustPrompt([...exited, ...asked]), claudeTrustDeclined([...exited, ...asked])]).toEqual([true, false])
})

const menu = (cursor: 'no' | 'yes', body = [' D:/code/app', ' Opened from D:\\code\\app-dev', ' Files here can run code without asking. Learn more']) => [
  'Trust this repository?', ...body, cursor === 'no' ? ' ❯ No, exit' : '   No, exit',
  cursor === 'yes' ? ' ❯ Yes, I trust this repository' : '   Yes, I trust this repository', ' enter to confirm · esc to cancel'].join('\n')

it('信任菜单读出仓库路径、启动目录和光标，附加说明与窄屏折行原样保留', () => {
  expect(claudeTrustMenu(menu('no'))).toEqual({ repository: true, location: 'D:/code/app\nOpened from D:\\code\\app-dev', note: '', cursor: 'no' })
  expect(claudeTrustMenu(menu('yes', [' D:/code/long-', ' name', " An earlier Yes doesn't cover it.", ' Files here can run code without', ' asking. Yes lets it add folders. Learn', ' more'])))
    .toEqual({ repository: true, location: "D:/code/long-\nname\nAn earlier Yes doesn't cover it.", note: 'Yes lets it add folders.', cursor: 'yes' })
  expect(claudeTrustMenu(menu('no').replaceAll('repository', 'folder'))?.repository).toBe(false)
})

it('标题、选项、风险说明或底栏不符时不当成可作答的信任菜单', () => {
  for (const [from, to] of [['repository?', 'repository and your home folder?'], ['No, exit', 'No, stay put'], ['Files here', 'Files there'],
    [' D:/code/app\n Opened from D:\\code\\app-dev\n', ''], ['I trust this repository', 'I trust this folder'], ['esc to cancel', 'esc']]) {
    expect(claudeTrustMenu(menu('no').replace(from!, to!))).toBeUndefined()
  }
})

it('只有同一张菜单的光标移到 Yes 才算移动成功', () => {
  expect(claudeTrustMoved(menu('no'), menu('yes'))).toBe(true)
  expect(claudeTrustMoved(menu('no'), menu('no'))).toBe(false)
  expect(claudeTrustMoved(menu('no'), menu('yes').replace('D:/code/app', 'D:/code/other'))).toBe(false)
})
