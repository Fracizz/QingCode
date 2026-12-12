import type { AgentKind } from '@qn/protocol'
import type { Terminal } from '@xterm/xterm'

export type ProgramScrollMode = 'wheel' | 'page'

export function programScrollMode(terminal: Terminal, writable: boolean): ProgramScrollMode | null {
  if (!writable) return null
  const mouse = terminal.modes.mouseTrackingMode
  if (mouse === 'vt200' || mouse === 'drag' || mouse === 'any') return 'wheel'
  return terminal.buffer.active.type === 'alternate' ? 'page' : null
}

/** Claude 全屏对话的默认滚动快捷键，其他程序按自己的方式解释按键。 */
const CLAUDE_JUMP_KEYS = { top: '\x1b[1;5H', bottom: '\x1b[1;5F' } as const

export function programJumpKeys(agent: AgentKind | undefined, mode: ProgramScrollMode | null, alternate: boolean) {
  return agent === 'claude' && mode === 'wheel' && alternate ? CLAUDE_JUMP_KEYS : null
}

/** 松手回弹的胶囊在中心附近留一点死区，向边缘拖时加速。 */
export function programScrollRate(ratio: number) {
  const distance = Math.abs(ratio)
  if (distance <= 0.1) return 0
  return Math.sign(ratio) * (3 + 33 * ((distance - 0.1) / 0.9) ** 2)
}

/** xterm 按程序选择的鼠标编码上报。每个按行滚轮事件对应一格，避免像素事件被取整吞掉。 */
export function dispatchTerminalWheel(screen: HTMLElement, lines: number, x: number, y: number) {
  for (let index = 0; index < Math.abs(lines); index++) {
    screen.dispatchEvent(new WheelEvent('wheel', {
      bubbles: true, cancelable: true, deltaMode: WheelEvent.DOM_DELTA_LINE,
      deltaY: Math.sign(lines), clientX: x, clientY: y,
    }))
  }
}

export function attachTerminalTouchScroll(screen: HTMLElement, getMode: () => ProgramScrollMode | 'local' | null,
  scroll: (mode: ProgramScrollMode | 'local', lines: number, x: number, y: number) => void,
  getRows: () => number,
) {
  let gesture: { id: number; x: number; y: number; mode: ReturnType<typeof getMode>; axis?: 'vertical' | 'horizontal'; remainder: number } | null = null
  const start = (event: TouchEvent) => {
    const touch = event.touches[0]
    gesture = event.touches.length === 1 && touch
      ? { id: touch.identifier, x: touch.clientX, y: touch.clientY, mode: getMode(), remainder: 0 } : null
  }
  const end = () => { gesture = null }
  const move = (event: TouchEvent) => {
    const touch = event.touches[0]
    if (!gesture || !touch || event.touches.length !== 1 || touch.identifier !== gesture.id || gesture.mode !== getMode()) {
      end()
      return
    }
    const delta = gesture.y - touch.clientY
    if (!gesture.axis) {
      const horizontal = Math.abs(gesture.x - touch.clientX)
      if (Math.max(horizontal, Math.abs(delta)) < 8) return
      gesture.axis = horizontal > Math.abs(delta) ? 'horizontal' : 'vertical'
    }
    if (gesture.axis !== 'vertical' || !gesture.mode) return
    const height = screen.getBoundingClientRect().height
    if (height <= 0) return
    event.preventDefault()
    gesture.y = touch.clientY
    // 无鼠标滚轮的全屏程序使用翻页键。拖四分之一屏才翻一页，避免轻扫就跳过整页。
    const step = gesture.mode === 'page' ? height / 4 : height / Math.max(1, getRows())
    gesture.remainder += delta / step
    const lines = Math.trunc(gesture.remainder)
    gesture.remainder -= lines
    if (lines) {
      const limit = gesture.mode === 'page' ? 1 : gesture.mode === 'wheel' ? 6 : Infinity
      scroll(gesture.mode, Math.max(-limit, Math.min(limit, lines)), touch.clientX, touch.clientY)
    }
  }
  screen.addEventListener('touchstart', start, { passive: true })
  screen.addEventListener('touchmove', move, { passive: false })
  screen.addEventListener('touchend', end)
  screen.addEventListener('touchcancel', end)
  return () => {
    screen.removeEventListener('touchstart', start)
    screen.removeEventListener('touchmove', move)
    screen.removeEventListener('touchend', end)
    screen.removeEventListener('touchcancel', end)
  }
}
