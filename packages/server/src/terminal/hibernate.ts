// Agent 终端空闲休眠：官方 CLI 长时间无人使用时由 daemon 结束进程，释放内存。
// 会话由官方程序随对话落盘，之后按会话 id 接续（--resume / resume / --session），因此只结束等待输入的 CLI；
// 正在工作或等待审批、问答的终端一律保留，避免丢失进行中的回合与待处理的审批。
import { TERM_HIBERNATE_MAX_MS, TERM_HIBERNATE_MIN_MS } from '@qn/protocol'
import type { TermAgentState } from './types'

/** 空闲检查间隔：休眠精度到分钟即可，不必跟随 1s 的忙闲判定。 */
export const HIBERNATE_TICK_MS = 60 * 1000

/** 这些状态表示 CLI 正在等用户输入下一条消息（或已报错停住），可以安全结束。 */
const HIBERNATE_STATES: ReadonlySet<TermAgentState> = new Set(['idle', 'done', 'error'])

/** 焦点变化、鼠标移动或改尺寸后这么久内的输出视为界面重绘，不重新计时。 */
const PASSIVE_REPAINT_MS = 1000

export function isPassiveRepaint(passiveAt: number | undefined, now: number): boolean {
  return passiveAt !== undefined && now - passiveAt < PASSIVE_REPAINT_MS
}

export function isHibernateState(state: TermAgentState): boolean {
  return HIBERNATE_STATES.has(state)
}

// eslint-disable-next-line no-control-regex
const PASSIVE_INPUT_RE = /^(?:\x1b\[(?:[IO]|<(\d+);\d+;\d+[Mm]|\??\d+(?:;\d+)*R|[?>=][\d;]*c|\?[\d;]*\$y|\?\d+u)|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)/

/**
 * 终端界面自动发出的输入：焦点进出、未按键的鼠标移动和查询应答，不代表用户在使用 CLI。
 * ConPTY 对所有程序开启焦点上报，切换窗口就会写入；这些输入若重新计时，空闲终端会一直占着旧版 Server。
 * 按键、点击、拖动和滚轮仍算用户操作。
 */
export function isPassiveTerminalInput(data: string): boolean {
  if (!data) return false
  for (let rest = data; rest;) {
    const match = PASSIVE_INPUT_RE.exec(rest)
    if (!match) return false
    // SGR 鼠标码：32 为移动，低两位 3 为没有按键，64 起为滚轮。
    if (match[1] !== undefined && (Number(match[1]) & 0b1100011) !== 0b0100011) return false
    rest = rest.slice(match[0].length)
  }
  return true
}

export interface HibernateCandidate {
  agent: boolean
  hidden: boolean
  alive: boolean
  closing: boolean
  state: TermAgentState | undefined
  /** 最近一次用户输入、CLI 工作时的输出、状态变化或启动的时刻，不含界面重绘 */
  lastActiveAt: number
}

export function shouldHibernate(term: HibernateCandidate, now: number, idleMs: number): boolean {
  if (idleMs <= 0 || !term.agent || term.hidden || !term.alive || term.closing) return false
  if (!term.state || !HIBERNATE_STATES.has(term.state)) return false
  return now - term.lastActiveAt >= idleMs
}

/** term.hibernate 的参数：0 关闭；其余取整后限制在 [1 分钟, 7 天]。 */
export function normalizeHibernateMs(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  if (value === 0) return 0
  return Math.min(TERM_HIBERNATE_MAX_MS, Math.max(TERM_HIBERNATE_MIN_MS, Math.round(value)))
}
