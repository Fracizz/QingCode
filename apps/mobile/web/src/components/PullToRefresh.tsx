import { t } from '@qn/codex-client'
import { ArrowDown } from 'lucide-react'
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from 'react'
import { LoadingIcon } from './ui'
import { useApp } from '../store'
import { toast } from '../toast'

const TOUCH_SLOP = 8
const REFRESH_DISTANCE = 56
const MAX_DISTANCE = 80
// 各页面离开时的滚动位置；进入对话再返回时页面会重新挂载，靠它回到原来的位置。
const scrollPositions = new Map<string, number>()

function pullDistance(delta: number): number {
  return Math.max(0, Math.min(MAX_DISTANCE, (delta - TOUCH_SLOP) * 0.65))
}

/** 列表刷新共用一次等待上限，较慢的目标、设置和分页在后台继续更新。 */
export async function waitForListRefresh(refresh: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([refresh, new Promise<void>((resolve) => { timer = setTimeout(resolve, 1500) })])
  } finally {
    clearTimeout(timer)
  }
}

type RefreshOptions = {
  disabled?: boolean
  connection?: 'reuse' | 'reconnect'
  onRefresh?: () => Promise<void>
}

/** 拖动距离每帧都变，只通知提示组件，不让所在页面跟着重绘。 */
function createPullDistance() {
  let value = 0
  const listeners = new Set<() => void>()
  return {
    get: () => value,
    set(next: number) {
      if (next === value) return
      value = next
      for (const listener of listeners) listener()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

function PullIndicator({ pull, refreshing }: { pull: ReturnType<typeof createPullDistance>; refreshing: boolean }) {
  const distance = useSyncExternalStore(pull.subscribe, pull.get)
  return (distance > 0 || refreshing) && (
    <div className="qn-pull-indicator" role="status"
      style={{ transform: `translate(-50%, ${refreshing ? REFRESH_DISTANCE : distance}px)` }}>
      {refreshing ? <LoadingIcon /> : <ArrowDown size={14} aria-hidden />}
      {refreshing ? t('正在刷新…') : distance >= REFRESH_DISTANCE ? t('松手刷新') : t('下拉刷新')}
    </div>
  )
}

export function usePullToRefresh(scroll: RefObject<HTMLElement | null>, { disabled, connection, onRefresh }: RefreshOptions) {
  const [pull] = useState(createPullDistance)
  const [refreshing, setRefreshing] = useState(false)
  const isDisabled = useEffectEvent(() => disabled)
  const refresh = useEffectEvent(() => onRefresh?.())
  const recover = useEffectEvent(() => {
    const { activeId, needsRepair, retryRecovery } = useApp.getState()
    if (!connection || !activeId || needsRepair[activeId]) return true
    return retryRecovery(connection === 'reconnect')
  })

  useEffect(() => {
    const node = scroll.current
    if (!node) return
    const dialog = node.closest('dialog')
    const atTop = () => node.scrollTop <= 0
    let gesture: { id: number; x: number; y: number; pulling: boolean } | null = null
    let pending = false
    let mounted = true

    function cancel() {
      if (gesture?.pulling) pull.set(0)
      gesture = null
    }

    function start(event: TouchEvent) {
      cancel()
      const touch = event.touches[0]
      if (pending || isDisabled() || !atTop() || event.touches.length !== 1 || !touch) return
      const target = event.target
      if (target instanceof Element && (target.closest('dialog') !== dialog
        || target.closest('[role="menu"], input, textarea, select, [contenteditable]:not([contenteditable="false"])'))) return
      gesture = { id: touch.identifier, x: touch.clientX, y: touch.clientY, pulling: false }
    }

    function move(event: TouchEvent) {
      if (!gesture) return
      const touch = event.touches[0]
      // 内层已接管这次触摸（如长按拖动排序）时不再下拉刷新。
      if (event.defaultPrevented || event.touches.length !== 1 || touch?.identifier !== gesture.id || !atTop()) {
        cancel()
        return
      }
      const dx = touch.clientX - gesture.x
      const dy = touch.clientY - gesture.y
      if (!gesture.pulling) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < TOUCH_SLOP) return
        // 方向一旦确定就保持到抬手，横滑归档和普通滚动仍交给原来的处理。
        if (dy <= Math.abs(dx)) {
          cancel()
          return
        }
        gesture.pulling = true
      }
      if (event.cancelable) event.preventDefault()
      pull.set(pullDistance(dy))
    }

    async function finish(event: TouchEvent) {
      const current = gesture
      cancel()
      const touch = event.changedTouches[0]
      if (!current?.pulling || touch?.identifier !== current.id || isDisabled() || !atTop()
        || pullDistance(touch.clientY - current.y) < REFRESH_DISTANCE) return
      pending = true
      setRefreshing(true)
      try {
        if (await recover() && mounted) await refresh()
      } catch {
        if (mounted) toast(t('刷新失败，请重试。'), { tone: 'error' })
      } finally {
        pending = false
        if (mounted) setRefreshing(false)
      }
    }

    node.addEventListener('touchstart', start, { passive: true })
    // React 的 touchmove 默认是 passive，只在接管向下的手势后阻止 WebView 滚动。
    node.addEventListener('touchmove', move, { passive: false })
    node.addEventListener('touchend', finish, { passive: true })
    node.addEventListener('touchcancel', cancel, { passive: true })
    return () => {
      mounted = false
      node.removeEventListener('touchstart', start)
      node.removeEventListener('touchmove', move)
      node.removeEventListener('touchend', finish)
      node.removeEventListener('touchcancel', cancel)
    }
  }, [scroll, pull])

  return { refreshing, indicator: <PullIndicator pull={pull} refreshing={refreshing} /> }
}

export function PullToRefresh({ label, className, scrollKey, children, ...options }: RefreshOptions & {
  label: string
  className: string
  /** 给出时记住滚动位置，重新挂载后恢复。 */
  scrollKey?: string
  children: ReactNode
}) {
  const main = useRef<HTMLElement>(null)
  const { refreshing, indicator } = usePullToRefresh(main, options)

  useLayoutEffect(() => {
    const node = main.current
    if (!node || !scrollKey) return
    // 换设备时会复用同一个滚动容器，新设备和停在顶部的设备都应回到零。
    node.scrollTop = scrollPositions.get(scrollKey) ?? 0
    const save = () => { scrollPositions.set(scrollKey, node.scrollTop) }
    node.addEventListener('scroll', save, { passive: true })
    return () => node.removeEventListener('scroll', save)
  }, [scrollKey])

  return (
    <div className="qn-pull-refresh">
      <main ref={main} className={`${className} qn-pull-scroll`} aria-label={label} aria-busy={refreshing}>
        {children}
      </main>
      {indicator}
    </div>
  )
}
