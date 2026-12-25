import { formatDuration, outputSpeedLabel, t, type TokenSpeed } from '@qn/codex-client'
import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ThinkingIndicator } from './ui'

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  // 开始时间来自目标机。目标机时钟比手机快时先不显示，避免出现负数。
  return now < since ? null : <span className="qn-run-strip-time" aria-hidden>{formatDuration(now - since)}</span>
}

/** 输入框上方的运行状态条，翻看历史时也能看到正在做什么。有任务清单时点一下打开。 */
export function RunStrip({ text, command, since, tokenSpeed, onOpen, openLabel = t('任务清单') }: {
  text: string
  command?: string
  since?: number | null
  tokenSpeed?: TokenSpeed
  onOpen?: () => void
  openLabel?: string
}) {
  const output = outputSpeedLabel(tokenSpeed)
  const content = <>
    <ThinkingIndicator size={16} className="text-qn-accent" />
    {/* 只播报阶段变化，命令和每秒跳动的用时不进读屏。 */}
    <span className={command ? 'shrink-0' : 'min-w-0 flex-1'} role="status">{text}</span>
    {command && <span className="qn-mono min-w-0 flex-1 truncate text-qn-muted" title={command}>{command}</span>}
    {output && !command && <span className="shrink-0 text-xs tabular-nums text-qn-muted" aria-label={output}>
      <span className="max-[380px]:hidden">{output}</span>
      <span className="min-[380px]:hidden">{outputSpeedLabel(tokenSpeed, true)}</span>
    </span>}
    {since != null && <Elapsed since={since} />}
    {onOpen && <ChevronRight size={15} className="shrink-0 text-qn-muted" aria-hidden />}
  </>
  return onOpen
    ? <button type="button" className="qn-run-strip" aria-haspopup="dialog" title={openLabel} onClick={onOpen}>{content}</button>
    : <div className="qn-run-strip">{content}</div>
}
