import { useEffect, useState } from 'react'
import { cn } from '../lib/cn'
import { MOTION_EXIT, motionEnabled } from '../lib/motion'
import { useCodex } from '../store/codex'
import { useTargets } from '../store/targets'
import { FeedbackRow } from './FeedbackRow'

export function Notice() {
  const targetNotice = useTargets((s) => s.notice)
  const codexNotice = useCodex((s) => s.notice)
  const dismissTargets = useTargets((s) => s.dismissNotice)
  const dismissCodex = useCodex((s) => s.clearNotice)
  const message = targetNotice ?? codexNotice

  useEffect(() => {
    if (!message) return
    const timer = setTimeout(() => {
      dismissTargets()
      dismissCodex()
    }, 4000)
    return () => clearTimeout(timer)
  }, [message, dismissTargets, dismissCodex])

  // 提示清空后先留着原文播完退出动画再卸载。
  const [shown, setShown] = useState(message)
  if (message && message !== shown) setShown(message)
  const closing = !message && !!shown && motionEnabled()
  useEffect(() => {
    if (!closing) return
    const timer = setTimeout(() => setShown(null), MOTION_EXIT)
    return () => clearTimeout(timer)
  }, [closing])

  return (
    <FeedbackRow
      message={message ?? (closing ? shown : null)}
      className={cn('qn-no-drag qn-surface-float fixed right-4 bottom-4 z-40 max-w-sm px-3.5 py-2.5 text-ui leading-5',
        closing ? 'qn-pop-closing' : 'qn-pop')}
      onClose={() => {
        dismissTargets()
        dismissCodex()
      }}
    />
  )
}
