import type { AgentKind } from '@qn/protocol'
import { agentLabel, t } from '@qn/codex-client'
import { useEffect, useState } from 'react'
import { AgentIcon } from '../../components/AgentIcon'
import { cn } from '../../lib/cn'

/** 启动超过这个时长才显示已等待秒数，快速启动时不多打扰。 */
const SHOW_ELAPSED_AFTER = 3_000

/** connecting：等待目标创建终端；booting：终端已建好，等待 CLI 画出第一屏。 */
export type TerminalLaunchPhase = 'connecting' | 'booting'

export function launchElapsedSeconds(startedAt: number, now: number): number | null {
  const elapsed = now - startedAt
  return elapsed >= SHOW_ELAPSED_AFTER ? Math.floor(elapsed / 1000) : null
}

/**
 * Agent 终端启动动效：两个阶段共用同一外观，切换阶段时只换说明文字，看起来是一个连续过程。
 * 不拦截指针，终端就绪前的点击与按键仍落到终端上。
 */
export function TerminalLaunchOverlay({ agent, startedAt, phase, className }: {
  agent: AgentKind
  startedAt: number
  phase: TerminalLaunchPhase
  className?: string
}) {
  // 只有刚点击时才淡入；从上一阶段接续时直接显示，避免闪一下。
  const [fresh] = useState(() => Date.now() - startedAt < 200)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  const seconds = launchElapsedSeconds(startedAt, now)
  const name = agentLabel(agent)
  return (
    <div role="status" aria-live="polite"
      className={cn('qn-launch pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-qn-bg', fresh && 'qn-launch-fresh', className)}>
      <span aria-hidden className="qn-launch-bar absolute inset-x-0 top-0 h-0.5 overflow-hidden"><span className="bg-qn-accent" /></span>
      <span className="qn-launch-mark relative flex size-14 items-center justify-center rounded-2xl border border-qn-border bg-qn-elevated">
        <span aria-hidden className="qn-launch-ring absolute inset-0 rounded-2xl border border-qn-accent" />
        <AgentIcon agent={agent} size={26} />
      </span>
      <span className="text-ui text-qn-text">{t('正在启动 {agent}', { agent: name })}<span className="qn-launch-dots" aria-hidden /></span>
      <span className="text-ui-xs text-qn-muted">
        {phase === 'connecting' ? t('正在创建终端') : t('等待 {agent} 就绪', { agent: name })}
        {seconds !== null && ` · ${t('已等待 {seconds} 秒', { seconds })}`}
      </span>
    </div>
  )
}
