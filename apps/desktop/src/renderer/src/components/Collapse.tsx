import { useState, type ReactNode, type TransitionEvent } from 'react'
import { cn } from '../lib/cn'
import { motionEnabled } from '../lib/motion'

/**
 * 展开收起容器：高度在 0 与 auto 之间过渡（styles.css 的 .qn-collapse，依赖 interpolate-size）。
 * 收起时内容保留到过渡结束再卸载，关闭态加 inert 避免键盘聚焦到看不见的内容。
 * 首次挂载不播动画，只有 open 变化后才过渡；不播动画时（减少动效、测试环境）与条件渲染一致。
 */
export function Collapse({ open, animate = true, id, className, children }: {
  open: boolean
  animate?: boolean
  id?: string
  className?: string
  children: ReactNode
}) {
  const [prevOpen, setPrevOpen] = useState(open)
  const [present, setPresent] = useState(open)
  const [animated, setAnimated] = useState(false)
  if (open !== prevOpen) {
    setPrevOpen(open)
    const enabled = animate && motionEnabled()
    setAnimated(enabled)
    if (open) setPresent(true)
    else if (!enabled) setPresent(false)
  }

  const onTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && event.propertyName === 'height' && !open) setPresent(false)
  }

  return (
    <div
      id={id}
      hidden={!present}
      inert={!open}
      data-open={open}
      className={cn('qn-collapse', animated && animate && 'qn-collapse-animate', className)}
      onTransitionEnd={onTransitionEnd}
    >
      {present && children}
    </div>
  )
}
