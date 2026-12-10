import type { Terminal } from '@xterm/xterm'

type TerminalCore = {
  coreMouseService?: { activeEncoding?: string }
  coreService?: { isCursorHidden?: boolean }
}

/**
 * 序列化插件只恢复鼠标跟踪协议（?1000h 等），不恢复鼠标编码（?1006h SGR）和光标隐藏（?25l）。
 * 全屏 TUI（如 Claude Code 的 /focus 全屏视图）用快照接回后，xterm 会退回 X10 编码上报滚轮与点击，
 * 程序解析不了，表现为无法滚动、输入错乱。这里读 xterm 内部状态补上这两项，附加在快照末尾。
 */
export function terminalSnapshotModeTail(terminal: Terminal): string {
  const core = (terminal as Terminal & { _core?: TerminalCore })._core
  let tail = ''
  const encoding = core?.coreMouseService?.activeEncoding
  if (encoding === 'SGR') tail += '\x1b[?1006h'
  else if (encoding === 'SGR_PIXELS') tail += '\x1b[?1016h'
  if (core?.coreService?.isCursorHidden) tail += '\x1b[?25l'
  return tail
}
