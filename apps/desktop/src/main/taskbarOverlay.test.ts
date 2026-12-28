import type { BrowserWindow, NativeImage } from 'electron'
import { afterEach, expect, it, vi } from 'vitest'
import { setTaskbarOverlay } from './taskbarOverlay'

const requireNative = vi.hoisted(() => vi.fn())
vi.mock('node:module', () => ({ createRequire: () => requireNative }))

const fallback = vi.fn()
const window = {
  getNativeWindowHandle: () => Buffer.from([42, 0, 0, 0, 0, 0, 0, 0]),
  setOverlayIcon: fallback,
} as unknown as BrowserWindow
const icon = (size: number) => ({
  getSize: () => ({ width: size, height: size }),
  toPNG: () => Buffer.from('png'),
}) as NativeImage

afterEach(() => vi.clearAllMocks())

it('标准尺寸和清除角标均无需加载原生模块', () => {
  const small = icon(16)
  setTaskbarOverlay(window, small, '1')
  setTaskbarOverlay(window, null, '')
  expect(fallback.mock.calls).toEqual([[small, '1'], [null, '']])
  expect(requireNative).not.toHaveBeenCalled()
})

it.skipIf(process.arch !== 'x64')('按物理尺寸提交 Windows 图标，失败时也释放图标和 COM 对象并回退', () => {
  const createIcon = vi.fn(() => 3n)
  const destroyIcon = vi.fn()
  const call = vi.fn(() => 0)
  requireNative.mockReturnValue({
    load: () => ({
      func(signature: string) {
        if (signature.includes('CLSIDFromString')) return () => 0
        if (signature.includes('CoCreateInstance')) return (...args: unknown[]) => {
          const out = args[4] as bigint[]
          out[0] = 1n
          return 0
        }
        if (signature.includes('CreateIconFromResourceEx')) return createIcon
        if (signature.includes('DestroyIcon')) return destroyIcon
        throw new Error(signature)
      },
    }),
    proto: () => 'signature',
    decode: (_pointer: bigint, offset: number) => offset / 8,
    call,
  })
  const large = icon(28)
  setTaskbarOverlay(window, large, '103')
  expect(createIcon).toHaveBeenCalledWith(Buffer.from('png'), 3, 1, 0x30000, 28, 28, 0)
  expect(call).toHaveBeenCalledWith(18, 'signature', 1n, 42n, 3n, '103')
  expect(fallback).not.toHaveBeenCalled()
  call.mockReturnValueOnce(0).mockReturnValueOnce(-1)
  setTaskbarOverlay(window, large, '103')
  expect(fallback).toHaveBeenCalledWith(large, '103')
  expect(destroyIcon.mock.calls).toEqual([[3n], [3n]])
  expect(call).toHaveBeenLastCalledWith(2, 'signature', 1n)
})
