import {
  planProgress, subagentStatusTone, t,
  type CodexRpcLike, type ItemView, type PlanView, type SubagentEntry, type ThreadView,
} from '@qn/codex-client'
import { Bot, Layers, ListChecks, MessageCircleQuestion, ShieldAlert, type LucideIcon } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { BackgroundTasksSheet, useBackgroundTasks } from './BackgroundTasks'
import { Markdown } from './MessageItem'
import { PlanSteps } from './PlanPanel'
import { SubagentDialog } from './SubagentDetails'
import { Dialog } from './ui'
import { useStatusDockDrag } from './useStatusDockDrag'

export type DockSheet = 'subagents' | 'plan' | 'tasks'

/** 待回答或待审批的入口：不开弹层，点一下滚到消息流里的卡片。 */
export type DockAttention = { kind: 'answer' | 'approval'; count: number; onClick: () => void }

export function attentionLabel({ kind, count }: Pick<DockAttention, 'kind' | 'count'>): string {
  if (kind === 'answer') return count === 1 ? t('1 项待回答') : t('{count} 项待回答', { count })
  return count === 1 ? t('1 项待审批') : t('{count} 项待审批', { count })
}

export function planLabel(plan: PlanView): string {
  const { done, total } = planProgress(plan)
  return t('任务清单 {done}/{total}', { done, total })
}

/** 松手后保留收起状态的时间，让惯性滚动走完再滑回。 */
const TUCK_RELEASE_MS = 700
/** 展开后无操作多久收回成单个图标。 */
export const DOCK_COLLAPSE_MS = 4000

/** 手指滑动消息时让胶囊让位；只认触摸，流式输出的自动滚动不会让它来回躲。 */
function useTuckedWhileScrolling(ref: RefObject<HTMLElement | null>, onScroll: () => void): boolean {
  const [tucked, setTucked] = useState(false)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const move = () => { clearTimeout(timer); setTucked(true); onScroll() }
    const release = () => { clearTimeout(timer); timer = setTimeout(() => setTucked(false), TUCK_RELEASE_MS) }
    node.addEventListener('touchmove', move, { passive: true })
    node.addEventListener('touchend', release, { passive: true })
    node.addEventListener('touchcancel', release, { passive: true })
    return () => {
      clearTimeout(timer)
      node.removeEventListener('touchmove', move)
      node.removeEventListener('touchend', release)
      node.removeEventListener('touchcancel', release)
    }
  }, [ref, onScroll])
  return tucked
}

type DockEntry = {
  sheet: DockSheet | 'attention'
  icon: LucideIcon
  label: string
  caption: string | number
  tone: 'accent' | 'warn' | 'danger' | 'plain'
}

const urgent = (entry: DockEntry) => entry.tone === 'warn' || entry.tone === 'danger'

function DockButton({ entry, collapsed = false, onClick }: { entry: DockEntry; collapsed?: boolean; onClick: () => void }) {
  const { icon: Icon, caption, tone } = entry
  // 收起时只露一个代表图标，点一下先展开，避免误入某一项详情。
  const label = collapsed ? t('对话状态') : entry.label
  return (
    <button type="button" className="qn-status-dock-item" data-tone={tone} aria-label={label} title={label}
      aria-haspopup={collapsed || entry.sheet === 'attention' ? undefined : 'dialog'} aria-expanded={collapsed ? false : undefined} onClick={onClick}>
      <Icon size={19} strokeWidth={1.75} aria-hidden />
      <span aria-hidden>{caption}</span>
    </button>
  )
}

/**
 * 对话右上角的状态胶囊：有新情况时展开几秒，之后或滑动消息时收成单个图标。
 * 子代理结束后保留入口，便于打开任务结果；只有一项时图标直达详情，没有内容时整体收回。
 * 顶栏“⋯”菜单也可打开详情，所以弹层由外部控制。须按会话 key 重建。
 * 待回答、待审批的卡片不在屏幕内时，排在最下方提示，并保持展开直到处理完。
 */
