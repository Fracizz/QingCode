import { describe, expect, it, vi } from 'vitest'
import { resolveTerminalGpuAcceleration, shouldUseTerminalWebgl, terminalWebglAutoDecision } from './terminalGpu'

const hardware = () => ({ hasWebgl2: true, renderer: 'ANGLE (NVIDIA GeForce RTX 4070)', vendor: 'Google Inc. (NVIDIA)' })

describe('resolveTerminalGpuAcceleration', () => {
  it('缺省和非法值都按自动处理', () => {
    expect(resolveTerminalGpuAcceleration(undefined)).toBe('auto')
    expect(resolveTerminalGpuAcceleration('gpu')).toBe('auto')
    expect(resolveTerminalGpuAcceleration('on')).toBe('on')
    expect(resolveTerminalGpuAcceleration('off')).toBe('off')
  })
})

describe('terminalWebglAutoDecision', () => {
  it('Windows 与 macOS 直接允许 WebGL，不探测显卡', () => {
    const probe = vi.fn(hardware)
    expect(terminalWebglAutoDecision('win32', undefined, probe)).toEqual({ allowWebgl: true, reason: 'non-linux' })
    expect(terminalWebglAutoDecision('darwin', undefined, probe).allowWebgl).toBe(true)
    expect(probe).not.toHaveBeenCalled()
  })

  it('Linux Wayland 回退 DOM', () => {
    expect(terminalWebglAutoDecision('linux', 'wayland', hardware)).toEqual({ allowWebgl: false, reason: 'linux-wayland' })
  })

  it('Linux 按渲染器判定：硬件允许，软件、未知或无 WebGL2 回退', () => {
    expect(terminalWebglAutoDecision('linux', 'x11', hardware).allowWebgl).toBe(true)
    expect(terminalWebglAutoDecision('linux', 'x11', () => ({ hasWebgl2: true, renderer: 'llvmpipe (LLVM 15.0.7, 256 bits)', vendor: 'Mesa' })).reason)
      .toBe('linux-software-renderer')
    expect(terminalWebglAutoDecision('linux', undefined, () => ({ hasWebgl2: true, renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device))', vendor: 'Google Inc.' })).allowWebgl)
      .toBe(false)
    expect(terminalWebglAutoDecision('linux', 'x11', () => ({ hasWebgl2: true, renderer: null, vendor: null })).reason).toBe('linux-renderer-unavailable')
    expect(terminalWebglAutoDecision('linux', 'x11', () => ({ hasWebgl2: false, renderer: null, vendor: null })).reason).toBe('linux-webgl2-unavailable')
  })
})

describe('shouldUseTerminalWebgl', () => {
  it('开始终尝试，关始终不用，自动看判定与失败记录', () => {
    const denied = vi.fn(() => false)
    expect(shouldUseTerminalWebgl('on', denied, true)).toBe(true)
    expect(shouldUseTerminalWebgl('off', () => true, false)).toBe(false)
    expect(shouldUseTerminalWebgl('auto', () => true, false)).toBe(true)
    expect(shouldUseTerminalWebgl('auto', () => true, true)).toBe(false)
    expect(shouldUseTerminalWebgl('auto', denied, false)).toBe(false)
    expect(denied).toHaveBeenCalledTimes(1)
  })
})
