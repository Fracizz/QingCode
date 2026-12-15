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
 * Agent 终端启动动效：与进场页同一语言（标识 + 标题 + 品牌色往返光条），不另起一套视觉。
 * 两个阶段共用同一外观，切换阶段时只换说明文字，看起来是一个连续过程。
 * 不拦截指针，终端就绪前的点击与按键仍落到终端上。
 */
export function TerminalLaunchOverlay({ agent, startedAt, phase, newChat, className }: {
  agent: AgentKind
  startedAt: number
  phase: TerminalLaunchPhase
  newChat?: true
  className?: string
}) {
  // 只有刚点击时才淡入；从上一阶段接续时直接显示，避免闪一下。
  const [fresh] = useState(() => (!newChat || phase === 'connecting') && Date.now() - startedAt < 200)
  // 各阶段由不同层依次接管，光条按启动时刻续上同一相位，不在每次接管时从头滑起，看起来只有一个等待。
  const [phaseDelay] = useState(() => `${Math.min(0, startedAt - Date.now())}ms`)
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (newChat) return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [newChat])
  const seconds = launchElapsedSeconds(startedAt, now)
  const name = agentLabel(agent)
  return (
    <div role="status" aria-live="polite"
      className={cn('qn-launch pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-qn-bg', fresh && 'qn-launch-fresh', className)}>
      <AgentIcon agent={agent} size={28} />
      <span className="mt-1 text-ui text-qn-text">{newChat ? t('新建等待中') : t('正在启动 {agent}', { agent: name })}</span>
      <span aria-hidden className="qn-launch-bar relative h-0.5 w-40 overflow-hidden rounded-full"><span style={{ animationDelay: phaseDelay }} /></span>
      {!newChat && <span className="text-ui-xs text-qn-muted">
        {phase === 'connecting' ? t('正在创建终端') : t('等待 {agent} 就绪', { agent: name })}
        {seconds !== null && ` · ${t('已等待 {seconds} 秒', { seconds })}`}
      </span>}
    </div>
  )
}
