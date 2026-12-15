import { expect, it } from 'vitest'
import { canCompleteTerminalSkill, isQueueMessage, isTerminalDirective, isTerminalLiveText } from './terminalChat'

it.each([
  '/server-mgmt/ccusage 新增重启', '/server-mgmt/ccusage', ' /home/', '/src/a.ts:12 有问题', '/compact/foo', '// 注释', '普通 /compact',
])('路径开头的正文不算命令：%s', (text) => {
  expect(isTerminalDirective(text, true)).toBe(false)
  expect(isTerminalLiveText(text, true)).toBe(true)
})

it.each([
  '/compact', '/compact src/a', '/compact\n/src/a', '\u200b/login', '/etc', '!ls /tmp', '/apps/web:deploy', '/apps/web:deploy prod',
])('命令、Shell 和目录级技能仍算命令：%s', (text) => {
  expect(isTerminalDirective(text, true)).toBe(true)
  expect(isTerminalLiveText(text, true)).toBe(false)
})

it('目标未声明支持时，路径开头的正文仍按命令处理', () => {
  expect(isTerminalDirective('/server-mgmt/ccusage 新增重启')).toBe(true)
  expect(isTerminalLiveText('/server-mgmt/ccusage 新增重启')).toBe(false)
})

it('排队正文按能力接受路径和技能，其他命令始终拦截', () => {
  const path = '/server-mgmt/ccusage 新增重启'
  const skill = '/commit-push all 打包'
  expect(isQueueMessage(path)).toBe(true)
  expect(isQueueMessage(path, [], { allowSkill: true, pathMessages: false })).toBe(false)
  expect(isQueueMessage(skill)).toBe(false)
  expect(isQueueMessage(skill, [], { allowSkill: true, pathMessages: false })).toBe(true)
  for (const text of ['/compact', '/compact 保留测试结论']) expect(isQueueMessage(text, [], { allowCompact: true })).toBe(true)
  for (const text of ['/compacted', '/compact a\nb', '/clear']) expect(isQueueMessage(text, [], { allowCompact: true })).toBe(false)
  expect(isQueueMessage('/compact', ['/tmp/a.png'], { allowCompact: true })).toBe(false)
  for (const text of ['/compact', '!ls', skill + '\n第二行', '']) expect(isQueueMessage(text, [], { allowSkill: true })).toBe(false)
})

it.each([
  ['/', true], ['/s', true], ['212  /s', true], ['第一行\n/s', true], ['/commit-push all /s', true], ['看 a/b', false],
  ['/commit-push /s', false], ['/model opus /s', false], ['!ls /s', false], ['普通正文', false],
])('草稿 %j 能否补全技能：%s', (text, expected) => {
  expect(canCompleteTerminalSkill(text, true)).toBe(expected)
})
