// Agent 终端空闲休眠：官方 CLI 长时间无人使用时由 daemon 结束进程，释放内存。
// 会话由官方程序随对话落盘，之后按会话 id 接续（--resume / resume / --session），因此只结束等待输入的 CLI；
// 正在工作或等待审批、问答的终端一律保留，避免丢失进行中的回合与待处理的审批。
import { TERM_HIBERNATE_MAX_MS, TERM_HIBERNATE_MIN_MS } from '@qn/protocol'
import type { TermAgentState } from './types'

/** 空闲检查间隔：休眠精度到分钟即可，不必跟随 1s 的忙闲判定。 */
export const HIBERNATE_TICK_MS = 60 * 1000

/** 这些状态表示 CLI 正在等用户输入下一条消息（或已报错停住），可以安全结束。 */
const HIBERNATE_STATES: ReadonlySet<TermAgentState> = new Set(['idle', 'done', 'error'])

export interface HibernateCandidate {
  agent: boolean
  hidden: boolean
  alive: boolean
  closing: boolean
  state: TermAgentState | undefined
  /** 最近一次输入、输出或启动的时刻 */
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
