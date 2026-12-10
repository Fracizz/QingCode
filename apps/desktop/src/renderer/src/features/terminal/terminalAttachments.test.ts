import { describe, expect, it } from 'vitest'
import {
  agentShiftEnterSequence, formatTerminalPath, formatTerminalPaths, isLargePaste, joinTargetPath, pasteBatchName,
  safeAttachmentName, terminalExportName, uniqueNames,
} from './terminalAttachments'
import { clampComposerRect } from './terminalComposerModel'

describe('终端附件路径', () => {
  it('POSIX 反斜杠转义，Windows 整体加双引号', () => {
    expect(formatTerminalPath('/srv/app/a.png', 'posix')).toBe('/srv/app/a.png')
    expect(formatTerminalPath('/srv/my app/a(1).png', 'posix')).toBe('/srv/my\\ app/a\\(1\\).png')
    expect(formatTerminalPath('D:\\My Code\\a.png', 'windows')).toBe('"D:\\My Code\\a.png"')
    expect(formatTerminalPath('D:\\code\\a.png', 'windows')).toBe('D:\\code\\a.png')
  })

  it('含控制字符时整体放弃', () => {
    expect(formatTerminalPath('/srv/a\nb', 'posix')).toBeNull()
    expect(formatTerminalPaths(['/srv/a', '/srv/b\x1b'], 'posix')).toBeNull()
    expect(formatTerminalPaths(['/srv/a', '/srv/b c'], 'posix')).toBe('/srv/a /srv/b\\ c')
  })

  it('按终端类型拼目标路径', () => {
    expect(joinTargetPath('windows', 'D:/code/app/', '.qingcode/terminal-paste', 'x.png')).toBe('D:\\code\\app\\.qingcode\\terminal-paste\\x.png')
    expect(joinTargetPath('posix', '/srv/app/', '.qingcode/terminal-paste', 'x.png')).toBe('/srv/app/.qingcode/terminal-paste/x.png')
  })

  it('文件名去掉分隔符和保留字符，同批重名追加序号', () => {
    expect(safeAttachmentName('../a<b>.txt')).toBe('a_b_.txt')
    expect(safeAttachmentName('..')).toBe('attachment')
    expect(uniqueNames(['a.png', 'A.png', 'a.png'])).toEqual(['a.png', 'A (1).png', 'a (2).png'])
  })

  it('批次名带毫秒，同毫秒追加序号', () => {
    const now = new Date(2026, 11, 7, 9, 5, 3, 7)
    expect(pasteBatchName(now)).toBe('20261207-090503-007')
    expect(pasteBatchName(now, 2)).toBe('20261207-090503-007-2')
    expect(terminalExportName({ termId: 't', agent: { kind: 'claude' } }, now)).toBe('claude-20261207-090503-007.txt')
  })
})

describe('大段粘贴与换行', () => {
  it('超过 32 KB 或 500 行时询问', () => {
    expect(isLargePaste('a'.repeat(100))).toBe(false)
    expect(isLargePaste('a'.repeat(32 * 1024))).toBe(true)
    expect(isLargePaste('a\n'.repeat(499))).toBe(true)
    expect(isLargePaste('a\n'.repeat(400))).toBe(false)
  })

  it('pi 用 CSI-u，Claude 与 Codex 用 Esc+CR', () => {
    expect(agentShiftEnterSequence('pi')).toBe('\x1b[13;2u')
    expect(agentShiftEnterSequence('claude')).toBe('\x1b\r')
    expect(agentShiftEnterSequence('codex')).toBe('\x1b\r')
  })
})

describe('长文本面板位置', () => {
  it('容器变小时拉回可见范围', () => {
    expect(clampComposerRect({ x: 500, y: 300, width: 460, height: 240 }, 600, 400)).toEqual({ x: 140, y: 160, width: 460, height: 240 })
    expect(clampComposerRect({ x: 0, y: 0, width: 460, height: 240 }, 300, 150)).toEqual({ x: 0, y: 0, width: 300, height: 150 })
  })
})
