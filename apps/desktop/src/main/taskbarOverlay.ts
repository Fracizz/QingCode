import { createRequire } from 'node:module'
import type { BrowserWindow, NativeImage } from 'electron'

// 只使用 Windows x64 预编译包。COM 对象和函数地址均来自系统，渲染进程只提供图像。
interface Win64 {
  load(name: string): { func(signature: string): (...args: unknown[]) => number | bigint | null }
  proto(result: string, args: string[]): unknown
  decode(pointer: bigint, offset: number, type: 'void *'): bigint
  call(address: bigint, signature: unknown, ...args: unknown[]): number
}

function loadTaskbar() {
  const ffi: Win64 = createRequire(import.meta.url)('@koromix/koffi-win32-x64')
  const ole = ffi.load('ole32.dll')
  const user = ffi.load('user32.dll')
  const parseGuid = ole.func('int CLSIDFromString(const char16_t *, void *)')
  const create = ole.func('int CoCreateInstance(const void *, void *, uint32_t, const void *, _Out_ void **)')
  const createIcon = user.func('void *CreateIconFromResourceEx(const void *, uint32_t, int, uint32_t, int, int, uint32_t)')
  const destroyIcon = user.func('int DestroyIcon(void *)')
  const guid = (value: string) => {
    const bytes = Buffer.alloc(16)
    if (parseGuid(value, bytes) !== 0) throw new Error('Invalid taskbar GUID')
    return bytes
  }
  const taskbarClass = guid('{56FDF344-FD6D-11D0-958A-006097C9A090}')
  const taskbarList3 = guid('{EA1AFB91-9E28-4B86-90E9-9E9F8A5EEFAF}')
  const release = ffi.proto('uint32_t', ['void *'])
  const init = ffi.proto('int', ['void *'])
  const overlay = ffi.proto('int', ['void *', 'void *', 'void *', 'const char16_t *'])

  return (hwnd: bigint, png: Buffer, size: number, description: string): boolean => {
    // Electron 主线程已初始化 COM。ITaskbarList3 继承的虚表按 Windows SDK 顺序排列。
    const out = [0n]
    if (create(taskbarClass, null, 1, taskbarList3, out) !== 0 || !out[0]) return false
    const taskbar = out[0]
    const table = ffi.decode(taskbar, 0, 'void *')
    const method = (slot: number) => ffi.decode(table, slot * 8, 'void *')
    try {
      if (ffi.call(method(3), init, taskbar) < 0) return false // HrInit
      const icon = createIcon(png, png.length, 1, 0x30000, size, size, 0)
      if (!icon) return false
      try {
        return ffi.call(method(18), overlay, taskbar, hwnd, icon, description) >= 0 // SetOverlayIcon
      } finally {
        destroyIcon(icon)
      }
    } finally {
      ffi.call(method(2), release, taskbar) // IUnknown::Release
    }
  }
}

let taskbar: ReturnType<typeof loadTaskbar> | null | undefined

export function setTaskbarOverlay(window: BrowserWindow, icon: NativeImage | null, description: string): void {
  // Electron 的 setOverlayIcon 固定缩至 16px。高分屏用原生接口，清除和标准尺寸沿用 Electron。
  if (icon && process.arch === 'x64') {
    const { width, height } = icon.getSize()
    if (width > 16 && width <= 80 && width === height) {
      if (taskbar === undefined) {
        try {
          taskbar = loadTaskbar()
        } catch {
          taskbar = null
        }
      }
      try {
        // 只把经 Electron 解码并重新编码的 PNG 传给 Windows。
        if (taskbar?.(window.getNativeWindowHandle().readBigUInt64LE(), icon.toPNG(), width, description)) return
      } catch {
        // Shell 暂不可用时仍尝试 Electron 的常规角标。
      }
    }
  }
  window.setOverlayIcon(icon, description)
}