export function StatusDock({ sheet, onSheetChange, scrollRef, plan, running, subagents, threads, rpc, renderItem, attention }: {
  sheet: DockSheet | null
  onSheetChange: (sheet: DockSheet | null) => void
  scrollRef: RefObject<HTMLElement | null>
  plan: PlanView | undefined
  running: boolean
  subagents: readonly SubagentEntry[]
  threads?: Readonly<Record<string, ThreadView>>
  rpc: CodexRpcLike | null
  renderItem: (item: ItemView, showStreamingDots: boolean) => ReactNode
  attention?: DockAttention | null
}) {
  const backgroundTasks = useBackgroundTasks()
  const { tasks } = backgroundTasks
  // 历史记录里可能残留“已启动”，只认本轮运行中或子会话仍在跑的。
  const active = subagents.filter((entry) => {
    const tone = subagentStatusTone(entry.status)
    if (tone !== 'active' && tone !== 'warn') return false
    return running || (entry.threadId ? threads?.[entry.threadId]?.status === 'running' : false)
  })
  // 只提醒眼看着跑失败的子代理，打开旧会话时不为历史失败弹出。
  const watched = useRef(new Set<string>())
  for (const entry of active) watched.current.add(entry.key)
  const [seenFailures, setSeenFailures] = useState<ReadonlySet<string>>(new Set())
  const failed = subagents.filter((entry) => subagentStatusTone(entry.status) === 'danger'
    && watched.current.has(entry.key) && !seenFailures.has(entry.key))
  const failedKeys = failed.map((entry) => entry.key).join('\n')
  useEffect(() => {
    if (sheet === 'subagents' && failedKeys) setSeenFailures((seen) => new Set([...seen, ...failedKeys.split('\n')]))
  }, [sheet, failedKeys])

  // 运行中常驻；本轮结束仍有未完成步骤时，看过一次就收回。
  const progress = plan?.steps.length ? planProgress(plan) : null
  const planKey = plan && progress ? `${plan.turnId}:${progress.done}/${progress.total}` : ''
  const [seenPlan, setSeenPlan] = useState('')
  useEffect(() => {
    if (sheet === 'plan' && !running) setSeenPlan(planKey)
  }, [sheet, running, planKey])

  // 任务结束时保留当前详情，清单被清空时才关闭清单弹层。
  const emptied = sheet === 'plan' && !progress
  useEffect(() => {
    if (emptied) onSheetChange(null)
  }, [emptied, onSheetChange])

  const entries: DockEntry[] = []
  if (subagents.length) {
    const tone = failed.length ? 'danger' : active.some((entry) => subagentStatusTone(entry.status) === 'warn') ? 'warn'
      : active.length ? 'accent' : 'plain'
    entries.push({ sheet: 'subagents', icon: Bot, label: t('子代理'),
      caption: failed.length || active.length || subagents.length, tone })
  }
  if (progress && progress.done < progress.total && (running || seenPlan !== planKey)) {
    entries.push({ sheet: 'plan', icon: ListChecks, label: planLabel(plan!), caption: `${progress.done}/${progress.total}`,
      tone: running ? 'accent' : 'plain' })
  }
  if (tasks.length) {
    entries.push({ sheet: 'tasks', icon: Layers, label: t('后台任务（{count}）', { count: tasks.length }), caption: tasks.length, tone: 'accent' })
  }
  const close = () => onSheetChange(null)

  return (
    <>
      <StatusButtons scrollRef={scrollRef} attention={attention} otherEntries={entries} sheet={sheet} onSheetChange={onSheetChange} />
      {sheet === 'subagents' && (
        <SubagentDialog entries={subagents} threads={threads} rpc={rpc} Markdown={Markdown} renderItem={renderItem} onClose={close} />
      )}
      {sheet === 'plan' && plan && progress && (
        <Dialog title={planLabel(plan)} onClose={close}>
          <PlanSteps plan={plan} running={running} />
        </Dialog>
      )}
      {sheet === 'tasks' && <BackgroundTasksSheet state={backgroundTasks} onClose={close} />}
    </>
  )
}

/** 终端聊天也可只提供待处理入口，不订阅结构化对话的后台任务。 */
export function StatusButtons({ scrollRef, attention, otherEntries, sheet, onSheetChange }: {
  scrollRef: RefObject<HTMLElement | null>
  attention?: DockAttention | null
  otherEntries?: readonly DockEntry[]
  sheet?: DockSheet | null
  onSheetChange?: (sheet: DockSheet) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const collapse = useCallback(() => setExpanded(false), [])
  const tucked = useTuckedWhileScrolling(scrollRef, collapse)

  const entries = [...(otherEntries ?? [])]
  if (attention && attention.count > 0) {
    entries.push({ sheet: 'attention', icon: attention.kind === 'answer' ? MessageCircleQuestion : ShieldAlert,
      label: attentionLabel(attention), caption: attention.count, tone: 'warn' })
  }
  const waiting = entries.some((entry) => entry.sheet === 'attention')
  const { dragging, position, handlers } = useStatusDockDrag(entries.length > 0)

  // 出现新的一类或新的告警时展开给用户看一眼；进度数字变化不打扰。
  const signals = entries.map((entry) => `${entry.sheet}${urgent(entry) ? '!' : ''}`).join()
  const knownSignals = useRef<string[]>([])
  useLayoutEffect(() => {
    const next = signals ? signals.split(',') : []
    if (next.some((signal) => !knownSignals.current.includes(signal))) setExpanded(true)
    knownSignals.current = next
  }, [signals])
  useEffect(() => {
    if (!expanded || sheet || dragging || waiting) return
    const timer = setTimeout(collapse, DOCK_COLLAPSE_MS)
    return () => clearTimeout(timer)
  }, [expanded, sheet, dragging, waiting, signals, collapse])

  // 收回动画期间继续显示最后一批图标，不让胶囊先变空再滑走。
  const last = useRef<DockEntry[]>([])
  if (entries.length) last.current = entries
  const shown = entries.length ? entries : last.current
  // 等用户处理时不收起，避免提问入口藏进“对话状态”里。
  const collapsed = shown.length > 1 && !expanded && !waiting
  const primary = shown.find((entry) => entry.sheet === 'attention') ?? shown.find(urgent) ?? shown[0]
  if (!primary) return null
  return (
    <div {...handlers} className="qn-status-dock" role="group" aria-label={t('对话状态')} data-state={entries.length ? 'open' : 'closed'}
      style={position ?? undefined} data-dragging={dragging || undefined}
      data-collapsed={collapsed || undefined} data-tucked={(tucked && !position && !dragging) || undefined}>
      {collapsed
        ? <DockButton entry={primary} collapsed onClick={() => setExpanded(true)} />
        : shown.map((entry) => <DockButton key={entry.sheet} entry={entry}
          onClick={() => entry.sheet === 'attention' ? attention?.onClick() : onSheetChange?.(entry.sheet)} />)}
    </div>
  )
}
