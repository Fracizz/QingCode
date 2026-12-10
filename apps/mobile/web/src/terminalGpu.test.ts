import type { Terminal } from '@xterm/xterm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  createTerminalWebgl, mobileTerminalWebglAllowed, parseTerminalGpu, resetTerminalWebglStateForTest, shouldUseTerminalWebgl,
} from './terminalGpu'

const adreno = () => ({ hasWebgl2: true, renderer: 'Adreno (TM) 740', vendor: 'Qualcomm' })

afterEach(() => resetTerminalWebglStateForTest())

describe('终端 GPU 判定', () => {
  it('解析设置：未知值回到自动', () => {
    expect(parseTerminalGpu('on')).toBe('on')
    expect(parseTerminalGpu('off')).toBe('off')
    expect(parseTerminalGpu(undefined)).toBe('auto')
    expect(parseTerminalGpu('webgl')).toBe('auto')
  })

  it('自动模式只对可识别的硬件显卡启用', () => {
    expect(mobileTerminalWebglAllowed(adreno())).toBe(true)
    expect(mobileTerminalWebglAllowed({ hasWebgl2: true, renderer: 'Mali-G710', vendor: 'ARM' })).toBe(true)
    expect(mobileTerminalWebglAllowed({ hasWebgl2: true, renderer: 'Google SwiftShader', vendor: 'Google Inc.' })).toBe(false)
    expect(mobileTerminalWebglAllowed({ hasWebgl2: true, renderer: null, vendor: null })).toBe(false)
    expect(mobileTerminalWebglAllowed({ hasWebgl2: false, renderer: 'Adreno', vendor: 'Qualcomm' })).toBe(false)
  })

  it('开始终尝试，关不尝试，自动失败后不再尝试', () => {
    expect(shouldUseTerminalWebgl('on', () => false, true)).toBe(true)
    expect(shouldUseTerminalWebgl('off', () => true, false)).toBe(false)
    expect(shouldUseTerminalWebgl('auto', () => true, false)).toBe(true)
    expect(shouldUseTerminalWebgl('auto', () => true, true)).toBe(false)
  })
})

function fakeWebgl() {
  const addons: { lose: () => void; dispose: ReturnType<typeof vi.fn> }[] = []
  class WebglAddon {
    private lost: (() => void) | undefined
    dispose = vi.fn()
    constructor() { addons.push({ lose: () => this.lost?.(), dispose: this.dispose }) }
    onContextLoss(listener: () => void) { this.lost = listener; return { dispose() {} } }
  }
  return { addons, module: { WebglAddon } }
}

function fakeTerminal() {
  return { rows: 24, loadAddon: vi.fn(), refresh: vi.fn() }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('createTerminalWebgl', () => {
  it('自动模式在硬件显卡上加载 WebGL，改为关后回退 DOM', async () => {
    const { addons, module } = fakeWebgl()
    const terminal = fakeTerminal()
    const changes: string[] = []
    const webgl = createTerminalWebgl(terminal as unknown as Terminal, {
      onRendererChange: (renderer) => changes.push(renderer), probe: adreno, load: async () => module as never,
    })
    webgl.setMode('auto')
    await flush()
    expect(webgl.renderer()).toBe('webgl')
    expect(terminal.loadAddon).toHaveBeenCalledTimes(1)
    webgl.setMode('off')
    expect(webgl.renderer()).toBe('dom')
    expect(addons[0]?.dispose).toHaveBeenCalled()
    expect(changes).toEqual(['webgl', 'dom'])
  })

  it('自动模式遇到软件渲染不加载插件', async () => {
    const load = vi.fn()
    const webgl = createTerminalWebgl(fakeTerminal() as unknown as Terminal, {
      onRendererChange: () => undefined, probe: () => ({ hasWebgl2: true, renderer: 'llvmpipe', vendor: 'Mesa' }), load,
    })
    webgl.setMode('auto')
    await flush()
    expect(load).not.toHaveBeenCalled()
    expect(webgl.renderer()).toBe('dom')
  })

  it('上下文丢失后该终端留在 DOM，改设置后重新尝试', async () => {
    const { addons, module } = fakeWebgl()
    const webgl = createTerminalWebgl(fakeTerminal() as unknown as Terminal, {
      onRendererChange: () => undefined, probe: adreno, load: async () => module as never,
    })
    webgl.setMode('on')
    await flush()
    addons[0]?.lose()
    expect(webgl.renderer()).toBe('dom')
    webgl.setMode('on')
    await flush()
    expect(webgl.renderer()).toBe('dom')
    webgl.setMode('auto')
    await flush()
    expect(webgl.renderer()).toBe('webgl')
  })

  it('销毁后迟到的插件不再挂载', async () => {
    const { module } = fakeWebgl()
    const terminal = fakeTerminal()
    const webgl = createTerminalWebgl(terminal as unknown as Terminal, {
      onRendererChange: () => undefined, probe: adreno, load: async () => module as never,
    })
    webgl.setMode('on')
    webgl.dispose()
    await flush()
    expect(terminal.loadAddon).not.toHaveBeenCalled()
  })
})
