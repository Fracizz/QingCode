import { expect, it } from 'vitest'
import { canCompleteTerminalSkill, isQueueMessage, isTerminalChatSkill, isTerminalDirective, isTerminalLiveText, separateTerminalSkillArgs } from './terminalChat'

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

it('技能参数可以换行，旧目标仍只接受单行', () => {
  const skill = { name: 'agent-cli-x', description: '', scope: 'user' as const }
  for (const text of ['/agent-cli-x 报错 5/5\nstream disconnected  分析', '/agent-cli-x\n第一行\n\n\t第三行']) {
    expect(isTerminalChatSkill(text, [{ ...skill, multilineArgs: true }])).toBe(true)
    expect(isTerminalChatSkill(text, [skill])).toBe(false)
  }
  expect(isTerminalChatSkill('/agent-cli-x 单行\n', [skill])).toBe(true)
  for (const text of ['/agent-cli-x\n/login', '/agent-cli-x\n!ls', '/login\n正文', '/agent-cli-x a\x1b\nb']) {
    expect(isTerminalChatSkill(text, [{ ...skill, multilineArgs: true }, { ...skill, name: 'login', multilineArgs: true }])).toBe(false)
  }
})

it('已知技能名后紧跟中文参数时补空格，其他正文不变', () => {
  const skills = ['sshctl', 'login'].map((name) => ({ name, description: '', scope: 'user' as const }))
  expect(separateTerminalSkillArgs('/sshctl关闭8.136.103.31云端的hub   迁移到', skills)).toBe('/sshctl 关闭8.136.103.31云端的hub   迁移到')
  expect(separateTerminalSkillArgs(' /sshctl，关闭', skills)).toBe(' /sshctl ，关闭')
  for (const text of ['/sshctl 关闭', '/sshctl', '/sshctl2关闭', '/ssh关闭', '/login关闭', '/sshctl/关闭', '先 /sshctl关闭', '!sshctl关闭']) {
    expect(separateTerminalSkillArgs(text, skills)).toBe(text)
  }
  expect(separateTerminalSkillArgs('/sshctl关闭', undefined)).toBe('/sshctl关闭')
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
  expect(isQueueMessage(skill + '\n第二行', [], { allowSkill: true })).toBe(true)
  for (const text of ['/compact', '!ls', '/commit-push\n/login', skill + '\x1b', '']) expect(isQueueMessage(text, [], { allowSkill: true })).toBe(false)
})

it.each([
  ['/', true], ['/s', true], ['212  /s', true], ['第一行\n/s', true], ['/commit-push all /s', true], ['看 a/b', false],
  ['/commit-push /s', false], ['/model opus /s', false], ['!ls /s', false], ['普通正文', false],
])('草稿 %j 能否补全技能：%s', (text, expected) => {
  expect(canCompleteTerminalSkill(text, true)).toBe(expected)
})
