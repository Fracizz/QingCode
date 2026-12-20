import { formatDuration } from '@qn/codex-client'
import { createContext, useContext, useEffect, useState } from 'react'
import { cn } from '../lib/cn'

/** 正在运行的这一轮开始的时间，供消息流里的「正在思考」行显示用时。 */
export const TurnStartContext = createContext<number | undefined>(undefined)

export function TurnElapsed({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  // 中途打开的对话用的是目标机记录的开始时间。目标机时钟比本机快时先不显示，避免出现负数。
  return now < since ? null : <span className={cn('shrink-0 tabular-nums', className)} aria-hidden="true">{formatDuration(now - since)}</span>
}

export function CurrentTurnElapsed({ className }: { className?: string }) {
  const since = useContext(TurnStartContext)
  return since === undefined ? null : <TurnElapsed since={since} className={className} />
}
