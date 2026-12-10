import { describe, expect, it } from 'vitest'
import { detectDisplayServer } from './displayServer'

describe('detectDisplayServer', () => {
  it('只在 Linux 判定图形会话', () => {
    const env = { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }
    expect(detectDisplayServer('linux', env)).toBe('wayland')
    expect(detectDisplayServer('win32', env)).toBeUndefined()
    expect(detectDisplayServer('darwin', env)).toBeUndefined()
    expect(detectDisplayServer('win32', { DISPLAY: ':0' })).toBeUndefined()
  })

  it('Wayland 信号优先于 DISPLAY，会话类型忽略大小写', () => {
    expect(detectDisplayServer('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' })).toBe('wayland')
    expect(detectDisplayServer('linux', { XDG_SESSION_TYPE: 'WayLAND', DISPLAY: ':0' })).toBe('wayland')
    expect(detectDisplayServer('linux', { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '', DISPLAY: ':0' })).toBe('x11')
  })

  it('只有 DISPLAY 时是 X11，都没有图形会话变量时不填', () => {
    expect(detectDisplayServer('linux', { DISPLAY: ':0' })).toBe('x11')
    expect(detectDisplayServer('linux', {})).toBeUndefined()
    expect(detectDisplayServer('linux', { XDG_SESSION_TYPE: 'tty', DISPLAY: '' })).toBeUndefined()
  })
})
