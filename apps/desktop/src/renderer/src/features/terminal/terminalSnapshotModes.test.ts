import { Terminal } from '@xterm/xterm'
import { describe, expect, it } from 'vitest'
import { SerializeAddon } from '../../../../../../../vendor/xterm-addon-serialize/serialize.mjs'
import { terminalSnapshotModeTail } from './terminalSnapshotModes'

type Core = { _core: { coreMouseService: { activeEncoding: string }; coreService: { isCursorHidden: boolean } } }

const write = (terminal: Terminal, data: string) => new Promise<void>((resolve) => terminal.write(data, resolve))

async function restore(source: Terminal, tail: string) {
  const serialize = new SerializeAddon()
  source.loadAddon(serialize)
  const target = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
  await write(target, serialize.serialize({ scrollback: 120 }) + tail)
  return target as Terminal & Core
}

describe('terminalSnapshotModeTail', () => {
  it('快照接回后保留全屏程序开启的 SGR 鼠标编码和光标隐藏', async () => {
    const source = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
    await write(source, '\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?25lfullscreen')

    // 只用序列化插件时编码退回 X10，光标重新显示。
    const plain = await restore(source, '')
    expect(plain.modes.mouseTrackingMode).toBe('drag')
    expect(plain._core.coreMouseService.activeEncoding).toBe('DEFAULT')
    expect(plain._core.coreService.isCursorHidden).toBe(false)

    const restored = await restore(source, terminalSnapshotModeTail(source))
    expect(restored.modes.mouseTrackingMode).toBe('drag')
    expect(restored._core.coreMouseService.activeEncoding).toBe('SGR')
    expect(restored._core.coreService.isCursorHidden).toBe(true)
  })

  it('普通 Shell 不附加任何模式', async () => {
    const source = new Terminal({ cols: 80, rows: 24, allowProposedApi: true })
    await write(source, 'prompt> ')
    expect(terminalSnapshotModeTail(source)).toBe('')
  })
})
