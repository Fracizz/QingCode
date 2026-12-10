import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Terminal } from '@xterm/xterm'
import { createTerminalWebgl, resetTerminalWebglStateForTest } from './terminalWebgl'

const mocked = vi.hoisted(() => {
  const addons: Array<{ dispose: ReturnType<typeof vi.fn>; loseContext: () => void }> = []
  const state = { failConstruct: false }
  class WebglAddon {
    dispose = vi.fn()
    private lost: (() => void) | undefined
    constructor() {
      if (state.failConstruct) throw new Error('no webgl')
      addons.push(this as never)
    }
    onContextLoss(listener: () => void) {
      this.lost = listener
      return { dispose() {} }
    }
    loseContext() {
      this.lost?.()
    }
  }
  return { WebglAddon, addons, state }
})

vi.mock('@xterm/addon-webgl', () => ({ WebglAddon: mocked.WebglAddon }))

function fakeTerminal() {
  return { rows: 24, loadAddon: vi.fn(), refresh: vi.fn() } as unknown as Terminal & { loadAddon: ReturnType<typeof vi.fn> }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('createTerminalWebgl', () => {
  beforeEach(() => {
    resetTerminalWebglStateForTest()
    mocked.addons.length = 0
    mocked.state.failConstruct = false
  })

  it('开启时挂载 WebGL，关闭时释放并通知调用方重新适配', async () => {
    const terminal = fakeTerminal()
    const changes: string[] = []
    const webgl = createTerminalWebgl(terminal, { platform: 'win32', displayServer: () => undefined, onRendererChange: (r) => changes.push(r) })
    webgl.setMode('on')
    await flush()
    expect(terminal.loadAddon).toHaveBeenCalledTimes(1)
    expect(webgl.renderer()).toBe('webgl')
    webgl.setMode('off')
    expect(mocked.addons[0]!.dispose).toHaveBeenCalled()
    expect(webgl.renderer()).toBe('dom')
    expect(changes).toEqual(['webgl', 'dom'])
  })

  it('自动模式在 Linux Wayland 下保持 DOM，改为开后仍会尝试', async () => {
    const terminal = fakeTerminal()
    const webgl = createTerminalWebgl(terminal, { platform: 'linux', displayServer: () => 'wayland', onRendererChange: () => {} })
    webgl.setMode('auto')
    await flush()
    expect(terminal.loadAddon).not.toHaveBeenCalled()
    webgl.setMode('on')
    await flush()
    expect(webgl.renderer()).toBe('webgl')
  })

  it('上下文丢失后回退 DOM，同档位不再重建，改设置后恢复', async () => {
    const terminal = fakeTerminal()
    const webgl = createTerminalWebgl(terminal, { platform: 'win32', displayServer: () => undefined, onRendererChange: () => {} })
    webgl.setMode('auto')
    await flush()
    mocked.addons[0]!.loseContext()
    expect(webgl.renderer()).toBe('dom')
    webgl.setMode('auto')
    await flush()
    expect(terminal.loadAddon).toHaveBeenCalledTimes(1)
    webgl.setMode('on')
    await flush()
    expect(terminal.loadAddon).toHaveBeenCalledTimes(2)
  })

  it('自动模式创建失败后其他终端也不再尝试，直到设置变化', async () => {
    mocked.state.failConstruct = true
    const first = fakeTerminal()
    createTerminalWebgl(first, { platform: 'win32', displayServer: () => undefined, onRendererChange: () => {} }).setMode('auto')
    await flush()
    mocked.state.failConstruct = false
    const second = fakeTerminal()
    const webgl = createTerminalWebgl(second, { platform: 'win32', displayServer: () => undefined, onRendererChange: () => {} })
    webgl.setMode('auto')
    await flush()
    expect(second.loadAddon).not.toHaveBeenCalled()
    webgl.setMode('off')
    webgl.setMode('auto')
    await flush()
    expect(second.loadAddon).toHaveBeenCalledTimes(1)
  })

  it('加载完成前销毁或切换档位不会再挂载', async () => {
    const terminal = fakeTerminal()
    const webgl = createTerminalWebgl(terminal, { platform: 'win32', displayServer: () => undefined, onRendererChange: () => {} })
    webgl.setMode('on')
    webgl.dispose()
    await flush()
    expect(terminal.loadAddon).not.toHaveBeenCalled()
  })
})
