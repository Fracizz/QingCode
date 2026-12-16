import { expect, it } from 'vitest'
import { claudeTrustPrompt } from './terminalTrust'

it('识别启动与 /cd 的目录信任菜单，普通输入框和空画面不算', () => {
  expect(claudeTrustPrompt([' Quick safety check: Is this a project you created or one you trust?', ' ❯ No, exit', '   Yes, I trust this folder'])).toBe(true)
  // 窄终端会把问句折成多行。
  expect(claudeTrustPrompt([' This session hasn\'t worked here before. Is this a directory you', ' created or one you trust?', ' ❯ No, stay put'])).toBe(true)
  expect(claudeTrustPrompt([' Do you trust the files in this folder?', ' ❯ 1. Yes, proceed'])).toBe(true)
  expect(claudeTrustPrompt(['────', '❯ Try "fix lint errors"', '────'])).toBe(false)
  expect(claudeTrustPrompt(null)).toBe(false)
  expect(claudeTrustPrompt([])).toBe(false)
})
