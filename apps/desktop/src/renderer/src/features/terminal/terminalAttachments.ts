// 终端附件的纯逻辑：路径转义、批次目录、文件名清理与大段粘贴判定。I/O 见 terminalAttachmentUpload.ts。
import type { TermInfo } from '@qn/protocol'

export type TerminalShell = 'posix' | 'windows'

/** 大段粘贴阈值：超过时先确认，可改为存成文件后只粘贴路径。 */
export const LARGE_PASTE_BYTES = 32 * 1024
export const LARGE_PASTE_LINES = 500
export const TERMINAL_PASTE_DIR = '.qingcode/terminal-paste'

export function terminalShell(info: Pick<TermInfo, 'backend'>): TerminalShell {
  return info.backend === 'conpty' ? 'windows' : 'posix'
}

// Codex 用 shlex 拆分路径，空格等字符原样粘贴会被拆成多个参数。
const POSIX_UNSAFE_RE = /[ "'`$;&|<>(){}[\]*?!#\\]/
const WINDOWS_UNSAFE_RE = /[ "'`$;&|<>(){}[\]*?!#^%]/

function hasControlByte(path: string): boolean {
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

/**
 * 单个路径的粘贴文本；含控制字符时返回 null（bracketed paste 会改写这些字节）。
 * Claude 只剥一层引号，POSIX 用反斜杠转义可在 Claude、Codex 与 Shell 之间原样还原；Windows 整体加双引号。
 */
export function formatTerminalPath(path: string, shell: TerminalShell): string | null {
  if (!path || hasControlByte(path)) return null
  if (!(shell === 'windows' ? WINDOWS_UNSAFE_RE : POSIX_UNSAFE_RE).test(path)) return path
  if (shell === 'windows') return path.includes('"') ? null : `"${path}"`
  return path.replace(/[^a-zA-Z0-9_./@:\-\u0080-￿]/g, '\\$&')
}

/** 多个路径以空格分隔；任一路径无法安全表示时整体放弃。 */
export function formatTerminalPaths(paths: string[], shell: TerminalShell): string | null {
  const parts = paths.map((path) => formatTerminalPath(path, shell))
  return parts.length && parts.every((part): part is string => part !== null) ? parts.join(' ') : null
}

function pad(value: number, size = 2): string {
  return String(value).padStart(size, '0')
}

/** 本地时间到毫秒的批次名；同一毫秒内的多个批次追加序号。 */
export function pasteBatchName(now: Date, sequence = 0): string {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`
  return sequence ? `${stamp}-${sequence}` : stamp
}

export function joinTargetPath(shell: TerminalShell, ...parts: string[]): string {
  const separator = shell === 'windows' ? '\\' : '/'
  return parts.map((part, index) => {
    const normalized = shell === 'windows' ? part.replace(/\//g, '\\') : part
    if (index === 0) return normalized.replace(/[\\/]+$/, '') || normalized
    return normalized.replace(/^[\\/]+|[\\/]+$/g, '')
  }).filter(Boolean).join(separator)
}

/** 去掉路径分隔符与控制字符，保留扩展名；空名时用兜底名。 */
export function safeAttachmentName(name: string, fallback = 'attachment'): string {
  const base = name.split(/[\\/]/).at(-1) ?? ''
  const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').replace(/^\.+$/, '').trim().slice(-120)
  return cleaned || fallback
}

/** 同一批次里的重名文件追加 (1)、(2)。 */
export function uniqueNames(names: string[]): string[] {
  const used = new Set<string>()
  return names.map((name) => {
    let candidate = name
    const dot = name.lastIndexOf('.')
    const stem = dot > 0 ? name.slice(0, dot) : name
    const extension = dot > 0 ? name.slice(dot) : ''
    for (let index = 1; used.has(candidate.toLowerCase()); index += 1) candidate = `${stem} (${index})${extension}`
    used.add(candidate.toLowerCase())
    return candidate
  })
}

export function isLargePaste(text: string): boolean {
  if (text.length >= LARGE_PASTE_BYTES) return true
  let lines = 1
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) === 10 && ++lines >= LARGE_PASTE_LINES) return true
  }
  return new TextEncoder().encode(text).length >= LARGE_PASTE_BYTES
}

/**
 * Agent 终端里 Shift+Enter 换行而不提交。Claude、Codex 把 Esc+CR（Alt+Enter）当作换行；
 * pi 读 CSI-u，Esc+CR 在它那里会提交，因此改发 Shift+Enter 的 CSI-u 编码。
 */
export function agentShiftEnterSequence(kind: NonNullable<TermInfo['agent']>['kind']): string {
  return kind === 'pi' ? '\x1b[13;2u' : '\x1b\r'
}

export function terminalExportName(info: Pick<TermInfo, 'termId' | 'agent'>, now: Date): string {
  const prefix = info.agent ? info.agent.kind : 'terminal'
  return `${prefix}-${pasteBatchName(now)}.txt`
}
