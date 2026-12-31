import { CornerDownRight, ListStart } from 'lucide-react'
import { useState } from 'react'
import { t, type ItemView } from '@qn/codex-client'
import { LoadingIcon } from './LoadingIcon'
import { Tip } from './primitives'

function badgeText(insert: boolean, pending: boolean, next: boolean) {
  if (insert) return pending
    ? { label: t('插入中…'), hint: t('正在停止本轮并发送新消息。') }
    : { label: t('插入'), hint: t('已停止上一轮任务，并从这条消息开始新一轮。') }
  if (pending) return { label: t('引导中…'), hint: t('等待读取引导…') }
  return next
    ? { label: t('引导 · 下一轮'), hint: t('上一轮结束后，助手才读取了这条引导。') }
    : { label: t('引导'), hint: t('已补充到正在执行的任务中。') }
}

export function SendModeBadge({ item, mobile, waiting }: {
  item: Extract<ItemView, { kind: 'user' }>
  mobile?: boolean
  waiting?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  if (item.sendError || item.translatingSince !== undefined || waiting) return null
  const mode = item.pendingSteer || item.steering ? 'steer' : item.sendMode
  if (!mode) return null
  const pending = item.pendingSteer || item.pending
  const insert = mode === 'insert'
  const { label, hint } = badgeText(insert, !!pending, item.steering === 'nextTurn')
  const Icon = insert ? ListStart : CornerDownRight
  const content = <>{pending ? <LoadingIcon className="text-current" /> : <Icon size={12} aria-hidden />}{label}</>
  if (!mobile) return (
    <Tip label={hint}>
      <span className="qn-send-mode" data-mode={mode} tabIndex={0} role={pending ? 'status' : undefined}>{content}</span>
    </Tip>
  )
  return (
    <div className="mb-1 flex max-w-[85%] flex-col items-end gap-1">
      <button type="button" className="qn-send-mode" data-mode={mode} aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>
        <span className="inline-flex items-center gap-1" role={pending ? 'status' : undefined}>{content}</span>
      </button>
      {expanded && <span className="text-xs text-qn-muted">{hint}</span>}
    </div>
  )
}
